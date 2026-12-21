'use strict';
// HELD-CHARGE READ (2026-12-22): a draft whose submit charge was taken
// but whose filing never reached a proven outcome shows the exact held
// amount from the ledger — read-only, owner-scoped, refunded/completed
// payments are not held. Stateful in-memory fake; no real DB or money.
jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../../shared/bdrisAddressBook', () => ({ loadAddresses: jest.fn() }));
const express = require('express');
const request = require('supertest');
const db = require('../../db');
const auth = require('../../auth');
const router = require('../../routes/bdris-apply');

const app = () => { const a = express(); a.use(express.json()); a.use('/api/bdris-apply', router); return a; };
const post = (body, user = 'u1') => request(app()).post('/api/bdris-apply/charge/held')
  .set('Authorization', 'Bearer ' + auth.signAccess({ id: user, role: 'user' })).send(body);
const REF = 'bdris-apply-submit-draft-9-submit-u1';

let orders; let txs; let texts;
beforeEach(() => {
  db.__reset(); orders = []; txs = []; texts = [];
  db.query.mockImplementation(async (text, p = []) => {
    texts.push(text);
    const t = text.replace(/\s+/g, ' ');
    if (/status = 'refunded'/.test(t))
      return { rows: orders.filter(o => o.user_id === p[0] && o.charge_ref === p[1] && o.status === 'refunded').map(() => ({})) };
    if (/status IN \('completed', 'delivered'\)/.test(t))
      return { rows: orders.filter(o => o.user_id === p[0] && o.charge_ref === p[1] && ['completed', 'delivered'].includes(o.status)).map(() => ({})) };
    if (/FROM transactions/.test(t))
      return { rows: txs.filter(x => x.user_id === p[0] && [p[1], p[2]].includes(x.trxid) && x.status === 'approved') };
    throw new Error('unhandled ' + t.slice(0, 120));
  });
});
const debit = (trxid, amount, user_id = 'u1') => txs.push({ user_id, trxid, amount, status: 'approved' });

describe('POST /charge/held', () => {
  test('held split charge reads back the exact ledger total; uncharged draft omitted', async () => {
    debit(REF, -30); debit(REF + ':svc', -20);
    const r = await post({ idempotency_keys: ['draft-9-submit', 'draft-10-submit'] }).expect(200);
    expect(r.body.held).toEqual([{ key: 'draft-9-submit', amount: 50 }]);
  });

  test('reading charges nothing and writes nothing', async () => {
    debit(REF, -50);
    await post({ idempotency_keys: ['draft-9-submit'] }).expect(200);
    await post({ idempotency_keys: ['draft-9-submit'] }).expect(200);
    expect(texts.every(t => /^\s*SELECT/.test(t))).toBe(true);
    expect(db.withTransaction).not.toHaveBeenCalled();
    expect(txs).toHaveLength(1);
  });

  test('owner scope: another account sees nothing, even with the same key', async () => {
    debit(REF, -50);
    debit(REF, -999, 'u2'); // same trxid text, other owner — never counted for u1
    expect((await post({ idempotency_keys: ['draft-9-submit'] }).expect(200)).body.held)
      .toEqual([{ key: 'draft-9-submit', amount: 50 }]);
    expect((await post({ idempotency_keys: ['draft-9-submit'] }, 'u2').expect(200)).body.held).toEqual([]);
  });

  test('refunded payment is not held; a fresh generation charge is', async () => {
    debit(REF, -50);
    orders.push({ user_id: 'u1', charge_ref: REF, status: 'refunded' });
    expect((await post({ idempotency_keys: ['draft-9-submit'] }).expect(200)).body.held).toEqual([]);
    debit(REF + '-r2', -55);
    expect((await post({ idempotency_keys: ['draft-9-submit'] }).expect(200)).body.held)
      .toEqual([{ key: 'draft-9-submit', amount: 55 }]);
  });

  test('completed filing is not held money', async () => {
    debit(REF, -50);
    orders.push({ user_id: 'u1', charge_ref: REF, status: 'completed' });
    expect((await post({ idempotency_keys: ['draft-9-submit'] }).expect(200)).body.held).toEqual([]);
  });

  test('key canonicalisation matches the charge endpoint (dots)', async () => {
    debit('bdris-apply-submit-draft-9-submit-u1', -50);
    expect((await post({ idempotency_keys: ['draft.9.submit'] }).expect(200)).body.held)
      .toEqual([{ key: 'draft.9.submit', amount: 50 }]);
  });

  test('auth required; malformed / oversized key lists refused', async () => {
    await request(app()).post('/api/bdris-apply/charge/held').send({ idempotency_keys: [] }).expect(401);
    await post({}).expect(400);
    await post({ idempotency_keys: Array.from({ length: 51 }, (_, i) => 'k' + i) }).expect(400);
    expect((await post({ idempotency_keys: [] }).expect(200)).body.held).toEqual([]);
  });
});
