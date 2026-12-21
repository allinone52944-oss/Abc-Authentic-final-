'use strict';

const express = require('express');
const db = require('../db');
const { safeLog } = require('../security');
const { serviceAcceptsNewWork } = require('../lib/serviceAvailability');
const { availableFor, payForService } = require('../lib/serviceCredits');
const { lookupBdxNid } = require('../lib/bdxNidClient');
const { buildAutoNidReportPdf } = require('../lib/autoNidReportPdf');
const { isCompletePdf } = require('../lib/pdfResponse');
const { PDFDocument } = require('pdf-lib');
const { storageKey, fingerprint, encryptReport, decryptReport } = require('../lib/autoNidReportStore');
const { products, engineIds } = require('../lib/autoNidProducts');
const telegramNotify = require('../lib/telegramNotify'); // group notifications (2026-11-28)

// Telegram group notification for an NID server-copy lookup
// (2026-11-28). Fire-and-forget: runs after the charge commits and
// can never fail the lookup (all errors swallowed inside).
// kind 'success' = report delivered; kind 'paid-failure' = paid but no report.
async function telegramNidCopyNotify(userId, type, fee, orderId, kind) {
  try {
    const u = await db.query('SELECT name, phone FROM users WHERE id = $1', [userId]);
    const user = u.rows[0];
    if (!user) return;
    const label = (products[type] && products[type].label) || 'NID Server Copy';
    const params = {
      userName: user.name, userPhone: user.phone,
      serviceLabel: label, fee: Number(fee) || 0, orderId: String(orderId),
    };
    if (kind === 'success') await telegramNotify.notifySuccess(params);
    else await telegramNotify.notifyPaidFailure(params);
  } catch (_) { /* Telegram never fails a lookup */ }
}

const router = express.Router();
const idempotencyPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const normalizeDigits = value => value.trim().replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6));

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

function parseLookup(body) {
  const { type, nid, dob, authorized, price, idempotencyKey, acceptPremiumChargeOnLookup } = body || {};
  if (typeof type !== 'string' || !Object.hasOwn(products, type) || typeof nid !== 'string' || typeof dob !== 'string' ||
      typeof idempotencyKey !== 'string' || !idempotencyPattern.test(idempotencyKey) ||
      authorized !== true || !Number.isFinite(price) || price <= 0) return null;
  const number = normalizeDigits(nid);
  const date = normalizeDigits(dob);
  if (!/^(?:[0-9]{10}|[0-9]{13}|[0-9]{17})$/.test(number) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const time = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date ||
      date < '1900-01-01' || time > Date.now()) return null;
  return {
    type, nid: number, dob: date, price, acceptedPremiumTerms: acceptPremiumChargeOnLookup === true,
    key: 'nid-auto-server-copy:' + idempotencyKey.toLowerCase(),
  };
}

async function loadOptions(client, userId, configured, lockPremium = false) {
  const ids = lockPremium ? [products.backup.engineId, products.premium.engineId] : engineIds;
  const { rows } = await client.query(
    `SELECT s.id, s.engine_id, s.type, s.status, s.schedule, u.access_enabled,
            COALESCE(u.custom_price, s.price) AS price
       FROM services s
       LEFT JOIN user_services u ON u.service_id = s.id AND u.user_id = $1
       WHERE s.engine_id = ANY($2::text[])
       ${lockPremium ? 'ORDER BY s.id FOR SHARE OF s' : ''}`, [userId, ids]
  );
  const byEngine = engineId => {
    const matches = rows.filter(row => row.engine_id === engineId);
    return matches.length === 1 && matches[0].type === 'automated' ? matches[0] : null;
  };
  const enabled = service => service?.status === 'active' && serviceAcceptsNewWork(service);
  const parent = byEngine(products.backup.engineId);
  const allowed = configured && enabled(parent) && parent.access_enabled === true;
  return Object.entries(products).map(([type, { engineId, label }]) => {
    const service = byEngine(engineId);
    const price = Number(service?.price);
    const available = Boolean(allowed && enabled(service) && service.access_enabled !== false && price > 0);
    return { type, label, available, price: available ? price : null, serviceId: service?.id };
  });
}

