// ============================================================
// All In One (Abc Authentic) - QR + Photo verification routes
// Mounted at /api/qr-verify (JWT auth + rate limit at mount).
//
// GET  /api/qr-verify/price  → { ok, allowed, price, balance }
// POST /api/qr-verify/verify (multipart: photo, qr_image,
//        subject_ref, idempotency_key)
//        → gateway verification; the wallet amount is HELD before
//          the gateway call (audit #9) and kept only when the
//          gateway verifies — a failed verification releases the
//          hold, so it still costs ৳0 net. The gateway itself also
//          charges only on success. A completed order + a
//          receipt PDF (delivery document) are recorded, so
//          the work shows up in the customer's History.
//
// The gateway returns no identity. subject_ref is OPTIONAL
// (owner's decision, 2026-10-21 — the form is just QR + photo);
// when a client sends one it is recorded on the order + receipt,
// otherwise the result is bound to nothing but the receipt.
// ============================================================
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { requireAuth } = require('../auth');
const { safeLog, uploadMiddleware, safeJsonArray } = require('../security');
const db = require('../db');
const serviceCredits = require('../lib/serviceCredits');
const { serviceAcceptsNewWork } = require('../lib/serviceAvailability');
const wa = require('../utils/whatsapp');
const push = require('../utils/push');
const { buildReceiptPdf } = require('../lib/receiptPdf');
const health = require('../lib/qrHealth');
const adapter = require('../../engines/qr-photo-verify/adapter');
const telegramNotify = require('../lib/telegramNotify'); // group notifications (2026-11-28)

// Telegram group notification for a successful QR verification
// (2026-11-28). Fire-and-forget: runs after the order commits and
// can never fail the verification (all errors swallowed inside).
// This is a notification call only — the QR hold/release and
// gateway logic below is untouched.
async function telegramSuccessNotify(userId, serviceLabel, fee, orderId) {
  try {
    const u = await db.query('SELECT name, phone FROM users WHERE id = $1', [userId]);
    const user = u.rows[0];
    if (!user) return;
    await telegramNotify.notifySuccess({
      userName: user.name, userPhone: user.phone,
      serviceLabel, fee: Number(fee) || 0, orderId: String(orderId),
    });
  } catch (_) { /* Telegram never fails a verification */ }
}

const router = express.Router();
const ENGINE_ID = 'qr-photo-verify';
const UPLOAD_DIR = '/opt/all-in-one-abc-authentic/uploads/orders';

const upload = uploadMiddleware(() => ({ allowed: ['jpg', 'jpeg', 'png'], max_mb: 10 }));
const verifyUpload = upload.fields([
  { name: 'photo', maxCount: 1 },
  { name: 'qr_image', maxCount: 1 },
]);

function multerError(err, req, res, next) {
  if (err) {
    const code = err.code === 'LIMIT_FILE_SIZE' ? 'IMAGE_TOO_LARGE'
      : err.message === 'FILE_TYPE_NOT_ALLOWED' ? 'NOT_AN_IMAGE'
      : 'UPLOAD_FAILED';
    // A bare code used to reach the customer as-is (the raw-code
    // leak found in the 2026-11-03 audit) — always pair it with a
    // Bengali message. The frontend mapper is the second layer.
    const message = code === 'IMAGE_TOO_LARGE' ? 'ছবির সাইজ অনেক বড় — ১০MB-এর মধ্যে ছবি দিন।'
      : code === 'NOT_AN_IMAGE' ? 'শুধু JPG/PNG ছবি দিন।'
      : 'ছবি আপলোড হয়নি — আবার চেষ্টা করুন।';
    return res.status(400).json({ error: code, message });
  }
  next();
}

async function getQrServices(userId) {
  const {rows} = await db.query(
    `SELECT s.id, s.engine_id, s.price, s.schedule, us.custom_price, us.access_enabled
       FROM services s LEFT JOIN user_services us ON us.service_id=s.id AND us.user_id=$1
      WHERE s.engine_id IN ($2,$3) AND s.status='active' ORDER BY s.created_at,s.id`,
    [userId, ENGINE_ID, ENGINE_ID + '-2']);
  function resolve(engine) {
    const row = rows.find(s => s.engine_id === engine);
    const price = Number(row?.custom_price ?? row?.price);
    const allowed = !!row && row.access_enabled !== false && serviceAcceptsNewWork(row)
      && Number.isFinite(price) && price >= 0;
    return {allowed, price: allowed ? price : 0, serviceId: row?.id ?? null};
  }
  return {one:resolve(ENGINE_ID), two:resolve(ENGINE_ID + '-2')};
}

