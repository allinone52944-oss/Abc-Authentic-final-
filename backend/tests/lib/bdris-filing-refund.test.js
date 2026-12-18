'use strict';
// FAILED-FILING REFUND, money side (2026-12-18). Stateful in-memory
// fake of the exact queries lib/bdrisFilingRefund + serviceCredits run:
// ledger, orders, locked credit, wallet_apply (duplicate = throw).
// No real DB, no real money.
const { resolveSubmitRef, refundFailedFilingOrder } = require('../../lib/bdrisFilingRefund');
const { payForService } = require('../../lib/serviceCredits');

function fakeDb({ balance = 500, credits = [] } = {}) {
  const db = { balance, credits: credits.map(c => ({ expires_at: null, ...c })), txs: [], orders: [], nextOrder: 1 };
  db.query = async (text, p = []) => {
    const t = text.replace(/\s+/g, ' ');
    if (/pg_advisory_xact_lock/.test(t)) return { rows: [{}] };
    if (/FROM orders WHERE id = \$1 AND user_id/.test(t))
      return { rows: db.orders.filter(o => o.id === p[0] && o.user_id === p[1]) };
    if (/FROM orders WHERE user_id = \$1 AND data->>'charge_ref' = \$2 AND status IN/.test(t))
      return { rows: db.orders.filter(o => o.user_id === p[0] && o.data.charge_ref === p[1] && ['completed', 'delivered'].includes(o.status)).map(() => ({})) };
    if (/FROM orders WHERE user_id = \$1 AND data->>'charge_ref' = \$2 AND status = 'refunded'/.test(t))
      return { rows: db.orders.filter(o => o.user_id === p[0] && o.data.charge_ref === p[1] && o.status === 'refunded').map(() => ({})) };
    if (/FROM transactions WHERE user_id = \$1 AND trxid = \$2/.test(t))
      return { rows: db.txs.filter(x => x.user_id === p[0] && x.trxid === p[1] && x.status === 'approved') };
    if (/FROM transactions WHERE user_id = \$1 AND trxid IN/.test(t))
      return { rows: db.txs.filter(x => x.user_id === p[0] && [p[1], p[2]].includes(x.trxid) && x.status === 'approved') };
    if (/FROM users WHERE id/.test(t)) return { rows: [{ balance: db.balance }] };
    if (/FROM service_credits WHERE user_id = \$1 AND service_id = \$2 AND remaining > 0/.test(t))
      return { rows: db.credits.filter(c => c.remaining > 0) };
    if (/FROM service_credits WHERE user_id = \$1 AND service_id = \$2 AND remaining < amount/.test(t))
      return { rows: db.credits.filter(c => c.remaining < c.amount && !c.expires_at) };
    if (/UPDATE service_credits SET remaining = remaining -/.test(t)) {
      db.credits.find(c => c.id === p[1]).remaining -= p[0]; return { rows: [] }; }
    if (/UPDATE service_credits SET remaining = remaining \+/.test(t)) {
      db.credits.find(c => c.id === p[1]).remaining += p[0]; return { rows: [] }; }
    if (/INSERT INTO service_credits/.test(t)) {
      if (!db.credits.some(c => c.ref === p[2])) db.credits.push({ id: 'sc' + db.credits.length, ref: p[2], amount: p[3], remaining: p[3], expires_at: null });
      return { rows: [] }; }
    if (/INSERT INTO transactions/.test(t)) {
      db.txs.push({ user_id: p[0], type: 'debit', amount: p[1], trxid: p[2], status: 'approved' }); return { rows: [] }; }
    if (/wallet_apply/.test(t)) {
      if (db.txs.some(x => x.user_id === p[0] && x.trxid === p[3] && x.status === 'approved')) throw new Error('DUPLICATE_TRANSACTION');
      db.balance = Math.round((db.balance + Number(p[1])) * 100) / 100;
      db.txs.push({ user_id: p[0], type: p[2], amount: p[1], trxid: p[3], status: 'approved' });
      return { rows: [{ new_balance: db.balance }] }; }
    if (/UPDATE orders SET status = 'refunded'/.test(t)) {
      const o = db.orders.find(x => x.id === p[3]);
      o.status = 'refunded'; o.refund_balance = p[0]; o.refund_credit = p[1];
      o.data = { ...o.data, ...JSON.parse(p[2]) }; return { rows: [] }; }
    throw new Error('fakeDb: unhandled ' + t.slice(0, 120));
  };
  db.addOrder = (ref, price, status = 'failed') => {
    const o = { id: db.nextOrder++, user_id: 'u1', service_id: 's1', status, price,
      idempotency_key: 'bdris-apply-FAIL-' + ref, data: { kind: 'bdris-apply', charge_ref: ref, failure_reason: 'x' },
      refund_balance: 0, refund_credit: 0 };
    db.orders.push(o); return o;
  };
  return db;
}
const charge = (db, ref, amount) => payForService(db, { userId: 'u1', serviceId: 's1', amount, ref });
const refund = (db, o, ref) => refundFailedFilingOrder(db, { orderId: o.id, userId: 'u1', ref });

