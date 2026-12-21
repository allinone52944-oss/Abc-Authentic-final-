'use strict';
/* Audit item 2 — submit honesty. Synthetic only: fake page / extracted
   frontend functions, no live site, no real data, nothing submitted.
   Old: 25s silence blamed the user's code (BDRIS accepting at ~30s
   invited a duplicate), success without a number deleted the draft
   and dressed banner text / any digit run up as the number, and the
   success probe had no baseline with [class*="success"] matching any
   green badge. Now: 50s bounded poll, fresh narrow success only,
   silence / numberless success = SUBMIT_OUTCOME_UNKNOWN with the
   draft kept as submitted-unknown, DONE only on a real labelled
   number, explicit BDRIS errors still verbatim. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');
const { StepHandler, isSubmitTokenConsumed, labelledAckNumber } = require('../services/StepHandler');
const { toStepAck } = require('../core/stepAck');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
const handlerSrc = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');

function token(ref) {
  const head = `v1.u1.submit.${ref}.${Date.now()}`;
  return `${head}.${nodeCrypto.createHmac('sha256', 'test-secret-honesty').update(head).digest('hex')}`;
}
function harness(opts = {}) {
  const state = { banners: opts.banners || [], errs: opts.errs || [], body: opts.body || '',
    otp: '', clicks: 0, polls: 0, emitted: [] };
  const vis = { offsetParent: {}, getClientRects: () => [{}] };
  const bannerEls = () => state.banners.map(t => ({ innerText: t, className: 'alert-success', id: '', querySelector: () => null, ...vis }));
  const otpEl = { get value() { return state.otp; }, innerText: '', ...vis };
  const doc = {
    body: { get innerText() { return [state.body, ...state.banners].filter(Boolean).join('\n'); } },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('alert-success')) return bannerEls();
      if (s.includes('text-danger')) return state.errs.map(t => ({ innerText: t, className: 'text-danger', querySelector: () => null, ...vis }));
      return [];
    },
    querySelector: (sel) => {
      const s = String(sel);
      if (s === '.alert-success') return bannerEls()[0] || null;
      if (s.includes('otp')) return otpEl;
      return null;
    },
  };
  const page = {
    evaluate: async (fn) => { const p = global.document; global.document = doc;
      try { return await fn(); } finally { global.document = p; } },
    waitForTimeout: async (ms) => { if (ms === 600) { state.polls++; if (opts.onPoll) opts.onPoll(state); } },
    waitForEvent: async () => null,
    screenshot: async () => Buffer.from('fakepng'),
    url: () => 'https://bdris.gov.bd/br/application',
  };
  const h = new StepHandler({ page }, { emit: (ev, p) => state.emitted.push({ ev, p }), userId: 'u1' });
  h._ensureOtpStep = async () => ({ ok: true });
  h._detectSubmitConfirm = async () => null;
  h._typeInto = async (sels, v) => { state.otp = String(v); return { ok: true }; };
  h._waitVisible = async (sels) => (String(sels).includes('PDF') ? null : { click: async () => {} });
  h._robustClick = async () => { state.clicks++; if (opts.onSubmit) opts.onSubmit(state); return true; };
  return { h, state };
}
async function run(h, ref) {
  const prev = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-honesty';
  const tok = token(ref);
  try {
    const r = await h.submitS4({ otp: '123456', _chargeToken: tok, s1: {}, s2: {}, s2b: {}, s3: {}, s4prep: {} });
    return { r, tok };
  } finally {
    if (prev === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prev;
  }
}
const completed = (st) => st.emitted.filter(e => e.p && e.p.status === 'COMPLETED');

describe('engine: outcome honesty', () => {
  it('slow success (~30s, past the old 25s window) is DONE with the real number, one click', async () => {
    const { h, state } = harness({ onPoll: (s) => {
      if (s.polls === 50) { s.banners = ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে']; s.body = 'আবেদনপত্র নম্বর : 265370215'; } } });
    const { r } = await run(h, 'slow-1');
    assert.equal(r.ok, true, JSON.stringify(r.failed || r.message));
    assert.equal(r.ackNum, '265370215');
    assert.equal(state.clicks, 1, 'never resubmitted while BDRIS was still answering');
    assert.equal(completed(state).length, 1);
    assert.equal(completed(state)[0].p.ackNum, '265370215');
  });
  it('silence = SUBMIT_OUTCOME_UNKNOWN: no code blame, no failure claim, no DONE, token unconsumed', async () => {
    const { h, state } = harness({});
    const { r, tok } = await run(h, 'silence-1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN');
    assert.equal(r.submitUnknown, true);
    assert.ok(state.polls >= 80, `bounded longer poll first (${state.polls} polls)`);
    assert.match(r.failed[0].reason, /জমা হয়ে থাকতে পারে/);
    assert.match(r.failed[0].reason, /অন্ধভাবে আবার জমা দেবেন না/);
    assert.match(r.failed[0].reason, /ডুপ্লিকেট/);
    assert.match(r.failed[0].reason, /আবেদনের অবস্থা/);
    assert.ok(!/কোডটি মিলছে না|জমাটি নেয়নি/.test(r.failed[0].reason), 'silence is never code blame or a failure claim');
    assert.equal(completed(state).length, 0);
    assert.equal(isSubmitTokenConsumed(tok), false, 'no charge consumed on unknown');
    assert.equal(state.clicks, 1);
    const ack = toStepAck(r);
    assert.equal(ack.code, 'SUBMIT_OUTCOME_UNKNOWN'); assert.equal(ack.submitUnknown, true);
  });
  it('success wording with NO number (incl. a bare BRN) = unknown, no invented number, no DONE', async () => {
    const { h, state } = harness({ onSubmit: (s) => { s.banners = ['সফল হয়েছে 12345678901234567']; } });
    const { r, tok } = await run(h, 'nonum-1');
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN');
    assert.match(r.failed[0].reason, /আবেদন নম্বর পাওয়া যায়নি/);
    assert.equal(r.ackNum, undefined);
    assert.equal(completed(state).length, 0);
    assert.equal(isSubmitTokenConsumed(tok), false);
    assert.equal(labelledAckNumber('সফল 12345678901234567'), '', 'bare 17-digit is not an application number');
  });
  it('stale success banner + stale number from before the click are ignored', async () => {
    const { h, state } = harness({ banners: ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে'],
      body: 'আবেদনপত্র নম্বর : 111111111' });
    const { r } = await run(h, 'stale-1');
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN', 'pre-click banner/number never completes this filing');
    assert.equal(completed(state).length, 0);
  });
  it('same generic banner but a FRESH labelled number still completes (panel number wins)', async () => {
    const { h } = harness({ banners: ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে'],
      body: 'আবেদনপত্র নম্বর : 111111111',
      onPoll: (s) => { if (s.polls === 3) s.body = 'আবেদনপত্র নম্বর : 265370215'; } });
    const { r } = await run(h, 'freshnum-1');
    assert.equal(r.ok, true, JSON.stringify(r.failed || r.message));
    assert.equal(r.ackNum, '265370215');
  });
  it('explicit wrong-code error from BDRIS stays the real reason, ends the wait early', async () => {
    const { h, state } = harness({ onSubmit: (s) => { s.errs = ['BDRIS: OTP সঠিক নয়']; } });
    const { r } = await run(h, 'wrongcode-1');
    assert.equal(r.ok, false);
    assert.equal(r.code, undefined, 'an explicit answer is not unknown');
    assert.match(r.failed[0].reason, /OTP সঠিক নয়/);
    assert.ok(state.polls < 20, `not held the full window (${state.polls})`);
    assert.equal(completed(state).length, 0);
  });
  it('normal success unchanged: banner + labelled number, COMPLETED + proof + Form-1 record path', async () => {
    const { h, state } = harness({ onSubmit: (s) => {
      s.banners = ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে']; s.body = 'আবেদনপত্র নম্বর : 265370215'; } });
    const { r, tok } = await run(h, 'normal-1');
    assert.equal(r.ok, true); assert.equal(r.completed, true); assert.equal(r.ackNum, '265370215');
    assert.ok(r.submissionProof);
    assert.equal(isSubmitTokenConsumed(tok), true);
    assert.equal(completed(state).length, 1);
  });
  it('probe selectors are narrow (source)', () => {
    assert.ok(!handlerSrc.includes("'[id*=\"ack\"], [class*=\"success\"]'"));
    assert.ok(!/querySelectorAll\([^)]*class\*="success"/.test(handlerSrc));
    assert.match(handlerSrc, /querySelectorAll\('\.alert-success, \.success-message, #applicationId, \[id\*="trackingId"\]'\)/);
  });
});

// ---------- frontend ----------
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
function load() {
  const calls = { save: [], del: [], body: [], btns: [], status: 0, acks: [], view: [] };
  const S = { view: 'flow', mode: 'manual', pvMode: false, otpStage: 'submitting', draftId: 'draft-1',
    d: { uiStep: 6, s1: { firstNameBn: 'পরীক্ষা' }, phone: '01000000000' } };
  const ctx = { S, console, Date, WeakMap,
    $: (id) => (id === 'stepper' ? { className: '' } : null),
    esc: s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    san: s => String(s ?? ''), busy: () => {}, hideBanner: () => {}, hideFail: () => {}, noteOff: () => {},
    note: () => {}, setView: v => calls.view.push(v), showBody: b => calls.body.push(b),
    setBtns: b => calls.btns.push(b), autoSaveDraft: n => calls.save.push(n),
    renderStatusLogin: () => { calls.status++; }, returnToSubmitReview: () => { calls.returned = true; },
    renderPreview: () => {}, renderDrafts: () => {}, draftWrites: new WeakMap(),
    setDraftId: id => { S.draftId = id; }, deleteDraftReliable: (id, cb) => { calls.del.push(id); cb(true); },
    updDraftsCnt: () => {}, addAck: r => calls.acks.push(r), submitChargeKeyForRecord: () => 'k',
    canonicalAck: v => String(v || '').replace(/\D/g, ''), copyText: () => {}, pollOriginalStatuses: () => {},
    paintOriginalButton: () => {}, fetchHomeOriginal: () => {}, location: { reload: () => {} },
  };
  vm.createContext(ctx);
  vm.runInContext(['cleanSiteSms', 'realAckNumber', 'submitUnknownPending', 'markSubmitUnknown',
    'clearSubmitUnknown', 'originalRecordPending', 'showDone', 'showUnconfirmedSocketSubmission']
    .map(extractFn).join('\n'), ctx);
  return { ctx, S, calls };
}

describe('frontend: no DONE without a real number', () => {
  it('realAckNumber: ackNum / labelled only — banner text, phone, bare digits never', () => {
    const { ctx } = load();
    assert.equal(ctx.realAckNumber({ ackNum: '265370215' }), '265370215');
    assert.equal(ctx.realAckNumber({ ackId: 'আবেদনপত্র নম্বর : ২৬৫৩৭০২১৫' }), '265370215');
    assert.equal(ctx.realAckNumber({ ackId: 'সফলভাবে জমা হয়েছে' }), '');
    assert.equal(ctx.realAckNumber({ ackId: 'সফল 01712345678 12345678901234567' }), '');
    assert.equal(ctx.realAckNumber({ ackId: 'BDRIS পোর্টালে সফলভাবে জমা হয়েছে.' }), '');
    assert.equal(ctx.realAckNumber({ ackNum: 'সংরক্ষিত নয়' }), '');
  });
  it('numberless COMPLETED: draft kept as submitted-unknown, no delete, no ack card, status path offered', () => {
    const { ctx, S, calls } = load();
    ctx.showDone({ ackId: 'আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে 01712345678' });
    assert.deepEqual(calls.del, [], 'draft never deleted without a real number');
    assert.deepEqual(calls.acks, [], 'no fake-number card');
    assert.equal(S.draftId, 'draft-1');
    assert.equal(S.d.submitSync.state, 'submitted-unknown');
    assert.ok(calls.save.length, 'unknown state saved with the draft');
    assert.match(calls.body[0], /নিশ্চিত হয়নি/);
    assert.match(calls.body[0], /ডুপ্লিকেট/);
    assert.ok(!calls.view.includes('done'));
    const btns = calls.btns[0];
    // SUBMIT-NETWORK-CONFIRM: the engine watch is primary, the
    // BDRIS login/status wall only secondary.
    assert.match(btns[0].html, /ফল খোঁজা হচ্ছে/);
    assert.match(btns[1].html, /আবেদনের অবস্থা যাচাই/);
    btns[1].fn(); assert.equal(calls.status, 1, 'existing BDRIS status view stays as the secondary check path');
    btns[2].fn();
    assert.equal(S.d.submitSync, undefined, 'only the user confirming not-filed clears it');
    assert.equal(calls.returned, true);
  });
  it('normal DONE unchanged: real number shown, draft deleted once, card with that number', () => {
    const { ctx, S, calls } = load();
    ctx.showDone({ ackId: 'আবেদন নম্বর: 265370215', ackNum: '265370215', submissionProof: 'p' });
    assert.deepEqual(calls.del, ['draft-1']);
    assert.equal(calls.acks[0].no, '265370215');
    assert.equal(S.ackNo, '265370215');
    assert.ok(calls.view.includes('done'));
    assert.match(calls.body[0], /265370215/);
  });
  it('unknown ack routes to the unknown screen; draft carries submitSync (source)', () => {
    assert.match(extractFn('manualStepAck'), /SUBMIT_OUTCOME_UNKNOWN[\s\S]{0,300}showUnconfirmedSocketSubmission/);
    assert.match(html, /submitSync: S\.d\.submitSync \|\| undefined/);
    assert.match(html, /dr\.submitSync\.state === 'submitted-unknown'/);
    assert.match(html, /id="submitUnknownLine"/);
    assert.ok(!html.includes("no || 'সংরক্ষিত নয়'"), 'no sentinel number minted at DONE');
  });
});
