'use strict';

// Server-side charge gate for the birth-certificate and death-final
// engines (2026-10-30 payment-bypass audit, item 3).
//
// Problem: /api/bdris-engine (engines/birth-final) and /api/death-engine
// (engines/death-final) were mounted with requireAuth + rate limit ONLY.
// Their engines have no charge logic and their frontend pages called
// verify/preview/PDF with no charge call, so any logged-in user could
// verify + generate certificates completely free. Pankaj confirmed ALL
// services are paid.
//
// This middleware sits between requireAuth/rate-limit and the engine
// proxy app in backend/server.js. It is the gate — a frontend shim
// alone would never be one. The engines' own verification logic is
// untouched; only the mount path is gated.
//
// Rules (mirroring backend/routes/land.js and qr-verify.js):
// - Price comes ONLY from the `services` table (engine_id +
//   status='active'), with the same per-user user_services override
//   (access_enabled=false -> 403, custom_price). NEVER hardcoded.
//   Birth results require a configured positive fee. Death results
//   retain the existing free flow when no fee is set.
// - Captcha endpoints stay free: they return no record.
// - POST /api/verify: the engine response is intercepted. ONLY a
//   successful verification (record found) is charged, and the record
//   is forwarded to the client ONLY after the charge succeeds. A
//   failed verify, or a charge that fails with INSUFFICIENT_BALANCE,
//   never leaks the record (402 instead). Retrying the same attempt
//   (same idempotency_key, same user, same engine) never charges
//   twice: payForService dedupes on the transaction ref, and the
//   completed order row is re-checked for preview/PDF.
// - POST /api/preview, /generate-pdf (birth), /api/pdf (death):
//   allowed WITHOUT a second charge only when the attempt's
//   idempotency_key matches a completed charged order for this user
//   and engine. Without that proof the request is rejected with 402
//   CHARGE_REQUIRED before it ever reaches the engine, so the
//   engine cannot be used to render a certificate from
//   self-supplied fields without paying for a verification first.
//   For death renders, a price of 0 still allows the free flow.
// - Any other engine path is NOT part of the shop flow (e.g. the
//   builder record store /api/records, /api/engine, /api/store/health,
//   dev debug pages) and is rejected with 404 at this mount, so the
//   store cannot be listed through the shop backend to read a
//   record without paying. The engines themselves are unchanged;
//   builder tooling can still reach them directly if needed.
// - A fresh verification (new captcha, new idempotency_key) is a new
//   service and may charge again; only the same attempt is deduped.
// - The frontend pages send one stable idempotency_key for the whole
//   attempt (captcha -> verify -> preview -> PDF). If a client sends
//   none, the gate generates one, charges under it, and returns it
//   in the verify response so the client can reuse it for
//   preview/PDF.

const crypto = require('crypto');

const { mintRenderToken, verifyRenderToken, RENDER_TOKEN_HEADER } = require('../../engines/shared/render-token');

const dbModule = require('../db');
const { alertMissingPrice } = require('./missingPriceAlert');
const serviceCreditsModule = require('./serviceCredits');
const telegramNotify = require('./telegramNotify'); // group notifications (2026-11-28)

// Telegram delivery runs separately from the gate so notification
// failures never affect the service response.
async function telegramGateNotify(db, engineId, serviceId, userId, price, attemptKey, { manual = false } = {}) {
  try {
    const r = await db.query(
      `SELECT u.name, u.phone, s.name_bn FROM users u
        LEFT JOIN services s ON s.id = $2 WHERE u.id = $1`,
      [userId, serviceId]
    );
    const row = r.rows[0];
    if (!row) return;
    const label = row.name_bn || engineId;
    const details = {
      userName: row.name, userPhone: row.phone,
      fee: price > 0 ? price : undefined, orderId: price > 0 ? attemptKey : undefined,
    };
    if (manual) {
      await telegramNotify.notifyManualCharge({ ...details, serviceLabel: label });
    } else {
      await telegramNotify.notifyVerify({ ...details, type: label });
    }
  } catch (_) { /* preserve the service response */ }
}