describe('failed-filing refund', () => {
  test('rejection refunds the exact charged amount once; duplicate ack never doubles; wallet record visible', async () => {
    const db = fakeDb({ balance: 500 });
    await charge(db, 'ref-a', 137.5); expect(db.balance).toBe(362.5);
    const o = db.addOrder('ref-a', 137.5);
    const r = await refund(db, o, 'ref-a');
    expect(r).toMatchObject({ refunded: true, amount: 137.5, balancePart: 137.5 });
    expect(db.balance).toBe(500); expect(o.status).toBe('refunded');
    expect(db.txs.filter(x => x.trxid === 'refund-' + o.id && x.type === 'refund')).toHaveLength(1);
    const again = await refund(db, o, 'ref-a'); // replay / second tab / crash-retry
    expect(again.alreadyRefunded).toBe(true); expect(db.balance).toBe(500);
    expect(db.txs.filter(x => x.type === 'refund')).toHaveLength(1);
  });
  test('split charge returns locked credit to credit, rest to wallet — exact total', async () => {
    const db = fakeDb({ balance: 200, credits: [{ id: 'c1', amount: 60, remaining: 60 }] });
    await charge(db, 'ref-b', 100);
    expect(db.balance).toBe(160); expect(db.credits[0].remaining).toBe(0);
    const o = db.addOrder('ref-b', 100);
    const r = await refund(db, o, 'ref-b');
    expect(r).toMatchObject({ amount: 100, balancePart: 40, creditPart: 60 });
    expect(db.balance).toBe(200); expect(db.credits[0].remaining).toBe(60);
    await refund(db, o, 'ref-b');
    expect(db.credits[0].remaining).toBe(60); // credit leg never restores twice
  });
  test('success on the same payment is never refunded', async () => {
    const db = fakeDb({ balance: 500 });
    await charge(db, 'ref-c', 80);
    db.addOrder('ref-c', 80, 'completed');
    const failed = db.addOrder('ref-c', 80);
    const r = await refund(db, failed, 'ref-c');
    expect(r).toMatchObject({ refunded: false, success: true });
    expect(db.balance).toBe(420); expect(db.txs.some(x => x.type === 'refund')).toBe(false);
  });
  test('unknown keeps its payment (no new charge); proven failure then refunds; retry charges fresh', async () => {
    const db = fakeDb({ balance: 500 });
    const base = 'bdris-apply-submit-draft-1-u1';
    expect(await resolveSubmitRef(db.query, 'u1', base)).toBe(base);
    await charge(db, base, 90); expect(db.balance).toBe(410);
    // unknown: no proof reaches the backend, no refund, same ref reused
    expect(await resolveSubmitRef(db.query, 'u1', base)).toBe(base);
    await expect(charge(db, base, 90)).rejects.toThrow('DUPLICATE_TRANSACTION');
    expect(db.balance).toBe(410);
    // later proven failure on that payment
    const o = db.addOrder(base, 90);
    expect((await refund(db, o, base)).amount).toBe(90); expect(db.balance).toBe(500);
    // retry: fresh generation, fresh charge, and it can fail+refund again
    const r2 = await resolveSubmitRef(db.query, 'u1', base);
    expect(r2).toBe(base + '-r2');
    await charge(db, r2, 90); expect(db.balance).toBe(410);
    const o2 = db.addOrder(r2, 90);
    expect((await refund(db, o2, r2)).refunded).toBe(true); expect(db.balance).toBe(500);
    expect(await resolveSubmitRef(db.query, 'u1', base)).toBe(base + '-r3');
  });
  test('free filing: nothing moves, payment closed, retry gets a fresh ref', async () => {
    const db = fakeDb({ balance: 500 });
    const o = db.addOrder('free-k', 0);
    const r = await refund(db, o, 'free-k');
    expect(r).toMatchObject({ refunded: true, amount: 0 });
    expect(db.balance).toBe(500); expect(db.txs).toHaveLength(0);
    expect(await resolveSubmitRef(db.query, 'u1', 'free-k')).toBe('free-k-r2');
  });
  test('ref mismatch refuses', async () => {
    const db = fakeDb({});
    const o = db.addOrder('ref-x', 10);
    await expect(refund(db, o, 'ref-y')).rejects.toThrow('REFUND_REF_MISMATCH');
  });
});
