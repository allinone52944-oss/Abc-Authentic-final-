'use strict';
/* CORRECT ERROR + CLICK-TIME PHONE (2026-12-18), synthetic only.
   Live: preview field changed, header still showed the old number,
   BDRIS 400 5-use cap, journal had no tail — nobody could tell
   which number was submitted. Code trace: collectStep6/payload/
   merge/#phone read-back already carried the NEW number; the
   header, banner and journal simply never said so. */
const { describe, it, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
const { StepHandler } = require('../services/StepHandler');
const { toStepAck } = require('../core/stepAck');
const OLD = '01000001111'; const NEW = '01000002222';
const CAP = 'একই মোবাইল নম্বর সর্বোচ্চ ৫ বার ব্যবহার করতে পারবেন।';
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
function load(elsMap = {}) {
  const S = { mode: 'manual', draftId: 'd1', d: { uiStep: 6, s0: {}, s1: {}, s2: {}, s2b: {},
    relation: 'পিতা', other: {}, docs: [], phone: OLD, email: 'old@e.c' } };
  const ctx = { S, console, $: id => elsMap[id] || null,
    defaultRelation: () => 'পিতা', draftWriteScope: () => ({ id: 'd1' }),
    docsMetaOf: d => d || [] };
  vm.createContext(ctx);
  vm.runInContext(['san', 'isEngineFailure', 'isOtpCapReason', 'phoneTailOf', 'paintContactPhone',
    'bnDigits', 'normalizePhoneBd', 'syncContactFromDom', 'otpSendFailItem', 'otpErrorText', 'payloadFor', 'draftPayload']
    .map(extractFn).join('\n'), ctx);
  return { ctx, S };
}

describe('click-time field wins', () => {
  it('payload + draft + header take the visible c_phone, no oninput needed', () => {
    const els = { c_phone: { value: NEW }, c_email: { value: 'n@e.c' },
      pvHeadPhone: { textContent: ' • ' + OLD }, pvContactPhone: { textContent: OLD } };
    const { ctx, S } = load(els);
    assert.equal(ctx.payloadFor('SUBMIT_S4_PREP').phone, NEW);
    assert.equal(S.d.phone, NEW);
    assert.equal(ctx.draftPayload(6).phone, NEW, 'draft persists the edited number');
    assert.equal(els.pvHeadPhone.textContent, ' • ' + NEW, 'header never stale');
    assert.equal(els.pvContactPhone.textContent, NEW);
    assert.match(extractFn('saveDraft'), /syncContactFromDom\(\)/, 'every save syncs first');
    assert.match(html, /phone: dr\.phone \|\| ''/, 'resume reads the saved phone');
  });
  it('visible preview-OTP field syncs; hidden one never clobbers', () => {
    const els = { pvPhInp: { value: NEW }, pvPhRow: { style: { display: '' } } };
    const { ctx, S } = load(els);
    assert.equal(ctx.payloadFor('SUBMIT_S4_PREP').phone, NEW);
    els.pvPhInp.value = OLD; els.pvPhRow.style.display = 'none';
    assert.equal(ctx.payloadFor('SUBMIT_S4_PREP').phone, NEW, 'hidden stale field ignored');
    assert.equal(S.d.phone, NEW);
  });
  it('no field on screen: recorded number stands (never blanked)', () => {
    const { ctx } = load();
    assert.equal(ctx.payloadFor('SUBMIT_S4_PREP').phone, OLD);
  });
});

describe('correct error', () => {
  it('exact cap banner: submitted tail + BDRIS exact reason + one action', () => {
    const { ctx } = load();
    const failed = [
      { field: 'ফরম যাচাই', reason: 'validateForm() false' }, // pre-click noise first
      { field: 'ওটিপি পাঠান', code: 'OTP_SEND_REJECTED', reason: `সাইটের সেন্ড-জবাব: 400 — ${CAP}` },
    ];
    assert.equal(ctx.otpErrorText('2222', failed),
      `2222-এ শেষ হওয়া নম্বরে কোড পাঠানোর চেষ্টা হয়েছে। BDRIS বলছে: সাইটের সেন্ড-জবাব: 400 — ${CAP} ` +
      'পরের কাজ: অন্য fresh নম্বর দিন — এই নম্বরে আর কোড আসবে না, অন্য নম্বর ব্যবহার করুন।');
    assert.ok(!ctx.otpErrorText(NEW, failed).includes(NEW), 'tail only, never full');
  });
  it('coded OTP item beats failed[0]; disabled gets its own action', () => {
    const { ctx } = load();
    const t = ctx.otpErrorText(NEW, [{ reason: 'noise' },
      { code: 'OTP_SEND_DISABLED', reason: 'বাটন নিষ্ক্রিয় (0:45)' }]);
    assert.match(t, /2222-এ শেষ/); assert.match(t, /0:45/);
    assert.match(t, /অপেক্ষা শেষ হলে আবার কোড পাঠান/); assert.ok(!t.includes('noise'));
  });
  it('all OTP surfaces wired; parent handler never swallows an OTP verdict', () => {
    assert.ok((html.match(/otpErrorText\(d\.phoneTail \|\| _prepPhone, failed\)/g) || []).length >= 4,
      'auto cap, auto note, manual note, manual cap/retry');
    assert.match(extractFn('handleParentSyncPrepFailure'), /otpSendFailItem\(failed\)/);
    assert.match(extractFn('markDocsSyncBlocked'), /docsNextBlockedItem/,
      'documents error only on its own code');
  });
});

test('backend: NEW number seated+read back, 400 cap, tail in log/ack, full number nowhere', async () => {
  const state = { clicks: 0, listeners: {} };
  const phoneEl = { value: OLD, offsetParent: {}, getClientRects: () => [{}], dispatchEvent: () => {} };
  const doc = { body: { innerText: '' }, querySelectorAll: () => [],
    querySelector: sel => (String(sel).includes('#phone') ? phoneEl : null) };
  const page = { evaluate: async (fn, arg) => { const p = global.document; global.document = doc;
      try { return await fn(arg); } finally { global.document = p; } },
    waitForTimeout: async () => {},
    on: (ev, fn) => { state.listeners[ev] = fn; }, off: ev => { delete state.listeners[ev]; } };
  const h = new StepHandler({ page }, { emit: () => {},
    otpTiming: { cooldownMaxMs: 60, cooldownPollMs: 5, netGraceMs: 40, netPollMs: 5, evidenceMs: 1000 } });
  const btn = { evaluate: async fn => fn({ disabled: false, innerText: 'ওটিপি পাঠান', getAttribute: () => null }) };
  h._waitVisible = async sels => ((Array.isArray(sels) ? sels : [sels])
    .some(s => s.includes('#sendOtp')) ? btn : { anchor: true });
  h._typeInto = async (sels, value) => { if (String(sels).includes('#phone')) phoneEl.value = String(value); return { ok: true }; };
  h._validateFormProbe = async () => ({ valid: true, errs: [] });
  h._snapshotOtpEvidence = async () => ({ toasts: [], interval: false, intervalText: '' });
  h._robustClick = async () => { state.clicks++; state.atClick = phoneEl.value;
    state.listeners.response({ url: () => 'https://example.invalid/api/otp/sent?x=1',
      status: () => 400, text: async () => JSON.stringify({ message: CAP }) }); return true; };
  h._waitOtpEvidence = async () => ({ ok: false, reason: 'evidence none' });
  h._dismissNotices = async () => {};
  const logs = []; const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  let out;
  try { out = await h.submitS4Prep({ email: 't@e.c', phone: NEW, s1: {} }); }
  finally { console.log = orig; }
  assert.equal(state.atClick, NEW, '#phone held the NEW number at the click');
  assert.equal(out.otpSent, false); assert.equal(out.code, 'OTP_SEND_REJECTED');
  assert.equal(out.phoneTail, '2222'); assert.equal(toStepAck(out).phoneTail, '2222');
  assert.match(out.failed.map(f => f.reason).join(' '), new RegExp(CAP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const journal = logs.join('\n');
  assert.match(journal, /S4-SENDOTP-CLICK: ok \{"phoneTail":"2222"\}/);
  assert.match(journal, /S4PREP-OUTCOME:.*"phoneTail":"2222"/);
  assert.ok(!journal.includes(NEW) && !journal.includes(OLD), 'full number never logged');
  assert.equal(toStepAck({ phoneTail: NEW }).phoneTail, undefined, 'ack accepts 4 digits only');
});