// Paths (relative to the engine mount) and their gate policy.
// `verify` is the only path that charges; `render` paths require a
// previously charged attempt; `free` paths pass through untouched.
function policyFor(engineKind, relPath, method) {
  if (method === 'GET' && relPath === '/api/captcha') return 'free';
  if (engineKind === 'birth' && method === 'GET' && relPath === '/api/altcha-challenge') return 'free';
  if (engineKind === 'birth' && method === 'POST' && relPath === '/api/manual-preview') return 'manual';
  if (method === 'POST' && relPath === '/api/solve-captcha') return 'free';
  if (engineKind === 'birth' && method === 'POST' && relPath === '/api/sanad') return 'verify';
  if (method === 'POST' && relPath === '/api/verify') return 'verify';
  if (engineKind === 'birth') {
    if (method === 'POST' && (relPath === '/api/preview' || relPath === '/generate-pdf' || relPath === '/api/manual-pdf')) return 'render';
  } else if (engineKind === 'death') {
    if (method === 'POST' && (relPath === '/api/preview' || relPath === '/api/pdf')) return 'render';
  }
  return 'blocked';
}

// Engine success shape (both engines): HTTP 200 + { success: true,
// data } where data carries a BRN/DRN or a name. Anything else —
// failure JSON, 4xx/5xx, unparseable body — is NOT a success and
// is never charged.
function isVerifySuccess(status, body) {
  if (status !== 200 || !body || typeof body !== 'object') return false;
  if (body.success !== true || !body.data || typeof body.data !== 'object') return false;
  return Boolean(body.data.brn || body.data.nameEn);
}

function attemptKeyOf(body) {
  if (!body || typeof body !== 'object') return null;
  const k = String(body.idempotency_key || '').trim().slice(0, 80);
  return k || null;
}

const MANUAL_KEY_PREFIX = 'manual-';

function manualPaymentKey(body) {
  if (typeof body?.brn !== 'string') return null;
  const brn = body.brn.trim()
    .replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6))
    .replace(/[\s-]+/g, '');
  if (!/^\d{17}$/.test(brn)) return null;
  return { brn };
}

// One manual Create press = one attempt. The browser mints a fresh
// manual- key per press (double-click is guarded client-side and the
// same key dedupes here); a later press carries a new key and charges
// again, even for the same BRN. Missing/foreign keys get a fresh
// server key, returned to the client so its PDF download rides the
// same charged attempt.
function manualAttemptKey(body) {
  const k = attemptKeyOf(body);
  if (k && k.startsWith(MANUAL_KEY_PREFIX) && /^[A-Za-z0-9-]{8,80}$/.test(k)) return k;
  return MANUAL_KEY_PREFIX + crypto.randomUUID();
}

function orderKeyOf(engineId, attemptKey) {
  return engineId + ':' + attemptKey;
}

function txRefOf(engineId, attemptKey) {
  return engineId + '-' + attemptKey;
}

// Same pricing rule as land.js getServicePrice / qr-verify.js.
async function getEngineServicePrice(db, engineId, userId, sanad = false) {
  const r = await db.query(
    'SELECT id, price, sanad_price FROM services WHERE engine_id = $1 AND status = \'active\' LIMIT 1',
    [engineId]
  );
  if (!r.rows.length) {
    // The lookup reports a missing rate and alerts the admin. The gate
    // applies the engine's policy for missing rates.
    alertMissingPrice(db, engineId);
    return { allowed: true, price: 0, serviceId: null };
  }
  const serviceId = r.rows[0].id;
  const special = sanad ? r.rows[0].sanad_price : null;
  const basePrice = Number(special ?? r.rows[0].price) || 0;
  const ov = await db.query(
    'SELECT custom_price, access_enabled FROM user_services WHERE user_id = $1 AND service_id = $2 LIMIT 1',
    [userId, serviceId]
  );
  if (ov.rows.length) {
    if (ov.rows[0].access_enabled === false) return { allowed: false, price: 0, serviceId };
    const cp = special ?? ov.rows[0].custom_price;
    return { allowed: true, price: cp !== null && cp !== undefined ? Number(cp) : basePrice, serviceId };
  }
  return { allowed: true, price: basePrice, serviceId };
}

