// Route tests for backend/routes/admin.js (admin panel API).
jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());

const express = require('express');
const request = require('supertest');
const db = require('../../db');
const auth = require('../../auth');
const adminRouter = require('../../routes/admin');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/admin', adminRouter);
  return a;
}
const adminToken = (id = 'admin1') => auth.signAccess({ id, role: 'admin' });
const withAdmin = (req, id) => req.set('Authorization', 'Bearer ' + adminToken(id));

beforeEach(() => { db.__reset(); });

describe('auth gate', () => {
  test('anonymous → 401; non-admin → 403 ADMIN_ONLY', async () => {
    await request(app()).get('/api/admin/users').expect(401);
    const userTok = auth.signAccess({ id: 'u1', role: 'user' });
    const r = await request(app()).get('/api/admin/users')
      .set('Authorization', 'Bearer ' + userTok).expect(403);
    expect(r.body.error).toBe('ADMIN_ONLY');
  });
});

test('admin downloads an order file after entries containing only form data', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const filename = 'regression-' + require('node:crypto').randomUUID() + '.pdf';
  const directory = '/opt/all-in-one-abc-authentic/uploads/orders';
  const file = path.join(directory, filename);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, '%PDF-1.4 fixture');
  try {
    db.__routeQuery([['SELECT documents FROM orders WHERE id=$1', {
      rows: [{ documents: [{ type: 'text', value: 'Order details' }, { filename, originalname: 'attachment.pdf' }] }],
    }]]);
    const result = await withAdmin(request(app()).get('/api/admin/orders/o1/documents/' + filename)).expect(200);
    expect(result.headers['content-disposition']).toContain('attachment.pdf');
    expect(result.headers['content-type']).toContain('application/pdf');
  } finally {
    fs.unlinkSync(file);
  }
});

describe('combined birth service settings', () => {
  const male = { id:'birth-male', name:'Boy', name_bn:'ছেলে', manual_birth_gender:'male', type:'manual', status:'active', price:1000 };
  const female = { id:'birth-female', name:'Girl', name_bn:'মেয়ে', manual_birth_gender:'female', type:'manual', status:'active', price:1250, schedule:{order_intake_open:false} };

  test('the admin catalog has one card containing both fee and availability settings', async () => {
    db.__routeQuery([['FROM services s LEFT JOIN', {rows:[male,female]}]]);
    const result = await withAdmin(request(app()).get('/api/admin/services?view=catalog')).expect(200);
    expect(result.body.services).toHaveLength(1);
    expect(result.body.services[0]).toMatchObject({ id:male.id, name_bn:'নতুন জন্ম নিবন্ধন', birth_options:{
      male:{price:1000,orders_open:true},female:{price:1250,orders_open:false},
    }});
  });

  test('one save sets both fees and applies the intake change to the correct option', async () => {
    db.__routeQuery([['ORDER BY id FOR UPDATE', {rows:[female,male]}]]);
    const options={
      male:{price:1100,doc_count:0,documents:[],open:null},
      female:{price:1300,doc_count:1,documents:['Sample'],open:true,rates:{range:1500}},
    };
    await withAdmin(request(app()).put('/api/admin/services/' + male.id + '/birth-options')).send({options}).expect(200);
    const updates = db.__client.query.mock.calls.filter(([sql])=>sql.includes('UPDATE services SET price'));
    expect(updates.map(([,params])=>params)).toEqual([
      [1300,'["Sample"]',1,true,'{"range":1500}',female.id],
      [1100,'[]',0,null,null,male.id],
    ]);
  });

  test('the old girl service cannot be deleted even if it has no orders', async () => {
    db.__routeQuery([
      ['COUNT(*) AS c FROM orders', {rows:[{c:'0'}]}],
      ['DELETE FROM services WHERE id', (sql)=>{expect(sql).toContain('manual_birth_gender IS NULL');return {rows:[]};}],
      ['manual_birth_gender IS NOT NULL', {rows:[{exists:1}]}],
    ]);
    const result=await withAdmin(request(app()).delete('/api/admin/services/'+female.id+'?confirm=yes')).expect(409);
    expect(result.body.error).toBe('MANAGED_BIRTH_SERVICE');
  });
});

