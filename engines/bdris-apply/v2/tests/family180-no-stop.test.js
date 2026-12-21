'use strict';
/* Family/180-days no-stop (2026-12-18). Synthetic only. Exact data
   never altered; BDRIS block becomes sync-pending, never fake. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { StepHandler, isFamily180Text, FAMILY_180_REASON_BN } = require('../services/StepHandler');
const FAM = 'Difference of age among children needs to be at least 180 days';
const FBRN = '12345678901234567'; const MBRN = '12345678901234568';

function harness(opts = {}) {
  const calls = { next: 0, verify: { 0: 0, 1: 0 }, typed: [], dates: [] };
  const page = { waitForTimeout: async () => {},
    evaluate: async () => opts.toast || '' };
  const h = new StepHandler({ page }, { emit: () => {} });
  h._ensureSiteStep = async () => ({ ok: true });
  h._typeInto = async (s, value, label) => { calls.typed.push({ label, value }); return { ok: true }; };
  h._typeMaskedDate = async (s, value, label) => { calls.dates.push({ label, value }); return { ok: true }; };
  h._selectFirstMatch = async () => ({ ok: true });
  h._dismissNotices = async () => false;
  h._readParentLanded = async () => ({ brn: FBRN, dob: '01/01/1980' });
  const seq = opts.verify || { 0: { verified: true }, 1: { verified: true } };
  h._clickVerify = async (i) => { calls.verify[i]++; return seq[i]; };
  h._clickNextAndWait = async () => { calls.next++; return { ok: true }; };
  h._detectValidationBlock = opts.detect || (async () => ({ blocked: false }));
  h._waitVisible = async (sels) => {
    const l = Array.isArray(sels) ? sels : [sels];
    if (l.some(x => /permAddr|prsntAddr/.test(String(x)))) return {};
    return opts.advanced === false ? {} : null;
  };
  return { h, calls };
}
const args = () => ({ applicantDob: '2020-01-01', thChild: '২য়',
  father: { nameBn: 'পিতা', nameEn: 'Father', brn: FBRN, dob: '1980-01-01' },
  mother: { nameBn: 'মাতা', nameEn: 'Mother', brn: MBRN, dob: '1982-02-02' } });
const famV = { verified: null, kind: 'family-180', reason: FAMILY_180_REASON_BN };

describe('backend family/180', () => {
  it('narrow classifier', () => {
    assert.ok(isFamily180Text(FAM)); assert.ok(isFamily180Text('age difference: at least 180 days'));
    assert.ok(!isFamily180Text('180')); assert.ok(!isFamily180Text('Mother already has 1st Child'));
    assert.ok(!isFamily180Text('No birth record found'));
  });
  for (const [name, idx] of [['father', 0], ['mother', 1]])
    it(`${name} verify 180: one press, Next once, advance wins, no fake verified`, async () => {
      const verify = { 0: { verified: true }, 1: { verified: true } }; verify[idx] = famV;
      const { h, calls } = harness({ verify }); const a = args(); const before = JSON.stringify(a);
      const out = await h.submitS2(a);
      assert.equal(out.ok, true); assert.equal(calls.verify[idx], 1); assert.equal(calls.next, 1);
      assert.equal(out.verifyState[name], 'family-180'); assert.equal(out.verifyStatus[name], null);
      assert.equal(JSON.stringify(a), before, 'DOB/order/BRN/names unchanged');
    });
  it('both verified then Next blocked with exact message: known code, plain Bengali, not first-child', async () => {
    const { h, calls } = harness({ detect: async () => ({ blocked: true, reason: 'সাইট এগোতে দিচ্ছে না — ' + FAM }) });
    const a = args(); const before = JSON.stringify(a);
    const out = await h.submitS2(a);
    assert.equal(out.ok, false); assert.equal(out.code, 'BDRIS_FAMILY_180_DAYS');
    assert.match(out.reason, /১৮০ দিন/); assert.ok(!/ঘরটি পূরণ/.test(out.message));
    assert.equal(calls.next, 1, 'legitimate Next once, no loop');
    assert.equal(JSON.stringify(a), before);
    assert.ok(calls.typed.some(x => x.value === FBRN) && calls.typed.some(x => x.value === MBRN), 'BRNs not cleared');
  });
  it('toast-only 180 after Next, not advanced: known code not generic', async () => {
    const { h } = harness({ advanced: false, toast: FAM });
    const out = await h.submitS2(args());
    assert.equal(out.code, 'BDRIS_FAMILY_180_DAYS'); assert.match(out.reason, /ব্যবধান/);
  });
  it('first-child alone stays first-child', async () => {
    const { h } = harness({ detect: async () => ({ blocked: true, reason: 'Mother already has 1st Child' }) });
    const out = await h.submitS2(args());
    assert.equal(out.code, 'BDRIS_FIRST_CHILD_EXISTS');
  });
});

/* Frontend sync-pending */
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let d = 0;
  for (let i = open; i < html.length; i++) { if (html[i] === '{') d++; else if (html[i] === '}' && --d === 0) return html.slice(start, i + 1); }
  throw new Error(name);
}
function load() {
  const calls = { go: [], banner: [] };
  const S = { cur: 3, _passedOps: { SUBMIT_S2: true }, d: { s1: { dob: '2020-05-01', thChild: '২য়' }, uiStep: 3,
    s2: { father: { brn: FBRN, dob: '1980-01-01', nameBn: 'পিতা', nameEn: 'Father' },
          mother: { brn: MBRN, dob: '1982-01-01', nameBn: 'মাতা', nameEn: 'Mother' } } } };
  const ctx = { S, console, Date, esc: s => String(s ?? ''),
    goStep: n => { S.cur = n; calls.go.push(n); }, autoSaveDraft: () => {}, dropSent: () => {},
    opAbort: () => {}, busy: () => {}, hideFail: () => {}, hideBanner: () => {},
    showBanner: (c, t, fn, label) => calls.banner.push({ t, fn, label }) };
  vm.createContext(ctx);
  vm.runInContext((html.match(/const FAMILY_180_BN = '[^']+';/) || [''])[0] + '\n' +
    ['san', 'cleanErrorText', 'isEngineFailure','isParentBrnExemptClient','isOtpCapReason','parentDataComplete','parentSyncPending',
     'isFamily180Client','syncReasonText','markParentSyncBlocked','clearParentSyncPending',
     'parentSyncPendingHtml','continueOwnFlowAfterParentBlock','advanceLocalIfParentPending',
     'handleParentSyncPrepFailure','normVerifyState'].map(extractFn).join('\n'), ctx);
  return { ctx, S, calls };
}
describe('frontend family/180 sync-pending', () => {
  it('blocked -> step4, draft state honest, data exact, persistence wiring', () => {
    const { ctx, S, calls } = load(); const before = JSON.stringify([S.d.s1, S.d.s2]);
    assert.equal(ctx.continueOwnFlowAfterParentBlock(
      { blocked: true, code: 'BDRIS_FAMILY_180_DAYS' }, [{ field: 'পরবর্তী (ধাপ ৩)', reason: FAM }]), true);
    assert.deepEqual(calls.go, [4]); assert.equal(S.d.bdrisSync.code, 'BDRIS_FAMILY_180_DAYS');
    assert.match(S.d.bdrisSync.reason, /১৮০ দিন/);
    assert.equal(JSON.stringify([S.d.s1, S.d.s2]), before);
    assert.equal(S._passedOps.SUBMIT_S2, undefined);
    assert.equal(ctx.normVerifyState('family-180'), 'inconclusive', 'never checkmark');
    assert.match(extractFn('draftPayload'), /bdrisSync: S\.d\.bdrisSync/);
    assert.match(html, /dr\.bdrisSync && dr\.bdrisSync\.parents === 'pending'/);
  });
  it('retry still blocked: plain Bengali reason, no fake OTP, one retry; success clears', () => {
    const { ctx, S, calls } = load(); let retries = 0;
    ctx.continueOwnFlowAfterParentBlock({ code: 'BDRIS_FAMILY_180_DAYS' }, [{ reason: FAM }]);
    assert.equal(ctx.handleParentSyncPrepFailure({ blocked: true },
      [{ reason: FAM, code: 'S4PREP_REPLAY_FAILED' }], () => retries++), true);
    assert.match(calls.banner[0].t, /১৮০ দিন/);
    assert.doesNotMatch(calls.banner[0].t, /কোড পাঠানো হয়েছে|জমা হয়েছে|Difference of age/, 'plain Bengali reason alone, no fake OTP');
    calls.banner[0].fn(); assert.equal(retries, 1);
    ctx.clearParentSyncPending(); assert.equal(S.d.bdrisSync, undefined);
  });
  it('first-child not swallowed; DOB-field 180 still pending', () => {
    const a = load();
    assert.equal(a.ctx.markParentSyncBlocked({ code: 'BDRIS_FIRST_CHILD_EXISTS' }, [{ reason: 'x' }]), false);
    assert.equal(a.ctx.markParentSyncBlocked({}, [{ field: 'আবেদনকারীর জন্ম তারিখ', reason: FAM }]), true);
  });
});
describe('first-class automatic bridge, like cinno', () => {
  it('manual ack auto-continues and auto chain goes to preview; no user decision', () => {
    assert.match(extractFn('manualStepAck'), /continueOwnFlowAfterParentBlock\(d, failed\)/);
    assert.match(extractFn('chainAck'), /markParentSyncBlocked\(d, failed\)/);
    assert.match(extractFn('chainAck'), /renderPreview/);
    const h = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');
    assert.match(h, /kind: 'family-180'/);
    assert.match(h, /BDRIS_FAMILY_180_DAYS/);
  });
});
