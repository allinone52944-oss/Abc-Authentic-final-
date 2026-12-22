'use strict';
/* EMPTY-FIELD submit (2026-12-22 live): 3 submit clicks, verify/
   POST requests 0, reason "অনুগ্রহ করে ঘরটি পূরণ করুন!" then the
   declaration instruction as reason; stale duplicate toast on
   screen. Pre-click read-back names the unseated ঘর before any
   click, same validation never loops, stale text never definitive.
   Synthetic only. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');
const { StepHandler, normalizeSubmitErr, isStaleSubmitErr,
  namedSubmitFieldFailure } = require('../services/StepHandler');
const { classifySubmitError } = require('../services/submitNetwork');

const OTP = '123456'; const PHONE = '01712345678'; const ACK = '265370215';
const SUCCESS_HTML = `<html><body><div>আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে</div>
  <p>আবেদনপত্র নম্বর : ${ACK}</p><a href="/admin/br/application/print?id=9">প্রিন্ট</a></body></html>`;
const errHtml = (t) => `<html><body><form><div class="alert alert-danger">${t}</div></form></body></html>`;
const DUP = 'এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে';
const INSTRUCTION = 'আবেদনপত্রটি সাবমিট করার পূর্বে সকল তথ্য ঠিক আছে কিনা দেখে নিন ও আবেদনকারীকে দেখান।';

function token(ref) {
  const head = `v1.u1.submit.${ref}.${Date.now()}`;
  return `${head}.${nodeCrypto.createHmac('sha256', 'test-secret-emptyfield').update(head).digest('hex')}`;
}
function harness(opts = {}) {
  const state = { banners: [], errs: [], body: '', links: [], otp: '',
    clicks: 0, polls: 0, emitted: [], replayCalls: [], reseatCalls: 0 };
  const vis = { offsetParent: {}, getClientRects: () => [{}] };
  const otpEl = { get value() { return state.otp; }, innerText: '', ...vis };
  const doc = {
    body: { get innerText() { return state.body; } },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('text-danger')) return state.errs.map(t => ({ innerText: t, className: 'text-danger', querySelector: () => null, ...vis }));
      if (s.startsWith('a[')) return state.links.map(h => ({ getAttribute: () => h, ...vis }));
      return [];
    },
    querySelector: (sel) => (String(sel).includes('otp') ? otpEl : null),
  };
  const listeners = {};
  const fire = async (ev, arg) => { for (const fn of (listeners[ev] || []).slice()) await fn(arg); };
  const net = {
    async verify(status = 200, isVerified = true) {
      const req = { method: () => 'POST', url: () => `https://bdris.gov.bd/api/otp/verify?otp=${OTP}&phone=${PHONE}` };
      await fire('request', req);
      await fire('response', { request: () => req, url: req.url, status: () => status,
        text: async () => JSON.stringify({ isVerified }) });
    },
    async post(status = 200, html = SUCCESS_HTML) {
      const req = { method: () => 'POST', url: () => 'https://bdris.gov.bd/br/application' };
      await fire('request', req);
      await fire('response', { request: () => req, url: req.url, status: () => status, text: async () => html });
    },
    async success() { await net.verify(); await net.post(); },
  };
  const page = {
    on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    off: (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
    evaluate: async (fn, arg) => { const p = global.document; global.document = doc;
      try { return await fn(arg); } finally { global.document = p; } },
    waitForTimeout: async () => {},
    waitForEvent: async () => null,
    screenshot: async () => Buffer.from('fakepng'),
    url: () => 'https://bdris.gov.bd/br/application',
  };
  const h = new StepHandler({ page }, { emit: (ev, p) => state.emitted.push({ ev, p }), userId: 'u1',
    submitTiming: { unknownWatchPollMs: 5, unknownWatchMs: 200 } });
  h._ensureOtpStep = async () => ({ ok: true });
  h._detectSubmitConfirm = async () => null;
  h._typeInto = async (sels, v) => { state.otp = String(v); return { ok: true }; };
  h._waitVisible = async (sels) => (String(sels).includes('PDF') ? null : { click: async () => {} });
  h._robustClick = async () => { state.clicks++; if (opts.onClick) await opts.onClick(state.clicks, net, state); return true; };
  h._submitReseatBridge = async (a) => { state.reseatCalls++;
    return opts.reseat ? opts.reseat(a, state.reseatCalls)
      : { withCinno: true, notes: [], valid: true, errs: [], failures: [] }; };
  h._replayForSubmit = async (d, o) => { state.replayCalls.push(o); return { ok: true }; };
  return { h, state, net };
}
async function run(h, ref) {
  const prev = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-emptyfield';
  const lines = []; const orig = console.log;
  console.log = (...a) => lines.push(a.map(String).join(' '));
  try {
    const r = await h.submitS4({ otp: OTP, _chargeToken: token(ref),
      s1: { firstNameEn: 'Fixture' }, s2: {}, s2b: {}, s3: {}, s4prep: { phone: PHONE } });
    return { r, lines };
  } finally {
    console.log = orig;
    if (prev === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prev;
  }
}
const outcome = (lines) => JSON.parse(lines.find(l => l.startsWith('S4OTP-OUTCOME:')).slice(15));

describe('empty-field helpers', () => {
  it('stale duplicate in toast costume equals bare baseline', () => {
    assert.equal(isStaleSubmitErr(`check_circle Error! ${DUP} - ************0823`, [DUP]), true);
    assert.equal(isStaleSubmitErr('অনুগ্রহ করে ঘরটি পূরণ করুন!', [DUP]), false);
    assert.ok(!normalizeSubmitErr(`check_circle Error! ${DUP}`).includes('check'));
  });
  it('named failure: site label wins, instruction/duplicate never reason', () => {
    const n = namedSubmitFieldFailure([
      { text: INSTRUCTION, field: 'declaration', label: 'ঘোষণা' },
      { text: DUP, field: 'ubrn', label: '' },
      { text: 'অনুগ্রহ করে ঘরটি পূরণ করুন!', field: 'declaration', label: 'ঘোষণা' },
    ], [INSTRUCTION]);
    assert.equal(n.field, 'ঘোষণা');
    assert.equal(n.reason, 'ঘোষণা — অনুগ্রহ করে ঘরটি পূরণ করুন!');
    assert.equal(namedSubmitFieldFailure([], [INSTRUCTION, DUP]), null);
  });
  it('Bengali duplicate classifies substantive-duplicate', () => {
    assert.equal(classifySubmitError(DUP, 200), 'duplicate');
  });
  it('reseat bridge: attestation/relation return values become named failures', async () => {
    const { h } = harness();
    delete h._submitReseatBridge;
    h._ensureDocsAttestation = async () => ({ declaration: false, relationExact: false,
      namePresent: true, nameFilled: false });
    h._ensureExactPhone = async () => ({ ok: true });
    h._validateFormProbe = async () => ({ valid: false, errs: [INSTRUCTION],
      fieldErrs: [{ text: INSTRUCTION, field: 'declaration', label: 'ঘোষণা' }] });
    const r = await StepHandler.prototype._submitReseatBridge.call(h, {
      data: { relation: 'SELF', s4prep: { phone: PHONE } }, fd: { s1: {}, s3: {} }, cinnos: [] });
    assert.deepEqual(r.failures.map(f => f.field), ['ঘোষণা', 'সম্পর্ক', 'আবেদনকারীর নাম']);
    assert.equal(r.failedField, 'ঘোষণা');
    assert.deepEqual(r.errs, [], 'instruction filtered from errs');
  });
});

describe('empty-field submit flow', () => {
  it('pre-click unseated ঘর: zero clicks, named field, refund proof, journal field', async () => {
    const { h, state } = harness({ reseat: () => ({ withCinno: true, valid: false, errs: [],
      failures: [{ field: 'ঘোষণা', reason: 'ঘোষণা — টিক দেওয়া হয়নি, ঘরটি পূরণ করুন' }] }) });
    const { r, lines } = await run(h, 'preclick-empty');
    assert.equal(state.clicks, 0);
    assert.equal(r.failed[0].field, 'ঘোষণা');
    assert.match(r.failed[0].reason, /ঘোষণা/);
    assert.equal(r.filingFailed, true); assert.ok(r.failureProof);
    assert.equal(outcome(lines).failedField, 'ঘোষণা');
    assert.equal(outcome(lines).submitClicks, 0);
  });
  it('live shape: click sent nothing, same validation after reseat -> 1 click, no replay loop', async () => {
    const { h, state } = harness({ reseat: (a) => (a.preClick
      ? { withCinno: true, valid: true, errs: [], failures: [] }
      : { withCinno: true, valid: false, errs: ['অনুগ্রহ করে ঘরটি পূরণ করুন!'],
          failures: [{ field: 'সম্পর্ক', reason: 'সম্পর্ক — অনুগ্রহ করে ঘরটি পূরণ করুন!' }] }) });
    const { r, lines } = await run(h, 'live-empty');
    assert.equal(state.clicks, 1, 'no 3-click loop');
    assert.equal(state.replayCalls.length, 0);
    assert.equal(r.failed[0].field, 'সম্পর্ক');
    assert.ok(!r.failed[0].reason.includes('সাবমিট করার পূর্বে'), 'instruction never reason');
    const o = outcome(lines);
    assert.equal(o.stage, 'no_verify_request');
    assert.equal(o.failedField, 'সম্পর্ক');
    assert.deepEqual(o.bridges, ['reseat']);
  });
  it('stale duplicate alone after POST: unknown/watch, never definitive', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      await net.verify(); await net.post(200, errHtml(`check_circle Error! ${DUP} - ************0823`)); } });
    state.errs = [DUP];
    const { r } = await run(h, 'stale-dup');
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN');
    assert.ok(!r.filingFailed);
    assert.equal(state.clicks, 1);
  });
  it('fresh duplicate after POST: definitive exact site sentence, one click', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      await net.verify(); await net.post(200, errHtml(DUP)); } });
    const { r } = await run(h, 'fresh-dup');
    assert.equal(r.filingFailed, true);
    assert.ok(r.failed[0].reason.includes('একাধিক জন্মের রেকর্ড'));
    assert.equal(state.clicks, 1); assert.equal(state.replayCalls.length, 0);
  });
  it('success still wins over stale duplicate text', async () => {
    const { h, state } = harness({ onClick: async (n, net) => { await net.success(); } });
    state.errs = [`check_circle Error! ${DUP}`];
    const { r } = await run(h, 'success-stale');
    assert.equal(r.ok, true); assert.equal(r.ackNum, ACK);
  });
  it('frontend cleanErrorText strips check_circle (source)', () => {
    const fe = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
    assert.match(fe, /check_circle\|error_outline/);
  });
});
