// ============================================================
// All In One (Abc Authentic) - BDRIS Apply engine routes
// Mounted at /api/bdris-apply (JWT auth + rate limit at mount).
//
// Wallet charging (admin-configurable, no hardcoded prices):
//   POST /api/bdris-apply/charge/submit → deducts service price
//       (from `services` table where engine_id='bdris-apply').
//       Called by frontend shim BEFORE emitting SUBMIT_S4_OTP.
//   POST /api/bdris-apply/charge/pdf → deducts PDF download price
//       (from settings key 'bdris_apply.pdf_price', default 0).
//       Called by frontend shim BEFORE emitting FETCH_ORIGINAL.
//   Both return 402 { error: 'INSUFFICIENT_BALANCE' } when short.
//
// Everything else under /api/bdris-apply/* is reverse-proxied to the
// engine subprocess (see engines/bdris-apply/index.js).
// ============================================================
const express = require('express');
const crypto = require('crypto');
const { requireAuth } = require('../auth');
const { safeLog } = require('../security');
const wa = require('../utils/whatsapp');
const push = require('../utils/push');
const telegramNotify = require('../lib/telegramNotify'); // group notifications (2026-11-28)
const db = require('../db');
const { storedOriginalAvailable, storedOriginalPath, originalFileKey } = require('../lib/storedOriginal');
const { isOriginalPending } = require('../../shared/originalsDir');
// A receipt permits the first download from an owned submission.
const { verifyPdfChargeToken } = require('../middleware/originalPdfGate');
const { mintOriginalLink } = require('../lib/originalLink');
const { verifyApplication, verifyFilingFailure, validSubmitRef } = require('../../shared/bdrisApplicationProof');
const { resolveSubmitRef, refundFailedFilingOrder, heldSubmitCharge, paymentAlreadySubmitted } = require('../lib/bdrisFilingRefund');
const { loadAddresses } = require('../../shared/bdrisAddressBook');

const router = express.Router();

router.get('/addresses', requireAuth, (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    return res.json({ ok: true, addresses: loadAddresses(req.user.id) });
  } catch {
    return res.status(500).json({ ok: false, error: 'ADDRESS_BOOK_UNAVAILABLE' });
  }
});

// ---- helpers -------------------------------------------------

// C-1 fix (2026-10-15): charge receipt token — engine SUBMIT_S4_OTP /
// FETCH_ORIGINAL handler-এ HMAC দিয়ে যাচাই করে। Stateless, 30 মিনিট মেয়াদ।
const CHARGE_SECRET = process.env.JWT_SECRET || '';
function mintChargeToken(userId, kind, ref) {
  const ts = Date.now();
  const body = ['v1', String(userId), kind, String(ref), String(ts)].join('.');
  const mac = crypto.createHmac('sha256', CHARGE_SECRET).update(body).digest('hex');
  return body + '.' + mac;
}

// MONEY/PDF (2026-11-03, cycle 4): one canonical ack form (B6).
// BDRIS ack numbers are digit strings; the DONE-time record and the
// later original-PDF flag must meet on the same key, or the flag
// creates a second, nameless row. Digits-only when digits exist; a
// digitless value passes through untouched (it was never an ack, and
// rejecting it would lose records whose ack arrived as raw text).
function canonicalAckNo(v) {
  const d = String(v || '').replace(/\D/g, '');
  return d || String(v || '').trim().slice(0, 64);
}

// MONEY/PDF (C21): a concurrent same-key charge races past the
// SELECT-then-insert idempotency check and hits the transactions
// unique constraint instead — that is the same already-paid outcome,
// not a 500. Map Postgres unique violations to already-charged.
// This is NOT a double-charge case: the first charge already paid,
// the second deducts nothing.
function isAlreadyChargedError(e) {
  const m = String((e && e.message) || '');
  return /DUPLICATE_TRANSACTION/.test(m) || /duplicate key value violates unique constraint/.test(m) || e.code === '23505';
}

// One canonical client-key form for the submit charge AND its held
// read below — the two must meet on the same ref or a held draft
// would read as free. A dot must not break the 6-part charge token.
function submitClientKey(v) {
  return String(v || '').slice(0, 64).replace(/[^A-Za-z0-9_-]/g, '-');
}

// Get the bdris-apply service price (admin sets via Admin → Services).
async function getSubmitPrice() {
  const r = await db.query(
    `SELECT price FROM services WHERE engine_id = 'bdris-apply' AND status = 'active' LIMIT 1`
  );
  if (!r.rows.length) return null;
  return Number(r.rows[0].price) || 0;
}

