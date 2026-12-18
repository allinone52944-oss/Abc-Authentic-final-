/**
 * OTP/SUBMIT NO-BLIND-SPOTS (2026-12-18) — synthetic only, no live
 * contact, no real data. Proven defects pinned here:
 *  SEND  jq-icon class sits ON .jq-toast-single (not a descendant)
 *        and fixed toasts have offsetParent null; a fresh ERROR
 *        toast + stale countdown must never read as "sent"; bare
 *        seconds countdowns; a proven send opens the code view
 *        even when validateForm() said false; exact phone
 *        read-back (+880 same number ok, truncation = no click,
 *        missing phone = no stale click); #sendOtp first,
 *        disabled / failed click fails fast with the countdown.
 *  SUBMIT exact code read-back (mismatch = no click); confirmation
 *        modal polled through the outcome window, one confirm
 *        click, body fallback never re-clicks the form submit;
 *        fixed error toast kept after it fades, real text over
 *        generic code blame; late labelled ack number; re-click
 *        guard (OTP step + fresh error + enabled button only).
 *
 * Run: node --test engines/bdris-apply/v2/tests/otp-submit-no-blind-spots.test.js
 */

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const nodeCrypto = require('node:crypto');

const { StepHandler, extractAckNumber } = require('../services/StepHandler');

const WARN = 'আবেদনপত্রটি সাবমিট করার পূর্বে সকল তথ্য ঠিক আছে কিনা দেখে নিন ও আবেদনকারীকে দেখান।';

// Fixed-position element: visible rects, offsetParent null — the
// exact shape the old visibility check was blind to.
const fixedVis = { offsetParent: null, getClientRects: () => [{}] };
const hidden = { offsetParent: null, getClientRects: () => [] };

function toastEl(t) {
  return {
    innerText: t.txt,
    className: 'jq-toast-single' + (t.cls ? ' ' + t.cls : ''),
    querySelector: () => null, // icon class is ON the toast, no descendant
    ...(t.visible === false ? hidden : fixedVis),
  };
}

function evalAgainst(doc) {
  return async (fn, arg) => {
    const prev = global.document;
    global.document = doc;
    try { return await fn(arg); } finally { global.document = prev; }
  };
}

// ---------- send evidence ----------

function evidenceHandler(state) {
  const intervalEl = {
    get innerText() { return state.intervalText || ''; },
    offsetParent: null,
    getClientRects: () => (state.interval ? [{}] : []),
  };
  const doc = {
    body: { innerText: '' },
    querySelectorAll: (sel) => (String(sel).includes('jq-toast') ? (state.toasts || []).map(toastEl) : []),
    querySelector: (sel) => (String(sel).includes('otpIntervalText') ? intervalEl : null),
  };
  const page = {
    evaluate: evalAgainst(doc),
    waitForTimeout: async () => { if (state.onWait) state.onWait(state); },
  };
  return new StepHandler({ page }, { emit: () => {} });
}

test('evidence: fixed success toast, icon class on the toast itself, is proof', async () => {
  const h = evidenceHandler({ toasts: [{ txt: 'ওটিপি পাঠানো হয়েছে', cls: 'jq-icon-success' }] });
  const ev = await h._waitOtpEvidence(5000, { toasts: [], interval: false, intervalText: '' });
  assert.equal(ev.ok, true);
  assert.match(ev.note, /পাঠানো হয়েছে/);
});

test('evidence: fresh ERROR toast + stale ticking countdown is NOT sent', async () => {
  const h = evidenceHandler({
    interval: true, intervalText: '04:58',
    toasts: [{ txt: 'নম্বরটি সঠিক নয়', cls: 'jq-icon-error' }],
  });
  const ev = await h._waitOtpEvidence(5000, { toasts: [], interval: true, intervalText: '04:59' });
  assert.equal(ev.ok, false, 'an error toast can never freshen a stale countdown');
  assert.match(ev.reason, /নম্বরটি সঠিক নয়/, 'the site real reason stands');
});

