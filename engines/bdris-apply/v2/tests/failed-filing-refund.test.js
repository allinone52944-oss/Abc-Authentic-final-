'use strict';
/* FAILED-FILING REFUND, engine side (2026-12-18). Synthetic only.
   Only a proven-definitive exit is signed; silence / stale error /
   success never carry a failure proof, so the backend cannot refund
   them. Money side: backend/tests/lib/bdris-filing-refund.test.js */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const nodeCrypto = require('node:crypto');
const { StepHandler, isSubmitTokenConsumed } = require('../services/StepHandler');
const { toStepAck } = require('../core/stepAck');
const { verifyFilingFailure } = require('../../../../shared/bdrisApplicationProof');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
const SECRET = 'test-secret-refund';
process.env.JWT_SECRET = SECRET; delete process.env.ABC_JWT_SECRET;
const token = (ref) => { const h = `v1.u1.submit.${ref}.${Date.now()}`;
  return `${h}.${nodeCrypto.createHmac('sha256', SECRET).update(h).digest('hex')}`; };
let n = 0; const freshRef = (p) => `${p}-${Date.now()}-${n++}`;

function harness(opts = {}) {
  const state = { banners: opts.banners || [], errs: opts.errs || [], body: opts.body || '', otp: '', clicks: 0, polls: 0, emitted: [] };
  const vis = { offsetParent: {}, getClientRects: () => [{}] };
  const bannerEls = () => state.banners.map(t => ({ innerText: t, className: 'alert-success', id: '', querySelector: () => null, ...vis }));
  const otpEl = { get value() { return state.otp; }, innerText: '', ...vis };
  const doc = { body: { get innerText() { return [state.body, ...state.banners].filter(Boolean).join('\n'); } },
    querySelectorAll: (sel) => { const s = String(sel);
      if (s.includes('alert-success')) return bannerEls();
      if (s.includes('text-danger')) return state.errs.map(t => ({ innerText: t, className: 'text-danger', querySelector: () => null, ...vis }));
      return []; },
    querySelector: (sel) => sel === '.alert-success' ? (bannerEls()[0] || null) : String(sel).includes('otp') ? otpEl : null };
  const page = { evaluate: async (fn) => { const p = global.document; global.document = doc;
      try { return await fn(); } finally { global.document = p; } },
    waitForTimeout: async (ms) => { if (ms === 600) { state.polls++; if (opts.onPoll) opts.onPoll(state); } },
    waitForEvent: async () => null, screenshot: async () => Buffer.from('x'),
    url: () => 'https://bdris.gov.bd/br/application' };
  const h = new StepHandler({ page }, { emit: (ev, p) => state.emitted.push({ ev, p }), userId: 'u1' });
  h._ensureOtpStep = async () => opts.notOtpStep ? { ok: false, message: '❌ বটের পেজ OTP ধাপে নেই', pageState: {} } : { ok: true };
  h._detectSubmitConfirm = async () => null;
  h._typeInto = async (sels, v) => { state.otp = String(v); return { ok: true }; };
  h._waitVisible = async (sels) => (String(sels).includes('PDF') ? null : { click: async () => {} });
  h._robustClick = async () => { state.clicks++; if (opts.onSubmit) opts.onSubmit(state); return true; };
  return { h, state };
}
const run = (h, tok, otp = '123456') => h.submitS4({ otp, _chargeToken: tok, s1: {}, s2: {}, s2b: {}, s3: {}, s4prep: {} });

describe('engine signs only proven failures', () => {
  it('fresh BDRIS rejection (wrong code): signed for the exact ref, payment consumed, ack carries it', async () => {
    const ref = freshRef('rej'); const tok = token(ref);
    const { h } = harness({ onSubmit: (s) => { s.errs = ['BDRIS: OTP সঠিক নয়']; } });
    const r = await run(h, tok);
    assert.equal(r.ok, false); assert.equal(r.filingFailed, true); assert.equal(r.chargeRef, ref);
    assert.equal(verifyFilingFailure(r.failureProof, 'u1', ref), true);
    assert.equal(verifyFilingFailure(r.failureProof, 'u2', ref), false, 'another user cannot spend it');
    assert.equal(verifyFilingFailure(r.failureProof, 'u1', ref + '-r2'), false, 'another payment cannot spend it');
    assert.equal(isSubmitTokenConsumed(tok), true, 'a refunded payment never submits again');
    const ack = toStepAck(r); assert.equal(ack.failureProof, r.failureProof); assert.equal(ack.chargeRef, ref);
  });
  it('silence = unknown: NO proof, token kept; later proven failure on the SAME payment is signed', async () => {
    const ref = freshRef('unk'); const tok = token(ref);
    const a = await run(harness({}).h, tok);
    assert.equal(a.code, 'SUBMIT_OUTCOME_UNKNOWN');
    assert.equal(a.failureProof, undefined); assert.equal(isSubmitTokenConsumed(tok), false);
    const b = await run(harness({ onSubmit: (s) => { s.errs = ['BDRIS: আবেদন নেওয়া হয়নি']; } }).h, tok);
    assert.equal(b.filingFailed, true); assert.equal(verifyFilingFailure(b.failureProof, 'u1', ref), true);
  });
  it('stale pre-click error + silence proves nothing: no proof', async () => {
    const tok = token(freshRef('stale'));
    const r = await run(harness({ errs: ['আগের ভুল'] }).h, tok);
    assert.equal(r.ok, false); assert.equal(r.failureProof, undefined);
    assert.equal(isSubmitTokenConsumed(tok), false);
  });
  it('pre-click exits (not on OTP step, short code) are proven: nothing was sent', async () => {
    const t1 = token(freshRef('step'));
    const r1 = await run(harness({ notOtpStep: true }).h, t1);
    assert.equal(r1.code, 'BOT_PAGE_NOT_ON_OTP_STEP'); assert.equal(r1.filingFailed, true);
    const t2 = token(freshRef('short'));
    const r2 = await run(harness({}).h, t2, '123');
    assert.equal(r2.filingFailed, true);
  });
  it('success never carries a failure proof; chargeRef rides the record', async () => {
    const ref = freshRef('ok');
    const { h } = harness({ onPoll: (s) => { if (s.polls === 2) { s.banners = ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে']; s.body = 'আবেদনপত্র নম্বর : 265370215'; } } });
    const r = await run(h, token(ref));
    assert.equal(r.ok, true); assert.equal(r.failureProof, undefined); assert.equal(r.chargeRef, ref);
  });
  it('payment gate (bad token) is never signed; page shows refund + unknown-hold honestly', async () => {
    const r = await run(harness({}).h, 'v1.u1.submit.x.1.deadbeef');
    assert.equal(r.blocked, true); assert.equal(r.failureProof, undefined);
    assert.match(html, /flushPendingFailure/);
    assert.match(html, /কাটা টাকা এখনই ফেরত দেওয়া হয়নি, কারণ আবেদন জমা হয়ে থাকতেও পারে/);
    assert.match(html, /failure_proof: \(src && src\.failureProof\)/);
  });
});
