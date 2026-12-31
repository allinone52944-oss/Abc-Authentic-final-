// Route tests for backend/lib/engineChargeGate.js (2026-10-30 charge gate
// for the birth-certificate and death-final engines).
//
// The gate is tested with a fake downstream (standing in for the engine
// proxy) and mocked db/serviceCredits — no real portal calls, no real
// money. Money rules under test (same discipline as land/qr-verify):
//   - charged ONLY on a successful verification (record found)
//   - failed verify / session error -> no charge, response forwarded
//   - insufficient balance blocks BEFORE any portal lookup, and a
//     charge failure after success withholds the record (402, no leak)
//   - retry of the same attempt (same idempotency_key) never charges
//     twice
//   - preview/PDF without a charged attempt -> 402 before the engine
//     runs; with a charged attempt -> through, no second charge
//   - captcha stays free; unknown engine paths are blocked at the mount
jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../lib/serviceCredits', () => ({
  payForService: jest.fn(),
  availableFor: jest.fn(),
}));

jest.mock('../../lib/telegramNotify', () => ({
  notifyManualCharge: jest.fn(async () => true),
  notifyVerify: jest.fn(async () => true),
}));

const express = require('express');
const request = require('supertest');
const db = require('../../db');
const serviceCredits = require('../../lib/serviceCredits');
const telegramNotify = require('../../lib/telegramNotify');
const {
  chargeGate, isVerifySuccess, policyFor,
  mintRenderToken, verifyRenderToken, RENDER_TOKEN_HEADER, applyStoredBirthIdentity,
} = require('../../lib/engineChargeGate');

const ENGINE = 'birth-final';
const MOUNT = '/api/bdris-engine';

// Fake downstream: mimics the engine proxy. `mode` controls the verify
// response; preview/captcha always succeed. Counts calls so tests can
// prove the engine was (or was not) reached. `tokens` collects the
// render-token header the gate attaches (audit #5).
function downstream(mode, calls, tokens) {
  return (req, res) => {
    calls.push(req.url);
    if (tokens && req.headers[RENDER_TOKEN_HEADER]) tokens.push(req.headers[RENDER_TOKEN_HEADER]);
    if (req.url === '/api/verify') {
      if (mode === 'success') {
        return res.json({ success: true, data: { brn: '19900101123456789', nameEn: 'Test Person' } });
      }
      if (mode === 'partial') {
        return res.json({ success: true, data: { brn: '19900101123456789', nameEn: '', office2: '' } });
      }
      if (mode === 'empty') {
        return res.json({ success: true, data: {} });
      }
      if (mode === 'session-error') {
        return res.status(400).json({ success: false, error: 'Session expired.' });
      }
      return res.json({ success: false, error: 'No record found' });
    }
    if (req.url === '/api/captcha') {
      return res.json({ success: true, image: 'data:image/png;base64,xx', sessionId: 'sess-1' });
    }
    if (req.url === '/generate-pdf' || req.url === '/api/manual-pdf') {
      return res.type('application/pdf').send(Buffer.from('%PDF-1.4 fixture'));
    }
    return res.json({ success: true, html: '<h1>cert</h1>' });
  };
}

function appWith({ mode = 'success', authed = true, engine = ENGINE, mount = MOUNT, kind = 'birth' } = {}) {
  const calls = [];
  const tokens = [];
  const a = express();
  a.use(express.json());
  if (authed) a.use((req, _res, next) => { req.user = { id: 'u1', role: 'user' }; next(); });
  a.use(mount, chargeGate(engine, kind, mount, { db, serviceCredits }), downstream(mode, calls, tokens));
  return { app: a, calls, tokens };
}

