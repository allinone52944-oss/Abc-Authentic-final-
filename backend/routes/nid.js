// ============================================================
// All In One (Abc Authentic) - NID Replica engine routes
// Mounted at /api/nid-engine (JWT auth + rate limit at mount).
//
// POST /api/nid-engine/extract  (multipart, field "pdf") → { jobId, fields, images }
// GET  /api/nid-engine/price    → { ok, allowed, price, balance }
// POST /api/nid-engine/build    (JSON { jobId, fields })   → application/pdf (atomic wallet debit)
// ============================================================
const express = require('express');
const { runPdfJob, sendPdfBusy } = require('../../engines/shared/pdf-work');
const { requireAuth } = require('../auth');
const { safeLog, uploadMiddleware, safeJsonArray } = require('../security');
const db = require('../db');
const serviceCredits = require('../lib/serviceCredits');
const { alertMissingPrice } = require('../lib/missingPriceAlert');
const wa = require('../utils/whatsapp');
const push = require('../utils/push');
const telegramNotify = require('../lib/telegramNotify'); // group notifications (2026-11-28)
const nidAdapter = require('../../engines/nid-replica/adapter');

// Telegram group notification for a completed card build
// (2026-11-28). Fire-and-forget: runs after the order commits and
// can never fail the build (all errors swallowed inside). This is
// a notification call only — no engine, barcode, or output logic
// is touched.
async function telegramSuccessNotify(userId, serviceLabel, fee, orderId) {
  try {
    const u = await db.query('SELECT name, phone FROM users WHERE id = $1', [userId]);
    const user = u.rows[0];
    if (!user) return;
    await telegramNotify.notifySuccess({
      userName: user.name, userPhone: user.phone,
      serviceLabel, fee: Number(fee) || 0, orderId: String(orderId),
    });
  } catch (_) { /* Telegram never fails a build */ }
}

const router = express.Router();

const upload = uploadMiddleware(() => ({ allowed: ['pdf'], max_mb: 20 }));
const pdfOnly = upload.single('pdf');

function multerError(err, req, res, next) {
  if (err) {
    const code = err.code === 'LIMIT_FILE_SIZE' ? 'PDF_TOO_LARGE'
      : err.message === 'FILE_TYPE_NOT_ALLOWED' ? 'NOT_A_PDF'
      : 'UPLOAD_FAILED';
    return res.status(400).json({ error: code });
  }
  next();
}

async function getNidServicePrice(userId) {
  const r = await db.query(
    `SELECT id, price FROM services WHERE engine_id = 'nid-replica' AND status = 'active' LIMIT 1`
  );
  if (!r.rows.length) {
    // Audit #17 — no active price row: the service runs free.
    // Price 0 is the design decision, so the gate stays open;
    // the admin is alerted (throttled, once per engine per hour).
    alertMissingPrice(db, 'nid-replica');
    return { allowed: true, price: 0, serviceId: null };
  }
  const service = r.rows[0];
  const serviceId = service.id;
  const basePrice = Number(service.price) || 0;

  const ov = await db.query(
    `SELECT custom_price, access_enabled FROM user_services WHERE user_id = $1 AND service_id = $2 LIMIT 1`,
    [userId, serviceId]
  );
  if (ov.rows.length) {
    if (ov.rows[0].access_enabled === false) {
      return { allowed: false, price: 0, serviceId };
    }
    const cp = ov.rows[0].custom_price;
    return {
      allowed: true,
      price: cp !== null && cp !== undefined ? Number(cp) : basePrice,
      serviceId
    };
  }
  return { allowed: true, price: basePrice, serviceId };
}

router.get('/price', requireAuth, async (req, res) => {
  try {
    const { allowed, price, serviceId } = await getNidServicePrice(req.user.id);
    const u = await db.query('SELECT balance FROM users WHERE id = $1', [req.user.id]);
    const balance = u.rows[0] ? Number(u.rows[0].balance) : 0;
    res.json({ ok: true, allowed, price, balance, serviceId });
  } catch (e) {
    safeLog('[nid-engine] price error:', e.message);
    res.status(500).json({ error: 'PRICE_CHECK_FAILED' });
  }
});

