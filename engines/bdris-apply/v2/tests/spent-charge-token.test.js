'use strict';
// SPENT-TOKEN RECONCILE: consumed != dead end. Failed/legacy-unknown
// carries a signed proof for refund+reissue; success shows one reason.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  consumeSubmitToken, isSubmitTokenConsumed, submitTokenSpentOutcome,
  spentSubmitTokenResult, definitiveSubmitFailure, _setConsumedTokensFile,
  _clearConsumedTokensMemory,
} = require('../services/StepHandler');
const { verifyFilingFailure } = require('../../../../shared/bdrisApplicationProof');

let n = 0;
function tok(ref) {
  const body = ['v1', 'u1', 'submit', ref || ('ref-spent-' + (++n)), String(Date.now())].join('.');
  return body + '.' + crypto.createHmac('sha256', process.env.JWT_SECRET).update(body).digest('hex');
}

test('fresh token: not consumed, no spent result', () => {
  const t = tok();
  assert.strictEqual(isSubmitTokenConsumed(t), false);
  assert.strictEqual(spentSubmitTokenResult(t, 'u1'), null);
});

test('used + definitive failure: proof-carrying recovery, not dead end', () => {
  const t = tok('ref-spent-failed');
  const out = definitiveSubmitFailure(t, 'u1', { ok: false, message: 'x' });
  assert.strictEqual(out.filingFailed, true);
  assert.strictEqual(submitTokenSpentOutcome(t), 'failed');
  const spent = spentSubmitTokenResult(t, 'u1');
  assert.strictEqual(spent.code, 'CHARGE_TOKEN_SPENT');
  assert.strictEqual(spent.spentOutcome, 'failed');
  assert.strictEqual(spent.chargeRef, 'ref-spent-failed');
  assert.ok(verifyFilingFailure(spent.failureProof, 'u1', 'ref-spent-failed'));
  assert.ok(!/ইতিমধ্যে ব্যবহৃত/.test(spent.message));
});

test('used + success: one clean already-submitted reason, no proof', () => {
  const t = tok('ref-spent-success');
  assert.strictEqual(consumeSubmitToken(t), true);
  assert.strictEqual(submitTokenSpentOutcome(t), 'success');
  const spent = spentSubmitTokenResult(t, 'u1');
  assert.strictEqual(spent.code, 'CHARGE_TOKEN_SPENT_SUCCESS');
  assert.strictEqual(spent.message, 'এই আবেদনটি ইতিমধ্যে জমা হয়েছে।');
  assert.strictEqual(spent.failureProof, undefined);
});

test('double press / double consume: second consume refused, outcome kept', () => {
  const t = tok('ref-spent-double');
  assert.strictEqual(consumeSubmitToken(t, 'failed'), true);
  assert.strictEqual(consumeSubmitToken(t), false);
  assert.strictEqual(submitTokenSpentOutcome(t), 'failed');
  // re-issued token, same payment ref: still spent (payment identity)
  assert.strictEqual(submitTokenSpentOutcome(tok('ref-spent-double')), 'failed');
  // next generation ref is a fresh payment
  assert.strictEqual(spentSubmitTokenResult(tok('ref-spent-double-r2'), 'u1'), null);
});

test('legacy expiry-only record: unknown outcome, proof for backend reconcile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spent-'));
  const file = path.join(dir, 'consumed.json');
  fs.writeFileSync(file, JSON.stringify({ 'u1|submit|ref-spent-legacy': Date.now() + 86400000 }));
  _setConsumedTokensFile(file);
  try {
    _clearConsumedTokensMemory();
    const t = tok('ref-spent-legacy');
    assert.strictEqual(submitTokenSpentOutcome(t), 'unknown');
    const spent = spentSubmitTokenResult(t, 'u1');
    assert.strictEqual(spent.code, 'CHARGE_TOKEN_SPENT');
    assert.ok(verifyFilingFailure(spent.failureProof, 'u1', 'ref-spent-legacy'));
  } finally {
    _setConsumedTokensFile(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('frontend recovers same press once; backend exposes alreadySubmitted', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
  assert.ok(html.includes('recoverSpentSubmitToken'));
  assert.ok(html.includes("S._spentRecoveryRef === d.chargeRef")); // one recovery per payment
  assert.ok(html.includes('resp.alreadySubmitted'));
  assert.ok(html.includes("_submitSource: 'spent-token-recovery'"));
  assert.ok(!html.includes('চার্জ টোকেন ইতিমধ্যে ব্যবহৃত'));
  const route = fs.readFileSync(path.join(__dirname, '../../../../backend/routes/bdris-apply.js'), 'utf8');
  assert.ok(route.includes('alreadySubmitted: !!(refund && refund.success)'));
  assert.ok(route.includes('paymentAlreadySubmitted(db.query, req.user.id, ref)'));
});