async function balanceAndCredit(db, serviceCredits, userId, serviceId) {
  const u = await db.query('SELECT balance FROM users WHERE id = $1', [userId]);
  const balance = u.rows[0] ? Number(u.rows[0].balance) : 0;
  const lockedCredit = serviceId ? await serviceCredits.availableFor(db, userId, serviceId) : 0;
  return { balance, lockedCredit };
}

async function alreadyPaid(db, userId, ref) {
  const r = await db.query(
    'SELECT 1 FROM transactions WHERE user_id = $1 AND trxid IN ($2, $3) AND status = \'approved\' LIMIT 1',
    [userId, ref, ref + ':svc']
  );
  return r.rows.length > 0;
}

function birthSnapshot(record, manual) {
  if (!record || typeof record !== 'object') return null;
  const clean = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string' && v.length <= 500) clean[k] = v;
  }
  if (!/^\d{17}$/.test(String(clean.brn || '').replace(/\D/g, ''))) return null;
  clean.brn = String(clean.brn).replace(/\D/g, '');
  return { record: clean, manual: Boolean(manual) };
}
async function recordOrder(db, userId, serviceId, price, orderKey, snapshot) {
  const data = snapshot ? { verified: !snapshot.manual, manual: snapshot.manual, birth_record: snapshot.record } : { verified: true };
  await db.query(
    `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
     VALUES ($1, $2, 'completed', $3, $4, $5)
     ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO UPDATE
       SET data = CASE WHEN orders.data ? 'birth_record' THEN orders.data ELSE EXCLUDED.data END`,
    [userId, serviceId, JSON.stringify(data), price, orderKey]
  );
}
// Edit re-create: BRN+DOB come ONLY from the stored paid order.
// Any client-sent (inspect/devtools) changed value is overwritten.
async function applyStoredBirthIdentity(db, userId, serviceId, body) {
  const id = String(body?.edit_order_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = await db.query(
    `SELECT data FROM orders WHERE id=$1 AND user_id=$2 AND service_id=$3
      AND status IN ('completed','delivered') LIMIT 1`, [id, userId, serviceId]);
  const rec = r.rows[0]?.data?.birth_record;
  if (!rec?.brn || !rec?.dob) return null;
  const targets = [body, body.record, body.data].filter(x => x && typeof x === 'object');
  for (const t of targets) {
    t.brn = rec.brn; t.birthRegistrationNumber = rec.brn; t.registrationNumber = rec.brn;
    t.dob = rec.dob; t.dateOfBirth = rec.dob; t.birthDate = rec.dob;
    delete t.dobWords;
  }
  return { id, record: rec, manual: Boolean(r.rows[0].data.manual) };
}

async function hasChargedOrder(db, userId, orderKey) {
  // Admin-order fix (2026-11-03): a gate order the admin moved to
  // 'delivered' is still a paid order — the old completed-only check
  // made preview/PDF 402 after delivery. 'refunded' stays excluded:
  // a refunded attempt must NOT reopen preview/PDF.
  const r = await db.query(
    `SELECT 1 FROM orders WHERE user_id = $1 AND idempotency_key = $2
      AND status IN ('completed', 'delivered') LIMIT 1`,
    [userId, orderKey]
  );
  return r.rows.length > 0;
}

// Charge once for one attempt, on an already-open transaction client
// (the caller wraps charge + record in one transaction — see the
// verify interceptor). Returns 'charged', 'already-paid', or throws
// INSUFFICIENT_BALANCE / other errors. The duplicate check inside
// payForService (row lock + ref dedupe) also covers a concurrent
// double-submit racing this check.
async function chargeOnce(client, serviceCredits, userId, serviceId, price, ref) {
  if (await alreadyPaid(client, userId, ref)) return 'already-paid';
  try {
    await serviceCredits.payForService(client, {
      userId, serviceId, amount: Math.abs(price), ref,
    });
  } catch (e) {
    if (/DUPLICATE_TRANSACTION/.test(e.message)) return 'already-paid';
    throw e;
  }
  return 'charged';
}

// Admin-order fix (2026-11-03): charge + order record in ONE
// transaction, and report the row's status afterwards. The old code
// charged in its own transaction and recorded the order in a second
// query — a crash between them left a paid attempt with no order
// row (preview/PDF 402, nothing actionable in any admin queue).
// The status matters for item 13 below: a 'refunded' row must not
// re-expose the record on re-verify.
async function chargeAndRecordOrder(db, serviceCredits, userId, serviceId, price, ref, orderKey, snapshot) {
  const run = async (client) => {
    const charge = await chargeOnce(client, serviceCredits, userId, serviceId, price, ref);
    await recordOrder(client, userId, serviceId, price, orderKey, snapshot);
    const r = await client.query(
      'SELECT status FROM orders WHERE user_id = $1 AND idempotency_key = $2 LIMIT 1',
      [userId, orderKey]
    );
    return { status: r.rows[0]?.status ?? null, charged: charge === 'charged' };
  };
  if (typeof db.withTransaction === 'function') return db.withTransaction(run);
  // DB doubles without withTransaction (tests): sequential, old shape.
  return run(db);
}

// Intercept a downstream response so the gate can decide AFTER seeing
// whether the engine succeeded, but BEFORE the client sees a record.
// Only used for /api/verify. The downstream here is the engine proxy,
// which calls res.writeHead + pipe (write/end); Express-style
// downstream (setHeader + end) is handled the same way.
//
// `send` offers exactly two exits, both of which restore the
// original response methods first:
//   send.forward(status, body) — the buffered engine response, as-is
//     (or a replacement body of the same status, e.g. the verify
//     JSON with a server-generated idempotency_key appended).
//   send.replace(status, obj) — discard the engine response entirely
//     and send a fresh JSON body (used for 402/500: the record must
//     never reach the client when the charge did not succeed).
function interceptVerifyResponse(res, onFinished) {
  const origWriteHead = res.writeHead;
  const origWrite = res.write;
  const origEnd = res.end;
  let headStatus = null;
  let headHeaders = null;
  let originalBody = null;
  const chunks = [];
  let done = false;

  function restore() {
    res.writeHead = origWriteHead;
    res.write = origWrite;
    res.end = origEnd;
  }

  const send = {
    forward(status, outBody) {
      restore();
      const merged = Object.assign({}, headHeaders || {}, res.getHeaders ? res.getHeaders() : {});
      if (outBody !== originalBody) { delete merged['content-length']; delete merged['Content-Length']; if (res.removeHeader) res.removeHeader('content-length'); }
      try { origWriteHead.call(res, status, merged); } catch (_) { /* already sent */ }
      try { origEnd.call(res, outBody); } catch (_) { /* already sent */ }
    },
    replace(status, obj) {
      restore();
      const payload = Buffer.from(JSON.stringify(obj));
      try {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', payload.length);
        origWriteHead.call(res, status, res.getHeaders());
      } catch (_) { /* already sent */ }
      try { origEnd.call(res, payload); } catch (_) { /* already sent */ }
    },
  };

  res.writeHead = function (statusCode, statusMessage, headers) {
    headStatus = statusCode;
    if (typeof statusMessage === 'object' && statusMessage !== null) headers = statusMessage;
    headHeaders = headers || null;
    // Headers are NOT flushed yet — the gate may still replace the
    // whole response (e.g. 402 instead of a record).
    return res;
  };
  res.write = function (chunk) {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  res.end = function (chunk) {
    if (done) return res;
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    done = true;
    const body = Buffer.concat(chunks);
    originalBody = body;
    const status = headStatus !== null ? headStatus : res.statusCode;
    // Run the decision asynchronously; the response stays open until
    // send.forward/send.replace is called, so the record is never
    // sent early.
    Promise.resolve()
      .then(() => onFinished(status, body, send))
      .catch(() => {
        try { send.replace(500, { success: false, error: 'GATE_FAILED', message: 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।' }); } catch (_) {}
      });
    return res;
  };
}

function gateError(res, status, error, message) {
  return res.status(status).json({ success: false, error, message });
}

function birthPriceUnavailable(res) {
  return gateError(res, 503, 'SERVICE_PRICE_UNAVAILABLE', 'জন্ম নিবন্ধন সনদের সেবা চার্জ নির্ধারণ করা নেই। পরে আবার চেষ্টা করুন।');
}

// engineId: 'birth-final' | 'death-final' (services table).
// engineKind: 'birth' | 'death' (path shapes differ per engine).
// mount: '/api/bdris-engine' | '/api/death-engine'.
// deps: { db, serviceCredits } — injectable for tests.
function chargeGate(engineId, engineKind, mount, deps) {
  const db = (deps && deps.db) || dbModule;
  const serviceCredits = (deps && deps.serviceCredits) || serviceCreditsModule;

  return async function engineChargeGate(req, res, next) {
    try {
      const user = req.user;
      if (!user || !user.id) return gateError(res, 401, 'NO_TOKEN', 'লগইন প্রয়োজন।');
      const userId = user.id;
      const rawPath = String(req.originalUrl || req.url || '').split('?')[0];
      const rel = rawPath.startsWith(mount) ? rawPath.slice(mount.length) || '/' : rawPath;
      const policy = policyFor(engineKind, rel, req.method);

      if (policy === 'free') return next();
      if (policy === 'blocked') {
        return gateError(res, 404, 'NOT_FOUND', 'এই পথটি দোকানের সেবার অংশ নয়।');
      }

      const { allowed, price, serviceId } = await getEngineServicePrice(db, engineId, userId,
        engineId === 'birth-final' && rel === '/api/sanad');
      if (!allowed) {
        return gateError(res, 403, 'SERVICE_ACCESS_DISABLED', 'এই সেবায় আপনার প্রবেশাধিকার স্থগিত রয়েছে।');
      }
      const hasFee = Boolean(serviceId && Number.isFinite(price) && price > 0);
      const isBirth = engineKind === 'birth';
      const isManualPdf = isBirth && rel === '/api/manual-pdf';
      let manualPayment = null;
      if (policy === 'manual' || isManualPdf) {
        manualPayment = manualPaymentKey(req.body);
        if (!manualPayment) {
          return gateError(res, 400, 'INVALID_BRN', 'জন্ম নিবন্ধন নম্বর ঠিক ১৭ সংখ্যার হতে হবে।');
        }
        req.body.brn = manualPayment.brn;
      }

      if (policy === 'render') {
        if (isBirth && req.body?.edit_order_id) {
          const stored = await applyStoredBirthIdentity(db, userId, serviceId, req.body);
          if (!stored) return gateError(res, 404, 'NOT_FOUND', 'এই কাজটি পাওয়া যায়নি।');
          const token = mintRenderToken(engineKind, userId, 'edit-' + stored.id);
          if (!token) return gateError(res, 500, 'GATE_FAILED', 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।');
          req.headers[RENDER_TOKEN_HEADER] = token;
          return next();
        }
        // A paid attempt may render again without a second charge, even
        // if pricing changes after verification.
        const key = attemptKeyOf(req.body);
        if (isManualPdf && !key?.startsWith(MANUAL_KEY_PREFIX)) {
          return gateError(res, 402, 'CHARGE_REQUIRED', 'সনদ তৈরি করতে প্রথমে Manual Create সম্পন্ন করুন।');
        }
        if (isBirth && !isManualPdf && key?.startsWith(MANUAL_KEY_PREFIX)) {
          return gateError(res, 402, 'CHARGE_REQUIRED', 'সনদ তৈরি করতে প্রথমে BDRIS যাচাই সম্পন্ন করুন।');
        }
        const freeDeathRender = !isBirth && (price <= 0 || !serviceId);
        if (!freeDeathRender && !(key && await hasChargedOrder(db, userId, orderKeyOf(engineId, key)))) {
          if (isBirth && !hasFee) return birthPriceUnavailable(res);
          return gateError(res, 402, 'CHARGE_REQUIRED', 'এই সনদের জন্য প্রথমে যাচাই ও পেমেন্ট সম্পন্ন করুন, তারপর প্রিভিউ/PDF খুলবে।');
        }
        // The engine verifies this token before rendering.
        const token = mintRenderToken(engineKind, userId, key || 'no-key');
        if (!token) {
          // No shared secret: the engine would reject the render
          // anyway — fail here with a clear gate error instead of a
          // confusing engine 402. (Unreachable in production:
          // backend/auth.js refuses to start without JWT_SECRET.)
          return gateError(res, 500, 'GATE_FAILED', 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।');
        }
        req.headers[RENDER_TOKEN_HEADER] = token;
        return next();
      }


      if (policy === 'manual') {
        // Manual mode charges on every Create press, when the engine
        // produces the layout, before the downloadable PDF. The same
        // attempt key (double-click / concurrent retry of one press)
        // dedupes to one charge; a new press mints a new key.
        if (!hasFee) return birthPriceUnavailable(res);
        const attemptKey = manualAttemptKey(req.body);
        const orderKey = orderKeyOf(engineId, attemptKey);
        const ref = txRefOf(engineId, attemptKey);
        if (await hasChargedOrder(db, userId, orderKey)) {
          await recordOrder(db, userId, serviceId, price, orderKey, birthSnapshot(req.body, true)).catch(()=>{});
          const token = mintRenderToken(engineKind, userId, attemptKey);
          if (!token) return gateError(res, 500, 'GATE_FAILED', 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।');
          req.headers[RENDER_TOKEN_HEADER] = token;
          return next();
        }
        const { balance, lockedCredit } = await balanceAndCredit(db, serviceCredits, userId, serviceId);
        if (balance + lockedCredit < price) {
          return gateError(res, 402, 'INSUFFICIENT_BALANCE', `পর্যাপ্ত ব্যালেন্স নেই। তৈরি করতে ৳${price} প্রয়োজন, বর্তমান ব্যালেন্স ৳${balance}।`);
        }
        const token = mintRenderToken(engineKind, userId, attemptKey);
        if (!token) return gateError(res, 500, 'GATE_FAILED', 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।');
        req.headers[RENDER_TOKEN_HEADER] = token;
        interceptVerifyResponse(res, async (status, body, send) => {
          let parsed = null;
          try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { parsed = null; }
          if (!(status === 200 && parsed && parsed.success === true && typeof parsed.html === 'string')) {
            return send.forward(status, body); // failed output: never charged
          }
          let payment;
          try {
            payment = await chargeAndRecordOrder(db, serviceCredits, userId, serviceId, price, ref, orderKey, birthSnapshot(req.body, true));
          } catch (e) {
            if (/INSUFFICIENT_BALANCE/.test(e.message)) {
              return send.replace(402, { success: false, error: 'INSUFFICIENT_BALANCE', message: `পর্যাপ্ত ব্যালেন্স নেই। তৈরি করতে ৳${price} প্রয়োজন।` });
            }
            throw e;
          }
          if (payment.status === 'refunded') {
            return send.replace(402, { success: false, error: 'CHARGE_REQUIRED', message: 'এই জন্ম নিবন্ধন নম্বরের পেমেন্ট ফেরত দেওয়া হয়েছে। সহায়তার জন্য সাপোর্টে যোগাযোগ করুন।' });
          }
          if (payment.charged && payment.status === 'completed') {
            telegramGateNotify(db, engineId, serviceId, userId, price, attemptKey.slice(MANUAL_KEY_PREFIX.length), { manual: true }).catch(() => {});
          }
          parsed.idempotency_key = attemptKey;
          return send.forward(status, Buffer.from(JSON.stringify(parsed)));
        });
        return next();
      }

      // policy === 'verify'
      if (isBirth && !hasFee) return birthPriceUnavailable(res);
      if (price > 0 && serviceId) {
        const { balance, lockedCredit } = await balanceAndCredit(db, serviceCredits, userId, serviceId);
        if (balance + lockedCredit < price) {
          return gateError(res, 402, 'INSUFFICIENT_BALANCE', `পর্যাপ্ত ব্যালেন্স নেই। যাচাই করতে ৳${price} প্রয়োজন, বর্তমান ব্যালেন্স ৳${balance}।`);
        }
      }

      let attemptKey = attemptKeyOf(req.body);
      if (isBirth && rel === '/api/sanad') {
        attemptKey = require('./bdrisSanad').attempt(userId,req.body);
        if (!attemptKey) return gateError(res,400,'INVALID_ATTEMPT','নিবন্ধন নম্বর ও জন্মতারিখ যাচাই করুন।');
      } else if (isBirth && attemptKey?.startsWith('sanad-')) {
        return gateError(res,400,'INVALID_ATTEMPT','নতুন করে যাচাই করুন।');
      }
      if (isBirth && attemptKey?.startsWith(MANUAL_KEY_PREFIX)) {
        return gateError(res, 400, 'INVALID_ATTEMPT', 'নতুন করে BDRIS যাচাই শুরু করুন।');
      }
      let generatedKey = false;
      if (!attemptKey) {
        attemptKey = 'auto-' + crypto.randomUUID();
        generatedKey = true;
      }
      const orderKey = orderKeyOf(engineId, attemptKey);
      const ref = txRefOf(engineId, attemptKey);

      interceptVerifyResponse(res, async (status, body, send) => {
        let parsed = null;
        try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { parsed = null; }
        if (!isVerifySuccess(status, parsed)) {
          if (isBirth && parsed?.success === true) {
            return send.replace(502, {
              success: false, error: 'NO_VERIFIED_RECORD',
              message: 'যাচাই করা নিবন্ধন তথ্য পাওয়া যায়নি। নতুন ক্যাপচা নিয়ে আবার চেষ্টা করুন।',
            });
          }
          // Failure, session error, engine error: forward untouched,
          // never charged.
          return send.forward(status, body);
        }
        if (price <= 0 || !serviceId) {
          // Free verify (death, price 0): no order row, but the
          // verification still posts to the Telegram group.
          telegramGateNotify(db, engineId, serviceId, userId, price, attemptKey).catch(() => {});
          return send.forward(status, body);
        }
        let payment;
        try {
          payment = await chargeAndRecordOrder(
            db, serviceCredits, userId, serviceId, price, ref, orderKey,
            isBirth ? birthSnapshot(parsed.data, false) : null);
        } catch (e) {
          if (/INSUFFICIENT_BALANCE/.test(e.message)) {
            // Record withheld: the client gets 402, not the record.
            return send.replace(402, {
              success: false, error: 'INSUFFICIENT_BALANCE',
              message: `পর্যাপ্ত ব্যালেন্স নেই। যাচাই করতে ৳${price} প্রয়োজন।`,
            });
          }
          throw e;
        }
        // Admin-order fix (2026-11-03): an admin refund is NOT undone
        // by re-verify. chargeOnce returns 'already-paid' (no new
        // charge) and recordOrder is a DO NOTHING on the surviving
        // refunded row — but the old code then forwarded the record
        // anyway. Now a refunded row blocks the record with 402, and
        // no new charge is taken. (A deleted row is different: the
        // record inserts fresh as 'completed' and forwards — that
        // delete-reversal is a separate, still-open conflict.)
        if (payment.status === 'refunded') {
          return send.replace(402, {
            success: false, error: 'CHARGE_REQUIRED',
            message: 'এই অর্ডারটি রিফান্ড করা হয়েছে। প্রিভিউ/PDF খুলতে নতুন করে যাচাই করুন (নতুন চার্জ প্রযোজ্য হবে)।',
          });
        }
        // Telegram: paid verify posts to the group (fire-and-forget).
        telegramGateNotify(db, engineId, serviceId, userId, price, attemptKey).catch(() => {});
        if (generatedKey && parsed) {
          parsed.idempotency_key = attemptKey;
          return send.forward(status, Buffer.from(JSON.stringify(parsed)));
        }
        return send.forward(status, body);
      });

      return next();
    } catch (e) {
      // Fail closed: an unexpected gate error must not leak a record
      // or let an unpaid render through. If headers already went out
      // (downstream finished), there is nothing safe left to send.
      if (!res.headersSent) {
        return gateError(res, 500, 'GATE_FAILED', 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।');
      }
      return undefined;
    }
  };
}

module.exports = {
  chargeGate,
  getEngineServicePrice,
  isVerifySuccess,
  attemptKeyOf,
  orderKeyOf,
  txRefOf,
  policyFor,
  birthSnapshot,
  applyStoredBirthIdentity,
  mintRenderToken,
  verifyRenderToken,
  RENDER_TOKEN_HEADER,
};