// Get the PDF download price (admin sets via Admin → Settings).
async function getPdfPrice() {
  const r = await db.query(
    `SELECT value FROM settings WHERE key = 'bdris_apply.pdf_price' LIMIT 1`
  );
  if (!r.rows.length) return 0;
  const v = r.rows[0].value;
  const n = Number(typeof v === 'string' ? JSON.parse(v) : v);
  return isNaN(n) ? 0 : Math.max(0, n);
}

// Deduct amount for the bdris-apply service. Service-locked credit
// for THIS service is consumed first, the rest from the wallet
// balance (lib/serviceCredits). Throws INSUFFICIENT_BALANCE.
const serviceCredits = require('../lib/serviceCredits');
async function getBdrisServiceId() {
  const r = await db.query(
    `SELECT id FROM services WHERE engine_id = 'bdris-apply' AND status = 'active' LIMIT 1`);
  return r.rows.length ? r.rows[0].id : null;
}
async function chargeWallet(userId, amount, ref) {
  if (!amount || amount <= 0) return { charged: 0 };
  const serviceId = await getBdrisServiceId();
  const out = await db.withTransaction((client) =>
    serviceCredits.payForService(client, {
      userId, serviceId, amount: Math.abs(amount), ref,
    }));
  return { charged: amount, newBalance: out.newBalance };
}

// ---- charge endpoints (JWT required) -------------------------

// POST /api/bdris-apply/charge/submit
// Deduct service price before the final OTP submit.
router.post('/charge/submit', requireAuth, async (req, res) => {
  let ref = null;
  try {
    const price = await getSubmitPrice();
    if (price === null) {
      return res.status(404).json({ error: 'SERVICE_NOT_FOUND' });
    }
    // AUDIT GROUP A #7: the ref IS the payment identity the engine
    // consumes, so free service must not share one 'free' ref for
    // every filing (one success would block the next), and a dot in a
    // client key must not break the 6-part token.
    const clientKey = submitClientKey((req.body && req.body.idempotency_key) || String(Date.now()));
    // FAILED-FILING REFUND: a refunded payment is spent — the retry
    // moves to the next generation ref and charges fresh, instead of
    // reading the returned debit as DUPLICATE and submitting free.
    // An unrefunded (e.g. unknown-outcome) payment keeps its ref.
    if (price <= 0) {
      ref = await resolveSubmitRef(db.query, req.user.id, 'free-' + clientKey);
      if (await paymentAlreadySubmitted(db.query, req.user.id, ref)) {
        return res.status(409).json({ ok: false, alreadySubmitted: true, message: 'এই আবেদনটি ইতিমধ্যে জমা হয়েছে।' });
      }
      return res.json({ ok: true, charged: 0, message: 'ফ্রি সেবা', chargeToken: mintChargeToken(req.user.id, 'submit', ref) });
    }
    ref = await resolveSubmitRef(db.query, req.user.id, 'bdris-apply-submit-' + clientKey + '-' + req.user.id);
    if (await paymentAlreadySubmitted(db.query, req.user.id, ref)) {
      return res.status(409).json({ ok: false, alreadySubmitted: true, message: 'এই আবেদনটি ইতিমধ্যে জমা হয়েছে।' });
    }
    const r = await chargeWallet(req.user.id, price, ref);
    safeLog('[bdris-apply] submit charged', price, 'for user', req.user.id);
    res.json({ ok: true, charged: r.charged, newBalance: r.newBalance, chargeToken: mintChargeToken(req.user.id, 'submit', ref) });
  } catch (e) {
    // FINAL-SOLUTION (2026-10-30, problem-map #10): DUPLICATE is
    // NOT an error — it is the idempotency proof (already paid,
    // charged 0, token re-issued). Logging it as "charge error"
    // made journals (and readers) treat a healthy retry as a
    // failure. Log it as token-ok; only other failures log as
    // errors. Charge logic itself is untouched.
    if (isAlreadyChargedError(e)) {
      safeLog('[bdris-apply] submit charge duplicate (already charged, token re-issued, charged 0)');
    } else {
      safeLog('[bdris-apply] submit charge error:', e.message);
    }
    // 2026-10-25 double-charge fix: a retry with the same
    // idempotency_key (OTP retry, network retry after a deduction,
    // draft resume) must NOT deduct again — it already paid once.
    // payForService throws DUPLICATE_TRANSACTION before any
    // deduction, so returning the token for the same ref is safe
    // and lets the OTP submit proceed instead of blocking it.
    if (isAlreadyChargedError(e)) {
      if (!ref) return res.status(500).json({ error: 'CHARGE_FAILED' });
      return res.json({ ok: true, charged: 0, alreadyCharged: true, message: 'আগে চার্জ হয়ে গেছে — আবার কাটা হয়নি', chargeToken: mintChargeToken(req.user.id, 'submit', ref) });
    }
    if (/INSUFFICIENT_BALANCE/.test(e.message)) {
      return res.status(402).json({
        error: 'INSUFFICIENT_BALANCE',
        message: 'ব্যালেন্স অপর্যাপ্ত — রিচার্জ করুন',
      });
    }
    res.status(500).json({ error: 'CHARGE_FAILED' });
  }
});