test('evidence: bare-seconds countdown — reset is proof, ticking is not', async () => {
  const reset = evidenceHandler({ interval: true, intervalText: 'আবার পাঠানো যাবে ৩০০ সেকেন্ড' });
  assert.equal((await reset._waitOtpEvidence(5000, { toasts: [], interval: true, intervalText: '45' })).ok, true);
  const ticking = evidenceHandler({ interval: true, intervalText: '44 সেকেন্ড' });
  assert.equal((await ticking._waitOtpEvidence(700, { toasts: [], interval: true, intervalText: '45' })).ok, false);
});

test('evidence: a toast that fades inside the window keeps its reason', async () => {
  const state = {
    toasts: [{ txt: 'সাইট এখন ব্যস্ত আছে' }],
    onWait: (s) => { s.toasts = []; },
  };
  const ev = await evidenceHandler(state)._waitOtpEvidence(1300, { toasts: [], interval: false, intervalText: '' });
  assert.equal(ev.ok, false);
  assert.match(ev.reason, /সাইট এখন ব্যস্ত আছে/, 'faded toast reason kept, not the generic line');
});

// ---------- send integration (submitS4Prep) ----------

function sendHarness(opts = {}) {
  const state = {
    clicks: [], typeCalls: [], sendSelectors: null, evidenceCalls: 0,
    phoneOnPage: opts.phoneOnPage !== undefined ? opts.phoneOnPage : '01900000000',
  };
  const phoneEl = {
    get value() { return state.phoneOnPage; },
    set value(v) { state.phoneOnPage = v; },
    offsetParent: {}, getClientRects: () => [{}],
    dispatchEvent: () => {},
  };
  const doc = {
    body: { innerText: '' },
    querySelectorAll: () => [],
    querySelector: (sel) => (String(sel).includes('#phone') ? phoneEl : null),
  };
  const page = { evaluate: evalAgainst(doc), waitForTimeout: async () => {} };
  const h = new StepHandler({ page }, { emit: () => {} });
  const btn = {
    evaluate: async (fn) => fn({
      disabled: !!opts.disabled, innerText: 'ওটিপি পাঠান', getAttribute: () => null,
    }),
  };
  h._waitVisible = async (sels) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => s.includes('#sendOtp') || s.includes('ওটিপি পাঠান'))) {
      state.sendSelectors = list;
      return btn;
    }
    return { anchor: true };
  };
  h._typeInto = async (sels, value, label, o) => {
    state.typeCalls.push({ value, label, opts: o || {} });
    if (opts.onType) opts.onType(state, value, label);
    return { ok: true };
  };
  h._validateFormProbe = async () => (opts.probe || { valid: true, errs: [] });
  h._snapshotOtpEvidence = async () => (opts.beforeEv || { toasts: [], interval: false, intervalText: '' });
  h._robustClick = async (t, label) => { state.clicks.push(label); return opts.clickOk !== false; };
  h._waitOtpEvidence = async () => { state.evidenceCalls++; return opts.evidence || { ok: true, note: '' }; };
  return { h, state };
}

test('send: proven send wins over a false validateForm — clean success, warnings kept', async () => {
  const { h, state } = sendHarness({ probe: { valid: false, errs: ['কিছু ঘর অসম্পূর্ণ'] } });
  const out = await h.submitS4Prep({ email: 't@example.com', phone: '01900000000', s1: {} });
  assert.equal(out.otpSent, true);
  assert.equal(out.ok, true, 'the code view must open for a live code');
  assert.equal(out.blocked, false);
  assert.deepEqual(out.failed, []);
  assert.equal(out.warnings.length, 1);
  assert.equal(out.warnings[0].field, 'ফরম যাচাই');
  assert.equal(state.sendSelectors[0], '#sendOtp', 'site id preferred over text');
});