async function walletBalance(client, userId, lock = false) {
  const sql = lock
    ? 'SELECT balance FROM users WHERE id = $1 FOR UPDATE'
    : 'SELECT balance FROM users WHERE id = $1';
  const { rows } = await client.query(sql, [userId]);
  return Number(rows[0]?.balance || 0);
}

router.get('/options', async (req, res) => {
  try {
    const userId = req.user.id;
    const configured = Boolean(process.env.BDX_NID_API_KEY?.trim() && storageKey());
    const [options, balance] = await Promise.all([loadOptions(db, userId, configured), walletBalance(db, userId)]);
    return res.json({
      options: options.map(({ type, label, available, price }) => ({ type, label, available, price })),
      balance,
    });
  } catch (_) {
    safeLog('[nid-auto-server-copy] options failed');
    return res.status(500).json({ error: 'LOOKUP_FAILED' });
  }
});

const reject = (status, error) => ({ status, body: { error } });
const uncertainLookup = (orderId, providerDebited) => ({
  status: 409,
  body: { error: providerDebited ? 'PROVIDER_DEBITED_NO_REPORT' : 'PROVIDER_CHARGE_UNCERTAIN', orderId },
});
const accepted = (orderId, filename, addressLimited) => ({
  status: 200,
  body: {
    orderId, downloadUrl: '/api/orders/' + orderId + '/documents/' + filename,
    ...(addressLimited ? { addressLimited: true } : {}),
  },
});
const paidFailure = (orderId, price, refunded = false) => ({
  status: 422,
  body: {
    error: 'PREMIUM_CHARGED_NO_REPORT', orderId, chargedAmount: refunded ? 0 : Number(price),
    ...(refunded ? { refunded: true } : {}),
  },
});

async function settlePurchase(client, userId, lookup, option, { hash, reportScope, key, pdf, addressLimited, pending }) {
  const filename = 'nid-' + lookup.type + '-report.pdf';
  const documents = [{ type: 'delivery', filename, originalname: filename, uploaded_by: 'admin', storage: 'auto-nid-report' }];
  const data = { auto_nid_type: lookup.type, auto_nid_report_scope: reportScope };
  if (addressLimited) data.auto_nid_address_limited = true;
  let orderId;
  if (pending) {
    const { rows: [order] } = await client.query(
      `UPDATE orders SET status = 'completed', data = $3, price = $4, documents = $5, updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND status = 'failed' RETURNING id`,
      [pending.id, userId, JSON.stringify(data), option.price, JSON.stringify(documents)]
    );
    if (!order) throw new Error('Recovery order unavailable');
    orderId = order.id;
  } else {
    const { rows: [order] } = await client.query(
      `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key, documents)
         VALUES ($1, $2, $7, $3, $4, $5, $6) RETURNING id`,
      [userId, option.serviceId, JSON.stringify(data), option.price, lookup.key, JSON.stringify(documents), 'completed']
    );
    orderId = order.id;
  }
  await client.query(
    'INSERT INTO auto_nid_reports (order_id, request_hash, filename, encrypted_pdf) VALUES ($1, $2, $3, $4)',
    [orderId, hash, filename, encryptReport(key, orderId, pdf)]
  );
  await payForService(client, {
    userId, serviceId: option.serviceId, amount: option.price,
    ref: 'order-' + (pending?.idempotency_key || lookup.key) + '-' + userId,
  });
  if (pending) await client.query('DELETE FROM auto_nid_pending_reports WHERE order_id = $1', [orderId]);
  const out = accepted(orderId, filename, addressLimited);
  out.fresh = true;
  return out;
}

const pdfFailure = (orderId, retryFromSavedData = false) => ({
  status: 424,
  body: { error: 'PDF_GENERATION_FAILED', orderId, ...(retryFromSavedData ? { retryFromSavedData } : {}) },
});