// Route db answers per test. `opts`: serviceRow (null = no row),
// balance, alreadyPaid, chargedOrder.
function routeDb({ serviceRow = { id: 7, price: 100 }, balance = 1000, alreadyPaid = false, chargedOrder = false } = {}) {
  db.__routeQuery([
    ['FROM services', serviceRow ? [serviceRow] : []],
    ['FROM user_services', []],
    ['FROM users', [{ balance }]],
    ['FROM transactions', alreadyPaid ? [{ '1': 1 }] : []],
    ['FROM orders', chargedOrder ? [{ '1': 1 }] : []],
  ]);
  serviceCredits.availableFor.mockResolvedValue(0);
  serviceCredits.payForService.mockResolvedValue({ paidFromBalance: 100, newBalance: 900 });
}

beforeEach(() => {
  db.__reset();
  jest.clearAllMocks();
});

describe('pure helpers', () => {
  test('verify success needs 200 + success:true + brn/nameEn', () => {
    expect(isVerifySuccess(200, { success: true, data: { brn: '1' } })).toBe(true);
    expect(isVerifySuccess(200, { success: true, data: { nameEn: 'X' } })).toBe(true);
    expect(isVerifySuccess(200, { success: false, error: 'No record' })).toBe(false);
    expect(isVerifySuccess(400, { success: false })).toBe(false);
    expect(isVerifySuccess(200, { success: true, data: {} })).toBe(false);
  });
  test('policy: captcha free, verify charges, render needs proof, other blocked', () => {
    expect(policyFor('birth', '/api/captcha', 'GET')).toBe('free');
    expect(policyFor('birth', '/api/solve-captcha', 'POST')).toBe('free');
    expect(policyFor('birth', '/api/verify', 'POST')).toBe('verify');
    expect(policyFor('birth', '/api/altcha-challenge', 'GET')).toBe('free');
    expect(policyFor('birth', '/api/manual-preview', 'POST')).toBe('manual');
    expect(policyFor('birth', '/api/manual-pdf', 'POST')).toBe('render');
    expect(policyFor('death', '/api/manual-preview', 'POST')).toBe('blocked');
    expect(policyFor('birth', '/api/preview', 'POST')).toBe('render');
    expect(policyFor('birth', '/generate-pdf', 'POST')).toBe('render');
    expect(policyFor('death', '/api/pdf', 'POST')).toBe('render');
    expect(policyFor('birth', '/api/records', 'GET')).toBe('blocked');
    expect(policyFor('death', '/api/birth-debug', 'GET')).toBe('blocked');
  });
});