test('send: truncated phone on the page = one retype, still wrong = NO click', async () => {
  const { h, state } = sendHarness({ phoneOnPage: '01900000' });
  const out = await h.submitS4Prep({ email: 't@example.com', phone: '01900000000', s1: {} });
  assert.equal(out.ok, false);
  assert.equal(out.otpSent, false);
  assert.equal(state.clicks.length, 0, 'never send a code to a truncated number');
  assert.ok(state.typeCalls.some((c) => c.label.includes('হুবহু') && c.opts.typeCharByChar), 'one char-by-char retype tried');
  assert.ok(out.failed.some((f) => f.code === 'PHONE_READBACK_MISMATCH'));
  assert.ok(!JSON.stringify(out.failed).includes('01900000000'), 'number itself never in the reason');
});

test('send: +880 rendering of the same number passes the read-back', async () => {
  const { h, state } = sendHarness({ phoneOnPage: '+880 1900-000000' });
  const out = await h.submitS4Prep({ email: 't@example.com', phone: '01900000000', s1: {} });
  assert.equal(out.otpSent, true);
  assert.equal(state.clicks.length, 1);
});

test('send: missing phone fails server-side, stale page number never clicked', async () => {
  const { h, state } = sendHarness({ phoneOnPage: '01800000000' });
  const out = await h.submitS4Prep({ email: 't@example.com', phone: '', s1: {} });
  assert.equal(out.ok, false);
  assert.equal(state.clicks.length, 0);
  assert.ok(out.failed.some((f) => f.code === 'PHONE_MISSING'));
});

test('send: disabled button (countdown never lifts) fails with the countdown, no click; failed click never waits', async () => {
  const a = sendHarness({ disabled: true, beforeEv: { toasts: [], interval: true, intervalText: '0:45' } });
  const outA = await a.h.submitS4Prep({ email: 't@example.com', phone: '01900000000', s1: {} });
  assert.equal(outA.ok, false);
  assert.equal(a.state.clicks.length, 0, 'a disabled DOM click is not a send');
  assert.equal(a.state.evidenceCalls, 0, 'no evidence wait without a click');
  assert.match(outA.failed.map((f) => f.reason).join(' '), /কাউন্টডাউন চলছে \(0:45\)/);

  const b = sendHarness({ clickOk: false });
  const outB = await b.h.submitS4Prep({ email: 't@example.com', phone: '01900000000', s1: {} });
  assert.equal(outB.ok, false);
  assert.equal(b.state.evidenceCalls, 0, 'failed click fails fast');
  assert.ok(outB.failed.some((f) => f.code === 'OTP_SEND_CLICK_FAILED'));
});

// ---------- submit integration (submitS4) ----------

function validChargeToken(userId, secret, ref) {
  const head = `v1.${userId}.submit.${ref}.${Date.now()}`;
  const mac = nodeCrypto.createHmac('sha256', secret).update(head).digest('hex');
  return `${head}.${mac}`;
}

