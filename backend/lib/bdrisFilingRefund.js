'use strict';

// FAILED-FILING REFUND (owner decision, 2026-12-18).
//
// The submit charge is taken BEFORE the portal submit. When the engine
// PROVES the filing definitively failed (shared/bdrisApplicationProof
// failure proof — never a bare client report, never silence/timeout),
// the exact charged amount goes back automatically: locked service
// credit to service_credits, the rest to the wallet, through the same
// refundOrderPrice the admin refund uses. That writes the approved
// 'refund-<orderId>' transaction row, so the refund is visible in the
// customer's wallet history and to the admin, and the admin's own
// hasPriorRefund guard can never credit it a second time.
//
// Once only, however many times the ack is replayed: the caller runs
// this inside ONE transaction, an advisory lock serialises duplicate
// reports for the same payment, the order row is locked FOR UPDATE,
// and a prior refund marker / refunded status returns the already-
// refunded answer without moving money. A crash either commits the
// whole refund or rolls it all back — there is no half state.
//
// No schema change: orders.status 'refunded', refund_balance /
// refund_credit (migration 050) and the transactions ledger already
// carry everything.

const serviceCredits = require('./serviceCredits');

const MAX_GENERATION = 50;

// Retry after a refund must charge FRESH. The draft-stable charge key
// would otherwise hit the old debit, read DUPLICATE, and hand back a
// free token for money that was already returned. A payment whose
// order is refunded is spent: the next charge for the same key moves
// to the next generation ref (-r2, -r3, ...). An unrefunded ref is
// returned as-is, so an unknown-outcome retry keeps its original
// payment (idempotent DUPLICATE) and is never charged twice.
async function resolveSubmitRef(query, userId, baseRef) {
  for (let n = 1; n <= MAX_GENERATION; n++) {
    const ref = n === 1 ? baseRef : baseRef + '-r' + n;
    const r = await query(
      `SELECT 1 FROM orders
        WHERE user_id = $1 AND data->>'charge_ref' = $2 AND status = 'refunded'
        LIMIT 1`,
      [userId, ref]
    );
    if (!r.rows.length) return ref;
  }
  throw new Error('SUBMIT_REF_EXHAUSTED');
}

// HELD-CHARGE READ (2026-12-22): the submit charge is taken BEFORE the
// portal submit, so a filing that never reached a proven outcome (a
// code-send 400 afterwards, a view change mid-charge, a lost session)
// leaves real money held on that draft — reused by its next submit,
// never charged again, but invisible until now, which read as "টাকা
// কাটল, কাজ হলো না". This is the SERVER truth for one draft payment,
// read-only: the current generation ref (a refunded payment is spent,
// so resolveSubmitRef already points past it and a refunded draft is
// NOT held), priced from that ref's own approved ledger rows (balance
// + :svc, exactly like the order pricing), and 0 once that payment
// completed a filing. No charge, no refund, no row is written here —
// a preparation/code-send failure still never auto-refunds; only the
// engine-signed final-submit proof does (refundFailedFilingOrder).
async function heldSubmitCharge(query, userId, baseRef) {
  const ref = await resolveSubmitRef(query, userId, baseRef);
  const done = await query(
    `SELECT 1 FROM orders
      WHERE user_id = $1 AND data->>'charge_ref' = $2
        AND status IN ('completed', 'delivered') LIMIT 1`,
    [userId, ref]
  );
  if (done.rows.length) return 0;
  const led = await query(
    `SELECT trxid, amount FROM transactions
      WHERE user_id = $1 AND trxid IN ($2, $3) AND status = 'approved'`,
    [userId, ref, ref + ':svc']
  );
  const total = led.rows.reduce((s, x) => s + Math.abs(Number(x.amount) || 0), 0);
  return Math.round(total * 100) / 100;
}

function orderData(order) {
  try {
    return (typeof order.data === 'string' ? JSON.parse(order.data) : order.data) || {};
  } catch { return {}; }
}

// Refund the proven-failed filing's order. `client` MUST be a
// transaction client (db.withTransaction). Returns
// { refunded, alreadyRefunded?, success?, amount, balancePart, creditPart }.
async function refundFailedFilingOrder(client, { orderId, userId, ref }) {
  // Serialise duplicate acks / replays / two tabs for THIS payment
  // before any read, so the marker check below cannot race.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    ['bdris-filing-refund|' + userId + '|' + ref]);
  const cur = await client.query(
    'SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [orderId, userId]);
  if (!cur.rows.length) throw new Error('REFUND_ORDER_NOT_FOUND');
  const order = cur.rows[0];
  if (orderData(order).charge_ref !== ref) throw new Error('REFUND_REF_MISMATCH');
  const amount = Math.round((Number(order.price) || 0) * 100) / 100;

  // Success is never refunded. The engine consumes the payment at
  // both clean success and proven failure, so one ref cannot do
  // both — this is the backend belt to that brace.
  const done = await client.query(
    `SELECT 1 FROM orders
      WHERE user_id = $1 AND data->>'charge_ref' = $2
        AND status IN ('completed', 'delivered') LIMIT 1`,
    [userId, ref]
  );
  if (done.rows.length || order.status === 'completed' || order.status === 'delivered') {
    return { refunded: false, success: true, amount: 0, balancePart: 0, creditPart: 0 };
  }

  const marker = await client.query(
    `SELECT amount FROM transactions
      WHERE user_id = $1 AND trxid = $2 AND status = 'approved' LIMIT 1`,
    [userId, 'refund-' + order.id]
  );
  if (marker.rows.length || order.status === 'refunded') {
    return {
      refunded: true, alreadyRefunded: true, amount,
      balancePart: Number(order.refund_balance) || 0,
      creditPart: Number(order.refund_credit) || 0,
    };
  }

  // Exact charged amount: the order was priced from this ref's own
  // ledger rows (balance + :svc), and refundOrderPrice rebuilds that
  // same split. A free filing (amount 0) moves nothing but still
  // closes the payment, so the retry gets a fresh ref instead of
  // the consumed one.
  let split = { balancePart: 0, creditPart: 0 };
  if (amount > 0) {
    split = await serviceCredits.refundOrderPrice(client, order, 'refund');
    if (!split.refunded) throw new Error('REFUND_DID_NOT_MOVE');
  }
  await client.query(
    `UPDATE orders
        SET status = 'refunded', refund_balance = $1, refund_credit = $2,
            data = COALESCE(data, '{}'::jsonb) || $3::jsonb, updated_at = NOW()
      WHERE id = $4`,
    [split.balancePart || 0, split.creditPart || 0,
      JSON.stringify({ auto_refund_failed_filing: true, refunded_amount: amount }),
      order.id]
  );
  return {
    refunded: true, alreadyRefunded: false, amount,
    balancePart: split.balancePart || 0, creditPart: split.creditPart || 0,
  };
}

// Definitive application for this exact payment (completed order).
async function paymentAlreadySubmitted(query, userId, ref) {
  const r = await query(
    `SELECT 1 FROM orders
      WHERE user_id = $1 AND data->>'charge_ref' = $2
        AND status IN ('completed', 'delivered') LIMIT 1`,
    [userId, ref]
  );
  return r.rows.length > 0;
}

module.exports = { resolveSubmitRef, refundFailedFilingOrder, heldSubmitCharge, paymentAlreadySubmitted };