// Read the gateway key from settings, with
// env QR_GATEWAY_API_KEY as fallback. Short cache — the key is
// read on almost every verify call otherwise.
let _keyCache = { at: 0, key: '' };
async function getGatewayKey() {
  if (Date.now() - _keyCache.at < 60 * 1000) return _keyCache.key;
  let key = '';
  try {
    const r = await db.query("SELECT value FROM settings WHERE key = 'qr_verify' LIMIT 1");
    const v = r.rows[0] && r.rows[0].value;
    const val = typeof v === 'string' ? JSON.parse(v) : v;
    if (val && typeof val.api_key === 'string') key = val.api_key.trim();
  } catch (e) { /* fall through to env */ }
  if (!key && process.env.QR_GATEWAY_API_KEY) key = String(process.env.QR_GATEWAY_API_KEY).trim();
  // Only cache a found key — caching "not configured" would keep
  // the service dark for a minute after the admin sets the key.
  if (key) _keyCache = { at: Date.now(), key };
  return key;
}
// Test hook: lets route tests keep the key cache hermetic between
// cases (never called in production).
router.__resetKeyCache = () => { _keyCache = { at: 0, key: '' }; };

async function backupKey() {
  const key = process.env.BDX_QR_API_KEY?.trim() || process.env.BDX_NID_API_KEY?.trim();
  return key || '';
}
function filePair(photo, qr, userId, key) {
  return crypto.createHmac('sha256', key).update('qr-backup-v1:' + userId + ':' + photo.buffer.length + ':')
    .update(photo.buffer).update(qr.buffer).digest('hex');
}

router.get('/price', requireAuth, async (req, res) => {
  try {
    const {one,two} = await getQrServices(req.user.id);
    const allowed = one.allowed || two.allowed;
    const {price,serviceId} = one;
    const bdxPrice = two.price;
    const u = await db.query('SELECT balance FROM users WHERE id = $1', [req.user.id]);
    const balance = u.rows[0] ? Number(u.rows[0].balance) : 0;
    const [primary, bdx] = await Promise.all([getGatewayKey(), backupKey()]);
    await Promise.all([
      one.allowed && primary && health.refresh(),
      two.allowed && bdx && health.refreshBdx()
    ]);
    const state = {
      primary: one.allowed && primary ? health.status('primary') : 'disabled',
      bdx: two.allowed && bdx ? health.status('bdx') : 'disabled'
    };
    const usable = value => value === 'ready' || value === 'retry';
    res.set('Cache-Control','private, no-store').json({ok:true, allowed, price, bdxPrice, balance, serviceId,
      state, available:{primary:usable(state.primary),bdx:usable(state.bdx)} });
  } catch (e) {
    safeLog('[qr-verify] price error:', e.message);
    res.status(500).json({ error: 'PRICE_CHECK_FAILED' });
  }
});

// Bengali rendering of the gateway's failure message — the raw
// gateway text is English/system-flavoured and never shown to
// the customer as-is.
function failureReasonBn(gatewayMessage, gateway) {
  const m = String(gatewayMessage || '');
  if (gateway === 'bdx' && /verification request failed/i.test(m))
    return 'সার্ভার ২ যাচাইয়ের অনুরোধ সম্পন্ন করতে পারেনি (Verification request failed)। নির্দিষ্ট কারণ জানায়নি।';
  if (/record not found/i.test(m)) return 'QR-এর সঙ্গে মিলিয়ে কোনো রেকর্ড পাওয়া যায়নি';
  if (/verification request failed/i.test(m)) return 'এই QRটি আগেই ব্যবহৃত হয়েছে বা এর মেয়াদ শেষ — নতুন QR লাগবে';
  return 'ছবির ব্যক্তির সঙ্গে QR-এর তথ্য মেলেনি';
}

// appears in the customer's History like every other delivery.
async function storeReceipt(orderId, fn, pdfArgs) {
  const pdf = await buildReceiptPdf(pdfArgs);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, fn), pdf);
  const ord = await db.query('SELECT documents FROM orders WHERE id = $1', [orderId]);
  const docs = safeJsonArray(ord.rows[0] && ord.rows[0].documents);
  if (!docs.some((d) => d && d.filename === fn)) {
    docs.push({
      type: 'delivery', filename: fn,
      originalname: pdfArgs.outcome === 'failed'
        ? 'qr-verification-failed-receipt.pdf' : 'qr-verification-receipt.pdf',
      uploaded_at: new Date().toISOString(), uploaded_by: 'admin',
    });
    await db.query('UPDATE orders SET documents = $1 WHERE id = $2', [JSON.stringify(docs), orderId]);
  }
  return '/api/orders/' + orderId + '/documents/' + fn;
}