async function recordUndeliveredLookup(client, userId, lookup, option, hash, subjectHash, key, record, providerDebited = false) {
  const { rows: [order] } = await client.query(
    `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key, documents)
       VALUES ($1, $2, $7, $3, $4, $5, $6) RETURNING id`,
    [userId, option.serviceId, JSON.stringify({
      auto_nid_type: lookup.type,
      auto_nid_request_hash: hash,
      auto_nid_uncertain_subject: subjectHash,
      ...(providerDebited ? { auto_nid_provider_debited: true } : {}),
      ...(record ? { auto_nid_pdf_failed: true } : {}),
    }), 0, lookup.key, '[]', 'failed']
  );
  if (record) {
    const source = { ...record, portrait: record.portrait?.toString('base64') };
    await client.query('INSERT INTO auto_nid_pending_reports (order_id, encrypted_record) VALUES ($1, $2)', [
      order.id, encryptReport(key, 'nid-pending:' + order.id, Buffer.from(JSON.stringify(source))),
    ]);
    return pdfFailure(order.id, true);
  }
  return { status: 424, body: { error: providerDebited ? 'PROVIDER_DEBITED_NO_REPORT' : 'PROVIDER_RESPONSE_UNCONFIRMED', orderId: order.id } };
}

async function renderReport(input) {
  const pdf = await buildAutoNidReportPdf(input);
  if (!isCompletePdf(pdf)) throw new Error('Incomplete report PDF');
  const document = await PDFDocument.load(pdf);
  if (document.getPageCount() === 0) throw new Error('Empty report PDF');
  return pdf;
}

