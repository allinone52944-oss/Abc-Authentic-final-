const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/bdris-apply.html'), 'utf8').replace(/\r\n/g, '\n');
function extract(name, next) { return html.slice(html.indexOf('function ' + name + '('), html.indexOf('\n' + next, html.indexOf('function ' + name + '('))); }
test('a form collection exception never reaches application preparation', () => {
  let prepares = 0; let errors = [];
  const c = { S: { ready: true }, console: { log() {} }, collectAuto() { throw Error('missing field'); }, validateAuto: () => [], showFail: x => { errors = x; }, ensureReady: () => { prepares++; } };
  vm.createContext(c); vm.runInContext(extract('submitAuto', 'function autoPrep()'), c); c.submitAuto();
  expect(prepares).toBe(0); expect(errors.length).toBe(1);
});
test('a validation exception never reaches application preparation', () => {
  let prepares = 0; let errors = [];
  const c = { S: { ready: true, pvMode: true }, console: { log() {} }, validateAuto() { throw Error('invalid state'); }, showFail: x => { errors = x; }, ensureReady: () => { prepares++; } };
  vm.createContext(c); vm.runInContext(extract('submitAuto', 'function autoPrep()'), c); c.submitAuto();
  expect(prepares).toBe(0); expect(errors.length).toBe(1);
});
test('failed charge token stops progress and sends no official submission', async () => {
  const active = new Set(); let sends = 0;
  const c = { S: { d: {}, view: 'flow' }, window: { abcDirectSubmitToken: async () => null }, DIRECT_HTTP_SUBMIT_TIMEOUT_MS: 200000,
    busy() {}, hideFail() {}, hideBanner() {}, noteOff() {}, Date,
    setInterval: () => { active.add(1); return 1; }, clearInterval: id => active.delete(id),
    directHttpPost: () => { sends++; } };
  vm.createContext(c); vm.runInContext('async ' + extract('directSubmit', 'function directSubmitAck('), c);
  await c.directSubmit('fixture-code', false);
  expect(active.size).toBe(0); expect(c.S.otpStage).toBe('code'); expect(sends).toBe(0);
});

test.each([false, true])('the final submission response renders once whether the socket arrived first (%s)', async socketFirst => {
  const originalRec = { appId: '123456789' };
  const result = { ok: true, completed: true, httpFallback: true, ackNum: '123456789',
    ackId: 'Final receipt', submissionProof: 'fixture-proof', originalRec };
  const c = {
    S: { d: {}, view: 'flow' }, window: { abcDirectSubmitToken: async () => 'fixture-receipt' },
    DIRECT_HTTP_SUBMIT_TIMEOUT_MS: 200000, busy() {}, hideFail() {}, hideBanner() {}, noteOff() {},
    setInterval: () => 1, clearInterval() {}, opAbort() {}, directAckClear() {},
    directCtx: () => ({}), curAccessToken: () => 'fixture-session', canonicalAck: value => value,
    $: () => ({}), ServiceSuccess: { show: jest.fn() },
    showUnconfirmedSocketSubmission: jest.fn(),
    showDone: jest.fn(d => { c.S.view = 'done'; c.S._done = d; c.S.ackNo = d.ackNum; }),
    directHttpPost: jest.fn(async () => {
      if (socketFirst) c.renderApplicationCompletion({
        ackNum: result.ackNum, ackId: 'Accepted', submissionProof: result.submissionProof,
        attachmentsPending: true, pdf: { base64: 'fixture' },
      });
      return { acked: true, r: result };
    }),
  };
  vm.createContext(c);
  vm.runInContext('async ' + extract('directSubmit', 'function sendOtp()') +
    extract('sameApplicationReceipt', "socket.on('BOT_STATUS'"), c);
  await c.directSubmit('123456', false);
  expect(c.directHttpPost).toHaveBeenCalledTimes(1);
  expect(c.showDone.mock.calls.filter(([, restore]) => !restore)).toHaveLength(1);
  expect(c.ServiceSuccess.show).toHaveBeenCalledTimes(1);
  expect(c.showUnconfirmedSocketSubmission).not.toHaveBeenCalled();
  expect(c.S._done).toMatchObject({ ackNum: result.ackNum, original: originalRec, attachmentsPending: false });
  if (socketFirst) expect(c.S._done.pdf.base64).toBe('fixture');
  c.renderApplicationCompletion({ ...result, attachmentsPending: true });
  expect(c.S._done.attachmentsPending).toBe(false);
});