describe('users', () => {
  test('GET /users/:id: single user fetch by id → 200 or 404', async () => {
    db.__routeQuery([
      ['SELECT id, name, phone', { rows: [{ id: 'u1', name: 'Rahim', phone: '01711223344' }] }],
    ]);
    const r1 = await withAdmin(request(app()).get('/api/admin/users/u1')).expect(200);
    expect(r1.body.user.name).toBe('Rahim');

    db.__reset();
    db.__routeQuery([
      ['SELECT id, name, phone', { rows: [] }],
    ]);
    const r2 = await withAdmin(request(app()).get('/api/admin/users/u-missing')).expect(404);
    expect(r2.body.error).toBe('NOT_FOUND');
    db.__reset();
  });

  test('GET /users paginates; q becomes ILIKE param; invalid status ignored', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM users', { rows: [{ count: '1' }] }],
      ['FROM users', { rows: [{ id: 'u1', name: 'Rahim' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/users?q=rahim&status=bogus&page=2')).expect(200);
    expect(r.body.total).toBe(1);
    expect(r.body.page).toBe(2);
    const countQ = db.query.mock.calls.find((c) => /SELECT COUNT\(\*\) FROM users/.test(c[0]));
    expect(countQ[0]).not.toContain('bogus');
    expect(countQ[1]).toEqual(['%rahim%']); // parameterized, not interpolated
  });

  test('POST /users validation', async () => {
    const base = { name: 'R', phone: '01712345678', whatsapp: '01812345678', password: 'secret123' };
    const r1 = await withAdmin(request(app()).post('/api/admin/users')).send({ ...base, name: '' }).expect(400);
    expect(r1.body.error).toBe('INVALID_INPUT');
    const r2 = await withAdmin(request(app()).post('/api/admin/users')).send({ ...base, whatsapp: 'bad' }).expect(400);
    expect(r2.body.error).toBe('INVALID_WHATSAPP');
    const r3 = await withAdmin(request(app()).post('/api/admin/users')).send({ ...base, password: '123' }).expect(400);
    expect(r3.body.error).toBe('WEAK_PASSWORD');
  });

  test('POST /users: duplicate phone → 409 PHONE_TAKEN', async () => {
    db.__routeQuery([['FROM users WHERE phone', { rows: [{ id: 'u9' }] }]]);
    const r = await withAdmin(request(app()).post('/api/admin/users'))
      .send({ name: 'R', phone: '01712345678', whatsapp: '01812345678', password: 'secret123' })
      .expect(409);
    expect(r.body.error).toBe('PHONE_TAKEN');
  });

  test('POST /users happy → 201, role forced to user unless admin', async () => {
    db.__routeQuery([
      ['FROM users WHERE phone', { rows: [] }],
      ['INSERT INTO users', { rows: [{ id: 'u5', name: 'R', role: 'user' }] }],
    ]);
    const r = await withAdmin(request(app()).post('/api/admin/users'))
      .send({ name: 'R', phone: '01711112222', whatsapp: '01811112222', password: 'secret123', role: 'superadmin' })
      .expect(201);
    expect(r.body.user.role).toBe('user');
    const ins = db.query.mock.calls.find((c) => /INSERT INTO users/.test(c[0]));
    expect(ins[1][6]).toBe('user'); // role param sanitized
  });

  test('PUT /users/:id: cannot change own role → 403', async () => {
    db.__routeQuery([['SELECT * FROM users WHERE id', { rows: [{ id: 'admin1', role: 'admin' }] }]]);
    const r = await withAdmin(request(app()).put('/api/admin/users/admin1'))
      .send({ role: 'user' }).expect(403);
    expect(r.body.error).toBe('ERR_CANNOT_CHANGE_OWN_ROLE');
  });

  test('PUT /users/:id: cannot disable self → 403', async () => {
    db.__routeQuery([['SELECT * FROM users WHERE id', { rows: [{ id: 'admin1', role: 'admin' }] }]]);
    const r = await withAdmin(request(app()).put('/api/admin/users/admin1'))
      .send({ status: 'disabled' }).expect(403);
    expect(r.body.error).toBe('ERR_CANNOT_DISABLE_SELF');
  });

  test('PUT /users/:id: not found → 404; happy → 200', async () => {
    db.__routeQuery([['SELECT * FROM users WHERE id', { rows: [] }]]);
    await withAdmin(request(app()).put('/api/admin/users/u9')).send({ name: 'X' }).expect(404);
    db.__reset();
    db.__routeQuery([
      ['SELECT * FROM users WHERE id', { rows: [{ id: 'u2', role: 'user' }] }],
      ['SELECT id, name, phone', { rows: [{ id: 'u2', name: 'New' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/users/u2')).send({ name: 'New' }).expect(200);
    expect(r.body.user.name).toBe('New');
  });

  test('POST /users/:id/unblock → 200', async () => {
    const r = await withAdmin(request(app()).post('/api/admin/users/u2/unblock')).expect(200);
    expect(r.body.ok).toBe(true);
  });

  test('POST /users/:id/verify-email → marks verified; 404 when missing', async () => {
    db.__routeQuery([
      ['UPDATE users SET email_verified = TRUE', { rows: [{ id: 'u2', email_verified: true }] }],
    ]);
    const r = await withAdmin(request(app()).post('/api/admin/users/u2/verify-email')).expect(200);
    expect(r.body.ok).toBe(true);
    db.__reset();
    db.__routeQuery([
      ['UPDATE users SET email_verified = TRUE', { rows: [] }],
    ]);
    await withAdmin(request(app()).post('/api/admin/users/nonexistent/verify-email')).expect(404);
    db.__reset();
  });

  // Regression (2026-10-21): the edit form always submits the email
  // field — a save with the UNCHANGED email must not reset
  // email_verified (it silently reverted admin one-click verifies).
  test('PUT /users/:id with unchanged email → verification NOT reset', async () => {
    let updText = null; let updParams = null;
    db.__routeQuery([
      ['SELECT * FROM users WHERE id', { rows: [{ id: 'u2', email: 'old@x.co', role: 'user', status: 'active' }] }],
      ['SELECT id FROM users WHERE LOWER(email)', { rows: [] }],
      ['UPDATE users SET', (text, params) => { updText = text; updParams = params; return { rows: [] }; }],
      ['SELECT id, name, phone', { rows: [{ id: 'u2', email: 'old@x.co' }] }],
    ]);
    await withAdmin(request(app()).put('/api/admin/users/u2')).send({ email: 'old@x.co' }).expect(200);
    expect(updText).not.toMatch(/email_verified/);
    expect(updParams).not.toContain(false);
  });

  test('PUT /users/:id with changed email → verification reset', async () => {
    let updText = null; let updParams = null;
    db.__routeQuery([
      ['SELECT * FROM users WHERE id', { rows: [{ id: 'u2', email: 'old@x.co', role: 'user', status: 'active' }] }],
      ['SELECT id FROM users WHERE LOWER(email)', { rows: [] }],
      ['UPDATE users SET', (text, params) => { updText = text; updParams = params; return { rows: [] }; }],
      ['SELECT id, name, phone', { rows: [{ id: 'u2', email: 'new@x.co' }] }],
    ]);
    await withAdmin(request(app()).put('/api/admin/users/u2')).send({ email: 'new@x.co' }).expect(200);
    expect(updText).toMatch(/email_verified/);
    expect(updParams).toContain(false);
  });

  test('DELETE /users/:id: self → 403; no confirm → 400; missing → 404; happy → 200', async () => {
    const r1 = await withAdmin(request(app()).delete('/api/admin/users/admin1?confirm=yes')).expect(403);
    expect(r1.body.error).toBe('ERR_CANNOT_DELETE_SELF');
    const r2 = await withAdmin(request(app()).delete('/api/admin/users/u2')).expect(400);
    expect(r2.body.error).toBe('CONFIRM_REQUIRED');
    db.__routeQuery([['SELECT id, phone, name, role FROM users WHERE id', { rows: [] }]]);
    await withAdmin(request(app()).delete('/api/admin/users/u2?confirm=yes')).expect(404);
    db.__reset();
    db.__routeQuery([
      ['SELECT id, phone, name, role FROM users WHERE id', { rows: [{ id: 'u2', phone: '0171', name: 'R', role: 'user' }] }],
      ['SELECT (SELECT COUNT(*) FROM orders', { rows: [{ orders: '1', transactions: '2', coupons: '0', notices: '0', chat: '0' }] }],
    ]);
    const r4 = await withAdmin(request(app()).delete('/api/admin/users/u2?confirm=yes')).expect(200);
    expect(r4.body.ok).toBe(true);
    expect(r4.body.deleted.orders).toBe('1');
  });

  test('DELETE /users/:id clears the three non-cascade FK references before deleting', async () => {
    db.__routeQuery([
      ['SELECT id, phone, name, role FROM users WHERE id', { rows: [{ id: 'u2', phone: '0171', name: 'R', role: 'user' }] }],
      ['SELECT (SELECT COUNT(*) FROM orders', { rows: [{ orders: '0', transactions: '0', coupons: '1', notices: '0', chat: '0' }] }],
    ]);
    await withAdmin(request(app()).delete('/api/admin/users/u2?confirm=yes')).expect(200);
    const sqls = db.query.mock.calls.map((c) => c[0]);
    const tx = sqls.findIndex((s) => /UPDATE transactions SET admin_id = NULL/.test(s));
    const lg = sqls.findIndex((s) => /UPDATE activity_log SET admin_id = NULL/.test(s));
    const cp = sqls.findIndex((s) => /DELETE FROM coupons WHERE user_id/.test(s));
    const del = sqls.findIndex((s) => /DELETE FROM users WHERE id/.test(s));
    expect(tx).toBeGreaterThanOrEqual(0);
    expect(lg).toBeGreaterThanOrEqual(0);
    expect(cp).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThanOrEqual(0);
    expect(tx).toBeLessThan(del);
    expect(lg).toBeLessThan(del);
    expect(cp).toBeLessThan(del);
  });

  test('H-9: deleting the last active admin → 403 LAST_ADMIN', async () => {
    db.__routeQuery([
      ['SELECT id, phone, name, role FROM users WHERE id', { rows: [{ id: 'u9', phone: '0171', name: 'A', role: 'admin' }] }],
      ["role = 'admin' AND status = 'active'", { rows: [{ c: '0' }] }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/users/u9?confirm=yes')).expect(403);
    expect(r.body.error).toBe('LAST_ADMIN');
  });
});

describe('orders', () => {
  test('GET /orders → 200 list', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM orders o', { rows: [{ count: '0' }] }],
      ['FROM orders o JOIN users', { rows: [] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/orders')).expect(200);
    expect(r.body.orders).toEqual([]);
  });

  test('PUT /orders/:id/status: invalid status → 400 INVALID_STATUS', async () => {
    const r = await withAdmin(request(app()).put('/api/admin/orders/o1/status'))
      .send({ status: 'shipped' }).expect(400);
    expect(r.body.error).toBe('INVALID_STATUS');
  });

  test('PUT /orders/:id/status: not found → 404', async () => {
    db.__routeQuery([['SELECT * FROM orders WHERE id', { rows: [] }]]);
    await withAdmin(request(app()).put('/api/admin/orders/o1/status')).send({ status: 'completed' }).expect(404);
  });

  test('PUT /orders/:id/status → completed → 200', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', status: 'processing' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o1', user_id: 'u1', status: 'completed' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o1/status'))
      .send({ status: 'completed' }).expect(200);
    expect(r.body.order.status).toBe('completed');
    // history recorded — inside the transaction now, so it lands on
    // the transaction client's call log, not the pool log.
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const h = allCalls.find((c) => /order_status_history/.test(c[0]));
    expect(h).toBeDefined();
    expect(h[1].slice(0, 3)).toEqual(['o1', 'processing', 'completed']);
  });

  test('H-1: invalid transition (new → delivered) → 400 INVALID_TRANSITION', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', status: 'new' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o1/status'))
      .send({ status: 'delivered' }).expect(400);
    expect(r.body.error).toBe('INVALID_TRANSITION');
    expect(r.body.allowed).toEqual(['pending', 'processing', 'cancelled']);
  });

  test('H-1: refunded is terminal (refunded → new) → 400', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', status: 'refunded' }] }],
    ]);
    await withAdmin(request(app()).put('/api/admin/orders/o1/status'))
      .send({ status: 'new' }).expect(400);
  });

  test('refunded status credits wallet (idempotent refund ref)', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'completed' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'refunded' }] }],
    ]);
    await withAdmin(request(app()).put('/api/admin/orders/o1/status')).send({ status: 'refunded' }).expect(200);
    // Refund now runs inside the transaction: check both call logs.
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const w = allCalls.find((c) => /wallet_apply/.test(c[0]));
    expect(w).toBeDefined();
    expect(w[1]).toEqual(['u1', 200, 'refund', 'refund-o1']);
  });

  test('DELETE /orders/:id without confirm=yes → 400 CONFIRM_REQUIRED (no delete)', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '150', status: 'new', documents: '[]' }] }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/orders/o1')).expect(400);
    expect(r.body.error).toBe('CONFIRM_REQUIRED');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /DELETE FROM orders WHERE id/.test(c[0]))).toBeUndefined();
  });

  test('DELETE /orders/:id: not found → 404', async () => {
    db.__routeQuery([['SELECT * FROM orders WHERE id', { rows: [] }]]);
    await withAdmin(request(app()).delete('/api/admin/orders/o_missing?confirm=yes')).expect(404);
  });

  test('DELETE /orders/:id without refund → 200 and deletes order', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '150', status: 'new', documents: '[]' }] }],
      ['DELETE FROM orders WHERE id', { rowCount: 1 }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/orders/o1?confirm=yes')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.deleted_id).toBe('o1');
    expect(r.body.refunded).toBe(false);
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const w = allCalls.find((c) => /wallet_apply/.test(c[0]));
    expect(w).toBeUndefined();
    const d = allCalls.find((c) => /DELETE FROM orders WHERE id/.test(c[0]));
    expect(d).toBeDefined();
  });

  test('DELETE /orders/:id?refund=yes credits wallet and deletes order', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o2', user_id: 'u1', price: '250', status: 'processing', documents: '[]' }] }],
      ['DELETE FROM orders WHERE id', { rowCount: 1 }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/orders/o2?confirm=yes&refund=yes')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.deleted_id).toBe('o2');
    expect(r.body.refunded).toBe(true);
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const w = allCalls.find((c) => /wallet_apply/.test(c[0]));
    expect(w).toBeDefined();
    expect(w[1]).toEqual(['u1', 250, 'refund', 'refund-del-o2']);
  });

  test('DELETE /orders/:id?refund=yes with a failing refund → 500 and NO delete (row survives to retry)', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o3', user_id: 'u1', price: '250', status: 'processing', documents: '[]' }] }],
      ['SELECT * FROM wallet_apply', () => { throw new Error('DB_GONE'); }],
      ['DELETE FROM orders WHERE id', { rowCount: 1 }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/orders/o3?confirm=yes&refund=yes')).expect(500);
    expect(r.body.error).toBe('FAILED');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /DELETE FROM orders WHERE id/.test(c[0]))).toBeUndefined();
  });

  test('cancelled → refunded and failed → refunded are allowed without deleting the row', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o4', user_id: 'u1', price: '100', status: 'cancelled' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o4', user_id: 'u1', price: '100', status: 'refunded' }] }],
    ]);
    const r1 = await withAdmin(request(app()).put('/api/admin/orders/o4/status'))
      .send({ status: 'refunded' }).expect(200);
    expect(r1.body.order.status).toBe('refunded');
    expect(r1.body.refunded).toBe(true);
    db.__reset();
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o5', user_id: 'u1', price: '100', status: 'failed' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o5', user_id: 'u1', price: '100', status: 'refunded' }] }],
    ]);
    const r2 = await withAdmin(request(app()).put('/api/admin/orders/o5/status'))
      .send({ status: 'refunded' }).expect(200);
    expect(r2.body.order.status).toBe('refunded');
    expect(r2.body.refunded).toBe(true);
  });

  test('auto-refund: processing → cancelled refunds in the same transaction (split, refund-<id> ref)', async () => {
    const guardEmpty = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardEmpty, { rows: [] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', service_id: 's1', price: '100', status: 'processing', idempotency_key: 'ck1' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o1', user_id: 'u1', service_id: 's1', price: '100', status: 'cancelled', idempotency_key: 'ck1' }] }],
      ['trxid IN', { rows: [
        { trxid: 'order-ck1-u1', amount: -60 },
        { trxid: 'order-ck1-u1:svc', amount: -40 },
      ] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o1/status'))
      .send({ status: 'cancelled' }).expect(200);
    expect(r.body.order.status).toBe('cancelled');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const w = allCalls.find((c) => /wallet_apply/.test(c[0]));
    expect(w).toBeDefined();
    expect(w[1]).toEqual(['u1', 60, 'refund', 'refund-o1']);
  });

  test('auto-refund: processing → failed refunds in the same transaction', async () => {
    const guardEmpty = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardEmpty, { rows: [] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o2', user_id: 'u1', service_id: 's1', price: '150', status: 'processing', idempotency_key: 'ck2' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o2', user_id: 'u1', service_id: 's1', price: '150', status: 'failed', idempotency_key: 'ck2' }] }],
      ['trxid IN', { rows: [{ trxid: 'order-ck2-u1', amount: -150 }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o2/status'))
      .send({ status: 'failed' }).expect(200);
    expect(r.body.order.status).toBe('failed');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const w = allCalls.find((c) => /wallet_apply/.test(c[0]));
    expect(w).toBeDefined();
    expect(w[1]).toEqual(['u1', 150, 'refund', 'refund-o2']);
  });

  test('auto-refund: price 0 → status changes, no refund writes at all', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o3', user_id: 'u1', service_id: 's1', price: '0', status: 'processing', idempotency_key: 'ck3' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o3', user_id: 'u1', service_id: 's1', price: '0', status: 'cancelled', idempotency_key: 'ck3' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o3/status'))
      .send({ status: 'cancelled' }).expect(200);
    expect(r.body.order.status).toBe('cancelled');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /wallet_apply/.test(c[0]))).toBeUndefined();
    expect(allCalls.find((c) => /service_credits/.test(c[0]))).toBeUndefined();
  });

  test('strict guard: manual refund on an already-refunded order → 400 ALREADY_REFUNDED, no status change', async () => {
    const guardHit = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardHit, { rows: [{ one: 1 }] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o4', user_id: 'u1', price: '100', status: 'cancelled' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o4', user_id: 'u1', price: '100', status: 'refunded' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o4/status'))
      .send({ status: 'refunded' }).expect(400);
    expect(r.body.error).toBe('ALREADY_REFUNDED');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /UPDATE orders SET status/.test(c[0]))).toBeUndefined();
    expect(allCalls.find((c) => /wallet_apply/.test(c[0]))).toBeUndefined();
  });

  test('strict guard: failed → pending on an already-refunded order → 400 ALREADY_REFUNDED (no retry)', async () => {
    const guardHit = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardHit, { rows: [{ one: 1 }] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o5', user_id: 'u1', price: '100', status: 'failed' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o5', user_id: 'u1', price: '100', status: 'pending' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o5/status'))
      .send({ status: 'pending' }).expect(400);
    expect(r.body.error).toBe('ALREADY_REFUNDED');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /UPDATE orders SET status/.test(c[0]))).toBeUndefined();
  });

  test('strict guard: auto-refund path with a prior refund tx → status changes but NOT one taka more is credited', async () => {
    const guardHit = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardHit, { rows: [{ one: 1 }] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o6', user_id: 'u1', service_id: 's1', price: '100', status: 'processing', idempotency_key: 'ck6' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o6', user_id: 'u1', service_id: 's1', price: '100', status: 'cancelled', idempotency_key: 'ck6' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o6/status'))
      .send({ status: 'cancelled' }).expect(200);
    expect(r.body.order.status).toBe('cancelled');
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /wallet_apply/.test(c[0]))).toBeUndefined();
    expect(allCalls.find((c) => /service_credits/.test(c[0]))).toBeUndefined();
  });

  test('strict guard: delete-with-refund on an already-refunded order → deletes, no second credit, refundedAlready=true', async () => {
    const guardHit = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardHit, { rows: [{ one: 1 }] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o7', user_id: 'u1', price: '200', status: 'cancelled', documents: '[]' }] }],
      ['DELETE FROM orders WHERE id', { rowCount: 1 }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/orders/o7?confirm=yes&refund=yes')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.refunded).toBe(true);
    expect(r.body.refundedAlready).toBe(true);
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /wallet_apply/.test(c[0]))).toBeUndefined();
    expect(allCalls.find((c) => /DELETE FROM orders WHERE id/.test(c[0]))).toBeDefined();
  });

  test('old row (no refund tx) → manual refund still works', async () => {
    const guardEmpty = (text) => text.includes('SELECT 1 FROM transactions');
    db.__routeQuery([
      [guardEmpty, { rows: [] }],
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o8', user_id: 'u1', price: '100', status: 'cancelled', idempotency_key: 'ck8' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o8', user_id: 'u1', price: '100', status: 'refunded', idempotency_key: 'ck8' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o8/status'))
      .send({ status: 'refunded' }).expect(200);
    expect(r.body.order.status).toBe('refunded');
    expect(r.body.refunded).toBe(true);
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const w = allCalls.find((c) => /wallet_apply/.test(c[0]));
    expect(w).toBeDefined();
    expect(w[1]).toEqual(['u1', 100, 'refund', 'refund-o8']);
  });

  test('status refund failure rolls back → 500, not 200 + refunded', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o6', user_id: 'u1', price: '100', status: 'completed' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o6', user_id: 'u1', price: '100', status: 'refunded' }] }],
      ['SELECT * FROM wallet_apply', () => { throw new Error('DB_GONE'); }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o6/status'))
      .send({ status: 'refunded' }).expect(500);
    expect(r.body.error).toBe('FAILED');
  });
});