// Has this attempt's charge already been taken (the hold, or a
// completed charge) under the idempotency ref? Same ledger check
// the post-gateway charge used to run inline — factored out so
// the hold, the release and the final charge all read one rule.
//
// Bug-hunt F1 — a released hold leaves its debit rows 'approved'
// in the ledger (releaseHold only adds refund rows), so a debit
// row is a STANDING charge only while no approved
// 'release-<ref>' refund row exists for the same attempt. Without
// this, a retry after a release reads the stale debit as "already
// paid" and gets a verified result for ৳0.
async function hasApprovedCharge(dbConn, userId, ref) {
  const r = await dbConn.query(
    `SELECT 1 FROM transactions WHERE user_id = $1 AND trxid IN ($2, $3) AND status = 'approved' LIMIT 1`,
    [userId, ref, ref + ':svc']
  );
  if (!r.rows.length) return false;
  const rel = await dbConn.query(
    `SELECT 1 FROM transactions WHERE user_id = $1 AND trxid = $2 AND status = 'approved' LIMIT 1`,
    [userId, 'release-' + ref]
  );
  return rel.rows.length === 0;
}

// Release a hold, best-effort: the money must come back even if
// the release itself hits a transient error, so failures are
// logged loudly for admin reconciliation (the hold ref is in the
// log) instead of failing the customer's response.
async function releaseHoldBestEffort(userId, serviceId, ref) {
  try {
    await db.withTransaction((client) => serviceCredits.releaseHold(client, {
      userId, serviceId, ref,
    }));
    return true;
  } catch (e) {
    safeLog('[qr-verify] HOLD RELEASE FAILED (user', userId, 'ref', ref, '):', e.message, '— reconcile from the ledger');
    return false;
  }
}