async function deliver(client, userId, lookup, apiKey, key) {
  // A single in-flight purchase per account also covers retries using a fresh request key.
  const lock = await client.query(
    "SELECT pg_try_advisory_xact_lock(hashtextextended('nid-auto-server-copy:' || $1, 0)) AS acquired",
    [String(userId)]
  );
  if (!lock.rows[0]?.acquired) return reject(409, 'LOOKUP_BUSY');
  const hash = fingerprint(key, userId, lookup);
  const reportScope = fingerprint(key, userId, { ...lookup, type: 'report-scope:' + lookup.type, price: 0 });
  const subjectHash = fingerprint(key, userId, { ...lookup, type: 'uncertain-provider-debit', price: 0 });
  const prior = await client.query(
    `SELECT o.id, o.status, o.price, o.service_id, o.idempotency_key, r.filename, p.encrypted_record,
            COALESCE(r.request_hash::text, o.data->>'auto_nid_request_hash') AS request_hash,
            o.data->>'auto_nid_paid_failure' = 'true' AS paid_failure,
            o.data->>'auto_nid_pdf_failed' = 'true' AS pdf_failed,
            o.data->>'auto_nid_uncertain_subject' IS NOT NULL AS charge_uncertain,
            o.data->>'auto_nid_provider_debited' = 'true' AS provider_debited,
            o.data->>'auto_nid_address_limited' = 'true' AS address_limited
       FROM orders o
       LEFT JOIN auto_nid_reports r ON r.order_id = o.id
       LEFT JOIN auto_nid_pending_reports p ON p.order_id = o.id
       WHERE o.user_id = $1 AND o.idempotency_key = $2`, [userId, lookup.key]
  );
  let pending;
  if (prior.rows.length) {
    const row = prior.rows[0];
    if (row.request_hash !== hash) return reject(409, 'IDEMPOTENCY_CONFLICT');
    if (row.pdf_failed) {
      if (!row.encrypted_record || row.status !== 'failed') return pdfFailure(row.id);
      pending = row;
    } else if (row.charge_uncertain) return uncertainLookup(row.id, row.provider_debited);
    if (row.paid_failure) return paidFailure(row.id, row.price, row.status === 'refunded');
    if (['completed', 'delivered', 'refunded'].includes(row.status)) {
      return row.filename ? accepted(row.id, row.filename, row.address_limited)
        : { status: 409, body: { error: 'REPORT_UNAVAILABLE', orderId: row.id } };
    }
    if (!pending) return reject(409, 'SERVICE_UNAVAILABLE');
  }

  if (!pending) {
    // A reload can lose the browser's key after the report was committed.
    const { rows: [recent] } = await client.query(
      `SELECT o.id, r.filename, o.data->>'auto_nid_address_limited' = 'true' AS address_limited
         FROM orders o
         JOIN auto_nid_reports r ON r.order_id = o.id
        WHERE o.user_id = $1 AND (r.request_hash = $2 OR o.data->>'auto_nid_report_scope' = $3)
          AND o.status IN ('completed', 'delivered')
          AND GREATEST(o.created_at, o.updated_at) >= NOW() - INTERVAL '24 hours'
        ORDER BY GREATEST(o.created_at, o.updated_at) DESC
        LIMIT 1`, [userId, hash, reportScope]
    );
    if (recent) return accepted(recent.id, recent.filename, recent.address_limited);

    const { rows: [row] } = await client.query(
      `SELECT o.id, o.service_id, o.idempotency_key, o.status, p.encrypted_record,
              o.data->>'auto_nid_request_hash' AS request_hash,
              o.data->>'auto_nid_provider_debited' = 'true' AS provider_debited,
              o.data->>'auto_nid_paid_failure' = 'true' AS paid_failure,
              o.data->>'auto_nid_pdf_failed' = 'true' AS pdf_failed
        FROM orders o LEFT JOIN auto_nid_pending_reports p ON p.order_id = o.id
        WHERE o.user_id = $1 AND o.status IN ('failed', 'refunded')
          AND COALESCE(o.data->>'auto_nid_uncertain_subject', o.data->>'auto_nid_paid_subject') = $2
          AND (p.order_id IS NOT NULL OR o.created_at >= NOW() - INTERVAL '24 hours')
        ORDER BY o.created_at DESC LIMIT 1`, [userId, subjectHash]
    );
    if (row) {
      if (row.pdf_failed) {
        if (!row.encrypted_record || row.status !== 'failed') return pdfFailure(row.id);
        // The subject fingerprint binds the saved source to this account,
        // product, NID and date of birth, independently of the quoted price.
        // A fresh key can recover it after the user accepts the current price.
        pending = row;
      } else if (row.paid_failure) {
        return { status: 409, body: { error: 'PREVIOUS_PAID_REPORT_FAILURE', orderId: row.id } };
      } else {
        return uncertainLookup(row.id, row.provider_debited);
      }
    }
  }

  const premium = lookup.type === 'premium';
  if (premium && !lookup.acceptedPremiumTerms) return reject(409, 'PREMIUM_TERMS_CHANGED');
  // Premium locks the quoted service and wallet before the upstream request.
  const selectOption = async () => (await loadOptions(client, userId, Boolean(apiKey) || Boolean(pending), premium))
    .find(option => option.type === lookup.type);
  const option = await selectOption();
  if (!option.available) return reject(403, 'SERVICE_UNAVAILABLE');
  if (option.price !== lookup.price || (pending && pending.service_id !== option.serviceId)) return reject(409, 'PRICE_CHANGED');
  const balance = await walletBalance(client, userId, premium);
  const credit = premium
    ? await availableFor(client, userId, option.serviceId, { lock: true })
    : await availableFor(client, userId, option.serviceId);
  if (Math.round((balance + credit) * 100) < Math.round(option.price * 100)) return reject(402, 'INSUFFICIENT_BALANCE');

  let record;
  if (pending) {
    try {
      record = JSON.parse(decryptReport(key, 'nid-pending:' + pending.id, pending.encrypted_record).toString('utf8'));
      if (record.portrait) record.portrait = Buffer.from(record.portrait, 'base64');
    } catch {
      safeLog('[nid-auto-server-copy] saved report record could not be read');
      return pdfFailure(pending.id);
    }
  } else {
    try {
      record = await lookupBdxNid({ type: lookup.type, nid: lookup.nid, dob: lookup.dob, apiKey });
    } catch (err) {
      if (err.providerCharged === false || (err.confirmedEmptyResult === true && err.providerCharged !== true)) {
        return err.code === 'record_not_found'
          ? reject(422, 'RECORD_NOT_FOUND') : reject(424, 'PROVIDER_NOT_CHARGED');
      }
      if (err.providerCharged === true || (err.reason && err.providerCharged === undefined)) {
        return recordUndeliveredLookup(client, userId, lookup, option, hash, subjectHash, key, undefined, err.providerCharged === true);
      }
      throw err;
    }
  }

  let pdf;
  try {
    pdf = await renderReport({ type: lookup.type, label: option.label, record });
  } catch (err) {
    safeLog('[nid-auto-server-copy] primary PDF creation failed after verification', lookup.type);
    try {
      pdf = await renderReport({ type: lookup.type, label: option.label, record, useBasicLayout: true });
    } catch (fallbackError) {
      safeLog('[nid-auto-server-copy] fallback PDF creation failed after verification', lookup.type);
      return pending ? pdfFailure(pending.id, true)
        : recordUndeliveredLookup(client, userId, lookup, option, hash, subjectHash, key, record);
    }
  }
  if (!premium) {
    const latestOption = await selectOption();
    const unavailable = !latestOption.available || latestOption.serviceId !== option.serviceId;
    if (unavailable || latestOption.price !== option.price) {
      const saved = pending ? pdfFailure(pending.id, true)
        : await recordUndeliveredLookup(client, userId, lookup, option, hash, subjectHash, key, record);
      return {
        status: unavailable ? 403 : 409,
        body: { ...saved.body, error: unavailable ? 'SERVICE_UNAVAILABLE' : 'PRICE_CHANGED' },
      };
    }
  }
  const addressLimited = premium && (!record.presentAddress || !record.permanentAddress);
  // Preserve the verified source if a PDF write or wallet transaction fails.
  // Rolling back the savepoint also removes any partial order or wallet debit.
  await client.query('SAVEPOINT auto_nid_settlement');
  try {
    return await settlePurchase(client, userId, lookup, option, { hash, reportScope, key, pdf, addressLimited, pending });
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT auto_nid_settlement');
    safeLog('[nid-auto-server-copy] report settlement failed after verification', lookup.type);
    return pending ? pdfFailure(pending.id, true)
      : recordUndeliveredLookup(client, userId, lookup, option, hash, subjectHash, key, record);
  }
}