test('an unproven success response preserves the draft and shows an unconfirmed result', () => {
  const c = { S: { draftId: 'fixture' }, clearInterval() {}, busy() {}, renderApplicationCompletion: jest.fn(),
    showUnconfirmedSocketSubmission: jest.fn() };
  vm.createContext(c);
  vm.runInContext(extract('directSubmitAck', 'function sendOtp()'), c);
  c.directSubmitAck({ ok: true, path: 'http', completed: true }, '123456');
  expect(c.renderApplicationCompletion).not.toHaveBeenCalled();
  expect(c.showUnconfirmedSocketSubmission).toHaveBeenCalledTimes(1);
  expect(c.S.draftId).toBe('fixture');
});

test('starting a new filing clears the old draft and its charge reference', () => {
  const c = {
    S: { draftId: 'old-draft', _submitKey: 'old-charge', _submitTok: 'old-receipt', _pasteRaw: 'পুরোনো', d: { s1: { firstNameBn: 'পুরোনো' } } },
    setDraftId(id) { c.S.draftId = id; },
    sessionStorage: { removeItem: jest.fn() },
    resetSent: jest.fn(),
    goStep: jest.fn(),
  };
  vm.createContext(c);
  vm.runInContext(extract('freshData', 'function goStep(n)'), c);
  c.startManual();
  expect(c.S).toMatchObject({ draftId: null, _submitKey: null, _submitTok: null, _pasteRaw: '', otpStage: 'review' });
  expect(c.S.d.s1.firstNameBn).toBeUndefined();
  expect(c.goStep).toHaveBeenCalledWith(1);
});

test.each([
  ['auto', 6, true, 1],
  ['manual', 6, true, 6],
  ['manual', 6, false, 5],
  ['manual', 4, false, 4],
])('draft from %s at step %s with complete files %s opens step %s', async (mode, uiStep, complete, nextStep) => {
  const types = complete ? [40, 41] : [40];
  const draft = { mode, uiStep, draftId: 'existing-draft', s1: { firstNameBn: 'নমুনা' },
    phone: '01000000000', docs: types.map(docType => ({docType, base64: 'fixture'})) };
  const c = { S: {}, readDraftState: async () => ({ ok: true, draft }),
    resetDraftPayment() {}, directAckClear() {}, busy() {}, resetSent() {}, renderResume() {},
    localStorage: { getItem: () => 'saved-charge-key' }, draftWriteScope: () => ({}),
    setDraftId: id => { c.S.draftId = id; }, goStep: jest.fn(), note: jest.fn() };
  vm.createContext(c);
  vm.runInContext('async ' + extract('openDraft', 'function renderResume()') +
    extract('resumeGo', '/* ═══════════ address book view') +
    extract('docsReadyForResend', 'function documentsReturnAction()'), c);
  await c.openDraft('existing-draft');
  c.resumeGo();
  expect(c.S.mode).toBe('manual');
  expect(c.S._submitKey).toBe('saved-charge-key');
  expect(c.S.d.docs.map(doc => doc.docType)).toEqual(types.map(String));
  expect(c.S.d.s1.firstNameBn).toBe('নমুনা');
  expect(c.S.d.phone).toBe('01000000000');
  expect(c.goStep).toHaveBeenCalledWith(nextStep);
});

test('auto paste keeps three labelled addresses separate and reads Bengali phone digits', () => {
  const c = {};
  vm.createContext(c);
  vm.runInContext(extract('bnDigits', 'function') + '\n' + extract('normalizePhoneBd', 'function normalizeBrnField'), c);
  vm.runInContext(extract('pvClean', 'function applyPaste()'), c);
  const d = { s2b: { permCopy: true, presCopy: true } };
  const raw = [
    'জন্মস্থানের ঠিকানা:',
    'বিভাগঃ ঢাকা',
    'স্থায়ী ঠিকানা: বিভাগঃ রাজশাহী',
    'বর্তমান ঠিকানা:',
    'বিভাগঃ চট্টগ্রাম',
    'মোবাইল নম্বর: ০১০০০০০০০০০',
  ].join('\n');
  expect(c.parsePastedData(raw, d)).toMatchObject({ n: 4, miss: 0 });
  expect(d).toMatchObject({
    phone: '01000000000',
    s1: { division: 'ঢাকা' },
    s2b: {
      permCopy: false, presCopy: false,
      perm: { division: 'রাজশাহী' }, pres: { division: 'চট্টগ্রাম' },
    },
  });
  c.parsePastedData('----- স্থায়ী+বর্তমান সেইম হবে --', d);
  expect(d.s2b.presCopy).toBe(true);
});