describe('support messages', () => {
  test('GET /support-templates → 6 templates', async () => {
    const r = await withAdmin(request(app()).get('/api/admin/support-templates')).expect(200);
    expect(r.body.templates).toHaveLength(6);
  });
  test('POST message: empty/too long → 400; order missing → 404; happy → 201', async () => {
    const r1 = await withAdmin(request(app()).post('/api/admin/orders/o1/support-message'))
      .send({ message: '' }).expect(400);
    expect(r1.body.error).toBe('INVALID_MESSAGE');
    const r2 = await withAdmin(request(app()).post('/api/admin/orders/o1/support-message'))
      .send({ message: 'x'.repeat(501) }).expect(400);
    expect(r2.body.error).toBe('INVALID_MESSAGE');
    db.__routeQuery([['SELECT id FROM orders WHERE id', { rows: [] }]]);
    const r3 = await withAdmin(request(app()).post('/api/admin/orders/o1/support-message'))
      .send({ message: 'hello' }).expect(404);
    expect(r3.body.error).toBe('ORDER_NOT_FOUND');
    db.__reset();
    db.__routeQuery([
      ['SELECT id FROM orders WHERE id', { rows: [{ id: 'o1' }] }],
      ['INSERT INTO order_support_messages', { rows: [{ id: 'm1', message: 'hello' }] }],
    ]);
    const r4 = await withAdmin(request(app()).post('/api/admin/orders/o1/support-message'))
      .send({ message: 'hello' }).expect(201);
    expect(r4.body.message.id).toBe('m1');
  });
});