// POST /api/bdris-apply/charge/held { idempotency_keys: [...] }
// HELD-CHARGE READ (2026-12-22): which of the caller's drafts already
// carry a submit charge, and exactly how much — so the draft list can
// say "এই খসড়ায় ৳X ধরা আছে — পরের জমায় আবার কাটবে না" from server
// truth, never a client guess. Read-only (POST only because a draft
// list carries many keys): it charges nothing, refunds nothing and
// writes no row. Owner-scoped by construction — the ref embeds the
// authenticated user id and every query filters on it, so another
// account's key reads as not held. A refunded payment is not held
// (its generation is spent) and neither is a completed one; see
// lib/bdrisFilingRefund.heldSubmitCharge.
router.post('/charge/held', requireAuth, async (req, res) => {
  const raw = req.body && req.body.idempotency_keys;
  if (!Array.isArray(raw) || raw.length > 50) {
    return res.status(400).json({ error: 'BAD_KEYS' });
  }
  try {
    const held = [];
    const seen = new Set();
    for (const item of raw) {
      const key = String(item || '');
      const clientKey = submitClientKey(key);
      if (!clientKey || seen.has(clientKey)) continue;
      seen.add(clientKey);
      const amount = await heldSubmitCharge(
        db.query, req.user.id, 'bdris-apply-submit-' + clientKey + '-' + req.user.id);
      if (amount > 0) held.push({ key, amount });
    }
    res.set('Cache-Control', 'private, no-store');
    return res.json({ ok: true, held });
  } catch (e) {
    safeLog('[bdris-apply] held charge read error:', e.message);
    return res.status(500).json({ error: 'HELD_READ_FAILED' });
  }
});

// POST /api/bdris-apply/charge/pdf
// Deduct the download price after the requested original has been stored.
router.post('/charge/pdf', requireAuth, async (req, res) => {
  const clientKey = String(req.body?.idempotency_key || '');
  const match = /^pdf-(\d{4,20})$/.exec(clientKey);
  if (!match) return res.status(400).json({ error: 'MISSING_ACK', message: 'আবেদন নম্বর লাগবে।' });
  const ref = 'bdris-apply-pdf-' + clientKey + '-' + req.user.id;
  try {
    const owned = await findOwnedSubmission(req.user.id, match[1]);
    if (!owned) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'আপনার আবেদনটি পাওয়া যায়নি।' });
    }
    if (!storedOriginalAvailable(match[1])) {
      return res.status(409).json({ error: 'FILE_MISSING', message: 'আসল PDF এখনও প্রস্তুত হয়নি।' });
    }
    if (owned.original_pdf_available) {
      return res.json({ ok: true, charged: 0, alreadyCharged: true, chargeToken: mintChargeToken(req.user.id, 'pdf', ref) });
    }
    const price = await getPdfPrice();
    if (price <= 0) {
      return res.json({ ok: true, charged: 0, message: 'ফ্রি ডাউনলোড', chargeToken: mintChargeToken(req.user.id, 'pdf', ref) });
    }
    const r = await chargeWallet(req.user.id, price, ref);
    safeLog('[bdris-apply] pdf charged', price, 'for user', req.user.id);
    res.json({ ok: true, charged: r.charged, newBalance: r.newBalance, chargeToken: mintChargeToken(req.user.id, 'pdf', ref) });
  } catch (e) {
    // FINAL-SOLUTION (problem-map #10): same token-ok rule as submit.
    if (isAlreadyChargedError(e)) {
      safeLog('[bdris-apply] pdf charge duplicate (already charged, token re-issued, charged 0)');
    } else {
      safeLog('[bdris-apply] pdf charge error:', e.message);
    }
    // 2026-10-25 double-charge fix: same rule as submit above.
    if (isAlreadyChargedError(e)) {
      return res.json({ ok: true, charged: 0, alreadyCharged: true, message: 'আগে চার্জ হয়ে গেছে — আবার কাটা হয়নি', chargeToken: mintChargeToken(req.user.id, 'pdf', ref) });
    }
    if (/INSUFFICIENT_BALANCE/.test(e.message)) {
      return res.status(402).json({
        error: 'INSUFFICIENT_BALANCE',
        message: 'ব্যালেন্স অপর্যাপ্ত — রিচার্জ করুন',
      });
    }
    res.status(500).json({ error: 'CHARGE_FAILED' });
  }
});