describe('charge gate', () => {
  test('no login -> 401, engine not reached', async () => {
    routeDb();
    const { app, calls } = appWith({ authed: false });
    const r = await request(app).post('/api/bdris-engine/api/verify').send({ idempotency_key: 'k1' });
    expect(r.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test('death verification without a fee still works free of charge', async () => {
    routeDb({ serviceRow: null });
    const mount = '/api/death-engine';
    const { app } = appWith({ engine: 'death-final', mount, kind: 'death' });
    const r = await request(app).post(mount + '/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-free' });
    expect(r.status).toBe(200);
    expect(r.body.data.brn).toBe('19900101123456789');
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test.each([null, { id: 7, price: 0 }])('birth verification and unpaid PDF require a configured fee (%j)', async serviceRow => {
    routeDb({ serviceRow });
    const { app, calls } = appWith();
    for (const path of ['/api/verify', '/api/preview', '/generate-pdf']) {
      const r = await request(app).post(MOUNT + path).send({ idempotency_key: 'k-unpaid' });
      expect(r.status).toBe(503);
      expect(r.body.error).toBe('SERVICE_PRICE_UNAVAILABLE');
    }
    expect(calls).toHaveLength(0);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('partial birth record is charged before form data arrives; PDF uses the same payment', async () => {
    routeDb();
    const { app } = appWith({ mode: 'partial' });
    const r = await request(app).post(MOUNT + '/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-partial' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ brn: '19900101123456789', nameEn: '', office2: '' });
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
    expect(serviceCredits.payForService.mock.calls[0][1]).toMatchObject({ amount: 100, ref: 'birth-final-k-partial' });

    routeDb({ alreadyPaid: true, chargedOrder: true });
    const pdf = await request(app).post(MOUNT + '/generate-pdf')
      .send({ ...r.body.data, idempotency_key: 'k-partial' });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
  });

  test('empty birth verification success cannot open the form or charge the account', async () => {
    routeDb();
    const { app } = appWith({ mode: 'empty' });
    const r = await request(app).post(MOUNT + '/api/verify').send({ idempotency_key: 'k-empty' });
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ success: false, error: 'NO_VERIFIED_RECORD' });
    expect(r.body.data).toBeUndefined();
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('a previously paid birth attempt can render after its fee is removed', async () => {
    routeDb({ serviceRow: null, chargedOrder: true });
    const { app } = appWith({ mode: 'success' });
    const r = await request(app).post(MOUNT + '/generate-pdf').send({ idempotency_key: 'k-paid' });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('price >0 + verify success -> exactly one charge, record forwarded', async () => {
    routeDb();
    const { app } = appWith({ mode: 'success' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-pay' });
    expect(r.status).toBe(200);
    expect(r.body.data.nameEn).toBe('Test Person');
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
    const args = serviceCredits.payForService.mock.calls[0][1];
    expect(args.userId).toBe('u1');
    expect(args.amount).toBe(100);
    expect(args.ref).toBe('birth-final-k-pay');
  });

  test('retry same attempt key -> forwarded, no second charge', async () => {
    routeDb({ alreadyPaid: true, chargedOrder: true });
    const { app } = appWith({ mode: 'success' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-pay' });
    expect(r.status).toBe(200);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('re-verify of a REFUNDED attempt -> 402 CHARGE_REQUIRED, record withheld, no new charge', async () => {
    // The original transaction exists (already-paid path, so no new
    // charge), the order row survives as 'refunded' — the old code
    // forwarded the record anyway. The status lookup must come
    // first: 'FROM orders' also matches it, so order matters.
    db.__routeQuery([
      ['SELECT status FROM orders', { rows: [{ status: 'refunded' }] }],
      ['FROM services', [{ id: 7, price: 100 }]],
      ['FROM user_services', []],
      ['FROM users', [{ balance: 1000 }]],
      ['FROM transactions', [{ '1': 1 }]],
      ['FROM orders', []],
    ]);
    serviceCredits.availableFor.mockResolvedValue(0);
    const { app } = appWith({ mode: 'success' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-ref' });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe('CHARGE_REQUIRED');
    expect(JSON.stringify(r.body)).not.toContain('19900101123456789');
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('verify failure -> forwarded, no charge', async () => {
    routeDb();
    const { app } = appWith({ mode: 'failure' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-fail' });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(false);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('verify session error (400) -> forwarded, no charge', async () => {
    routeDb();
    const { app } = appWith({ mode: 'session-error' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 'bad', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-sess' });
    expect(r.status).toBe(400);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('insufficient balance -> 402 before engine, engine not reached', async () => {
    routeDb({ balance: 10 });
    const { app, calls } = appWith({ mode: 'success' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-poor' });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe('INSUFFICIENT_BALANCE');
    expect(calls).toHaveLength(0);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('charge fails after success -> 402 and record withheld (no leak)', async () => {
    routeDb();
    serviceCredits.payForService.mockRejectedValue(new Error('INSUFFICIENT_BALANCE'));
    const { app } = appWith({ mode: 'success' });
    const r = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-leak' });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe('INSUFFICIENT_BALANCE');
    expect(r.text).not.toContain('Test Person');
    expect(r.text).not.toContain('19900101123456789');
  });

  test('preview without charged attempt -> 402, engine not reached', async () => {
    routeDb();
    const { app, calls } = appWith({});
    const r = await request(app).post('/api/bdris-engine/api/preview')
      .send({ brn: '1', nameEn: 'X', idempotency_key: 'k-unpaid' });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe('CHARGE_REQUIRED');
    expect(calls).toHaveLength(0);
  });

  test('preview with charged attempt -> through, no second charge', async () => {
    routeDb({ chargedOrder: true });
    const { app, calls } = appWith({});
    const r = await request(app).post('/api/bdris-engine/api/preview')
      .send({ brn: '1', nameEn: 'X', idempotency_key: 'k-pay' });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('death preview stays free when price 0, even without a charged attempt', async () => {
    routeDb({ serviceRow: null });
    const mount = '/api/death-engine';
    const { app, calls } = appWith({ engine: 'death-final', mount, kind: 'death' });
    const r = await request(app).post(mount + '/api/preview').send({ brn: '1' });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test('captcha stays free, engine reached, no charge', async () => {
    routeDb();
    const { app, calls } = appWith({});
    const r = await request(app).get('/api/bdris-engine/api/captcha');
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });

  test('unknown engine path blocked at mount, engine not reached', async () => {
    routeDb();
    const { app, calls } = appWith({});
    const r = await request(app).get('/api/bdris-engine/api/records');
    expect(r.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test('death engine: verify success charges, pdf with charged key passes', async () => {
    routeDb();
    const calls = [];
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => { req.user = { id: 'u1', role: 'user' }; next(); });
    a.use('/api/death-engine', chargeGate('death-final', 'death', '/api/death-engine', { db, serviceCredits }),
      (req, res) => {
        calls.push(req.url);
        if (req.url === '/api/verify') {
          return res.json({ success: true, data: { brn: '19900101123456789', nameEn: 'Test Person' } });
        }
        return res.json({ success: true });
      });
    const v = await request(a).post('/api/death-engine/api/verify')
      .send({ sessionId: 's', drn: '1', dod: '01-01-2020', captcha: 'x', idempotency_key: 'd-pay' });
    expect(v.status).toBe(200);
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
    expect(serviceCredits.payForService.mock.calls[0][1].ref).toBe('death-final-d-pay');
    // Now the pdf path: charged order exists for the same key.
    routeDb({ chargedOrder: true });
    const p = await request(a).post('/api/death-engine/api/pdf')
      .send({ brn: '1', nameEn: 'X', idempotency_key: 'd-pay' });
    expect(p.status).toBe(200);
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
  });
});

describe('render token (audit #5)', () => {
  // tests/setup.js sets JWT_SECRET=test-jwt-secret; the gate mints
  // with ABC_JWT_SECRET || JWT_SECRET, so the same secret verifies.
  const SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

  test('mint/verify roundtrip through the gate exports', () => {
    const tok = mintRenderToken('birth', 'u1', 'k-pay');
    expect(typeof tok).toBe('string');
    expect(verifyRenderToken(tok, 'birth')).toBe(true);
    expect(verifyRenderToken(tok, 'death')).toBe(false);
    expect(verifyRenderToken(tok + 'x', 'birth')).toBe(false);
  });

  test('preview with charged attempt -> downstream receives a verifiable token', async () => {
    routeDb({ chargedOrder: true });
    const { app, tokens } = appWith({});
    const r = await request(app).post('/api/bdris-engine/api/preview')
      .send({ brn: '1', nameEn: 'X', idempotency_key: 'k-pay' });
    expect(r.status).toBe(200);
    expect(tokens).toHaveLength(1);
    expect(verifyRenderToken(tokens[0], 'birth', { secret: SECRET })).toBe(true);
    const parts = tokens[0].split('.');
    expect(parts[1]).toBe('birth');
    expect(parts[2]).toBe(Buffer.from('u1', 'utf8').toString('base64url'));
    expect(parts[3]).toBe(Buffer.from('k-pay', 'utf8').toString('base64url'));
  });

  test('preview without charged attempt -> 402, no token minted', async () => {
    routeDb();
    const { app, calls, tokens } = appWith({});
    const r = await request(app).post('/api/bdris-engine/api/preview')
      .send({ brn: '1', nameEn: 'X', idempotency_key: 'k-unpaid' });
    expect(r.status).toBe(402);
    expect(calls).toHaveLength(0);
    expect(tokens).toHaveLength(0);
  });

  test('free death preview still requires a render token', async () => {
    routeDb({ serviceRow: null });
    const mount = '/api/death-engine';
    const { app, tokens } = appWith({ engine: 'death-final', mount, kind: 'death' });
    const r = await request(app).post(mount + '/api/preview').send({ brn: '1' });
    expect(r.status).toBe(200);
    expect(tokens).toHaveLength(1);
    expect(verifyRenderToken(tokens[0], 'death', { secret: SECRET })).toBe(true);
  });

  test('death engine pdf with charged key -> token verifies for death', async () => {
    routeDb({ chargedOrder: true });
    const { app, tokens } = appWith({ engine: 'death-final', mount: '/api/death-engine', kind: 'death' });
    const r = await request(app).post('/api/death-engine/api/pdf')
      .send({ brn: '1', nameEn: 'X', idempotency_key: 'd-pay' });
    expect(r.status).toBe(200);
    expect(tokens).toHaveLength(1);
    expect(verifyRenderToken(tokens[0], 'death', { secret: SECRET })).toBe(true);
    expect(verifyRenderToken(tokens[0], 'birth', { secret: SECRET })).toBe(false);
  });

  test('verify/captcha paths get no render token', async () => {
    routeDb();
    const { app, tokens } = appWith({ mode: 'success' });
    const v = await request(app).post('/api/bdris-engine/api/verify')
      .send({ sessionId: 's', brn: '1', dob: '2000-01-01', captcha: 'x', idempotency_key: 'k-pay' });
    expect(v.status).toBe(200);
    const c = await request(app).get('/api/bdris-engine/api/captcha');
    expect(c.status).toBe(200);
    expect(tokens).toHaveLength(0);
  });
});

test('Manual Create charges on every press; same attempt dedupes, PDF rides the attempt', async () => {
  const { app } = appWith();
  const recorded = new Set();
  db.__routeQuery([
    ['FROM services', [{ id: 7, price: 5 }]],
    ['FROM user_services', []],
    ['SELECT u.name', [{ name: 'Example', phone: '01000000000', name_bn: 'জন্ম সনদ' }]],
    ['FROM users', [{ balance: 50 }]],
    ['INSERT INTO orders', (_sql, params) => { recorded.add(params[4]); return []; }],
    ['FROM orders', (_sql, params) => recorded.has(params[1]) ? [{ status: 'completed' }] : []],
  ]);
  serviceCredits.availableFor.mockResolvedValue(0);
  serviceCredits.payForService.mockResolvedValue({ paidFromBalance: 5, newBalance: 45 });

  const brn = '12345678901234567';
  const create = (idempotency_key) => request(app).post(MOUNT + '/api/manual-preview').send({ brn, idempotency_key });
  const pdf = (idempotency_key) => request(app).post(MOUNT + '/api/manual-pdf').send({ brn, idempotency_key });

  // First press charges; its PDF download is free within the attempt.
  const first = await create('manual-press-1').expect(200);
  expect(first.body.idempotency_key).toBe('manual-press-1');
  await pdf('manual-press-1').expect(200);
  expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);

  // Double-click / concurrent retry of the same press: no second charge.
  await create('manual-press-1').expect(200);
  await pdf('manual-press-1').expect(200);
  expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
  expect(telegramNotify.notifyManualCharge).toHaveBeenCalledTimes(1);

  // A new press on the SAME BRN charges again.
  await create('manual-press-2').expect(200);
  await pdf('manual-press-2').expect(200);
  expect(serviceCredits.payForService).toHaveBeenCalledTimes(2);
  expect(telegramNotify.notifyManualCharge).toHaveBeenCalledTimes(2);

  // PDF without a charged manual attempt is refused.
  await pdf('manual-never-paid').expect(402);
  await pdf('old-tab').expect(402);
  expect(serviceCredits.payForService).toHaveBeenCalledTimes(2);
  expect(telegramNotify.notifyVerify).not.toHaveBeenCalled();
});

test('paid Manual Create can retry when the wallet balance is now below the fee', async () => {
  routeDb({ balance: 0, chargedOrder: true });
  const { app } = appWith();
  await request(app).post(MOUNT + '/api/manual-preview').send({
    brn: '12345678901234567', idempotency_key: 'manual-already-paid',
  }).expect(200);
  expect(serviceCredits.payForService).not.toHaveBeenCalled();
  expect(telegramNotify.notifyManualCharge).not.toHaveBeenCalled();
});

test('Manual Create and download require a valid registration number', async () => {
  routeDb({ chargedOrder: true });
  const { app } = appWith();
  for (const route of ['/api/manual-preview', '/api/manual-pdf']) {
    await request(app).post(MOUNT + route).send({ brn: '123', idempotency_key: 'old-tab' }).expect(400);
  }
  expect(serviceCredits.payForService).not.toHaveBeenCalled();
});

test('edit re-create: inspect-changed BRN/DOB overwritten by stored identity', async () => {
  const fakeDb = { query: async () => ({ rows: [{ data: { manual: false,
    birth_record: { brn: '12345678901234567', dob: '02/10/2022' } } }] }) };
  const body = { edit_order_id: '123e4567-e89b-12d3-a456-426614174000',
    brn: '99999999999999999', dob: '01/01/2000', dateOfBirth: '01/01/2000',
    nameEn: 'Edited Name', record: { brn: '88888888888888888', dob: '03/03/2003' } };
  const out = await applyStoredBirthIdentity(fakeDb, 'u1', 7, body);
  expect(out.record.brn).toBe('12345678901234567');
  expect(body.brn).toBe('12345678901234567');
  expect(body.dob).toBe('02/10/2022');
  expect(body.dateOfBirth).toBe('02/10/2022');
  expect(body.record.brn).toBe('12345678901234567');
  expect(body.nameEn).toBe('Edited Name');
});

describe('Bdris Sanad api',()=>{
  const input={brn:'20000000000000001',dob:'15-08-2000',nonce:'test-nonce-123456'};
  const record={brnNo:input.brn,dateOfBirth:'15/08/2000',nameEn:'Fixture',registrationOffice:'Example',gender:'Male'};
  const challenge={status:'captcha_required',captcha_key:'private',captcha_image:'data:image/png;base64,iVBORw0KGgoAAA=='};
  let server,provider;
  const original=process.env.BDX_BIRTH2_API_KEY;
  beforeEach(()=>{
    process.env.BDX_BIRTH2_API_KEY='fixture';
    server=express();
    server.use(express.json(),(req,res,next)=>{req.user={id:'u1'};next();});
    server.use(MOUNT,chargeGate(ENGINE,'birth',MOUNT,{db,serviceCredits}),require('../../lib/bdrisSanad').handle,downstream('success',[],[]));
    provider=jest.spyOn(global,'fetch');
    routeDb();
  });
  afterEach(()=>{
    provider.mockRestore();
    if(original==null)delete process.env.BDX_BIRTH2_API_KEY;
    else process.env.BDX_BIRTH2_API_KEY=original;
  });
  const post=body=>request(server).post(MOUNT+'/api/sanad').send(body);
  test('BD-X office fallback, date words and trailing father name marks',()=>{
    const {mapRecord}=require('../../lib/bdrisSanad');
    const raw={...record,registrationOfficeAddress:'  ',upazilaCityCorp:'Test City',fatherNameBn:'বাবা` ',fatherNameEn:"O'Neil``",dateOfBirthWord:'Fifteenth of August Two Thousand'};
    const map=()=>mapRecord(raw,input.brn,record.dateOfBirth);
    expect(map()).toMatchObject({office2:'Test City',fatherNameBn:'বাবা',fatherNameEn:"O'Neil",dobWords:raw.dateOfBirthWord});
    raw.registrationOfficeAddress='Office Road';
    expect(map().office2).toBe('Office Road');
  });
  test('birth-verify uses its independent price and never the certificate override',async()=>{
    const app=express();
    app.use(express.json(),(req,res,next)=>{req.user={id:'u1'};next();});
    app.use('/api/birth-verify',chargeGate('birth-verify','birth','/api/birth-verify',{db,serviceCredits}),require('../../lib/bdrisSanad').handle);
    routeDb({serviceRow:{id:8,price:'7.50',sanad_price:'18.50'}});
    provider.mockResolvedValueOnce(Response.json({response:record}));
    const result=await request(app).post('/api/birth-verify/api/sanad').send(input).expect(200);
    expect(result.body.data.brn).toBe(input.brn);
    expect(serviceCredits.payForService.mock.calls.flat()).toContainEqual(expect.objectContaining({amount:7.5}));
  });
  test('API 2 uses its own rate and returns the paid record key',async()=>{
    routeDb({serviceRow:{id:7,price:100,sanad_price:'18.50'}});
    provider.mockResolvedValueOnce(Response.json({response:record}));
    const r=await post(input).expect(200);
    expect(r.body.idempotency_key).toMatch(/^sanad-/);
    expect(serviceCredits.payForService.mock.calls.flat()).toContainEqual(expect.objectContaining({amount:18.5}));
  });
  test('manual captcha is bound to the original lookup and only the final record charges',async()=>{
    provider.mockResolvedValueOnce(Response.json(challenge)).mockResolvedValueOnce(Response.json({response:record}));
    const first=await post(input).expect(200);
    expect(first.body.challenge).toBeTruthy();
    expect(first.text).not.toContain('private');
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
    const second={...input,challenge:first.body.challenge,captcha:'TEST'};
    await post({...second,dob:'01-01-2000'}).expect(410);
    const result=await post(second).expect(200);
    expect(result.body.data).toMatchObject({brn:input.brn,dob:'15/08/2000',office1:'Example',nameEn:'Fixture',sex:'Male'});
    expect(result.body.idempotency_key).toMatch(/^sanad-/);
    routeDb({chargedOrder:true});
    await request(server).post(MOUNT+'/generate-pdf').send({idempotency_key:result.body.idempotency_key}).expect(200);
    expect(provider.mock.calls[1][0].searchParams.get('captcha_key')).toBe('private');
    await post(second).expect(410);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
  });
  test('cached provider response still uses the existing service fee',async()=>{
    provider.mockResolvedValueOnce(Response.json({from_cache:true,response:record}));
    await post(input).expect(200);
    expect(serviceCredits.payForService).toHaveBeenCalledTimes(1);
  });
  test('wrong captcha and mismatched records stay unpaid',async()=>{
    provider.mockResolvedValueOnce(Response.json({...challenge,status:'captcha_wrong'}))
      .mockResolvedValueOnce(Response.json({response:{...record,brnNo:'20000000000000002'}}))
      .mockResolvedValueOnce(Response.json({response:{...record,dateOfBirth:'12/01/2000'}}));
    expect((await post(input)).body.wrong).toBe(true);
    await post(input).expect(422);
    await post(input).expect(422);
    expect(serviceCredits.payForService).not.toHaveBeenCalled();
  });
  test('invalid input and insufficient funds never reach provider',async()=>{
    await post({...input,dob:'31-02-2000'}).expect(400);
    routeDb({balance:0});
    await post(input).expect(402);
    expect(provider).not.toHaveBeenCalled();
  });
});