router.post('/extract', requireAuth, pdfOnly, multerError, async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'NO_FILE' });
    }
    const r = await nidAdapter.extractFields(req.file.buffer, req.user.id);
    if (!r.ok) {
      // No charge exists at this stage and the customer is
      // looking at the error on the page — a WhatsApp for every
      // bad scan would spam retries. The admins get a push so a
      // pattern of extract failures (engine trouble) is visible.
      push.notifyAdmins(db, '⚠️ NID তথ্য তোলা ব্যর্থ',
        'একটি NID PDF থেকে তথ্য তোলা যায়নি (' + String(r.error || 'EXTRACT_ERROR') + ')।', '/admin.html').catch(() => {});
      // Blank-card gate: tell the customer the real reason, not a
      // generic failure — no core data was found in the PDF.
      const body = { error: r.error };
      if (r.error === 'NO_CORE_DATA') body.message = nidAdapter.NO_CORE_DATA_MESSAGE;
      return res.status(422).json(body);
    }
    res.json({ ok: true, jobId: r.jobId, fields: r.fields, images: r.images });
  } catch (e) {
    safeLog('[nid-engine] extract route error:', e.message);
    res.status(500).json({ error: 'EXTRACT_FAILED' });
  }
});

router.post('/build', requireAuth, async (req, res) => {
  try {
    const { jobId, fields, images } = req.body || {};
    if (!jobId || !fields || typeof fields !== 'object') {
      return res.status(400).json({ error: 'INVALID_REQUEST' });
    }

    const { allowed, price, serviceId } = await getNidServicePrice(req.user.id);
    if (!allowed) {
      return res.status(403).json({
        error: 'SERVICE_ACCESS_DISABLED',
        message: 'এই সেবায় আপনার প্রবেশাধিকার স্থগিত রয়েছে।'
      });
    }

    if (price > 0) {
      const u = await db.query('SELECT balance FROM users WHERE id = $1', [req.user.id]);
      const balance = u.rows[0] ? Number(u.rows[0].balance) : 0;
      const lockedCredit = await serviceCredits.availableFor(db, req.user.id, serviceId);
      if (balance + lockedCredit < price) {
        return res.status(402).json({
          error: 'INSUFFICIENT_BALANCE',
          message: `পর্যাপ্ত ব্যালেন্স নেই। কার্ড তৈরি করতে ৳${price} প্রয়োজন, বর্তমান ব্যালেন্স ৳${balance}।`,
          required: price,
          balance
        });
      }
    }

    const r = await runPdfJob(res, () => nidAdapter.buildCard(jobId, fields, images, req.user.id));
    if (!r.ok) {
      const status = r.error === 'JOB_NOT_FOUND' ? 404 : r.error === 'NOT_YOUR_JOB' ? 403 : 422;
      // A real build failure (not a stale/foreign job id): the
      // card is built BEFORE any charge, so no money was taken —
      // tell the customer on WhatsApp and push the admins
      // (premium failure flow, 2026-10-22).
      if (status === 422) {
        wa.notifyServiceFailed(db, req.user.id, 'এনআইডি কার্ড',
          'কার্ড তৈরি করা যায়নি',
          'কিছুক্ষণ পর আবার চেষ্টা করুন। সহায়তা লাগলে আমাদের সাপোর্টে যোগাযোগ করুন।').catch(() => {});
        push.notifyUser(db, req.user.id, '❌ NID কার্ড তৈরি ব্যর্থ',
          'আপনার NID কার্ডটি তৈরি করা যায়নি — কোনো টাকা কাটা হয়নি।', '/nid-replica.html').catch(() => {});
        push.notifyAdmins(db, '❌ NID কার্ড তৈরি ব্যর্থ',
          'একটি NID কার্ড তৈরি করা যায়নি (' + String(r.error || 'BUILD_ERROR') + ') — কোনো চার্জ কাটা হয়নি।', '/admin.html').catch(() => {});
      }
      // Blank-card gate: the customer sees the real reason in the UI.
      const body = { error: r.error };
      if (r.error === 'NO_CORE_DATA') body.message = nidAdapter.NO_CORE_DATA_MESSAGE;
      return res.status(status).json(body);
    }

    const nid = String(fields?.['ID NO:'] ?? '').trim()
      .replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09E6))
      .replace(/[\s-]/g, '');
    const downloadName = /^\d{10}$|^\d{13}$|^\d{17}$/.test(nid) ? nid + '.pdf' : 'nid-card.pdf';

    if (price > 0) {
      const ref = 'nid-card-' + jobId;
      const alreadyPaid = await db.query(
        `SELECT 1 FROM transactions WHERE user_id = $1 AND trxid IN ($2, $3) AND status = 'approved' LIMIT 1`,
        [req.user.id, ref, ref + ':svc']
      );

      if (!alreadyPaid.rows.length) {
        try {
          await db.withTransaction((client) => serviceCredits.payForService(client, {
            userId: req.user.id, serviceId, amount: Math.abs(price), ref,
          }));
          safeLog('[nid-engine] charged', price, 'for user', req.user.id, 'job', jobId);

                  } catch (e) {
          if (/INSUFFICIENT_BALANCE/.test(e.message)) {
            return res.status(402).json({
              error: "INSUFFICIENT_BALANCE",
              message: "পর্যাপ্ত ব্যালেন্স নেই। অনুগ্রহ করে ওয়ালেট রিচার্জ করুন।"
            });
          }
          if (!/DUPLICATE_TRANSACTION/.test(e.message)) {
            throw e;
          }
        }
      }
    }

    if (serviceId) {
      // The orders idempotency index (migration 019) is PARTIAL
      // (WHERE idempotency_key IS NOT NULL), so the conflict target must
      // repeat that predicate — without it PostgreSQL cannot infer the
      // index and the insert errors out ("there is no unique or exclusion
      // constraint matching the ON CONFLICT specification"), which is
      // why no NID order was ever recorded in production.
      const ins = await db.query(
        `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
         VALUES ($1, $2, 'completed', $3, $4, $5)
         ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [req.user.id, serviceId, JSON.stringify(fields || {}), price, 'nid-' + jobId]
      ).catch(e => { safeLog('[nid-engine] order record insert error:', e.message); return null; });
      // First build of this job (a fresh order row) → WhatsApp
      // confirmation. Re-downloads of the same job stay silent.
      if (ins && ins.rows.length) {
        wa.notifyServiceCompleted(db, req.user.id, 'এনআইডি কার্ড').catch(() => {});
        push.notifyUser(db, req.user.id, '✅ NID কার্ড তৈরি হয়েছে',
          'আপনার NID কার্ডটি তৈরি হয়েছে — ইতিহাস থেকে যেকোনো সময় ডাউনলোড করতে পারবেন।', '/history.html').catch(() => {});
        push.notifyAdmins(db, '✅ NID কার্ড তৈরি হয়েছে',
          `একটি NID কার্ড সফলভাবে তৈরি হয়েছে — চার্জ ৳${price}।`, '/admin.html').catch(() => {});
        // Telegram: same event to the group (async, non-blocking).
        telegramSuccessNotify(req.user.id, 'এনআইডি কার্ড', price, ins.rows[0].id).catch(() => {});
      }
    }

    // ডেলিভারি কপি: তৈরি PDF-টা অর্ডারের ডেলিভারি ফাইল হিসেবে সার্ভারে
    // জমা থাকে — গ্রাহক ইতিহাস থেকে যেকোনো সময় আবার নামাতে পারবেন।
    // জমা ব্যর্থ হলেও মূল PDF পাঠানো আটকায় না।
    if (serviceId) {
      try {
        const ord = await db.query(
          'SELECT id, documents FROM orders WHERE user_id = $1 AND idempotency_key = $2',
          [req.user.id, 'nid-' + jobId]
        );
        if (ord.rows.length) {
          const fn = 'delivery-nid-' + String(jobId).replace(/[^a-zA-Z0-9-]/g, '') + '.pdf';
          const docs = safeJsonArray(ord.rows[0].documents);
          if (!docs.some(d => d && d.filename === fn)) {
            const fsx = require('fs');
            const pathx = require('path');
            const dir = '/opt/all-in-one-abc-authentic/uploads/orders';
            fsx.mkdirSync(dir, { recursive: true });
            fsx.writeFileSync(pathx.join(dir, fn), r.pdfBuffer);
            docs.push({
              type: 'delivery', filename: fn, originalname: downloadName,
              uploaded_at: new Date().toISOString(), uploaded_by: 'admin',
            });
            await db.query('UPDATE orders SET documents = $1 WHERE id = $2', [JSON.stringify(docs), ord.rows[0].id]);
          }
        } else {
          // Never skip silently — a missing order row is exactly how the
          // partial-index insert failure hid in production for days.
          safeLog('[nid-engine] delivery copy skipped: order row missing for job', jobId);
        }
      } catch (e) { safeLog('[nid-engine] delivery copy store error:', e.message); }
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.setHeader('Content-Length', r.pdfBuffer.length);
    res.send(r.pdfBuffer);
  } catch (e) {
    if (sendPdfBusy(res, e)) return;
    safeLog('[nid-engine] build route error:', e.message);
    // Admin-only alert: at this layer the charge state is not
    // certain enough to word a customer message — an operator
    // should look.
    push.notifyAdmins(db, '⚠️ NID build সার্ভার ত্রুটি',
      'NID build রাউটে সার্ভার ত্রুটি: ' + String(e.message || '').slice(0, 120), '/admin.html').catch(() => {});
    res.status(500).json({ error: 'BUILD_FAILED' });
  }
});

module.exports = router;