describe('services', () => {
  test('GET /services → 200', async () => {
    db.__routeQuery([['FROM services s LEFT JOIN', { rows: [{ id: 's1' }] }]]);
    const r = await withAdmin(request(app()).get('/api/admin/services')).expect(200);
    expect(r.body.services).toHaveLength(1);
  });

  test.each([false, true])('sets manual order intake to %s while retaining the schedule', async open => {
    db.__routeQuery([['UPDATE services', (sql, params) => {
      expect(params).toEqual([open, 's1']);
      expect(sql).toContain("type = 'manual'");
      expect(sql).toContain("NULLIF(BTRIM(engine_id), '') IS NULL");
      expect(sql).toContain("'{order_intake_open}'");
      return { rows: [{ id: 's1', status: 'active', schedule: { open: '09:00', order_intake_open: open } }] };
    }]]);
    const r = await withAdmin(request(app()).put('/api/admin/services/s1/order-availability')).send({ open }).expect(200);
    expect(r.body.service).toMatchObject({ status: 'active', schedule: { open: '09:00', order_intake_open: open } });
  });

  test('POST /services: invalid type → 400; invalid category → 400; happy → 201', async () => {
    const base = { name: 'Test Service', type: 'manual' };
    const r1 = await withAdmin(request(app()).post('/api/admin/services')).send({ ...base, type: 'magic' }).expect(400);
    expect(r1.body.error).toBe('INVALID_TYPE');
    db.__routeQuery([['SELECT id FROM service_categories WHERE id', { rows: [] }]]);
    const r2 = await withAdmin(request(app()).post('/api/admin/services'))
      .send({ ...base, category_id: 'nope' }).expect(400);
    expect(r2.body.error).toBe('INVALID_CATEGORY');
    db.__reset();
    db.__routeQuery([
      ['SELECT id FROM service_categories WHERE id', { rows: [{ id: 'c1' }] }],
      ['SELECT COALESCE(MAX(serial)', { rows: [{ s: 3 }] }],
      ['INSERT INTO services', { rows: [{ id: 's9', name: 'Test Service' }] }],
    ]);
    const r3 = await withAdmin(request(app()).post('/api/admin/services'))
      .send({ ...base, category_id: 'c1' }).expect(201);
    expect(r3.body.service.id).toBe('s9');
  });

  test('PUT /services/:id: nothing → 400; missing → 404; happy → 200', async () => {
    await withAdmin(request(app()).put('/api/admin/services/s1')).send({}).expect(400);
    db.__routeQuery([['UPDATE services SET', { rows: [] }]]);
    await withAdmin(request(app()).put('/api/admin/services/s1')).send({ price: 5 }).expect(404);
    db.__reset();
    db.__routeQuery([['UPDATE services SET', { rows: [{ id: 's1', price: 5 }] }]]);
    const r = await withAdmin(request(app()).put('/api/admin/services/s1')).send({ price: 5 }).expect(200);
    expect(r.body.service.price).toBe(5);
  });

  test("POST /services/:id/duplicate clones service as disabled copy", async () => {
    db.__routeQuery([
      ["SELECT * FROM services WHERE id = $1", { rows: [{ id: "s1", name: "Doc Service", name_bn: "ডক সেবা", type: "manual", price: 50, serial: 1 }] }],
      ["SELECT COALESCE(MAX(serial), -1) + 1 AS s FROM services", { rows: [{ s: 2 }] }],
      ["INSERT INTO services", { rows: [{ id: "s1_copy", name: "Doc Service (Copy)", name_bn: "ডক সেবা (কপি)", status: "disabled" }] }],
      ["INSERT INTO audit_logs", { rows: [{ id: 1 }] }],
    ]);
    const r = await withAdmin(request(app()).post("/api/admin/services/s1/duplicate")).expect(201);
    expect(r.body.service.id).toBe("s1_copy");
    expect(r.body.service.status).toBe("disabled");
  });


  test('DELETE /services/:id requires confirm=yes', async () => {
    await withAdmin(request(app()).delete('/api/admin/services/s1')).expect(400);
    db.__routeQuery([
      ['SELECT COUNT(*) AS c FROM orders WHERE service_id', { rows: [{ c: '0' }] }],
      ['DELETE FROM services WHERE id', { rows: [{ id: 's1', name: 'S' }] }],
    ]);
    await withAdmin(request(app()).delete('/api/admin/services/s1?confirm=yes')).expect(200);
  });

  test('M-12: delete service with orders → 400 SERVICE_IN_USE', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) AS c FROM orders WHERE service_id', { rows: [{ c: '3' }] }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/services/s1?confirm=yes')).expect(400);
    expect(r.body.error).toBe('SERVICE_IN_USE');
    expect(r.body.orders).toBe(3);
  });

  // REGRESSION GUARD (fixed): PUT /services/reorder must be registered BEFORE
  // PUT /services/:id, otherwise Express matches 'reorder' as :id and the
  // handler becomes dead code returning 400 NOTHING_TO_UPDATE.
  test('PUT /services/reorder works (not shadowed by /services/:id)', async () => {
    const r1 = await withAdmin(request(app()).put('/api/admin/services/reorder'))
      .send({ order: 'nope' }).expect(400);
    expect(r1.body.error).toBe('INVALID_ORDER');
    expect(db.withTransaction).not.toHaveBeenCalled();
    const r2 = await withAdmin(request(app()).put('/api/admin/services/reorder'))
      .send({ order: ['s2', 's1'] }).expect(200);
    expect(r2.body).toEqual({ ok: true });
    expect(db.withTransaction).toHaveBeenCalled();
  });
});