function submitHarness(opts = {}) {
  const state = {
    warning: false, success: false, toasts: [], inlineErrs: [],
    bannerText: opts.bannerText || 'আবেদন নম্বর: 265370215',
    bodyAck: '', otpValue: '', btnDisabled: false,
    submitClicks: 0, confirmClicks: 0, globalSubmitClicks: 0,
    polls600: 0, typeCalls: [],
  };
  const visIf = (cond) => ({
    get offsetParent() { return cond() ? {} : null; },
    getClientRects: () => (cond() ? [{}] : []),
  });
  const bodyEl = {
    get innerText() {
      return [state.warning ? WARN : '', state.bodyAck].filter(Boolean).join('\n');
    },
    children: [], className: '', parentElement: null, getAttribute: () => null,
    querySelectorAll: (sel) => (String(sel).includes('button') ? globalButtons : []),
    querySelector: () => null,
  };
  const mkBtn = (spec, cond) => ({
    innerText: spec.label, value: '', type: spec.type || 'button', children: [],
    className: '', parentElement: null,
    getAttribute: (n) => (n === 'type' ? (spec.type || 'button') : null),
    querySelectorAll: () => [], querySelector: () => null,
    ...visIf(cond),
    click: () => {
      if (spec.kind === 'confirm') {
        state.confirmClicks++;
        state.warning = false;
        state.success = true;
      } else if (spec.kind === 'form-submit') {
        state.globalSubmitClicks++;
      }
    },
  });
  const dialogButtons = (opts.dialogButtons || [{ label: 'নিশ্চিত করুন', kind: 'confirm' }])
    .map((b) => mkBtn(b, () => state.warning));
  const globalButtons = (opts.globalButtons || []).map((b) => mkBtn(b, () => true));
  const dialogEl = {
    get innerText() { return state.warning ? WARN : ''; },
    children: [], className: 'modal-content', parentElement: bodyEl,
    getAttribute: (n) => (n === 'role' ? 'dialog' : null),
    querySelectorAll: (sel) => (String(sel).includes('button') ? dialogButtons : []),
    querySelector: () => null,
    ...visIf(() => state.warning),
  };
  const warningEl = {
    innerText: WARN, children: [], className: 'alert-info',
    parentElement: opts.noDialog ? bodyEl : dialogEl,
    getAttribute: () => null, querySelectorAll: () => [], querySelector: () => null,
    ...visIf(() => state.warning),
  };
  const successEl = {
    get innerText() { return state.bannerText; },
    children: [], className: 'alert-success', parentElement: bodyEl,
    getAttribute: () => null, querySelectorAll: () => [], querySelector: () => null,
    ...visIf(() => state.success),
  };
  const otpEl = {
    innerText: '', parentElement: bodyEl,
    get value() { return state.otpValue; },
    offsetParent: {}, getClientRects: () => [{}],
  };
  const doc = {
    body: bodyEl,
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s === 'body *') return [warningEl, dialogEl, ...dialogButtons, ...globalButtons, successEl];
      if (s.includes('alert-success')) return state.success ? [successEl] : [];
      if (s.includes('text-danger')) {
        return state.inlineErrs.map((t) => ({ innerText: t, className: 'text-danger', querySelector: () => null, ...fixedVis }));
      }
      if (s.includes('jq-toast-single')) return state.toasts.map(toastEl);
      return [];
    },
    querySelector: (sel) => {
      const s = String(sel);
      if (s.includes('alert-success')) return state.success ? successEl : null;
      if (s.includes('otp')) return otpEl;
      return null;
    },
  };
  const page = {
    evaluate: evalAgainst(doc),
    waitForTimeout: async (ms) => {
      if (ms === 600) state.polls600++;
      if (opts.onWait) opts.onWait(state, ms);
    },
    waitForSelector: async () => { throw new Error('outcome is polled, not blind-waited'); },
    waitForEvent: async () => null,
    screenshot: async () => Buffer.from('fakepng'),
    url: () => 'https://bdris.gov.bd/br/application',
  };
  const h = new StepHandler({ page }, { emit: () => {}, userId: 'u1' });
  const btn = {
    click: async () => {},
    evaluate: async (fn) => fn({ disabled: state.btnDisabled, innerText: 'সাবমিট', getAttribute: () => null }),
  };
  h._ensureOtpStep = async () => ({ ok: true });
  h._typeInto = async (sels, value, label) => {
    state.typeCalls.push({ value, label });
    state.otpValue = opts.typedOtp !== undefined ? opts.typedOtp : String(value);
    return { ok: true };
  };
  h._waitVisible = async () => btn;
  h._robustClick = async () => {
    state.submitClicks++;
    if (opts.onSubmit) opts.onSubmit(state);
    return true;
  };
  return { h, state, btn };
}

async function runSubmit(h, ref) {
  const prev = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-blind-spots';
  try {
    return await h.submitS4({
      otp: '123456',
      _chargeToken: validChargeToken('u1', 'test-secret-blind-spots', ref),
      s1: {}, s2: {}, s2b: {}, s3: {}, s4prep: {},
    });
  } finally {
    if (prev === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prev;
  }
}

test('submit: masked code eats a digit — one retype, still wrong = NO click', async () => {
  const { h, state } = submitHarness({ typedOtp: '12345' });
  const r = await runSubmit(h, 'otp-mismatch-1');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'OTP_READBACK_MISMATCH');
  assert.equal(state.submitClicks, 0, 'never submit a code the user did not type');
  assert.ok(state.typeCalls.length >= 2, 'one bounded retype tried');
});

