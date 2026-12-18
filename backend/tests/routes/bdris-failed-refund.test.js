'use strict';
// FAILED-FILING REFUND route gate: only the engine-signed proof moves
// money. A bare/forged client claim records the failure and holds.
jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../../shared/bdrisAddressBook', () => ({ loadAddresses: jest.fn() }));
jest.mock('../../utils/push', () => ({
  notifyAdmins: jest.fn().mockResolvedValue({ ok: true }),
  notifyUser: jest.fn().mockResolvedValue({ ok: true }),
}));
const express = require('express');
const request = require('supertest');
const db = require('../../db');
const auth = require('../../auth');
const router = require('../../routes/bdris-apply');
const { signFilingFailure } = require('../../../shared/bdrisApplicationProof');
const REF = 'bdris-apply-submit-draft-9-submit-u1';
const app = () => { const a = express(); a.use(express.json()); a.use('/api/bdris-apply', router); return a; };
const post = (body) => request(app()).post('/api/bdris-apply/applications/failure')
  .set('Authorization', 'Bearer ' + auth.signAccess({ id: 'u1', role: 'user' })).send(body);

function wire() {
  db.__routeQuery([
    ['INSERT INTO bdris_applications', { rows: [{ id: 'f1', inserted: true }] }],
    ['SELECT id, price FROM services', { rows: [{ id: 's1', price: 100 }] }],
    ['SELECT trxid, amount FROM transactions', { rows: [{ trxid: REF, amount: -90 }] }],
    ['INSERT INTO orders', { rows: [{ id: 'o1' }] }],
    ['FROM orders WHERE id = $1', { rows: [{ id: 'o1', user_id: 'u1', service_id: 's1', status: 'failed',
      price: 90, idempotency_key: 'bdris-apply-FAIL-X', data: { charge_ref: REF }, refund_balance: 0, refund_credit: 0 }] }],
    ['wallet_apply', { rows: [{ new_balance: 500 }] }],
  ]);
}
beforeEach(() => { db.__reset(); wire(); });
const walletCalls = () => [...db.query.mock.calls, ...db.__client.query.mock.calls].filter(c => /wallet_apply/.test(c[0]));

describe('POST /applications/failure refund gate', () => {
  test('signed proof: exact ledger amount refunded, Bengali note, refund-<id> row', async () => {
    const r = await post({ name: 'টেস্ট', reason: 'OTP সঠিক নয়', charge_key: 'draft-9-submit',
      charge_ref: REF, failure_proof: signFilingFailure('u1', REF) }).expect(201);
    expect(r.body).toMatchObject({ proven: true, refunded: true, refundAmount: 90 });
    expect(r.body.message).toMatch(/৳90.*ওয়ালেটে ফেরত/);
    expect(walletCalls()).toHaveLength(1);
    expect(walletCalls()[0][1]).toEqual(['u1', 90, 'refund', 'refund-o1']);
    const ord = db.query.mock.calls.find(c => /INSERT INTO orders/.test(c[0]));
    expect(ord[1][4]).toBe(90); // ledger, not the 100 services price
    expect(JSON.parse(ord[1][3]).charge_ref).toBe(REF);
  });
  test('no proof (unknown / bare claim): recorded, held, nothing moves', async () => {
    const r = await post({ name: 'টেস্ট', reason: 'জমা হয়নি', charge_key: 'draft-9-submit', charge_ref: REF }).expect(201);
    expect(r.body).toMatchObject({ proven: false, refunded: false, refundAmount: 0 });
    expect(r.body.message).toMatch(/এখনই ফেরত দেওয়া হয়নি/);
    expect(walletCalls()).toHaveLength(0);
  });
  test('forged / other-user proof: held, nothing moves', async () => {
    for (const proof of ['a'.repeat(64), signFilingFailure('u2', REF), signFilingFailure('u1', REF + '-r2')]) {
      db.__reset(); wire();
      const r = await post({ name: 'টেস্ট', reason: 'x', charge_ref: REF, failure_proof: proof }).expect(201);
      expect(r.body.refunded).toBe(false); expect(walletCalls()).toHaveLength(0);
    }
  });
  test('charge after a refund uses the next generation ref', async () => {
    db.__reset();
    db.__routeQuery([
      ['SELECT price FROM services', { rows: [{ price: '90' }] }],
      [(t, p) => /status = 'refunded'/.test(t) && p[1] === REF, { rows: [{}] }],
      ['SELECT id FROM services', { rows: [{ id: 's1' }] }],
      ['users WHERE id = $1 FOR UPDATE', { rows: [{ balance: 500 }] }],
      ['wallet_apply', { rows: [{ new_balance: 410 }] }],
    ]);
    const r = await request(app()).post('/api/bdris-apply/charge/submit')
      .set('Authorization', 'Bearer ' + auth.signAccess({ id: 'u1', role: 'user' }))
      .send({ idempotency_key: 'draft-9-submit' }).expect(200);
    expect(r.body.charged).toBe(90);
    expect(walletCalls().pop()[1][3]).toBe(REF + '-r2');
    expect(r.body.chargeToken.split('.')[3]).toBe(REF + '-r2');
  });
});
