'use strict';

const express = require('express');
const db = require('../db');
const { safeLog } = require('../security');
const { availableFor, payForService } = require('../lib/serviceCredits');
const { serviceAcceptsNewWork } = require('../lib/serviceAvailability');
const router = express.Router();
const operators = { '01': 'Grameenphone', '02': 'Robi', '03': 'Banglalink', '04': 'Teletalk', '07': 'Airtel' };
const radios = new Set(['gsm', 'lte', 'umts', 'cdma']);
const products = Object.freeze({
  cell: { engineId: 'cell-location', endpoint: 'cel-location.php', label: 'Cell Location' },
  cid: { engineId: 'cid-location', endpoint: 'cid-location.php', label: 'CID Location Search' },
});
const apiKey = () => process.env.BDX_CELL_API_KEY?.trim() || process.env.BDX_NID_API_KEY?.trim();
const reject = (status, error) => ({ status, body: { error } });

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

function parseInput(body) {
  const { type = 'cell', mnc, lac, cid, radio, price, idempotencyKey } = body || {};
  if (typeof type !== 'string' || !Object.hasOwn(products, type)
      || typeof mnc !== 'string' || !Object.hasOwn(operators, mnc) || !radios.has(radio)
      || typeof lac !== 'string' || !/^\d{1,5}$/.test(lac) || Number(lac) > 65535
      || typeof cid !== 'string' || !/^\d{1,10}$/.test(cid) || Number(cid) > 268435455
      || !Number.isFinite(price) || price <= 0
      || typeof idempotencyKey !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(idempotencyKey)) return null;
  return { type, mcc: '470', mnc, lac: String(Number(lac)), cid: String(Number(cid)), radio, price, key: 'cell-location:' + idempotencyKey.toLowerCase() };
}

async function service(client, userId, type, lock = false) {
  const { rows } = await client.query(
    `SELECT s.id, s.status, s.type, s.schedule, u.access_enabled,
            COALESCE(u.custom_price, s.price) AS price
       FROM services s LEFT JOIN user_services u ON u.service_id = s.id AND u.user_id = $1
      WHERE s.engine_id = $2${lock ? ' FOR SHARE OF s' : ''}`, [userId, products[type].engineId]);
  if (rows.length !== 1) return null;
  const row = rows[0];
  const price = Number(row.price);
  return row.status === 'active' && row.type === 'automated' && row.access_enabled !== false
    && serviceAcceptsNewWork(row) && Number.isFinite(price) && price > 0 ? { id: row.id, price } : null;
}

function normalizeResponse(payload, input) {
  const r = payload?.response;
  if (payload?.http_status !== 200) return null;
  let latitude = r?.lat;
  let longitude = r?.lon;
  let address = r?.address;
  let accuracy = Number.isFinite(r?.accuracy) && r.accuracy >= 0 ? r.accuracy : null;
  let area = '';
  let addressLevel = '';
  let detail = '';
  if (input.type === 'cid') {
    if (typeof r?.report !== 'string' || r.report.length > 16000) return null;
    const line = label => r.report.split(/\r?\n/).find(value => value.startsWith(label + ':'))?.slice(label.length + 1).trim() || '';
    if (!/^success\b/i.test(line('CID Status'))) return null;
    try {
      const map = new URL(line('Map'));
      if (map.protocol !== 'https:' || !['maps.google.com', 'www.google.com'].includes(map.hostname)) return null;
      const coords = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/.exec(map.searchParams.get('q') || '');
      if (!coords) return null;
      latitude = Number(coords[1]);
      longitude = Number(coords[2]);
    } catch { return null; }
    address = line('Address');
    area = line('Accuracy-Safe Area');
    addressLevel = line('Address Level');
    detail = line('Premise');
    accuracy = null;
  } else if (r?.coords_valid !== true) return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)) return null;
  return {
    type: input.type,
    operator: operators[input.mnc], mcc: input.mcc, mnc: input.mnc,
    lac: input.lac, cid: input.cid, radio: input.radio,
    latitude, longitude, accuracy,
    address: typeof address === 'string' ? address.trim().slice(0, 500) : '',
    area: area.slice(0, 500), addressLevel: addressLevel.slice(0, 100), detail: detail.slice(0, 500),
  };
}