describe('service categories', () => {
  test('POST: short name → 400; happy → 201', async () => {
    const r1 = await withAdmin(request(app()).post('/api/admin/service-categories'))
      .send({ name: 'A' }).expect(400);
    expect(r1.body.error).toBe('INVALID_NAME');
    db.__routeQuery([
      ['INSERT INTO service_categories', { rows: [{ id: 'c1', name: 'Docs' }] }],
    ]);
    const r2 = await withAdmin(request(app()).post('/api/admin/service-categories'))
      .send({ name: 'Docs' }).expect(201);
    expect(r2.body.category.id).toBe('c1');
  });
  test('PUT /service-categories/reorder → 200 via transaction', async () => {
    db.__routeQuery([['SELECT id FROM service_categories ORDER BY', { rows: [{id:'c1'}, {id:'c2'}] }]]);
    await withAdmin(request(app()).put('/api/admin/service-categories/reorder'))
      .send({ order: ['c2', 'c1'], previous_order: ['c1', 'c2'] }).expect(200);
    expect(db.withTransaction).toHaveBeenCalled();
    expect(db.__client.query).toHaveBeenCalledWith(expect.stringContaining('WITH ORDINALITY'), [['c2', 'c1']]);
  });
  test('reorder rejects duplicate and stale category lists before changing positions', async () => {
    const endpoint = '/api/admin/service-categories/reorder';
    await withAdmin(request(app()).put(endpoint)).send({ order: ['c1', 'c1'] }).expect(400);
    db.__routeQuery([['SELECT id FROM service_categories ORDER BY', { rows: [{id:'c2'}, {id:'c1'}] }]]);
    const stale = await withAdmin(request(app()).put(endpoint))
      .send({ order: ['c2', 'c1'], previous_order: ['c1', 'c2'] }).expect(409);
    expect(stale.body.error).toBe('CATEGORY_ORDER_CHANGED');
    expect(db.__client.query).not.toHaveBeenCalledWith(expect.stringContaining('WITH ORDINALITY'), expect.anything());
  });
  test('DELETE requires confirm; 404 when missing', async () => {
    await withAdmin(request(app()).delete('/api/admin/service-categories/c1')).expect(400);
    db.__routeQuery([['DELETE FROM service_categories WHERE id', { rows: [] }]]);
    await withAdmin(request(app()).delete('/api/admin/service-categories/c1?confirm=yes')).expect(404);
  });
});