// Insert a 'failed' order row for this idempotency key (best
// effort, never throws): a same-key retry must REPLAY a stored
// outcome instead of re-entering the gateway with a released hold
// behind it (bug-hunt F1). Returns the order id or null.
async function recordFailedOrder(userId, serviceId, idem, data) {
  if (!serviceId) return null;
  const ins = await db.query(
    `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
     VALUES ($1, $2, 'failed', $3, 0, $4)
     ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [userId, serviceId, JSON.stringify(data), idem]
  ).catch((e) => { safeLog('[qr-verify] failed-order insert error:', e.message); return null; });
  if (ins && ins.rows.length) return ins.rows[0].id;
  const again = await db.query(
    'SELECT id FROM orders WHERE user_id = $1 AND idempotency_key = $2',
    [userId, idem]
  ).catch(() => null);
  return again && again.rows.length ? again.rows[0].id : null;
}

router.post('/verify', requireAuth, verifyUpload, multerError, async (req, res) => {
  try {
    const photoFile = req.files && req.files.photo && req.files.photo[0];
    const qrFile = req.files && req.files.qr_image && req.files.qr_image[0];
    if (!photoFile || !qrFile) {
      return res.status(400).json({ error: 'MISSING_FILES', message: 'ছবি ও QR — দুটোই দিতে হবে।' });
    }
    // subject_ref is OPTIONAL (owner's decision, 2026-10-21: "শুধু
    // QR আর photo দিলেই হবে"). When a client still sends one it is
    // recorded on the order + receipt; when absent, the receipt
    // shows '—' and the verification proceeds on QR + photo alone.
    const subjectRef = String((req.body && req.body.subject_ref) || '').trim().slice(0, 64);
    let idem = String((req.body && req.body.idempotency_key) || '').trim().slice(0, 80);
    if (!idem) idem = 'qr-' + crypto.randomUUID();

    if (req.body?.gateway != null && !['primary','bdx'].includes(req.body.gateway))
      return res.status(400).json({error:'INVALID_GATEWAY'});
    const backup = req.body?.gateway === 'bdx';
    const source = req.body?.backup_for;
    if (backup && source != null) {
      if (typeof source !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(source))
        return res.status(400).json({error:'INVALID_BACKUP'});
      idem = 'bdx-' + source;
    } else if (idem.startsWith('bdx-')) return res.status(400).json({error:'INVALID_KEY'});

    // Retry of an already-recorded verification → return the
    // stored outcome; never call (or pay) the gateway twice.
    // A FAILED attempt is recorded too (premium flow, 2026-10-22)
    // — its replay returns the stored failure + receipt.
    const prev = await db.query(
      'SELECT id, price, status, data, documents FROM orders WHERE user_id = $1 AND idempotency_key = $2',
      [req.user.id, idem]
    );
    if (prev.rows.length) {
      const docs = safeJsonArray(prev.rows[0].documents);
      const receipt = docs.find((d) => d && d.type === 'delivery');
      const receiptUrl = receipt ? '/api/orders/' + prev.rows[0].id + '/documents/' + receipt.filename : null;
      if (prev.rows[0].status === 'failed') {
        // Replay used to lose the reason (generic message only) —
        // rebuild it from the stored gateway text, or from the
        // charge-failed marker when that is what happened.
        let prevData = {};
        try {
          const raw = prev.rows[0].data;
          prevData = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        } catch (e) { prevData = {}; }
        let chargeUncertain = false;
        let replayMsg = 'যাচাই সফল হয়নি — কোনো টাকা কাটা হয়নি।';
        if (prevData.charge_failed_after_gateway) {
          replayMsg = 'গেটওয়েতে যাচাই সফল হয়েছিল, কিন্তু ওয়ালেট চার্জ কাটা যায়নি — এই QR এখন ব্যবহৃত, নতুন QR দিয়ে চেষ্টা করুন বা সাপোর্টে জানান।';
        } else if (prevData.gateway_error) {
          // Bug-hunt F1 — a gateway outage is a stored outcome too:
          // the retry replays this instead of re-entering the
          // gateway. The message says the gateway failed (not that
          // the photo mismatched) and points at a fresh attempt.
          chargeUncertain = prevData.charge_uncertain === true;
          replayMsg = chargeUncertain ? 'যাচাই সার্ভারে সমস্যা হয়েছিল। চার্জের অবস্থা নিশ্চিত করা যায়নি।'
            : 'যাচাই সার্ভারে সমস্যা হয়েছিল — কোনো টাকা কাটা হয়নি। নতুন করে চেষ্টা করুন।';
        } else if (prevData.reason) {
          replayMsg = 'যাচাই সফল হয়নি: ' + failureReasonBn(prevData.reason, prevData.gateway) + ' — কোনো টাকা কাটা হয়নি।';
        }
        return res.status(422).json({
          error: 'NOT_VERIFIED', verified: false, duplicate: true,
          message: replayMsg,
          charged: chargeUncertain ? null : 0,
          orderId: prev.rows[0].id,
          receipt: receiptUrl,
        });
      }
      return res.json({
        ok: true, verified: true, duplicate: true,
        charged: Number(prev.rows[0].price) || 0,
        orderId: prev.rows[0].id,
        receipt: receiptUrl,
      });
    }

    const {one,two} = await getQrServices(req.user.id);
    const {allowed, price, serviceId} = backup ? two : one;
    const bdxPrice = two.price;
    if (!allowed) {
      return res.status(403).json({
        error: 'SERVICE_ACCESS_DISABLED',
        message: 'এই সেবায় আপনার প্রবেশাধিকার স্থগিত রয়েছে।',
      });
    }
    const provider = backup ? 'bdx' : 'primary';
    if (backup) await health.refreshBdx();
    else await health.refresh();
    if (health.status(provider)==='down') return res.status(424).json({
      error:'QR_OFFLINE', charged:0, message:'সার্ভারটি সাময়িক বন্ধ। কোনো চার্জ কাটেনি।'
    });
    if ((backup && source == null && req.body.expected_price == null) ||
        (req.body?.expected_price != null && String(price) !== req.body.expected_price))
      return res.status(409).json({error:'PRICE_CHANGED',message:'রেট বদলেছে। নতুন রেট দেখে আবার চেষ্টা করুন।'});
    if (price > 0) {
      const u = await db.query('SELECT balance FROM users WHERE id = $1', [req.user.id]);
      const balance = u.rows[0] ? Number(u.rows[0].balance) : 0;
      const lockedCredit = await serviceCredits.availableFor(db, req.user.id, serviceId);
      if (balance + lockedCredit < price) {
        return res.status(402).json({
          error: 'INSUFFICIENT_BALANCE',
          message: `পর্যাপ্ত ব্যালেন্স নেই। যাচাই করতে ৳${price} প্রয়োজন, বর্তমান ব্যালেন্স ৳${balance}।`,
          required: price, balance,
        });
      }
    }

    const apiKey = backup ? await backupKey() : await getGatewayKey();
    if (!apiKey) {
      return res.status(503).json({
        error: 'GATEWAY_NOT_CONFIGURED',
        message: 'সেবাটি এখনো প্রস্তুত নয় — অ্যাডমিনকে জানান।',
      });
    }

    if (backup && source != null) {
      // A failed primary order grants exactly one user-initiated retry.
      // Claim before placing a wallet hold, including across processes.
      const claim = await db.query(
        `UPDATE orders SET data = data - 'bdx_pair' || '{"bdx_claimed":true}'::jsonb
          WHERE id=$1 AND user_id=$2 AND service_id=$3 AND status='failed' AND price=0
            AND created_at > now() - interval '10 minutes'
            AND data->>'gateway_error'='true' AND data->>'charge_uncertain'='false'
            AND data->>'bdx_pair'=$4 AND data->>'bdx_price'=$5
          RETURNING id`, [source,req.user.id,one.serviceId,filePair(photoFile,qrFile,req.user.id,apiKey),String(price)]);
      if (!claim.rows.length) return res.status(409).json({error:'BACKUP_NOT_AVAILABLE',charged:null,
        message:'বিকল্প চেষ্টা ব্যবহার হয়েছে বা মেয়াদ শেষ। আবার পাঠানোর আগে ইতিহাস দেখুন।'});
    }

    // AUDIT #9 (2026-11-05): HOLD the wallet amount BEFORE the
    // gateway call. The gateway charges its own ৳30 fee on success
    // and the QR is single-use, so a balance drop between the
    // pre-check above and the post-gateway charge used to leave the
    // customer with a spent gateway fee + a consumed QR and no
    // result (CHARGE_FAILED_AFTER_GATEWAY). Taking the charge first
    // — under the same idempotency ref — closes that window: the
    // post-gateway charge below is then a no-op (already paid), and
    // a gateway failure releases the hold, so a failed verification
    // still costs ৳0 net. A retry with the same key finds the hold
    // and never double-charges.
    const ref = 'qr-verify-' + idem;
    let held = false;
    if (price > 0) {
      held = await hasApprovedCharge(db, req.user.id, ref);
      if (!held) {
        try {
          await db.withTransaction((client) => serviceCredits.payForService(client, {
            userId: req.user.id, serviceId, amount: Math.abs(price), ref,
          }));
          held = true;
        } catch (e) {
          if (/DUPLICATE_TRANSACTION/.test(e.message)) {
            // Bug-hunt F1 — a duplicate is a live hold ONLY while
            // it is still standing. A hold released by an earlier
            // attempt of this key is STALE (the money is back, and
            // the ledger's trxid uniqueness means this ref can
            // never hold again): fail fast before any gateway cost
            // instead of pretending the money is held.
            if (await hasApprovedCharge(db, req.user.id, ref)) {
              // A concurrent request for the same attempt already held it.
              held = true;
            } else {
              return res.status(409).json({
                error: 'STALE_ATTEMPT',
                message: 'এই চেষ্টাটি আগেই শেষ হয়েছে (রেকর্ড তৈরি হয়নি) — কোনো টাকা কাটা হয়নি। নতুন QR দিয়ে নতুন করে চেষ্টা করুন।',
              });
            }
          } else if (/INSUFFICIENT_BALANCE/.test(e.message)) {
            // Balance moved between the pre-check and the hold — the
            // gateway was never called, so no fee and no QR were
            // spent: fail here, before any gateway cost.
            return res.status(402).json({
              error: 'INSUFFICIENT_BALANCE',
              message: `পর্যাপ্ত ব্যালেন্স নেই। যাচাই করতে ৳${price} প্রয়োজন।`,
              required: price,
            });
          } else throw e;
        }
      }
    }

    // Return a dependency failure without an edge-generated 502 page
    // replacing the wallet outcome JSON.
    let result;
    try {
      result = await adapter.verify({
        apiKey,
        ...(backup ? {bdx:true} : {}),
        photo: { buffer: photoFile.buffer, name: photoFile.originalname, mime: photoFile.mimetype },
        qr: { buffer: qrFile.buffer, name: qrFile.originalname, mime: qrFile.mimetype },
      });
    } catch (e) {
      health.observe(provider,{ok:false,error:'GATEWAY_UNREACHABLE'});
      // Transport throw (not a gateway verdict): release the hold
      // first, then report a gateway error — the customer paid ৳0.
      // Bug-hunt F1 — record the failed outcome too, so a
      // same-key retry replays it instead of re-entering the
      // gateway with a released hold behind it.
      const released = !held || await releaseHoldBestEffort(req.user.id, serviceId, ref);
      const orderId = await recordFailedOrder(req.user.id, serviceId, idem, {
        subject_ref: subjectRef || null, verified: false, gateway_error: true,
        charge_uncertain: !released,
        reason: String(e.message || '').slice(0, 200), gateway_charged: 0,
      });
      safeLog('[qr-verify] gateway error for user', req.user.id, ':', e.message);
      return res.status(424).json({
        error: 'GATEWAY_ERROR',
        charged: released ? 0 : null,
        message: released ? 'যাচাই সার্ভার সাময়িকভাবে সাড়া দিচ্ছে না। কিছুক্ষণ পর আবার চেষ্টা করুন।'
          : 'যাচাই সার্ভারে সমস্যা হয়েছে। টাকা ফেরতের অবস্থা নিশ্চিত করা যায়নি।',
        orderId,
      });
    }
    health.observe(provider,result);
    if (!result.ok) {
      const released = !held || await releaseHoldBestEffort(req.user.id, serviceId, ref);
      const outage = [500,502,503,504].includes(result.upstreamStatus) ||
        /service temporarily unavailable/i.test(result.error);
      const retryKey = !backup && two.allowed && released && !result.chargeUncertain && outage &&
        !/^GATEWAY_/.test(result.error) ? await backupKey().catch(()=>'') : '';
      const orderId = await recordFailedOrder(req.user.id, serviceId, idem, {
        subject_ref: subjectRef || null, verified: false, gateway_error: true,
        charge_uncertain: !released,
        ...(retryKey ? {bdx_pair:filePair(photoFile,qrFile,req.user.id,retryKey),bdx_price:bdxPrice} : {}),
        ...(backup ? {gateway:'bdx', backup_for:source} : {}),
        reason: String(result.error || '').slice(0, 200), gateway_charged: 0,
      });
      safeLog('[qr-verify] gateway error for user', req.user.id, ':', result.error,
        'upstream_http=' + (result.upstreamStatus || 'unknown'));
      return res.status(424).json({
        ...(retryKey && orderId ? {backupFor:orderId, backupPrice:bdxPrice} : {}),
        error: 'GATEWAY_ERROR',
        charged: released ? 0 : null,
        message: released ? 'যাচাই সার্ভার সাময়িকভাবে সাড়া দিচ্ছে না। কিছুক্ষণ পর আবার চেষ্টা করুন।'
          : 'যাচাই সার্ভারে সমস্যা হয়েছে। টাকা ফেরতের অবস্থা নিশ্চিত করা যায়নি।',
        orderId,
      });
    }
    if (!result.verified) {
      // Gateway itself charged 0 for this — the customer pays 0
      // too. Release the hold first, so the failed outcome is
      // ৳0 net (audit #9).
      const released = !held || await releaseHoldBestEffort(req.user.id, serviceId, ref);
      if (!released) {
        const orderId = await recordFailedOrder(req.user.id, serviceId, idem, {
          verified:false, gateway_error:true, charge_uncertain:true, gateway_charged:0,
          ...(backup ? {gateway:'bdx', backup_for:source} : {}),
        });
        return res.status(422).json({error:'NOT_VERIFIED', verified:false, charged:null, orderId,
          message:'যাচাই সফল হয়নি। টাকা ফেরতের অবস্থা নিশ্চিত করা যায়নি।'});
      }
      // Premium flow (owner-approved sample, 2026-10-22):
      // the failure is still a recorded outcome — a 'failed'
      // order carrying a failure receipt stored as an ADMIN-side
      // record, a WhatsApp notice to the customer and a push to
      // the admins. Notifications fire only on the FIRST insert.
      // C2 (2026-11-03): the receipt is NOT in the customer's
      // History — no customer path serves a failed order's file
      // (download gate: NOT_DELIVERED_YET) — so the push must
      // never promise "ইতিহাসে পাবেন". This fix promises less,
      // it does not widen any gate.
      const reasonBn = failureReasonBn(result.message, backup ? 'bdx' : 'primary');
      const idemSlug = idem.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 48);
      let orderId = null;
      let receiptUrl = null;
      if (serviceId) {
        const ins = await db.query(
          `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
           VALUES ($1, $2, 'failed', $3, 0, $4)
           ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
           RETURNING id`,
          [req.user.id, serviceId,
           JSON.stringify({ subject_ref: subjectRef || null, verified: false, ...(backup ? {gateway:'bdx',backup_for:source} : {}), reason: String(result.message || '').slice(0, 200), gateway_charged: 0 }),
           idem]
        ).catch((e) => { safeLog('[qr-verify] failed-order insert error:', e.message); return null; });
        if (ins && ins.rows.length) {
          orderId = ins.rows[0].id;
          // Receipt FIRST, notifications second: the old order
          // promised "রসিদটি ইতিহাসে পাবেন" before the receipt
          // existed, so a store failure left a false promise.
          try {
            receiptUrl = await storeReceipt(orderId, 'delivery-qr-failed-' + idemSlug + '.pdf', {
              serviceLabel: 'QR + ছবি যাচাই', outcome: 'failed', reason: reasonBn,
              subjectLabel: 'বিষয় (আইডি)', subjectValue: subjectRef,
              chargeText: '৳০ — কোনো টাকা কাটা হয়নি', ref: idem,
              when: new Date().toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' }),
              footers: [
                'এই রসিদটি স্বয়ংক্রিয়ভাবে তৈরি। যাচাইটি জাতীয় পরিচয়পত্র তথ্যভান্ডারের সঙ্গে মিলিয়ে সম্পন্ন হয়েছে। প্রতিটি QR শুধু একবারই ব্যবহারযোগ্য।',
                'ব্যর্থ যাচাইয়ে কোনো চার্জ কাটা হয়নি — নতুন QR কোড সংগ্রহ করে আবার চেষ্টা করুন।',
              ],
            });
          } catch (e) { safeLog('[qr-verify] failure receipt store error:', e.message); }
          wa.notifyServiceFailed(db, req.user.id, 'QR + ছবি যাচাই', reasonBn,
            'নতুন QR কোড দিয়ে আবার চেষ্টা করুন। সহায়তা লাগলে আমাদের সাপোর্টে যোগাযোগ করুন।').catch(() => {});
          push.notifyUser(db, req.user.id, '❌ QR যাচাই ব্যর্থ',
            // C2: no History promise — a failed order's receipt
            // reaches the customer through no path (kept only as
            // an admin-side record). Point at orders, not History.
            'আপনার QR + ছবি যাচাই সফল হয়নি — কোনো টাকা কাটা হয়নি।' +
              (receiptUrl ? '' : ' রসিদ তৈরি হয়নি, সহায়তা লাগলে সাপোর্টে জানান।'),
            '/orders.html').catch(() => {});
          push.notifyAdmins(db, '❌ QR যাচাই ব্যর্থ',
            'একটি QR + ছবি যাচাই সফল হয়নি — কোনো চার্জ কাটা হয়নি।', '/admin.html').catch(() => {});
        } else {
          const again = await db.query(
            'SELECT id, documents FROM orders WHERE user_id = $1 AND idempotency_key = $2',
            [req.user.id, idem]
          ).catch(() => null);
          if (again && again.rows.length) {
            orderId = again.rows[0].id;
            const docs = safeJsonArray(again.rows[0].documents);
            const receipt = docs.find((d) => d && d.type === 'delivery');
            if (receipt) receiptUrl = '/api/orders/' + orderId + '/documents/' + receipt.filename;
          }
        }
      }
      return res.status(422).json({
        error: 'NOT_VERIFIED',
        verified: false,
        message: 'যাচাই সফল হয়নি: ' + reasonBn + ' — কোনো টাকা কাটা হয়নি।',
        charged: 0,
        gateway_charged: result.charged,
        orderId, receipt: receiptUrl,
      });
    }

    // Verified → the hold taken before the gateway call IS the
    // charge (same idempotency ref), so there is nothing left to
    // charge here — the already-paid check below only fires for a
    // hold taken by an earlier attempt of this same key. The
    // CHARGE_FAILED_AFTER_GATEWAY branch survives as a safety net:
    // with the hold in place it cannot trigger in the normal flow.
    if (price > 0) {
      const alreadyPaid = await hasApprovedCharge(db, req.user.id, ref);
      if (!alreadyPaid) {
        try {
          await db.withTransaction((client) => serviceCredits.payForService(client, {
            userId: req.user.id, serviceId, amount: Math.abs(price), ref,
          }));
        } catch (e) {
          const isBalance = /INSUFFICIENT_BALANCE/.test(e.message);
          const isDup = /DUPLICATE_TRANSACTION/.test(e.message);
          let staleDup = false;
          if (isDup) {
            // Bug-hunt F1 — a live duplicate means a concurrent
            // attempt already charged: the hold IS the charge.
            // A stale duplicate means the hold was released by an
            // earlier attempt of this key, so no money is held at
            // all: that is a charge failure, never a payment.
            staleDup = !(await hasApprovedCharge(db, req.user.id, ref));
          }
          if (isBalance || staleDup) {
            // The gateway already took its fee for this success and
            // the QR is now consumed — the old code returned with
            // NO record at all, so a retry (new idempotency key)
            // met only a confusing "already used" gateway error.
            // Record a failed outcome under this idempotency key so
            // the case is visible to admin and a retry replays the
            // honest explanation instead of re-burning anything.
            safeLog('[qr-verify] CHARGE FAILED after gateway success (gateway charged', result.charged, ') user', req.user.id, 'ref', ref, staleDup ? '(stale duplicate: hold was released)' : '');
            const failedId = await recordFailedOrder(req.user.id, serviceId, idem, {
              subject_ref: subjectRef || null, verified: false,
              charge_failed_after_gateway: true, gateway_charged: result.charged,
            });
            return res.status(402).json({
              error: 'CHARGE_FAILED_AFTER_GATEWAY',
              message: isBalance
                ? 'গেটওয়েতে যাচাই সফল হয়েছিল, কিন্তু ওয়ালেটে পর্যাপ্ত ব্যালেন্স না থাকায় চার্জ কাটা যায়নি। এই QR এখন ব্যবহৃত — নতুন QR দিয়ে চেষ্টা করুন, আর গেটওয়ে-ফি নিয়ে সাপোর্টে জানান।'
                : 'গেটওয়েতে যাচাই সফল হয়েছিল, কিন্তু চার্জ কাটা যায়নি — এই QR এখন ব্যবহৃত, নতুন QR দিয়ে চেষ্টা করুন বা সাপোর্টে জানান।',
              orderId: failedId,
            });
          }
          if (!isDup) throw e;
          // Live duplicate: a concurrent attempt already charged —
          // fall through, the hold is the charge.
        }
      }
    }

    let orderId = null;
    let firstInsert = false;
    if (serviceId) {
      // PARTIAL idempotency index (migration 019) — the conflict
      // target must repeat its predicate (see routes/nid.js).
      const orderData = JSON.stringify({ subject_ref: subjectRef || null, verified: true, ...(backup ? {gateway:'bdx', backup_for:source, gateway_unit:'credits'} : {}), gateway_charged: result.charged, gateway_balance: result.remainingBalance });
      const doInsert = () => db.query(
        `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
         VALUES ($1, $2, 'completed', $3, $4, $5)
         ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [req.user.id, serviceId, orderData, price, idem]
      ).catch((e) => { safeLog('[qr-verify] order insert error:', e.message); return null; });
      let ins = await doInsert();
      if (ins && ins.rows.length) {
        orderId = ins.rows[0].id;
        firstInsert = true;
      } else {
        const again = await db.query(
          'SELECT id FROM orders WHERE user_id = $1 AND idempotency_key = $2',
          [req.user.id, idem]
        ).catch(() => null);
        if (again && again.rows.length) orderId = again.rows[0].id;
        else {
          // One retry for a transient DB glitch before giving up:
          // the old code answered success with NO record at all
          // after a failed insert, money taken and nothing in
          // History. Never claim success without a record again.
          ins = await doInsert();
          if (ins && ins.rows.length) {
            orderId = ins.rows[0].id;
            firstInsert = true;
          }
        }
      }
    }

    if (serviceId && !orderId) {
      // No order row: release the hold, so the failure is
      // money-neutral too (audit #9) — the old code left the
      // charge in place with a 500 and nothing in History.
      const released = !held || await releaseHoldBestEffort(req.user.id, serviceId, ref);
      safeLog('[qr-verify] ORDER RECORD FAILED after charge (user', req.user.id, 'ref', ref, ') — hold release confirmed:', released);
      return res.status(500).json({
        error: 'ORDER_RECORD_FAILED',
        charged: released ? 0 : null,
        message: released ? 'রেকর্ড তৈরি হয়নি। এই চেষ্টায় কোনো চার্জ নেই।'
          : 'রেকর্ড তৈরি হয়নি। টাকা ফেরতের অবস্থা নিশ্চিত করা যায়নি।',
      });
    }

    // Delivery copy: the premium receipt PDF lives on the order,
    // so it appears in the customer's History like every other
    // delivery. Stored BEFORE notifications, so the "receipt in
    // History" promise is never made for a receipt that failed.
    let receiptUrl = null;
    if (orderId) {
      try {
        receiptUrl = await storeReceipt(orderId,
          'delivery-qr-' + idem.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 48) + '.pdf', {
            serviceLabel: 'QR + ছবি যাচাই', outcome: 'success',
            successLine: 'ছবির ব্যক্তির সঙ্গে QR-এর মালিকের মিল পাওয়া গেছে।',
            subjectLabel: 'বিষয় (আইডি)', subjectValue: subjectRef,
            chargeText: '৳' + price, ref: idem,
            when: new Date().toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' }),
            footers: [
              'এই রসিদটি স্বয়ংক্রিয়ভাবে তৈরি। যাচাইটি জাতীয় পরিচয়পত্র তথ্যভান্ডারের সঙ্গে মিলিয়ে সম্পন্ন হয়েছে। প্রতিটি QR শুধু একবারই ব্যবহারযোগ্য।',
            ],
          });
      } catch (e) { safeLog('[qr-verify] receipt store error:', e.message); }
    }
    if (firstInsert) {
      wa.notifyServiceCompleted(db, req.user.id, 'QR + ছবি যাচাই').catch(() => {});
      push.notifyUser(db, req.user.id, '✅ QR যাচাই সফল',
        receiptUrl
          ? 'আপনার QR + ছবি যাচাই সফল হয়েছে — রসিদটি ইতিহাসে পাবেন।'
          : 'আপনার QR + ছবি যাচাই সফল হয়েছে। রসিদ তৈরি হয়নি — সাপোর্টে জানান।',
        '/history.html').catch(() => {});
      push.notifyAdmins(db, '✅ QR যাচাই সফল',
        `একটি QR + ছবি যাচাই সফলভাবে সম্পন্ন হয়েছে — চার্জ ৳${price}।`, '/admin.html').catch(() => {});
      // Telegram: same event to the group (async, non-blocking).
      telegramSuccessNotify(req.user.id, 'QR + ছবি যাচাই', price, orderId).catch(() => {});
    }

    const u2 = await db.query('SELECT balance FROM users WHERE id = $1', [req.user.id]);
    res.json({
      ok: true, verified: true,
      message: 'যাচাই সফল হয়েছে — ছবির ব্যক্তির সঙ্গে QR-এর মালিক মিলেছে।',
      charged: price,
      balance: u2.rows[0] ? Number(u2.rows[0].balance) : null,
      orderId, receipt: receiptUrl,
    });
  } catch (e) {
    safeLog('[qr-verify] verify route error:', e.message);
    res.status(500).json({ error: 'VERIFY_FAILED', message: 'সার্ভারে সমস্যা হয়েছে — কিছুক্ষণ পর আবার চেষ্টা করুন।' });
  }
});

module.exports = router;