// GET /api/bdris-apply/prices — for frontend display (no charge)
router.get('/prices', requireAuth, async (req, res) => {
  try {
    const submit = await getSubmitPrice();
    const pdf = await getPdfPrice();
    res.json({ ok: true, submitPrice: submit === null ? null : submit, pdfPrice: pdf });
  } catch (e) {
    res.status(500).json({ error: 'PRICE_FETCH_FAILED' });
  }
});

// ---- submitted application records --------------------------------
// The customer's recent list used to live only in their browser
// (localStorage). Every successful submit now also lands here, so
// the admin sees all applications (Admin → অর্ডার tab) and can
// delete a record; the customer can fetch/delete their own.

// Audit #39 — every BDRIS filing also gets an orders row (the land
// recordOrder pattern), so it appears in "আমার অর্ডার" with its
// tracking number instead of living only in the engine page's
// session. Best-effort: a failed order insert never fails the
// filing record itself.
// Telegram group notification for a submitted BDRIS application
// (2026-11-28). Fire-and-forget: runs after the application
// record commits and can never fail the record (all errors
// swallowed inside). Notification only — no filing/submit logic
// is touched.
async function telegramBdrisNotify(userId, orderId) {
  try {
    const u = await db.query('SELECT name, phone FROM users WHERE id = $1', [userId]);
    const user = u.rows[0];
    if (!user) return;
    let fee = 0;
    if (orderId) {
      const o = await db.query('SELECT price FROM orders WHERE id = $1', [orderId]);
      if (o.rows.length) fee = Number(o.rows[0].price) || 0;
    }
    await telegramNotify.notifySuccess({
      userName: user.name, userPhone: user.phone,
      serviceLabel: 'জন্ম নিবন্ধন আবেদন', fee, orderId: orderId ? String(orderId) : '',
    });
  } catch (_) { /* Telegram never fails a record */ }
}