test('submit: confirmation modal arriving late is confirmed once, submit clicked once', async () => {
  const { h, state } = submitHarness({
    onWait: (s, ms) => { if (ms === 600 && s.polls600 === 4) s.warning = true; },
  });
  const r = await runSubmit(h, 'late-confirm-1');
  assert.equal(r.ok, true, JSON.stringify(r.failed || r.message));
  assert.equal(state.submitClicks, 1);
  assert.equal(state.confirmClicks, 1, 'late modal confirmed, exactly once');
  assert.equal(r.ackNum, '265370215');
});

test('submit: body fallback never re-clicks the form submit button', async () => {
  const { h, state } = submitHarness({
    noDialog: true, dialogButtons: [],
    globalButtons: [{ label: 'সাবমিট', kind: 'form-submit', type: 'submit' }],
  });
  state.warning = true;
  assert.equal(await h._confirmSubmitDialog(), false);
  assert.equal(state.globalSubmitClicks, 0, 'a সাবমিট outside a dialog is a second submit');
});

test('submit: fixed error toast that fades keeps the real reason, no code blame', async () => {
  const { h, state } = submitHarness({
    onSubmit: (s) => { s.toasts = [{ txt: 'সার্ভার বলছে: তথ্য মেলেনি', cls: 'jq-icon-error' }]; },
    onWait: (s, ms) => { if (ms === 600 && s.polls600 === 2) s.toasts = []; },
  });
  const r = await runSubmit(h, 'fixed-toast-1');
  assert.equal(r.ok, false);
  assert.match(r.failed[0].reason, /তথ্য মেলেনি/, 'real site text, kept after the toast faded');
  assert.ok(!r.failed[0].reason.includes('কোডটি মিলছে না'), 'never the generic OTP blame');
  assert.equal(state.submitClicks, 1);
});

test('submit: success banner first, labelled number late — bounded extra poll finds it', async () => {
  const { h, state } = submitHarness({
    bannerText: 'আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে',
    onSubmit: (s) => { s.success = true; },
    onWait: (s, ms) => { if (ms === 600 && s.polls600 === 3) s.bodyAck = 'আবেদন নং: 265370215'; },
  });
  const r = await runSubmit(h, 'late-ack-1');
  assert.equal(r.ok, true, JSON.stringify(r.failed || r.message));
  assert.equal(r.ackNum, '265370215', 'আবেদন নং variant, found late');
  assert.equal(state.submitClicks, 1);
});

test('ack labels: নং and Application No. parse; unlabelled numbers still never do', () => {
  assert.equal(extractAckNumber('আবেদন নং: 265370215'), '265370215');
  assert.equal(extractAckNumber('Application No. 265370215'), '265370215');
  assert.equal(extractAckNumber('Application Number: 265370215'), '265370215');
  assert.equal(extractAckNumber('মোবাইল 01712345678'), '');
  assert.equal(extractAckNumber('কোড 1234567'), '');
});

test('re-click guard: only OTP step + fresh error + enabled button', async () => {
  const { h, state, btn } = submitHarness({});
  const fresh = { succ: false, otpVisible: true, freshErrs: ['নামে অক্ষর'] };
  assert.equal(await h._canRetrySubmit(fresh, btn), true);
  assert.equal(await h._canRetrySubmit({ ...fresh, freshErrs: [] }, btn), false, 'stale error never re-clicks');
  assert.equal(await h._canRetrySubmit({ ...fresh, otpVisible: false }, btn), false, 'left the OTP step');
  assert.equal(await h._canRetrySubmit({ ...fresh, succ: true }, btn), false);
  state.btnDisabled = true;
  assert.equal(await h._canRetrySubmit(fresh, btn), false, 'disabled button');
});