describe('transactions (security fix: filter allowlist)', () => {
  test('invalid status/type are ignored, never interpolated', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM transactions t', { rows: [{ count: '0' }] }],
      ['FROM transactions t JOIN users', { rows: [] }],
    ]);
    await withAdmin(request(app()).get('/api/admin/transactions?status=hacked&type=bogus')).expect(200);
    const q = db.query.mock.calls.find((c) => /SELECT COUNT\(\*\) FROM transactions t/.test(c[0]));
    expect(q[0]).not.toContain('hacked');
    expect(q[0]).not.toContain('bogus');
    expect(q[1]).toEqual([]);
  });

  test('valid status/type become parameters', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM transactions t', { rows: [{ count: '0' }] }],
      ['FROM transactions t JOIN users', { rows: [] }],
    ]);
    await withAdmin(request(app()).get('/api/admin/transactions?status=pending&type=recharge')).expect(200);
    const q = db.query.mock.calls.find((c) => /SELECT COUNT\(\*\) FROM transactions t/.test(c[0]));
    expect(q[1]).toEqual(['pending', 'recharge']);
  });

  test('approve: not found → 404; not pending → 400 ALREADY_PROCESSED', async () => {
    db.__routeQuery([['SELECT * FROM transactions WHERE id', { rows: [] }]]);
    await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(404);
    db.__reset();
    db.__routeQuery([['SELECT * FROM transactions WHERE id', {
      rows: [{ id: 't1', status: 'approved', user_id: 'u1', amount: '100', type: 'recharge', trxid: 'X' }],
    }]]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('ALREADY_PROCESSED');
  });

  test('approve happy → 200, atomic via withTransaction', async () => {
    db.__routeQuery([['SELECT * FROM transactions WHERE id', {
      rows: [{ id: 't1', status: 'pending', user_id: 'u1', amount: '100', type: 'recharge', trxid: 'TRX1' }],
    }]]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(db.withTransaction).toHaveBeenCalled();
    const w = db.__client.query.mock.calls.find((c) => /wallet_apply/.test(c[0]));
    // C-4 fix: 5th param reuses the existing pending row — no double ledger row
    expect(w[1]).toEqual(['u1', 100, 'recharge', 'TRX1', 't1']);
  });

  test('approve: DUPLICATE_TRANSACTION surfaces as 400 with the message', async () => {
    db.__routeQuery([
      ['SELECT * FROM transactions WHERE id', {
        rows: [{ id: 't1', status: 'pending', user_id: 'u1', amount: '100', type: 'recharge', trxid: 'TRX1' }],
      }],
      ['wallet_apply', () => { throw new Error('DUPLICATE_TRANSACTION'); }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('DUPLICATE_TRANSACTION');
  });

  // Recharge Bug 1 (2026-11-11): a TrxID-less Auto recharge (trxid NULL,
  // number-only Auto) must be manually approvable — before the fix the
  // endpoint threw AUTO_REQUIRES_SMS_MATCH and the money was stuck
  // forever when the SMS never arrived. Guards must still hold.
  test('approve: TrxID-less Auto recharge approves (wallet credited, traceable ref)', async () => {
    db.__routeQuery([['SELECT * FROM transactions WHERE id', {
      rows: [{ id: 't1', status: 'pending', user_id: 'u1', amount: '100', type: 'recharge', trxid: null }],
    }]]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(db.withTransaction).toHaveBeenCalled();
    const w = db.__client.query.mock.calls.find((c) => /wallet_apply/.test(c[0]));
    // No TrxID → no SMS to check; credit uses the traceable 'tx-<id>' ref.
    expect(w[1]).toEqual(['u1', 100, 'recharge', 'tx-t1', 't1']);
  });

  test('approve: amount mismatch still rejected (SMS proof beats the request)', async () => {
    db.__routeQuery([
      ['SELECT * FROM transactions WHERE id', {
        rows: [{ id: 't1', status: 'pending', user_id: 'u1', amount: '100', type: 'recharge', trxid: 'TRX1' }],
      }],
      ['SELECT amount FROM incoming_sms', { rows: [{ amount: '999' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('AMOUNT_MISMATCH');
    expect(r.body.sms_amount).toBe(999);
    expect(r.body.requested_amount).toBe(100);
    expect(db.__client.query.mock.calls.find((c) => /wallet_apply/.test(c[0]))).toBeUndefined();
  });

  test('approve: duplicate still rejected after the Bug 1 fix', async () => {
    db.__routeQuery([
      ['SELECT * FROM transactions WHERE id', {
        rows: [{ id: 't1', status: 'pending', user_id: 'u1', amount: '100', type: 'recharge', trxid: 'TRX1' }],
      }],
      ['wallet_apply', () => { throw new Error('DUPLICATE_TRANSACTION'); }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('DUPLICATE_TRANSACTION');
  });

  test('approve: TrxID-less but already processed → ALREADY_PROCESSED (status check first)', async () => {
    db.__routeQuery([['SELECT * FROM transactions WHERE id', {
      rows: [{ id: 't1', status: 'approved', user_id: 'u1', amount: '100', type: 'recharge', trxid: null }],
    }]]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('ALREADY_PROCESSED');
    expect(db.withTransaction).not.toHaveBeenCalled();
  });

  // Recharge Bug 2 (2026-11-11): latest-SMS-only — both SMS lookups in
  // the approve endpoint took only the LATEST SMS by TrxID, so a newer
  // SMS matched to ANOTHER recharge blocked a valid approve with a wrong
  // AMOUNT_MISMATCH / DUPLICATE_TRANSACTION even though an older unmatched
  // SMS was the correct proof. The fix prefers an UNMATCHED SMS in both
  // lookups. The routes below simulate the real DB: which row LIMIT 1
  // returns depends on the SQL's ORDER BY, so reverting the fix makes
  // these tests fail with the old wrong errors.
  const BUG2_TX = { id: 't1', status: 'pending', user_id: 'u1', amount: '100', type: 'recharge', trxid: 'TRX2' };
  // SMS rows oldest → newest for one shared (fake) TrxID.
  const pickSms = (sql, rows) => {
    const s = String(sql);
    if (s.includes('(matched_recharge_id IS NULL) DESC')) {
      const unmatched = rows.filter((r) => r.matched_recharge_id == null);
      if (unmatched.length) return unmatched[unmatched.length - 1];
      return rows[rows.length - 1];
    }
    return rows[rows.length - 1];
  };
  const bug2Routes = (rows) => ([
    ['SELECT * FROM transactions WHERE id', { rows: [BUG2_TX] }],
    ['SELECT amount FROM incoming_sms', (sql) => ({ rows: [{ amount: pickSms(sql, rows).amount }] })],
    ['SELECT * FROM incoming_sms', (sql) => ({ rows: [pickSms(sql, rows)] })],
    ['SELECT id, trxid, matched_recharge_id FROM incoming_sms', (sql, params) => {
      const row = rows.find((r) => r.id === params[0]);
      return { rows: row ? [row] : [] };
    }],
    ['UPDATE incoming_sms SET matched_recharge_id', (sql, params) => ({ rows: [{ id: params[1] }] })],
  ]);
  const bug2WalletApply = () => db.__client.query.mock.calls.find((c) => /wallet_apply/.test(c[0]));
  const bug2LinkedSms = () => {
    const c = db.__client.query.mock.calls.find((cc) => /UPDATE incoming_sms SET matched_recharge_id/.test(cc[0]));
    return c ? c[1][1] : null; // link params: [txId, smsId, via]
  };

  test('approve Bug 2: old unmatched SMS (amount matches) + newer matched SMS (different amount) → approves via the old SMS', async () => {
    const rows = [
      { id: 's-old', trxid: 'TRX2', amount: '100', matched_recharge_id: null },
      { id: 's-new', trxid: 'TRX2', amount: '999', matched_recharge_id: 'r-other' },
    ];
    db.__routeQuery(bug2Routes(rows));
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(bug2WalletApply()[1]).toEqual(['u1', 100, 'recharge', 'TRX2', 't1']);
    expect(bug2LinkedSms()).toBe('s-old');
  });

  test('approve Bug 2: old unmatched SMS + newer matched SMS of the SAME amount → approves, no DUPLICATE_TRANSACTION', async () => {
    const rows = [
      { id: 's-old', trxid: 'TRX2', amount: '100', matched_recharge_id: null },
      { id: 's-new', trxid: 'TRX2', amount: '100', matched_recharge_id: 'r-other' },
    ];
    db.__routeQuery(bug2Routes(rows));
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(bug2WalletApply()[1]).toEqual(['u1', 100, 'recharge', 'TRX2', 't1']);
    expect(bug2LinkedSms()).toBe('s-old');
  });

  test('approve Bug 2: ALL SMS matched to other recharges → still DUPLICATE_TRANSACTION (guard intact)', async () => {
    const rows = [
      { id: 's-new', trxid: 'TRX2', amount: '100', matched_recharge_id: 'r-other' },
    ];
    db.__routeQuery(bug2Routes(rows));
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('DUPLICATE_TRANSACTION');
    expect(bug2WalletApply()).toBeUndefined();
  });

  test('approve Bug 2: unmatched SMS amount differs → still AMOUNT_MISMATCH (guard intact)', async () => {
    const rows = [
      { id: 's-old', trxid: 'TRX2', amount: '999', matched_recharge_id: null },
      { id: 's-new', trxid: 'TRX2', amount: '100', matched_recharge_id: 'r-other' },
    ];
    db.__routeQuery(bug2Routes(rows));
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/approve')).expect(400);
    expect(r.body.error).toBe('AMOUNT_MISMATCH');
    expect(r.body.sms_amount).toBe(999);
    expect(r.body.requested_amount).toBe(100);
    expect(bug2WalletApply()).toBeUndefined();
  });

  test('reject: not pending → 400 NOT_PENDING; happy → 200', async () => {
    db.__routeQuery([['UPDATE transactions SET status = \'rejected\'', { rows: [] }]]);
    const r1 = await withAdmin(request(app()).put('/api/admin/transactions/t1/reject')).expect(400);
    expect(r1.body.error).toBe('NOT_PENDING');
    db.__reset();
    db.__routeQuery([['UPDATE transactions SET status = \'rejected\'', { rows: [{ id: 't1' }] }]]);
    const r2 = await withAdmin(request(app()).put('/api/admin/transactions/t1/reject')).expect(200);
    expect(r2.body.ok).toBe(true);
  });

  test('reject with cancel_reason → stored on the transaction (audit #28)', async () => {
    db.__routeQuery([['UPDATE transactions SET status = ', { rows: [{ id: 't1', user_id: 'u1', type: 'recharge', amount: 500 }] }]]);
    const r = await withAdmin(request(app()).put('/api/admin/transactions/t1/reject'))
      .send({ cancel_reason: 'ভুল তথ্য' }).expect(200);
    expect(r.body.ok).toBe(true);
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    const upd = allCalls.find((c) => /UPDATE transactions SET status = 'rejected'/.test(c[0]));
    expect(upd).toBeDefined();
    expect(upd[0]).toContain('cancel_reason');
    expect(upd[1]).toContain('ভুল তথ্য');
  });
});

describe('coupons / banners / notices', () => {
  test('POST /coupons: invalid → 400; duplicate code → 409 CODE_TAKEN; happy → 201', async () => {
    const r1 = await withAdmin(request(app()).post('/api/admin/coupons'))
      .send({ code: 'X', type: 'weird' }).expect(400);
    expect(r1.body.error).toBe('INVALID_INPUT');
    db.query.mockImplementation(async (text) => {
      if (/INSERT INTO coupons/.test(text)) { const e = new Error('dup'); e.code = '23505'; throw e; }
      return { rows: [], rowCount: 0 };
    });
    const r2 = await withAdmin(request(app()).post('/api/admin/coupons'))
      .send({ code: 'XX', type: 'promo', amount:10 }).expect(409);
    expect(r2.body.error).toBe('CODE_TAKEN');
    db.__reset();
    db.__routeQuery([['INSERT INTO coupons', { rows: [{ id: 'c1', code: 'X' }] }]]);
    const r3 = await withAdmin(request(app()).post('/api/admin/coupons'))
      .send({ code: 'xx', type: 'promo', amount:10 }).expect(201);
    expect(r3.body.coupon.code).toBe('X'); // uppercased
  });

  test('PUT /coupons/:id: invalid status → 400', async () => {
    const r = await withAdmin(request(app()).put('/api/admin/coupons/c1'))
      .send({ status: 'whatever' }).expect(400);
    expect(r.body.error).toBe('INVALID_STATUS');
  });

  test('DELETE /coupons/:id: happy → 200 with DELETE issued; missing → 404', async () => {
    db.__routeQuery([['DELETE FROM coupons', { rows: [{ code: 'ABC-123' }] }]]);
    const r = await withAdmin(request(app()).delete('/api/admin/coupons/c1')).expect(200);
    expect(r.body.ok).toBe(true);
    const q = db.query.mock.calls.find((c) => /DELETE FROM coupons/.test(c[0]));
    expect(q).toBeTruthy();
    expect(q[1]).toEqual(['c1']);
    db.__reset();
    db.__routeQuery([['DELETE FROM coupons', { rows: [] }]]);
    await withAdmin(request(app()).delete('/api/admin/coupons/nope')).expect(404);
  });

  test('banners: invalid type → 400; happy → 201; update nothing → 400; delete → 200', async () => {
    const r1 = await withAdmin(request(app()).post('/api/admin/banners'))
      .send({ type: 'nope', title: 'T' }).expect(400);
    expect(r1.body.error).toBe('INVALID_INPUT');
    db.__routeQuery([['INSERT INTO banners', { rows: [{ id: 'b1' }] }]]);
    await withAdmin(request(app()).post('/api/admin/banners'))
      .send({ type: 'banner', title: 'T' }).expect(201);
    const r3 = await withAdmin(request(app()).put('/api/admin/banners/b1')).send({}).expect(400);
    expect(r3.body.error).toBe('NOTHING_TO_UPDATE');
    // Test updating type, animation, design_id, active
    db.__routeQuery([['UPDATE banners', { rows: [{ id: 'b1', type: 'popup', design_id: 5 }] }]]);
    const r4 = await withAdmin(request(app()).put('/api/admin/banners/b1'))
      .send({ type: 'popup', design_id: 5, active: true }).expect(200);
    expect(r4.body.banner.type).toBe('popup');
    await withAdmin(request(app()).delete('/api/admin/banners/b1')).expect(200);
  });

  test('notices: invalid → 400; happy → 201; delete → 200', async () => {
    const r1 = await withAdmin(request(app()).post('/api/admin/notices'))
      .send({ title: 'T' }).expect(400);
    expect(r1.body.error).toBe('INVALID_INPUT');
    db.__routeQuery([['INSERT INTO notices', { rows: [{ id: 'n1' }] }]]);
    await withAdmin(request(app()).post('/api/admin/notices'))
      .send({ title: 'T', message: 'M' }).expect(201);
    await withAdmin(request(app()).delete('/api/admin/notices/n1')).expect(200);
  });
});

describe('stats', () => {
  test('GET /stats → 200', async () => {
    db.__routeQuery([['SELECT', { rows: [{ users: '5', orders_total: '3' }] }]]);
    const r = await withAdmin(request(app()).get('/api/admin/stats')).expect(200);
    expect(r.body.users).toBe('5');
  });
  test('GET /stats/sms → count; DB error → 0 (never breaks)', async () => {
    db.__routeQuery([['FROM incoming_sms', { rows: [{ count: '7' }] }]]);
    const r1 = await withAdmin(request(app()).get('/api/admin/stats/sms')).expect(200);
    expect(r1.body.unmatched_sms).toBe(7);
    db.__reset();
    db.query.mockImplementation(async () => { throw new Error('no table'); });
    const r2 = await withAdmin(request(app()).get('/api/admin/stats/sms')).expect(200);
    expect(r2.body.unmatched_sms).toBe(0);
  });
  test('GET /activity-log → 200', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM activity_log', { rows: [{ count: '1' }] }],
      ['FROM activity_log a', { rows: [{ id: 'l1' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/activity-log')).expect(200);
    expect(r.body.total).toBe(1);
  });
  test('GET /activity-log?prefix=auth. → filters by action family', async () => {
    let countParams = null; let rowParams = null;
    db.__routeQuery([
      ['SELECT COUNT(*) FROM activity_log', (t, p) => { countParams = p; return { rows: [{ count: '2' }] }; }],
      ['FROM activity_log a', (t, p) => { rowParams = p; return { rows: [{ id: 'l1', action: 'auth.login' }] }; }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/activity-log?prefix=auth.')).expect(200);
    expect(r.body.total).toBe(2);
    expect(countParams).toContain('auth.%');
    expect(rowParams).toContain('auth.%');
  });
  test('GET /activity-log?q= → searches actor name/phone', async () => {
    let rowParams = null;
    db.__routeQuery([
      ['SELECT COUNT(*) FROM activity_log', { rows: [{ count: '1' }] }],
      ['FROM activity_log a', (t, p) => { rowParams = p; return { rows: [{ id: 'l1' }] }; }],
    ]);
    await withAdmin(request(app()).get('/api/admin/activity-log?q=Rahim')).expect(200);
    expect(rowParams).toContain('%Rahim%');
  });
  test('DELETE /activity-log/old → prunes >30d rows and logs the prune itself', async () => {
    let delSql = null; let logParams = null;
    db.__routeQuery([
      ['DELETE FROM activity_log', (t) => { delSql = t; return { rows: [], rowCount: 7 }; }],
      ['INSERT INTO activity_log', (t, p) => { logParams = p; return { rows: [] }; }],
    ]);
    const r = await withAdmin(request(app()).delete('/api/admin/activity-log/old')).expect(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.deleted).toBe(7);
    expect(delSql).toMatch(/30 days/);
    expect(logParams[1]).toBe('activity.prune');
  });
});

describe('settings (security: whatsapp token masking + rotation)', () => {
  test('GET /settings masks the WhatsApp access token', async () => {
    db.__routeQuery([['SELECT key, value FROM settings', {
      rows: [
        { key: 'whatsapp', value: { enabled: true, access_token: 'real-secret-token', phone_number_id: '1' } },
        { key: 'cashback', value: { percent: 5 } },
      ],
    }]]);
    const r = await withAdmin(request(app()).get('/api/admin/settings')).expect(200);
    expect(r.body.whatsapp.access_token).toBeUndefined();
    expect(r.body.whatsapp.access_token_set).toBe(true);
    expect(r.body.whatsapp.phone_number_id).toBe('1');
    expect(r.body.cashback.percent).toBe(5);
  });

  test('PUT whatsapp with NEW token but no admin_password → 403 WRONG_PASSWORD', async () => {
    db.__routeQuery([["SELECT value FROM settings WHERE key = 'whatsapp'", {
      rows: [{ value: { access_token: 'old-token' } }],
    }]]);
    const r = await withAdmin(request(app()).put('/api/admin/settings'))
      .send({ whatsapp: { access_token: 'brand-new-token' } }).expect(403);
    expect(r.body.error).toBe('WRONG_PASSWORD');
  });

  test('PUT whatsapp with NEW token + wrong password → 403', async () => {
    const pwHash = await auth.hashPassword('correct123');
    db.__routeQuery([
      ["SELECT value FROM settings WHERE key = 'whatsapp'", { rows: [{ value: { access_token: 'old-token' } }] }],
      ['SELECT password_hash FROM users WHERE id', { rows: [{ password_hash: pwHash }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/settings'))
      .send({ whatsapp: { access_token: 'brand-new-token' }, admin_password: 'wrong' }).expect(403);
    expect(r.body.error).toBe('WRONG_PASSWORD');
  });

  test('PUT whatsapp with NEW token + correct password → stored', async () => {
    const pwHash = await auth.hashPassword('correct123');
    db.__routeQuery([
      ["SELECT value FROM settings WHERE key = 'whatsapp'", { rows: [{ value: { access_token: 'old-token' } }] }],
      ['SELECT password_hash FROM users WHERE id', { rows: [{ password_hash: pwHash }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/settings'))
      .send({ whatsapp: { access_token: 'brand-new-token', enabled: true }, admin_password: 'correct123' })
      .expect(200);
    expect(r.body.updated).toContain('whatsapp');
    const ins = db.query.mock.calls.find((c) => /INSERT INTO settings/.test(c[0]) && c[1][0] === 'whatsapp');
    expect(JSON.parse(ins[1][1]).access_token).toBe('brand-new-token');
  });

  test('PUT whatsapp with masked token preserves the stored token', async () => {
    db.__routeQuery([
      ["SELECT value FROM settings WHERE key = 'whatsapp'", { rows: [{ value: { access_token: 'old-token' } }] }],
    ]);
    await withAdmin(request(app()).put('/api/admin/settings'))
      .send({ whatsapp: { access_token: '••••••••', enabled: true } }).expect(200);
    const ins = db.query.mock.calls.find((c) => /INSERT INTO settings/.test(c[0]) && c[1][0] === 'whatsapp');
    expect(JSON.parse(ins[1][1]).access_token).toBe('old-token');
  });

  test('QR rates are independent and keep the configured key', async () => {
    db.__routeQuery([["SELECT value FROM settings WHERE key = 'qr_verify'", { rows: [{ value: { api_key: 'fixture' } }] }]]);
    await withAdmin(request(app()).put('/api/admin/settings'))
      .send({qr_verify:{primary_price:45,bdx_price:39}}).expect(200);
    const ins = db.query.mock.calls.find(c=>/INSERT INTO settings/.test(c[0]) && c[1][0]==='qr_verify');
    expect(JSON.parse(ins[1][1])).toMatchObject({api_key:'fixture',primary_price:45,bdx_price:39});
  });
  test('reject negative QR rates',async()=>{
    await withAdmin(request(app()).put('/api/admin/settings')).send({qr_verify:{bdx_price:-1}}).expect(400);
  });

  test('disallowed settings keys are ignored', async () => {
    const r = await withAdmin(request(app()).put('/api/admin/settings'))
      .send({ jwt_secret: 'hack', unknown_key: 1 }).expect(200);
    expect(r.body.updated).toEqual([]);
  });
});

describe('report dates and completeness', () => {
  test.each(['from=not-a-date', 'from=2026-02-30', 'from=2026-10-31&to=2026-10-01'])(
    'invalid date filter %s rejects instead of exporting all dates', async (query) => {
      const r = await withAdmin(request(app()).get('/api/admin/reports/orders?' + query)).expect(400);
      expect(r.body.error).toBe('INVALID_REPORT_DATES');
      expect(db.query.mock.calls.some(([sql]) => /FROM orders o JOIN users/.test(sql))).toBe(false);
    }
  );

  test.each(['orders', 'transactions'])('an oversized %s report never returns a partial PDF', async (kind) => {
    const table = kind === 'orders' ? 'FROM orders o JOIN users' : 'FROM transactions t JOIN users';
    db.__routeQuery([[table, { rows: Array.from({ length: 501 }, () => ({})) }]]);
    const r = await withAdmin(request(app()).get('/api/admin/reports/' + kind)).expect(422);
    expect(r.body.error).toBe('REPORT_TOO_MANY_ROWS');
  });

  test('valid YYYY-MM-DD from/to are passed as params', async () => {
    db.__routeQuery([['FROM orders o JOIN users', { rows: [] }]]);
    await withAdmin(request(app()).get('/api/admin/reports/orders?from=2026-10-01&to=2026-10-31')).expect(200);
    const q = db.query.mock.calls.find((c) => /FROM orders o JOIN users/.test(c[0]));
    expect(q[1]).toEqual(['2026-10-01', '2026-10-31']);
    expect(q[0]).toContain("o.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Dhaka')");
    expect(q[0]).toContain("o.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')");
  });

  test('GET /reports/transactions → 200 PDF', async () => {
    db.__routeQuery([['FROM transactions t JOIN users', { rows: [] }]]);
    const r = await withAdmin(request(app()).get('/api/admin/reports/transactions')).expect(200);
    expect(r.headers['content-type']).toContain('application/pdf');
  });
});

describe('recharge/pending (TTS notifier endpoint)', () => {
  test('returns list of pending recharges with user names', async () => {
    db.__routeQuery([
      ["WHERE t.status = 'pending' AND t.type = 'recharge'", { rows: [
        { id: 'tx1', amount: 100, user_name: 'করিম' },
      ] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/recharge/pending')).expect(200);
    expect(Array.isArray(r.body.list)).toBe(true);
    expect(r.body.list[0].user_name).toBe('করিম');
  });
});

describe('BDRIS applications (admin visibility + delete)', () => {
  test('GET /api/admin/bdris-applications lists all customers applications', async () => {
    db.__routeQuery([
      ['FROM bdris_applications a', { rows: [{ id: 'a1', ack_no: '265530312', user_name: 'কাস্টমার', user_phone: '01700000000' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/bdris-applications')).expect(200);
    expect(r.body.applications).toHaveLength(1);
    expect(r.body.applications[0].ack_no).toBe('265530312');
  });

  test('GET /api/admin/bdris-applications?q= filters by name/phone/ack', async () => {
    db.__routeQuery([
      ['FROM bdris_applications a', { rows: [] }],
    ]);
    await withAdmin(request(app()).get('/api/admin/bdris-applications?q=%E0%A6%95%E0%A6%B0%E0%A6%BF%E0%A6%AE')).expect(200);
    const list = db.query.mock.calls.find((c) => /FROM bdris_applications a/.test(c[0]));
    expect(list[1]).toEqual(['%করিম%']);
  });

  test('DELETE /api/admin/bdris-applications/:id removes the record', async () => {
    db.__routeQuery([
      ['DELETE FROM bdris_applications', { rows: [{ ack_no: '265530312' }] }],
    ]);
    await withAdmin(request(app()).delete('/api/admin/bdris-applications/a1')).expect(200);
    const del = db.query.mock.calls.find((c) => /DELETE FROM bdris_applications/.test(c[0]));
    expect(del[1]).toEqual(['a1']);
  });
});

describe('P1 premium gaps: refund fields, preview, processing count', () => {
  test('GET /stats exposes orders_processing separately from orders_active', async () => {
    db.__routeQuery([['SELECT', { rows: [{ users: '5', orders_total: '3', orders_active: '4', orders_processing: '2' }] }]]);
    const r = await withAdmin(request(app()).get('/api/admin/stats')).expect(200);
    expect(r.body.orders_processing).toBe('2');
    expect(r.body.orders_active).toBe('4');
    const statsQ = db.query.mock.calls.find((c) => /orders_processing/.test(c[0]));
    expect(statsQ).toBeDefined();
  });

  test('PUT status → refunded returns the actual refund split', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'completed' }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'refunded' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o1/status')).send({ status: 'refunded' }).expect(200);
    expect(r.body.refund).toEqual({ refunded: true, balancePart: 200, creditPart: 0, total: 200 });
  });

  test('PUT status → cancelled with a prior refund reports refundedAlready, no fresh refund', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'new' }] }],
      ['FROM transactions', { rows: [{ '1': 1 }] }],
      ['UPDATE orders SET status', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'cancelled' }] }],
    ]);
    const r = await withAdmin(request(app()).put('/api/admin/orders/o1/status')).send({ status: 'cancelled' }).expect(200);
    expect(r.body.refundedAlready).toBe(true);
    expect(r.body.refund).toEqual({ alreadyRefunded: true });
    const allCalls = [...db.query.mock.calls, ...db.__client.query.mock.calls];
    expect(allCalls.find((c) => /wallet_apply/.test(c[0]))).toBeUndefined();
  });

  test('GET /orders/:id → order + null refund when no refund row exists', async () => {
    db.__routeQuery([
      ['FROM orders o JOIN users', { rows: [{ id: 'o1', user_id: 'u1', price: '200', status: 'refunded' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/orders/o1')).expect(200);
    expect(r.body.order.id).toBe('o1');
    expect(r.body.refund).toBeNull();
  });

  test('GET /orders/:id → 404 when missing', async () => {
    db.__routeQuery([['FROM orders o JOIN users', { rows: [] }]]);
    await withAdmin(request(app()).get('/api/admin/orders/o-missing')).expect(404);
  });

  test('GET /orders/:id/refund-preview → refundable split, whole price to balance by default', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '300', status: 'processing' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/orders/o1/refund-preview')).expect(200);
    expect(r.body).toMatchObject({ order_id: 'o1', price: 300, refundable: true, alreadyRefunded: false, balancePart: 300, creditPart: 0, total: 300 });
  });

  test('GET /orders/:id/refund-preview → alreadyRefunded when a refund row exists, no fresh split', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '300', status: 'cancelled' }] }],
      ['FROM transactions', { rows: [{ amount: '250', created_at: '2026-11-03T00:00:00.000Z' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/orders/o1/refund-preview')).expect(200);
    expect(r.body.alreadyRefunded).toBe(true);
    expect(r.body.refundable).toBe(false);
    expect(r.body.balancePart).toBe(250);
  });

  test('GET /orders/:id/refund-preview → price 0 is not refundable', async () => {
    db.__routeQuery([
      ['SELECT * FROM orders WHERE id', { rows: [{ id: 'o1', user_id: 'u1', price: '0', status: 'processing' }] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/orders/o1/refund-preview')).expect(200);
    expect(r.body.refundable).toBe(false);
    expect(r.body.total).toBe(0);
  });
});
describe('manual user summary (P3 read-only summary)', () => {
  test('GET /api/admin/manual-user-summary counts only completed/delivered manual orders, top 50, honest has_more', async () => {
    // The count subquery also contains GROUP BY, so it must match first.
    db.__routeQuery([
      ['AS total_users', { rows: [{ total_users: '60' }] }],
      ['GROUP BY u.id, u.name, u.phone', { rows: [
        { user_id: 'u1', user_name: 'করিম', user_phone: '01700000000', manual_order_count: '3', manual_total: '450' },
        { user_id: 'u2', user_name: 'রহিম', user_phone: '01800000000', manual_order_count: '1', manual_total: '100' },
      ] }],
    ]);
    const r = await withAdmin(request(app()).get('/api/admin/manual-user-summary')).expect(200);
    expect(r.body.summary).toHaveLength(2);
    expect(r.body.summary[0]).toEqual({ user_id: 'u1', user_name: 'করিম', user_phone: '01700000000', manual_order_count: 3, manual_total: 450 });
    expect(r.body.total_users).toBe(60);
    expect(r.body.shown).toBe(2);
    expect(r.body.has_more).toBe(true);
    const agg = db.query.mock.calls.find((c) => /GROUP BY u\.id, u\.name, u\.phone/.test(c[0]));
    expect(agg[0]).toContain(`o.status IN ('completed', 'delivered')`);
    expect(agg[0]).toContain(`s.type = 'manual'`);
    expect(agg[0]).toContain('LIMIT 50');
  });

  test('GET /api/admin/manual-user-summary is admin-only', async () => {
    await request(app()).get('/api/admin/manual-user-summary').expect(401);
  });
});
