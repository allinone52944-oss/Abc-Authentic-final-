'use strict';
/* CHANGED-PHONE OTP PROOF (2026-12-18) — synthetic only, no live
   site, no real numbers, no code ever sent. Live defect: a code
   sent to one number, the number changed, send pressed again —
   progress, then silence. Root cause chain pinned here:
   _passedOps.SUBMIT_S4_PREP survived a manual/resend attempt, so
   the failure ack was suppressed as stale; phone edit nulled the
   proof, defeating the stale return button; renders certified
   the field as sent; proof bound to ack-time field, not payload.
   Backend: countdown waited out, error toast first, network tap
   verdict, top-level codes, scrubbed logs, nested s4prep. */
const { describe, it, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
const { StepHandler } = require('../services/StepHandler');
const { toStepAck } = require('../core/stepAck');

const OLD = '01000001111'; const NEW = '01000002222';
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}

function load(opts = {}) {
  const calls = { banner: [], fail: [], notes: [], emits: [], body: [], btns: [], preview: 0 };
  const elsMap = { docsSyncPendingWrap: { innerHTML: '' }, ...(opts.els || {}) };
  const docs = [{ name: 'a.jpg', docType: '40', base64: 'QUFB' }, { name: 'b.jpg', docType: '41', base64: 'QkJC' }];
  const S = { view: 'flow', mode: 'manual', pvMode: false, ready: true, cur: 6,
    _opQ: [], _passedOps: {}, _sentP: {}, otpStage: 'review', draftId: null,
    d: { uiStep: 6, s0: {}, s1: { dob: '2020-05-01' }, s2: {}, s2b: {},
      relation: 'পিতা', other: {}, docs, phone: OLD, email: '' } };
  const ctx = { S, console, Date, setTimeout, clearTimeout,
    $: id => elsMap[id] || null, els: () => [],
    document: { getElementById: id => elsMap[id] || null },
    esc: s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    socket: { connected: true, emit: (op, payload) => calls.emits.push({ op, payload }) },
    traceQ: () => {}, bnDigits: s => String(s || ''), defaultRelation: () => 'পিতা',
    goStep: () => {}, autoSaveDraft: () => {}, saveDraft: () => {},
    busy: () => {}, note: (m, c) => calls.notes.push({ m, c }), noteOff: () => {},
    showFail: l => calls.fail.push(l), hideFail: () => {}, hideBanner: () => {},
    showBanner: (cls, htmlText, fn, label) => calls.banner.push({ cls, htmlText, fn, label }),
    applyVerifyMeta: () => {}, settlePendingVerify: () => {}, opProgressClear: () => {},
    unlockStep3: () => {}, ensureReady: cb => cb(),
    setView: () => {}, renderStepper: () => {}, showBody: h => calls.body.push(h),
    setBtns: b => { calls.btns = b; }, directHttpEnabled: () => false,
    renderPreview: () => { calls.preview++; }, renderAuto: () => {}, abortChain: () => {},
    autoPrep: () => ctx.emitStep('SUBMIT_S4_PREP', ctx.payloadFor('SUBMIT_S4_PREP')),
  };
  vm.createContext(ctx);
  vm.runInContext(
    (html.match(/const FAMILY_180_BN = '[^']+';/) || [''])[0] + '\n' +
    (html.match(/const OPS = \[[\s\S]*?\n\];/) || [''])[0] + '\n' +
    (html.match(/const OTP_SENT_AT_WINDOW_MS = [^;]+;/) || [''])[0] + '\n' +
    ['san', 'cleanErrorText', 'stepFieldMessage', 'isEngineFailure', 'isFamily180Client', 'syncReasonText', 'parentSyncPending', 'clearParentSyncPending',
     'isOtpCapReason', 'handleParentSyncPrepFailure',
     'docsSyncPending', 'docsNextBlockedItem', 'docsReasonText', 'markDocsSyncBlocked',
     'clearDocsSyncPending', 'docsSyncPendingLine', 'docsSyncPendingHtml', 'paintDocsSyncPending',
     'showDocsBlockedBanner', 's2InFlight', 'docsPartialHash', 'docsMetaSig', 'docsReadyForResend',
     'documentsReturnAction', 'sigOf', 'dropSent', 'takeQueuedPrep', 'takeQueuedOtp', 'opLabel',
     'otpProofPhone', 'recordOtpProof', 'freshOtpProof', 'holdFreshOtpResend', 'inFlightPrepPhone', 'phoneTailOf', 'paintContactPhone', 'bnDigits', 'normalizePhoneBd', 'syncContactFromDom', 'otpSendFailItem', 'otpErrorText', 'unexpiredIsOurProof', 'otpReturnAction',
     'clearTypedOtp', 'emitStep', 'pumpOpQ', 'opFinish', 'opAbort', 'payloadFor', 'collectStep6',
     'sendOtp', 'renderOtpCode', 'showPvOtp', 'showAutoOtpOnPreview', 'otpPrepAck', 'manualStepAck']
    .map(extractFn).join('\n'), ctx);
  return { ctx, S, calls, elsMap };
}
const FAIL = { blocked: true, code: 'OTP_SEND_DISABLED',
  failed: [{ field: 'ওটিপি পাঠান', code: 'OTP_SEND_DISABLED', reason: 'কোড পাঠানোর বাটন এখন নিষ্ক্রিয় — কাউন্টডাউন চলছে (0:45) — কোড পাঠানো হয়নি' }] };
function sentToOld(h) { h.S._otpSessionLive = true; h.S._sentPhone = OLD; h.S._passedOps.SUBMIT_S4_PREP = true; }

describe('frontend: changed phone', () => {
  it('changed-phone FAILED ack is visible (the live silence)', () => {
    const h = load(); sentToOld(h); h.S.d.phone = NEW;
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    assert.equal(h.S._passedOps.SUBMIT_S4_PREP, undefined, 'new attempt voids old pass centrally');
    assert.equal(h.calls.emits[0].payload.phone, NEW, 'payload carries the new number');
    h.ctx.manualStepAck(FAIL);
    assert.ok(h.calls.fail.flat().join(' ').includes('কাউন্টডাউন'), 'real reason shown');
    assert.equal(h.calls.banner.length, 1, 'retry banner, not silence');
    assert.equal(h.S._sentPhone, OLD, 'old proof intact, new number never certified');
  });

  it('changed phone sends: proof = payload, view names the new tail', () => {
    const h = load(); sentToOld(h); h.S.d.phone = NEW;
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    h.ctx.manualStepAck({ ok: true, failed: [], otpSent: true });
    assert.equal(h.S._sentPhone, NEW);
    assert.equal(h.S._passedOps.SUBMIT_S4_PREP, true);
    assert.ok(h.calls.body.join(' ').includes('2222'), 'tail from proof');
  });

  it('unchanged resend: failure also visible, success keeps proof', () => {
    const h = load(); sentToOld(h); h.S.otpStage = 'code';
    h.elsMap.otpSentHint = { innerHTML: '' };
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    h.ctx.manualStepAck(FAIL);
    assert.equal(h.calls.banner.length, 1);
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    h.ctx.manualStepAck({ ok: true, failed: [], otpSent: true });
    assert.equal(h.S._sentPhone, OLD);
    assert.match(h.elsMap.otpSentHint.innerHTML, /1111/);
  });

  it('ok ack WITHOUT otpSent never marks prep passed', () => {
    const h = load();
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    h.ctx.manualStepAck({ ok: true, failed: [], otpSent: false });
    assert.equal(h.S._passedOps.SUBMIT_S4_PREP, undefined);
    assert.ok(h.calls.fail.length, 'honest unproven failure');
  });

  it('mid-op edit: proof stays the payload number, no sent claim for current', () => {
    const h = load();
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP')); // OLD in payload
    h.S.d.phone = NEW; // edited while running
    h.ctx.manualStepAck({ ok: true, failed: [], otpSent: true });
    assert.equal(h.S._sentPhone, OLD, 'bound to payload, not ack-time field');
    assert.ok(h.calls.fail.flat().join(' ').includes('1111'));
    assert.equal(h.calls.body.length, 0, 'no OTP view claiming the new number');
  });

  it('stale return button after edit forces a real send; same number returns', () => {
    const h = load({ els: { c_phone: { value: NEW, classList: { remove: () => {}, add: () => {} } }, c_email: { value: '', classList: { remove: () => {}, add: () => {} } } } });
    sentToOld(h); h.S.d.phone = NEW;
    h.ctx.otpReturnAction();
    assert.deepEqual(h.calls.emits.map(e => e.op), ['SUBMIT_S4_PREP']);
    assert.equal(h.calls.emits[0].payload.phone, NEW);
    const g = load({ els: { c_phone: { value: OLD, classList: { remove: () => {}, add: () => {} } }, c_email: { value: '', classList: { remove: () => {}, add: () => {} } } } });
    sentToOld(g); g.ctx.otpReturnAction();
    assert.equal(g.calls.emits.length, 0); assert.ok(g.calls.body.join(' ').includes('1111'));
  });

  it('render never self-certifies; showPvOtp refuses without proof', () => {
    const h = load(); h.S.d.phone = NEW;
    h.ctx.renderOtpCode(true);
    assert.equal(h.S._sentPhone || null, null);
    assert.ok(h.calls.body.join(' ').includes('কোড এখনো পাঠানো হয়নি'));
    const g = load({ els: { pvOtpSec: { innerHTML: '' } } }); g.S.d.phone = NEW;
    g.ctx.showPvOtp();
    assert.equal(g.elsMap.pvOtpSec.innerHTML, '');
    assert.equal(g.S._sentPhone || null, null);
  });

  it('manual submit guard: code for old number never submits against new', () => {
    const h = load(); sentToOld(h); h.ctx.renderOtpCode(true);
    h.S.d.phone = NEW;
    h.calls.btns[0].fn();
    assert.equal(h.calls.emits.length, 0);
    assert.ok(h.calls.notes.some(n => /নিশ্চিত নয়/.test(n.m)));
  });

  it('unexpired: same number is proof, changed number is the real reason only', () => {
    const UNEXP = { blocked: true, failed: [{ field: 'ওটিপি পাঠান', reason: 'সাইটের সেন্ড-জবাব: 400 — ওটিপি-এর মেয়াদ শেষ হয়নি' }] };
    const h = load(); sentToOld(h); h.S.d.phone = NEW;
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    h.ctx.manualStepAck(UNEXP);
    assert.equal(h.calls.body.length, 0, 'no sent view for the new number');
    assert.ok(h.calls.fail.flat().join(' ').includes('মেয়াদ শেষ হয়নি'));
    const g = load(); sentToOld(g);
    g.ctx.emitStep('SUBMIT_S4_PREP', g.ctx.payloadFor('SUBMIT_S4_PREP'));
    g.ctx.manualStepAck(UNEXP);
    assert.ok(g.calls.body.length, 'same number: live code view');
  });

  it('banner retry payload is built at click time', () => {
    const h = load(); sentToOld(h);
    h.ctx.emitStep('SUBMIT_S4_PREP', h.ctx.payloadFor('SUBMIT_S4_PREP'));
    h.ctx.manualStepAck(FAIL);
    h.S.d.phone = NEW; // edited after the failure
    h.calls.banner[0].fn();
    assert.equal(h.calls.emits.at(-1).payload.phone, NEW, 'not the ack-time copy');
  });

  it('phone edit keeps proof (static: oninput never nulls it)', () => {
    const seg = html.slice(html.indexOf("const cp = $('c_phone')"), html.indexOf("const ce = $('c_email')"));
    assert.doesNotMatch(seg, /_sentPhone = null/);
    assert.match(html, /otpProofPhone\(\) && S\.d\.phone === otpProofPhone\(\)/);
  });
});

// ---------- backend ----------
function evalAgainst(doc) {
  return async (fn, arg) => {
    const prev = global.document; global.document = doc;
    try { return await fn(arg); } finally { global.document = prev; }
  };
}
function sendHarness(opts = {}) {
  const state = { clicks: 0, progress: [], disabled: !!opts.disabled, polls: 0, listeners: {} };
  const phoneEl = { value: OLD, offsetParent: {}, getClientRects: () => [{}], dispatchEvent: () => {} };
  const doc = { body: { innerText: '' }, querySelectorAll: () => [],
    querySelector: sel => (String(sel).includes('#phone') ? phoneEl : null) };
  const page = { evaluate: evalAgainst(doc),
    waitForTimeout: async () => { state.polls++; if (opts.onWait) opts.onWait(state); } };
  if (opts.tap !== false) {
    page.on = (ev, fn) => { state.listeners[ev] = fn; };
    page.off = (ev) => { delete state.listeners[ev]; };
  }
  const h = new StepHandler({ page }, { emit: (e, m) => state.progress.push(String(m && m.message || m)),
    otpTiming: { cooldownMaxMs: 60, cooldownPollMs: 5, netGraceMs: 40, netPollMs: 5, evidenceMs: 1000 } });
  const btn = { evaluate: async fn => fn({ get disabled() { return state.disabled; },
    innerText: 'ওটিপি পাঠান', getAttribute: () => null }) };
  h._waitVisible = async sels => ((Array.isArray(sels) ? sels : [sels])
    .some(s => s.includes('#sendOtp')) ? btn : { anchor: true });
  h._typeInto = async () => ({ ok: true });
  h._validateFormProbe = async () => ({ valid: true, errs: [] });
  h._snapshotOtpEvidence = async () => (opts.beforeEv || { toasts: [], interval: false, intervalText: '' });
  h._robustClick = async () => { state.clicks++; if (opts.onClick) await opts.onClick(state); return true; };
  h._waitOtpEvidence = async () => (opts.evidence || { ok: true, note: '' });
  h._dismissNotices = async () => {};
  return { h, state };
}
const resp = (status, body) => ({ url: () => 'https://example.invalid/api/otp/sent?x=1',
  status: () => status, text: async () => body || '' });
const prep = h => h.submitS4Prep({ email: 't@example.com', phone: OLD, s1: {} });

test('backend: cooldown waited out with progress, then ONE click, sent on 2xx', async () => {
  const { h, state } = sendHarness({ disabled: true,
    beforeEv: { toasts: [], interval: true, intervalText: '0:45' },
    onWait: s => { if (s.polls >= 3) s.disabled = false; },
    onClick: s => s.listeners.response(resp(200)) });
  const out = await prep(h);
  assert.equal(out.otpSent, true); assert.equal(state.clicks, 1);
  assert.ok(state.progress.some(m => /অপেক্ষা চলছে/.test(m)), 'visible progress, watchdog fed');
});

test('backend: still disabled at the bound = OTP_SEND_DISABLED, no click, never sent', async () => {
  const { h, state } = sendHarness({ disabled: true,
    beforeEv: { toasts: [], interval: true, intervalText: '4:30' } });
  const out = await prep(h);
  assert.equal(out.otpSent, false); assert.equal(state.clicks, 0);
  assert.equal(out.code, 'OTP_SEND_DISABLED', 'top-level code');
  assert.match(out.failed.map(f => f.reason).join(' '), /4:30/);
  assert.equal(toStepAck(out).code, 'OTP_SEND_DISABLED', 'ack carries it too');
});

test('backend: UI success but zero otp requests (tap attached) is NOT sent', async () => {
  const { h } = sendHarness({});
  const out = await prep(h);
  assert.equal(out.otpSent, false);
  assert.equal(out.code, 'OTP_SEND_NO_REQUEST');
});

test('backend: non-2xx beats a painted countdown; site reason stands', async () => {
  const { h } = sendHarness({ onClick: s => s.listeners.response(resp(400, JSON.stringify({ message: 'ওটিপি-এর মেয়াদ শেষ হয়নি' }))) });
  const out = await prep(h);
  assert.equal(out.otpSent, false);
  assert.equal(out.code, 'OTP_SEND_REJECTED');
  assert.match(out.failed.map(f => f.reason).join(' '), /400 — ওটিপি-এর মেয়াদ শেষ হয়নি/);
});

test('backend: no tap at all = UI evidence stands (genuine send not broken)', async () => {
  const { h } = sendHarness({ tap: false });
  assert.equal((await prep(h)).otpSent, true);
});

test('backend: fresh ERROR toast + fresh countdown is not sent', async () => {
  const fixed = { offsetParent: null, getClientRects: () => [{}] };
  const doc = { body: { innerText: '' },
    querySelectorAll: () => [{ innerText: 'নম্বরটি সঠিক নয়', className: 'jq-toast-single jq-icon-error', querySelector: () => null, ...fixed }],
    querySelector: sel => (String(sel).includes('otpIntervalText')
      ? { innerText: '5:00', ...fixed } : null) };
  const h = new StepHandler({ page: { evaluate: evalAgainst(doc), waitForTimeout: async () => {} } }, { emit: () => {} });
  const ev = await h._waitOtpEvidence(1000, { toasts: [], interval: false, intervalText: '' });
  assert.equal(ev.ok, false); assert.match(ev.reason, /নম্বরটি সঠিক নয়/);
});

test('backend: ack code/warnings, scrub, probe values, nested s4prep', async () => {
  const ack = toStepAck({ ok: false, failed: [{ code: 'OTP_SEND_NO_REQUEST', reason: 'x' }], warnings: [{ field: 'ফরম যাচাই' }] });
  assert.equal(ack.code, 'OTP_SEND_NO_REQUEST'); assert.equal(ack.warnings.length, 1);
  const h = new StepHandler({ page: null }, { emit: () => {} });
  const scrubbed = h._scrubSiteReason(`phone ${OLD} mail t@example.com type 40`);
  assert.ok(!scrubbed.includes(OLD) && !scrubbed.includes('t@example.com') && scrubbed.includes('40'));
  const src = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');
  assert.doesNotMatch(src, /phone: g\('#phone'\)/, 'probe never carries the value');
  assert.match(src, /S4PREP-OUTCOME/);
  // mergeStepParams without loading the whole server (playwright):
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = server.indexOf('function mergeStepParams(');
  const open = server.indexOf(') {', start) + 2; let d = 0, end = open;
  for (let i = open; i < server.length; i++) { if (server[i] === '{') d++; else if (server[i] === '}' && --d === 0) { end = i + 1; break; } }
  const ctx = {}; vm.createContext(ctx); vm.runInContext(server.slice(start, end), ctx);
  const sess = { contact: { email: 'a@b.c', phone: OLD } };
  assert.equal(ctx.mergeStepParams({ phone: NEW, email: '', s4prep: { phone: OLD } }, sess, 'SUBMIT_S4_PREP').s4prep.phone, NEW,
    'flat attempt wins over stale nested/session');
  assert.equal(ctx.mergeStepParams({ otp: '123456' }, sess, 'SUBMIT_S4_OTP').s4prep.phone, OLD,
    'no flat/nested: session contact (last sent) fills');
  assert.equal(ctx.mergeStepParams({ otp: '123456', s4prep: { phone: NEW } }, sess, 'SUBMIT_S4_OTP').s4prep.phone, NEW,
    'explicit nested (direct fallback) still wins over session');
});