test('a draft save that finishes after switching forms cannot attach its id to the new form', async () => {
  let finish;
  const c = {
    S: { mode: 'manual', d: { s1: {} } },
    curAccessToken: () => 'fixture',
    docsMetaOf: () => [],
    socket: { connected: true },
    fetch: jest.fn(),
    setDraftId: jest.fn(),
    updDraftsCnt: jest.fn(),
  };
  vm.createContext(c);
  vm.runInContext(extract('draftPayload', '/* খসড়ায় ছবিসহ'), c);
  vm.runInContext(extract('saveDraft', '/* FINAL-SOLUTION'), c);
  c.emitDraftOp = (_event, draft, cb) => { finish = () => cb({ ok: true, draftId: draft.draftId }); };
  const result = c.saveDraft(2);
  await Promise.resolve();
  c.S.d = { s1: { firstNameBn: 'নতুন' } };
  finish();
  await result;
  expect(c.setDraftId).not.toHaveBeenCalled();
  expect(c.fetch).not.toHaveBeenCalled();
});

test('returning to the address step validates edits before re-sending it', () => {
  const c = {
    S: { d: { uiStep: 5, s2b: { permCopy: true, presCopy: false, pres: { division: 'ঢাকা' } } } },
    collectStep4: jest.fn(),
    $: () => null,
    showFail: jest.fn(),
    hideFail: jest.fn(),
    note: jest.fn(),
    stepChanged: () => true,
    payloadFor: jest.fn(),
    resendFrom: jest.fn(),
    goStep: jest.fn(),
  };
  vm.createContext(c);
  const start = html.indexOf('function submitStep4()');
  vm.runInContext(html.slice(start, html.indexOf('\n}', start) + 2), c);
  c.submitStep4();
  expect(c.showFail).toHaveBeenCalled();
  expect(c.resendFrom).not.toHaveBeenCalled();
  expect(c.goStep).not.toHaveBeenCalled();
});

test.each(['manual', 'auto'])('%s final OTP step stays with the same filing after a fresh connection', mode => {
  const data = { uiStep: 6, docs: [{}] };
  const c = {
    S: { mode, d: data, view: 'flow', cur: mode === 'manual' ? 6 : null, pvMode: mode === 'auto', otpStage: 'code' },
    opAbort: jest.fn(),
    resetSent: jest.fn(),
    directAckClear: jest.fn(),
    goStep: jest.fn(),
    renderPreview: jest.fn(),
    showBanner: jest.fn(),
    busy: jest.fn(),
    emitStep: jest.fn(),
  };
  vm.createContext(c);
  vm.runInContext(extract('returnToSubmitReview', 'if (typeof socket'), c);
  c.markSubmitUnknown = jest.fn(() => ({ reason: 'অপেক্ষা করুন' }));
  c.esc = String;
  vm.runInContext(extract('handleFreshReady', "socket.on('BOT_STATUS'"), c);
  expect(c.handleFreshReady({ fresh: true })).toBe(true);
  expect(c.S.d).toBe(data);
  expect(c.S.d.docs).toHaveLength(1);
  expect(c.S.otpStage).toBe('review');
  expect(c.goStep).not.toHaveBeenCalledWith(1);
  if (mode === 'manual') expect(c.goStep).toHaveBeenCalledWith(6);
  else expect(c.renderPreview).toHaveBeenCalledWith(expect.any(Function), true);
  expect(c.showBanner).toHaveBeenCalledWith('warn', expect.any(String));
  expect(c.emitStep).not.toHaveBeenCalled();
});

test('a fresh connection keeps a pending HTTP submission alive and gives no retry', () => {
  const data = { uiStep: 6 };
  const c = { S: { d: data, _directSubmitForm: data, view: 'flow', otpStage: 'submitting' }, goStep: jest.fn(), opAbort: jest.fn() };
  vm.createContext(c);
  vm.runInContext(extract('handleFreshReady', "socket.on('BOT_STATUS'"), c);
  expect(c.handleFreshReady({ fresh: true })).toBe(true);
  expect(c.S.otpStage).toBe('submitting');
  expect(c.goStep).not.toHaveBeenCalled();
  expect(c.opAbort).not.toHaveBeenCalled();
});