router.post('/lookup', async (req, res) => {
  const lookup = parseLookup(req.body);
  if (!lookup) return res.status(400).json({ error: 'INVALID_INPUT' });
  const key = storageKey();
  if (!key) return res.status(403).json({ error: 'SERVICE_UNAVAILABLE' });
  try {
    const apiKey = process.env.BDX_NID_API_KEY?.trim();
    const result = await db.withTransaction(client => deliver(client, req.user.id, lookup, apiKey, key));
    // Telegram: fresh charge only (replays carry no fresh flag).
    if (result.fresh && result.body && result.body.orderId) {
      if (result.status === 200) telegramNidCopyNotify(req.user.id, lookup.type, lookup.price, result.body.orderId, 'success').catch(() => {});
    }
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.code === 'record_not_found') return res.status(422).json({ error: 'RECORD_NOT_FOUND' });
    if (e.code === 'provider_unavailable') return res.status(424).json({ error: 'PROVIDER_UNAVAILABLE' });
    if (e.message === 'INSUFFICIENT_BALANCE') return res.status(402).json({ error: 'INSUFFICIENT_BALANCE' });
    safeLog('[nid-auto-server-copy] purchase failed');
    return res.status(500).json({ error: 'LOOKUP_FAILED' });
  }
});

module.exports = router;