async function recordBdrisOrder(userId, { ackNo, name, status, price, originalPdfAvailable, reason, chargeKey, chargeRef }) {
  try {
    // A proven charge ref must land its order even if the service was
    // switched off after the charge — otherwise the refund has no row.
    const svc = await db.query(
      chargeRef
        ? `SELECT id, price FROM services WHERE engine_id = 'bdris-apply'
           ORDER BY (status = 'active') DESC LIMIT 1`
        : `SELECT id, price FROM services WHERE engine_id = 'bdris-apply' AND status = 'active' LIMIT 1`);
    if (!svc.rows.length) {
      safeLog('[bdris-apply] order skipped: no active bdris-apply service row');
      return null;
    }
    const idem = 'bdris-apply-' + String(ackNo || '').slice(0, 100);
    const data = { kind: 'bdris-apply', ack_no: ackNo, applicant_name: name, original_pdf_available: !!originalPdfAvailable };
    if (reason) data.failure_reason = reason;
    let effPrice = price == null ? (Number(svc.rows[0].price) || 0) : price;
    // Bug-hunt F3 — price the order from the amount ACTUALLY
    // charged, not the services row at record time. The submit
    // charge runs under ref 'bdris-apply-submit-<key>-<userId>'
    // (client key, carried by the frontend with the record call);
    // the ledger split for that ref is the truth, so a price
    // change between charge and record — or a charge taken partly
    // from locked credit — no longer lands as a wrong History
    // amount or a refund basis that over-refunds. The ref is
    // stored on the order so reconstructChargeSplit can find the
    // real split at refund time. Without a key (old client, lost
    // session) the old services-price fallback stands; a failed
    // order with no ledger hit keeps price 0.
    if (chargeRef || chargeKey) {
      // Explicit ref = the exact payment generation (a retry after a
      // refund is -r2, never the returned first debit).
      const ref = chargeRef || 'bdris-apply-submit-' + String(chargeKey).slice(0, 64) + '-' + userId;
      const led = await db.query(
        `SELECT trxid, amount FROM transactions
          WHERE user_id = $1 AND trxid IN ($2, $3) AND status = 'approved'`,
        [userId, ref, ref + ':svc']
      ).catch(() => null);
      if (chargeRef) {
        // Exact payment: price is its ledger total (0 for a free
        // filing), and the ref is stored even at 0 so the spent
        // payment can never be re-issued.
        data.charge_ref = ref;
        effPrice = led && led.rows.length
          ? Math.round(led.rows.reduce((s, x) => s + Math.abs(Number(x.amount) || 0), 0) * 100) / 100
          : 0;
      } else if (led && led.rows.length) {
        const total = led.rows.reduce((s, x) => s + Math.abs(Number(x.amount) || 0), 0);
        if (total > 0) {
          effPrice = Math.round(total * 100) / 100;
          data.charge_ref = ref;
        }
      }
    }
    const ins = await db.query(
      `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [userId, svc.rows[0].id, status, JSON.stringify(data), effPrice, idem]);
    if (ins.rows.length) return ins.rows[0].id;
    const again = await db.query(
      'SELECT id FROM orders WHERE user_id = $1 AND idempotency_key = $2', [userId, idem]);
    return again.rows.length ? again.rows[0].id : null;
  } catch (e) {
    safeLog('[bdris-apply] order record error:', e.message);
    return null;
  }
}

// POST /api/bdris-apply/applications { ack_no, name, original_pdf_available? } — idempotent
// ALL-BUGS (i): the flag-only re-POST (sent when the Form-1 PDF
// lands) used to be a DO NOTHING on conflict — the record never
// learned the original exists. The conflict clause now upgrades
// the flag (OR, never downgrades) and never blanks the name.
router.post('/applications', requireAuth, async (req, res) => {
  try {
    const ackNo = canonicalAckNo((req.body && req.body.ack_no) || '');
    const name = String((req.body && req.body.name) || '').trim().slice(0, 160);
    const origFlag = (req.body && req.body.original_pdf_available) === true;
    if (!ackNo) return res.status(400).json({ error: 'MISSING_ACK' });
    if (origFlag && !verifyPdfChargeToken(req.headers['x-charge-token'], req.user.id, originalFileKey(ackNo), process.env.JWT_SECRET || '')) {
      return res.status(403).json({ error: 'PDF_CHARGE_REQUIRED' });
    }
    if ((origFlag || !verifyApplication(req.body?.submission_proof, req.user.id, ackNo))
        && !await findOwnedSubmission(req.user.id, ackNo)) {
      return res.status(403).json({ error: 'UNVERIFIED_APPLICATION' });
    }
    const r = await db.query(
      `INSERT INTO bdris_applications (user_id, ack_no, applicant_name, original_pdf_available)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, ack_no) DO UPDATE SET
         original_pdf_available = bdris_applications.original_pdf_available OR EXCLUDED.original_pdf_available
       RETURNING id, ack_no, applicant_name, created_at, (xmax = 0) AS inserted`,
      [req.user.id, ackNo, name, origFlag]
    );
    // Audit #39 — the filing gets an orders row (tracking-ID lookup
    // in "আমার অর্ডার"); a re-POST (flag upgrade) is a no-op there.
    // Bug-hunt F3 — carry the submit-charge key so the order is
    // priced from the ledger amount actually charged.
    const _ck = (req.body && req.body.charge_key) ? String(req.body.charge_key).slice(0, 80) : null;
    const _cr = validSubmitRef(req.body && req.body.charge_ref)
      && (String(req.body.charge_ref).includes(String(req.user.id)) || String(req.body.charge_ref).startsWith('free-'))
      ? String(req.body.charge_ref) : null;
    const bdrisOrderId = await recordBdrisOrder(req.user.id, {
      ackNo, name, status: 'completed', originalPdfAvailable: origFlag,
      chargeKey: _ck, chargeRef: _cr,
    });
    // AUDIT GROUP A #7: this payment later succeeded — its failure
    // record is superseded, never left beside the success as a false
    // refund basis. Best-effort; only the deterministic marker rows.
    if (_ck) {
      const _m = failureMarker(req.user.id, _ck);
      await db.query("DELETE FROM bdris_applications WHERE user_id = $1 AND ack_no = $2 AND status = 'failed'", [req.user.id, _m]).catch(() => {});
      await db.query("DELETE FROM orders WHERE user_id = $1 AND idempotency_key = $2 AND status = 'failed'", [req.user.id, 'bdris-apply-' + _m]).catch(() => {});
    }
    if (r.rows.length && r.rows[0].inserted) {
      // First record of this submission → customer confirmation
      // (WhatsApp + own-device push).
      wa.notifyServiceCompleted(db, req.user.id, 'জন্ম নিবন্ধন আবেদন').catch(() => {});
      push.notifyUser(db, req.user.id, '✅ আবেদন জমা হয়েছে',
        'আপনার জন্ম নিবন্ধন আবেদনটি সফলভাবে জমা হয়েছে। আবেদন নম্বর: ' + ackNo, '/bdris-apply.html').catch(() => {});
      // Telegram: same event to the group (async, non-blocking).
      telegramBdrisNotify(req.user.id, bdrisOrderId).catch(() => {});
      return res.status(201).json({ ok: true, application: r.rows[0] });
    }
    const cur = await db.query(
      'SELECT id, ack_no, applicant_name, created_at, original_pdf_available FROM bdris_applications WHERE user_id = $1 AND ack_no = $2',
      [req.user.id, ackNo]
    );
    return res.json({ ok: true, duplicate: true, application: cur.rows[0] || null });
  } catch (e) {
    safeLog('[bdris-apply] application record error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

// POST /api/bdris-apply/applications/failure { name, reason } —
// record a FINAL submission failure (premium flow, 2026-10-22).
// The apply flow is retry-friendly by design, so the page only
// reports the terminal case: an engine error during the final
// OTP submission (excluding the wrong-OTP branch, which returns
// to code entry). The record carries a generated FAIL- marker
// instead of an ack number and is visible to the ADMIN only —
// the customer's own list keeps submitted applications. The
// admins also get a push. NOTE: the submit charge runs BEFORE
// the portal submission, so this record deliberately makes no
// claim about money either way — the admin checks the wallet.
// Audit #39: the failure ALSO gets an orders row (status failed,
// price 0, like the land pattern), so the customer can find the
// failed filing in "আমার অর্ডার" instead of silence.
// AUDIT GROUP A #7: one payment = one failure record. The marker is
// deterministic from the charge key, so retries of the same charged
// filing update the same row (latest real reason) instead of piling
// up failed orders and pushes; a later success on the same key
// supersedes it (see POST /applications). Without a key the old
// random marker stands.
// FAILED-FILING REFUND (owner decision, 2026-12-18): with the
// ENGINE-SIGNED failure proof for the exact payment ref, the charged
// amount returns automatically, once (lib/bdrisFilingRefund — locked
// credit to credit, rest to wallet, 'refund-<orderId>' ledger row the
// customer and admin both see, order 'refunded'). Without a proof —
// silence, timeout, exception, a bare client claim — NOTHING is
// refunded: the outcome is unknown, the money stays held, and a later
// proven failure on the same payment refunds it then.
function failureMarker(userId, chargeKey) {
  if (!chargeKey) return 'FAIL-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  return 'FAIL-' + crypto.createHash('sha256').update(String(userId) + '|' + String(chargeKey)).digest('hex').slice(0, 8).toUpperCase();
}
router.post('/applications/failure', requireAuth, async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '').trim().slice(0, 160);
    const reason = String((req.body && req.body.reason) || '').trim().slice(0, 240) || 'জমা ব্যর্থ';
    const chargeKey = (req.body && req.body.charge_key) ? String(req.body.charge_key).slice(0, 80) : null;
    const chargeRef = validSubmitRef(req.body && req.body.charge_ref) ? String(req.body.charge_ref) : null;
    const proven = !!(chargeRef && verifyFilingFailure(req.body && req.body.failure_proof, req.user.id, chargeRef));
    // One PAYMENT = one failure record: a proven failure keys on its
    // exact ref (a refunded -r2 retry that fails again is its own
    // payment and its own refund), an unproven report on the key.
    const marker = failureMarker(req.user.id, proven ? chargeRef : chargeKey);
    const r = await db.query(
      `INSERT INTO bdris_applications (user_id, ack_no, applicant_name, status, failure_reason)
       VALUES ($1, $2, $3, 'failed', $4)
       ON CONFLICT (user_id, ack_no) DO UPDATE SET failure_reason = EXCLUDED.failure_reason
       RETURNING id, created_at, (xmax = 0) AS inserted`,
      [req.user.id, marker, name, reason]
    );
    const firstFailure = !r.rows.length || r.rows[0].inserted !== false;
    const orderId = await recordBdrisOrder(req.user.id, {
      ackNo: marker, name, status: 'failed', price: 0, reason,
      chargeKey, chargeRef: proven ? chargeRef : null,
    });
    let refund = null;
    if (proven) {
      if (!orderId) return res.status(503).json({ error: 'REFUND_PENDING', message: 'ফেরত এখনো সম্পন্ন হয়নি — আবার চেষ্টা হবে।' });
      refund = await db.withTransaction((client) =>
        refundFailedFilingOrder(client, { orderId, userId: req.user.id, ref: chargeRef }));
      safeLog('[bdris-apply] failed filing refund', refund.amount, 'user', req.user.id, refund.alreadyRefunded ? '(already)' : '');
    }
    if (firstFailure) push.notifyAdmins(db, '❌ জন্ম নিবন্ধন আবেদন ব্যর্থ',
      'চূড়ান্ত জমার সময় একটি আবেদন ব্যর্থ হয়েছে' + (name ? ' (' + name + ')' : '') + ': ' + reason,
      '/admin.html').catch(() => {});
    if (firstFailure) push.notifyUser(db, req.user.id, '❌ আবেদন জমা ব্যর্থ',
      'দুঃখিত — আপনার জন্ম নিবন্ধন আবেদনটি চূড়ান্ত জমার সময় ব্যর্থ হয়েছে।'
      + (refund && refund.amount > 0 ? ' কাটা ৳' + refund.amount + ' আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।' : '')
      + ' খসড়া থেকে আবার চেষ্টা করুন; সহায়তা লাগলে সাপোর্টে যোগাযোগ করুন।', '/bdris-apply.html').catch(() => {});
    return res.status(201).json({
      ok: true, id: r.rows[0] && r.rows[0].id, proven,
      refunded: !!(refund && refund.refunded),
      alreadyRefunded: !!(refund && refund.alreadyRefunded),
      alreadySubmitted: !!(refund && refund.success),
      refundAmount: refund ? refund.amount : 0,
      message: refund && refund.success
        ? 'এই আবেদনটি ইতিমধ্যে জমা হয়েছে।'
        : refund && refund.amount > 0
        ? 'আবেদন জমা হয়নি বলে কাটা ৳' + refund.amount + ' আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।'
        : proven ? 'আবেদন জমা হয়নি — এই জমায় কোনো টাকা কাটা ছিল না।'
        : 'জমার ফল এখনো নিশ্চিত নয়, তাই টাকা এখনই ফেরত দেওয়া হয়নি — আবেদন হয়েছে কিনা যাচাই করুন; জমা না হয়ে থাকলে পরের নিশ্চিত ফলে টাকা ফেরত যাবে।',
    });
  } catch (e) {
    safeLog('[bdris-apply] application failure record error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/bdris-apply/applications — the customer's own records
// (submitted applications only; failure records are admin-side)
router.get('/applications', requireAuth, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, ack_no, applicant_name, created_at, original_pdf_available FROM bdris_applications
       WHERE user_id = $1 AND status = 'submitted' ORDER BY created_at DESC LIMIT 50`,
      [req.user.id]
    );
    res.set('Cache-Control', 'private, no-store');
    const applications = r.rows.map(row => ({
      ...row,
      original_pdf_status: storedOriginalAvailable(row.ack_no) ? 'ready'
        : isOriginalPending(originalFileKey(row.ack_no)) ? 'pending' : 'retry',
    }));
    return res.json({ ok: true, applications });
  } catch (e) {
    safeLog('[bdris-apply] applications list error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/bdris-apply/applications/:ackNo/original — re-download
// one's own stored original Form-1 PDF (past-applications list,
// 2026-11-07). No new charge: this is the already-paid copy the
// engine fetched at submit time — the originalPdfGate already
// allows exactly this re-download (owner + record + flag). Owner
// only: the record must belong to the caller, be submitted, and
// flag the original available — and the file must still be on
// disk as a real PDF. Anything else is a 404 with no entitlement
// detail leaked. The filename is digits-only (storedOriginal
// helper), so a crafted ack can never escape the directory.
async function findOwnedSubmission(userId, ackNo) {
  const r = await db.query(
    `SELECT original_pdf_available FROM bdris_applications
     WHERE user_id = $1 AND status = 'submitted'
     AND (ack_no = $2 OR regexp_replace(ack_no, '\\D', '', 'g') = $2) LIMIT 1`,
    [userId, ackNo]
  );
  return r.rows[0];
}

// A preparation token is bound to one owned application and cannot unlock a download.
router.post('/applications/:ackNo/original-prepare', requireAuth, async (req, res) => {
  try {
    const ackNo = canonicalAckNo(req.params.ackNo);
    if (!/^\d{4,20}$/.test(ackNo || '') || !await findOwnedSubmission(req.user.id, ackNo)) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    res.set('Cache-Control', 'private, no-store');
    const ref = 'bdris-apply-pdf-prep-' + ackNo + '-' + req.user.id;
    return res.json({ prepareToken: mintChargeToken(req.user.id, 'pdf-prep', ref) });
  } catch (e) {
    safeLog('[bdris-apply] prepare original failed:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

async function originalEntitlement(req) {
  const ackNo = canonicalAckNo(req.params.ackNo || '');
  if (!ackNo) return { status: 400, error: 'MISSING_ACK' };
  const owned = await findOwnedSubmission(req.user.id, ackNo);
  if (!owned) return { status: 404, error: 'NOT_FOUND' };
  const fp = storedOriginalPath(ackNo);
  if (!fp || !storedOriginalAvailable(ackNo)) return { status: 404, error: 'FILE_MISSING' };
  if (!owned.original_pdf_available) {
    const ct = req.headers['x-charge-token'] || (req.query && req.query.ct) || null;
    const paid = verifyPdfChargeToken(ct, req.user.id, originalFileKey(ackNo), process.env.JWT_SECRET || '');
    if (!paid) {
      const ref = 'bdris-apply-pdf-pdf-' + ackNo + '-' + req.user.id;
      const receipt = await db.query(
        "SELECT 1 FROM transactions WHERE user_id = $1 AND trxid IN ($2, $3) AND status = 'approved' AND amount < 0 LIMIT 1",
        [req.user.id, ref, ref + ':svc']
      );
      if (!receipt.rows.length) return { status: 404, error: 'PDF_NOT_AVAILABLE' };
    }
  }
  return { ackNo, fp };
}

// GET /api/bdris-apply/applications/:ackNo/original — owner-only
// download of the stored original (no new charge; see entitlement).
router.get('/applications/:ackNo/original', requireAuth, async (req, res) => {
  try {
    const ent = await originalEntitlement(req);
    if (ent.error) return res.status(ent.status).json({ error: ent.error });
    res.set('Cache-Control', 'private, no-store');
    res.download(ent.fp, 'bdris-original-' + originalFileKey(ent.ackNo) + '.pdf');
  } catch (e) {
    safeLog('[bdris-apply] original download error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// POST /api/bdris-apply/applications/:ackNo/original-link — same
// entitlement, returns a short-lived signed URL the browser opens as a
// plain link so the download starts on every device. FILE_MISSING
// tells the page the server has no stored copy yet (fetch it once).
router.post('/applications/:ackNo/original-link', requireAuth, async (req, res) => {
  try {
    const ent = await originalEntitlement(req);
    if (ent.error) return res.status(ent.status).json({ error: ent.error });
    const url = mintOriginalLink(originalFileKey(ent.ackNo), req.user.id);
    if (!url) return res.status(500).json({ error: 'FAILED' });
    return res.json({ ok: true, url });
  } catch (e) {
    safeLog('[bdris-apply] original link error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

// DELETE /api/bdris-apply/applications/:ackNo — customer removes own
router.delete('/applications/:ackNo', requireAuth, async (req, res) => {
  try {
    const r = await db.query(
      `DELETE FROM bdris_applications WHERE user_id = $1
       AND (ack_no = $2 OR regexp_replace(ack_no, '\\D', '', 'g') = $2) RETURNING id`,
      [req.user.id, canonicalAckNo(req.params.ackNo)]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    return res.json({ ok: true });
  } catch (e) {
    safeLog('[bdris-apply] application delete error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

module.exports = router;