test('a socket submission already sent holds the unconfirmed result on the same screen', () => {
  const c = {
    S: { mode: 'manual', d: { uiStep: 6 }, view: 'flow', cur: 6, otpStage: 'submitting', _waitingAck: 'SUBMIT_S4_OTP' },
    opAbort: jest.fn(),
    resetSent: jest.fn(),
    directAckClear: jest.fn(),
    goStep: jest.fn(),
    hideBanner: jest.fn(),
    hideFail: jest.fn(),
    noteOff: jest.fn(),
    busy: jest.fn(),
    showBody: jest.fn(),
    setBtns: jest.fn(),
    emitStep: jest.fn(),
  };
  vm.createContext(c);
  vm.runInContext(extract('returnToSubmitReview', 'if (typeof socket'), c);
  c.markSubmitUnknown = jest.fn(() => ({ reason: 'অপেক্ষা করুন' }));
  c.esc = String;
  vm.runInContext(extract('handleFreshReady', "socket.on('BOT_STATUS'"), c);
  expect(c.handleFreshReady({ fresh: true })).toBe(true);
  expect(c.handleFreshReady({ fresh: true })).toBe(true);
  expect(c.S.otpStage).toBe('unknown');
  expect(c.S.view).toBe('flow');
  expect(c.showBody).toHaveBeenCalledTimes(1);
  expect(c.showBody).toHaveBeenCalledWith(expect.stringContaining('জমার ফল এখনও নিশ্চিত হয়নি'));
  expect(c.goStep).not.toHaveBeenCalled();
  expect(c.emitStep).not.toHaveBeenCalled();
});

test.each([
  ['SUBMIT_S1', false, true],
  ['SUBMIT_S1', true, false],
  ['SUBMIT_S3_DOCS', false, false],
  ['SUBMIT_S4_PREP', false, false],
  ['SUBMIT_S4_OTP', false, false],
])('fresh session only restores an unchanged unsent form step (%s, edited %s)', (op, edited, resumes) => {
  const data = { uiStep: 3, applicant: 'fixture' };
  const S = { d: data, mode: 'manual', view: 'flow', cur: 3, otpStage: 'review', _sentAny: true,
    _opQ: [{op, payload: { applicant: 'fixture' }}] };
  const c = {
    S, OPS: [{ op: 'SUBMIT_S1', step: 3 }], sigOf: JSON.stringify,
    collectManualStep: jest.fn(), autoSaveDraft: jest.fn(),
    payloadFor: () => ({ applicant: edited ? 'edited' : 'fixture' }),
    emitStep: jest.fn(), showFail: jest.fn(), takeQueuedPrep: () => null,
    resetSent() {}, opAbort() { S._opQ = []; }, restoreHeldPrep: () => false,
    traceQ() {}, directAckClear() {}, directAckFire: () => null, note() {}, opLabel: x => x,
  };
  vm.createContext(c);
  vm.runInContext(extract('takeUnsentFilingStep', 'function sessionLost()') +
    extract('handleFreshReady', 'function sameApplicationReceipt'), c);
  expect(c.handleFreshReady({ fresh: true })).toBe(true);
  expect(c.S.d).toBe(data);
  expect(c.S.cur).toBe(3);
  expect(c.emitStep).toHaveBeenCalledTimes(resumes ? 1 : 0);
  if (resumes) expect(c.emitStep).toHaveBeenCalledWith('SUBMIT_S1', { applicant: 'fixture' });
});

test('a charge rejection clears the cached receipt and keeps the draft charge key', () => {
  const start = html.indexOf("  if (op === 'SUBMIT_S4_OTP' && !staleAck && failed.some(item");
  const end = html.indexOf("\n  if (op === 'SUBMIT_S4_OTP' && d.code", start);
  expect(start).toBeGreaterThan(0);
  const state = { _submitTok: 'spent-receipt', _submitTokAt: 123, _submitKey: 'current-draft' };
  const context = { S: state, op: 'SUBMIT_S4_OTP', staleAck: false, failed: [{ field: 'পেমেন্ট' }] };
  vm.runInNewContext(html.slice(start, end), context);
  expect(state).toEqual({ _submitTok: null, _submitTokAt: 0, _submitKey: 'current-draft' });
  state._submitTok = 'new-receipt';
  context.staleAck = true;
  vm.runInNewContext(html.slice(start, end), context);
  expect(state._submitTok).toBe('new-receipt');
});
