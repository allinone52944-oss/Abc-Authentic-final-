'use strict';
/* Documents-step Next blocked on BDRIS (DOCS_NEXT_BLOCKED) — frontend.
   The real ack/queue functions are extracted from bdris-apply.html and
   run against stubs, so the queued-prep behaviour is the page's own
   opFinish/pumpOpQ timing, not a re-implementation. Synthetic only:
   no live site, no real data, no code ever sent. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const BLOCKED = { blocked: true, failed: [{ field: 'কাগজপত্র', code: 'DOCS_NEXT_BLOCKED',
  reason: 'BDRIS: প্রয়োজনীয় কাগজ আপলোড করুন 1234567890123 ক্যাপচা' }] };

function load() {
  const calls = { go: [], save: [], banner: [], fail: [], notes: [], emits: [], preview: 0 };
  const elsMap = { docsSyncPendingWrap: { innerHTML: '' } };
  const docs = [
    { name: 'a.jpg', docType: '40', base64: 'QUFB' },
    { name: 'b.jpg', docType: '41', base64: 'QkJC' },
  ];
  const S = { view: 'flow', mode: 'manual', pvMode: false, ready: true, cur: 6,
    _opQ: [], _passedOps: {}, _sentP: {}, otpStage: 'review', draftId: null,
    d: { uiStep: 6, s0: {}, s1: { dob: '2020-05-01' }, s2: {}, s2b: {},
      relation: 'পিতা', other: {}, docs, phone: '01000000000', email: '' } };
  const ctx = { S, console, Date, setTimeout, clearTimeout,
    $: id => elsMap[id] || null, els: () => [],
    esc: s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    socket: { connected: true, emit: (op, payload) => calls.emits.push({ op, payload }) },
    traceQ: () => {}, bnDigits: s => String(s || ''), defaultRelation: () => 'পিতা',
    goStep: n => { S.cur = n; calls.go.push(n); },
    autoSaveDraft: n => calls.save.push(n),
    busy: () => {}, note: (m, c) => calls.notes.push({ m, c }), noteOff: () => {},
    showFail: l => calls.fail.push(l), hideFail: () => {}, hideBanner: () => {},
    showBanner: (cls, htmlText, fn, label) => calls.banner.push({ cls, htmlText, fn, label }),
    applyVerifyMeta: () => {}, settlePendingVerify: () => {}, opProgressClear: () => {},
    unlockStep3: () => {}, ensureReady: cb => cb(), sendOtp: () => {},
    renderPreview: () => { calls.preview++; }, renderAuto: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(
    (html.match(/const FAMILY_180_BN = '[^']+';/) || [''])[0] + '\n' +
    (html.match(/const OPS = \[[\s\S]*?\n\];/) || [''])[0] + '\n' +
    ['san', 'cleanErrorText', 'isEngineFailure', 'isFamily180Client', 'syncReasonText', 'parentSyncPending', 'clearParentSyncPending',
     'isOtpCapReason', 'handleParentSyncPrepFailure',
     'docsSyncPending', 'docsNextBlockedItem', 'docsReasonText', 'markDocsSyncBlocked',
     'clearDocsSyncPending', 'docsSyncPendingLine', 'docsSyncPendingHtml', 'paintDocsSyncPending',
     'showDocsBlockedBanner', 's2InFlight', 'docsPartialHash', 'docsMetaSig', 'docsReadyForResend',
     'documentsReturnAction', 'sigOf', 'dropSent', 'takeQueuedPrep', 'takeQueuedOtp', 'opLabel',
     'otpProofPhone', 'recordOtpProof', 'inFlightPrepPhone', 'phoneTailOf', 'paintContactPhone', 'bnDigits', 'normalizePhoneBd', 'syncContactFromDom', 'otpSendFailItem', 'otpErrorText', 'unexpiredIsOurProof', 'clearTypedOtp', 'emitStep', 'pumpOpQ', 'opFinish', 'opAbort', 'advanceAndSend', 'payloadFor', 'collectStep6',
     'chainAck', 'manualStepAck']
    .map(extractFn).join('\n'), ctx);
  return { ctx, S, calls, elsMap, docs };
}
function inFlight(S, op, queuedPrep) {
  S._waitingAck = op; S._opBusy = true;
  if (queuedPrep) S._opQ = [{ op: 'SUBMIT_S4_PREP', payload: { phone: S.d.phone, docs: S.d.docs } }];
}

describe('docsDone honesty', () => {
  it('advance opens the preview instantly but never claims the documents', () => {
    const { ctx, S, calls } = load(); S.d.docsDone = true; S.d.uiStep = 5;
    ctx.advanceAndSend(6, 'SUBMIT_S3_DOCS', ctx.payloadFor('SUBMIT_S3_DOCS'));
    assert.deepEqual(calls.go, [6], 'own navigation still does not trap the user');
    assert.equal(S.d.docsDone, false, 'no upload claimed before the engine ack');
    assert.deepEqual(calls.emits.map(e => e.op), ['SUBMIT_S3_DOCS']);
  });
  it('docsDone=true exists only in the two successful S3 ack paths', () => {
    assert.equal((html.match(/S\.d\.docsDone = true/g) || []).length, 2);
    assert.match(extractFn('manualStepAck'), /op === 'SUBMIT_S3_DOCS' && !staleAck\) \{ S\.d\.docsDone = true/);
    assert.match(extractFn('chainAck'), /o\.op === 'SUBMIT_S3_DOCS'\) \{ S\.d\.docsDone = true/);
    assert.doesNotMatch(extractFn('advanceAndSend'), /docsDone = true/);
  });
});

describe('DOCS_NEXT_BLOCKED, manual flow', () => {
  it('pending + real scrubbed reason alone + one retry; queued prep is NOT sent', async () => {
    const { ctx, S, calls, elsMap, docs } = load();
    S.d.bdrisSync = { parents: 'pending', reason: 'পিতামাতা বাকি' }; // must coexist
    S._heldPrep = { op: 'SUBMIT_S4_PREP', payload: {} };
    inFlight(S, 'SUBMIT_S3_DOCS', true);
    ctx.manualStepAck(BLOCKED);
    await wait(160); // opFinish's own pump timer fires in this window
    assert.deepEqual(calls.emits, [], 'queued code send must not repump while documents are blocked');
    assert.equal(S._heldPrep, null, 'no held prep left to resurrect');
    assert.equal(S.d.docsDone, false);
    assert.equal(S.d.docsSync.documents, 'pending');
    assert.equal(S.d.bdrisSync.parents, 'pending', 'parent pending not clobbered');
    assert.match(S.d.docsSync.reason, /প্রয়োজনীয় কাগজ আপলোড করুন/, 'real BDRIS reason kept');
    assert.ok(!/1234567890|ক্যাপচা|captcha/i.test(S.d.docsSync.reason), 'scrubbed, no engine-side wording');
    assert.equal(calls.banner.length, 1, 'exactly one retry action');
    assert.match(calls.banner[0].htmlText, /প্রয়োজনীয় কাগজ আপলোড করুন/);
    assert.doesNotMatch(calls.banner[0].htmlText, /কোড পাঠানো হয়েছে|জমা হয়েছে/, 'premium errors: exact reason alone, never a sent/submitted claim');
    assert.ok(!calls.banner[0].htmlText.includes('ক্যাপচা'));
    assert.equal(calls.banner[0].label, '📎 কাগজ আবার পাঠান');
    assert.deepEqual(calls.fail, [], 'no fix-your-fields panel for a BDRIS block');
    assert.ok(calls.save.includes(6), 'complete filing auto-saved with the pending state');
    assert.match(elsMap.docsSyncPendingWrap.innerHTML, /প্রয়োজনীয় কাগজ আপলোড করুন/, 'pending line painted on the open preview');
    assert.equal(S.d.docs, docs, 'exact saved documents untouched');

    // The one retry: contact typed on the preview is collected, the
    // saved exact docs are resent, and only the real S3 ack chains
    // into the code send.
    elsMap.c_phone = { value: '01000000001' }; elsMap.c_email = { value: '' };
    calls.banner[0].fn();
    assert.deepEqual(calls.emits.map(e => e.op), ['SUBMIT_S3_DOCS']);
    assert.deepEqual(calls.emits[0].payload.docs, docs);
    assert.equal(S._docsReturnPending, true);
    ctx.manualStepAck({ ok: true, failed: [] });
    assert.equal(S.d.docsDone, true);
    assert.equal(S.d.docsSync, undefined, 'pending cleared on S3 success');
    assert.equal(elsMap.docsSyncPendingWrap.innerHTML, '', 'pending line removed in place');
    assert.deepEqual(calls.emits.map(e => e.op), ['SUBMIT_S3_DOCS', 'SUBMIT_S4_PREP']);
    assert.equal(calls.emits[1].payload.phone, '01000000001', 'chained prep uses the typed number, never a stale one');
  });

  it('backend recovery succeeds: queued prep continues in the same attempt', async () => {
    const { ctx, S, calls } = load();
    S.d.docsSync = { documents: 'pending', reason: 'আগের বাধা', code: 'DOCS_NEXT_BLOCKED' };
    inFlight(S, 'SUBMIT_S3_DOCS', true);
    ctx.manualStepAck({ ok: true, failed: [] });
    assert.equal(S.d.docsDone, true);
    assert.equal(S.d.docsSync, undefined);
    await wait(160);
    assert.deepEqual(calls.emits.map(e => e.op), ['SUBMIT_S4_PREP'], 'existing queue still pumps the prep once');
  });

  it('prep replay reaching the blocked documents step gets the same honest state', async () => {
    const { ctx, S, calls } = load();
    S.d.bdrisSync = { parents: 'pending', reason: 'পিতামাতা বাকি' };
    inFlight(S, 'SUBMIT_S4_PREP', false);
    ctx.manualStepAck(BLOCKED);
    await wait(160);
    assert.equal(S.d.docsSync.documents, 'pending', 'parent handler does not swallow the real blocker');
    assert.equal(S.d.bdrisSync.parents, 'pending');
    assert.doesNotMatch(calls.banner[0].htmlText, /কোড পাঠানো হয়েছে|জমা হয়েছে/);
    assert.deepEqual(calls.emits, []);
  });

  it('a deliberate retry of an op that once passed still surfaces the block', () => {
    const { ctx, S, calls } = load();
    S._passedOps = { SUBMIT_S3_DOCS: true, SUBMIT_S4_PREP: true };
    ctx.documentsReturnAction();
    ctx.manualStepAck(BLOCKED);
    assert.equal(S.d.docsSync.documents, 'pending');
    assert.equal(calls.banner.length, 1);
  });

  it('other S3 failures keep the existing real-reason panel, no pending state', () => {
    const { ctx, S, calls } = load();
    inFlight(S, 'SUBMIT_S3_DOCS', false);
    ctx.manualStepAck({ blocked: true, failed: [{ field: 'কাগজপত্র', reason: 'ছবির ধরন ঠিক নেই' }] });
    assert.equal(S.d.docsSync, undefined);
    assert.ok(calls.fail.length >= 1 && calls.fail[0].join(' ').includes('ছবির ধরন ঠিক নেই'));
  });
});

describe('DOCS_NEXT_BLOCKED, auto chain', () => {
  it('chain stops at the preview with pending + one retry, never the code send', () => {
    const { ctx, S, calls } = load();
    let done = 0;
    S.chain = { ops: [{ label: 'ডকুমেন্ট', op: 'SUBMIT_S3_DOCS', step: 6 }], k: 0, onDone: () => done++ };
    S._waitingAck = 'SUBMIT_S3_DOCS'; S._opBusy = true;
    ctx.chainAck(BLOCKED);
    assert.equal(S.chain, null); assert.equal(done, 0, 'autoPrep never reached');
    assert.equal(calls.preview, 1);
    assert.equal(S.d.docsSync.documents, 'pending');
    assert.equal(S.d.docsDone, false);
    assert.doesNotMatch(calls.banner[0].htmlText, /কোড পাঠানো হয়েছে|জমা হয়েছে/);
  });
  it('chain S3 success is the proof: docsDone, pending cleared, chain completes', () => {
    const { ctx, S } = load();
    let done = 0;
    S.d.docsSync = { documents: 'pending', reason: 'x', code: 'DOCS_NEXT_BLOCKED' };
    S.chain = { ops: [{ label: 'ডকুমেন্ট', op: 'SUBMIT_S3_DOCS', step: 6 }], k: 0, onDone: () => done++ };
    S._waitingAck = 'SUBMIT_S3_DOCS'; S._opBusy = true;
    ctx.chainAck({ ok: true, failed: [] });
    assert.equal(S.d.docsDone, true); assert.equal(S.d.docsSync, undefined); assert.equal(done, 1);
  });
});

describe('wiring', () => {
  it('draft persists and restores documents pending beside parent pending', () => {
    assert.match(extractFn('draftPayload'), /docsSync: S\.d\.docsSync/);
    assert.match(extractFn('draftPayload'), /bdrisSync: S\.d\.bdrisSync/);
    assert.match(html, /dr\.docsSync && dr\.docsSync\.documents === 'pending'/);
  });
  it('both previews show the pending line; a code press retries documents first', () => {
    assert.match(extractFn('renderStep6'), /docsSyncPendingHtml\(\)/);
    const pv = html.indexOf('function renderPreview(');
    assert.match(html.slice(pv, pv + 1800), /docsSyncPendingHtml\(\)/);
    const so = extractFn('sendOtp');
    assert.ok(so.indexOf('docsSyncPending()') >= 0 && so.indexOf('docsSyncPending()') < so.indexOf('directHttpEnabled()'),
      'documents retry before any direct/prep code path');
  });
  it('auto prep replay block also lands on the preview, not a generic retry loop', () => {
    const a = extractFn('otpPrepAck');
    assert.match(a, /markDocsSyncBlocked\(d, failed\)/);
    assert.match(a, /showDocsBlockedBanner\(\)/);
  });
});