async function lookupTower(input, key) {
  const url = new URL('https://api.bd-x.com/api-portal/api/' + products[input.type].endpoint);
  url.search = new URLSearchParams({ key, mcc: input.mcc, mnc: input.mnc, lac: input.lac, cid: input.cid, radio: input.radio });
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(25000) });
    const body = await response.json();
    const record = response.ok ? normalizeResponse(body, input) : null;
    return { record, uncharged: body?.charged === false && body?.amount === 0 };
  } catch {
    return { record: null, uncharged: false };
  }
}

async function purchase(client, userId, input) {
  const { rows: [lock] } = await client.query(
    "SELECT pg_try_advisory_xact_lock(hashtextextended('cell-location:' || $1, 0)) AS acquired", [userId]);
  if (!lock?.acquired) return reject(409, 'LOOKUP_BUSY');
  // Retain legacy Cell Location subject identifiers for existing replays.
  const tower = [input.mcc, input.mnc, input.lac, input.cid, input.radio].join(':');
  const subject = input.type === 'cell' ? tower : 'cid:' + tower;
  const { rows: [prior] } = await client.query(
    `SELECT id, service_id, idempotency_key, status, data FROM orders WHERE user_id = $1 AND
      (idempotency_key = $2 OR (data->>'cell_subject' = $3 AND created_at >= NOW() - INTERVAL '24 hours'))
      AND data ? 'cell_subject' ORDER BY (idempotency_key = $2) DESC, created_at DESC LIMIT 1`,
    [userId, input.key, subject]);
  if (prior) {
    if (prior.data.cell_subject !== subject) return reject(409, 'IDEMPOTENCY_CONFLICT');
    if (['completed', 'delivered', 'refunded'].includes(prior.status) && prior.data.cell_result) {
      return { status: 200, body: { orderId: prior.id, result: prior.data.cell_result } };
    }
    if (prior.status !== 'failed' || !prior.data.cell_result) return reject(409, 'PROVIDER_RESPONSE_UNCONFIRMED');
  }
  const key = apiKey();
  const option = (key || prior) && await service(client, userId, input.type, true);
  if (!option || (prior && prior.service_id !== option.id)) return reject(403, 'SERVICE_UNAVAILABLE');
  if (option.price !== input.price) return reject(409, 'PRICE_CHANGED');
  const { rows: [user] } = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (!user) return reject(403, 'SERVICE_UNAVAILABLE');
  const credit = await availableFor(client, userId, option.id, { lock: true });
  if (Math.round((Number(user.balance) + credit) * 100) < Math.round(option.price * 100)) return reject(402, 'INSUFFICIENT_BALANCE');
  const upstream = prior ? { record: prior.data.cell_result } : await lookupTower(input, key);
  if (!upstream.record && upstream.uncharged) return reject(422, 'NO_LOCATION');
  const data = { cell_subject: subject, ...(upstream.record ? { cell_result: upstream.record } : {}) };
  const order = prior || (await client.query(
    `INSERT INTO orders (user_id, service_id, status, data, price, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [userId, option.id, 'failed', JSON.stringify(data), 0, input.key])).rows[0];
  if (!upstream.record) return reject(409, 'PROVIDER_RESPONSE_UNCONFIRMED');
  await client.query('SAVEPOINT cell_settlement');
  try {
    await payForService(client, { userId, serviceId: option.id, amount: option.price, ref: 'order-' + (prior?.idempotency_key || input.key) + '-' + userId });
    await client.query("UPDATE orders SET status = 'completed', price = $2, updated_at = NOW() WHERE id = $1", [order.id, option.price]);
    return { status: 200, body: { orderId: order.id, result: upstream.record } };
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT cell_settlement');
    return reject(409, 'PROVIDER_RESPONSE_UNCONFIRMED');
  }
}

router.get('/options', async (req, res) => {
  try {
    const options = await Promise.all(Object.entries(products).map(async ([type, product]) => {
      const option = apiKey() && await service(db, req.user.id, type);
      return { type, label: product.label, price: option ? option.price : null };
    }));
    res.json({ price: options[0].price, options });
  } catch { res.status(500).json({ error: 'LOOKUP_FAILED' }); }
});

router.post('/lookup', async (req, res) => {
  const input = parseInput(req.body);
  if (!input) return res.status(400).json({ error: 'INVALID_INPUT' });
  try {
    const result = await db.withTransaction(client => purchase(client, req.user.id, input));
    res.status(result.status).json(result.body);
  } catch {
    safeLog('[cell-location] lookup failed');
    res.status(500).json({ error: 'LOOKUP_FAILED' });
  }
});

module.exports = router;
