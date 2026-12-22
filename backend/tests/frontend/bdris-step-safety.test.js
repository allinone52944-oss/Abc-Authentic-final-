const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/bdris-apply.html'), 'utf8').replace(/\r\n/g, '\n');
function fn(name) { const i = html.indexOf('function ' + name + '('); return html.slice(i, html.indexOf('\n}\n', i) + 3); }
const bad = { classList: { add() {} } };
test('returning to the applicant step with a cleared name shows errors and re-sends nothing', () => {
  let resent = 0; let errs = [];
  const c = { S: { d: { uiStep: 4, s1: { dob: '' } } }, $: () => bad, collectStep2() {}, dobErrorBn: (_, label) => label, isForeignCountryClient: () => false, stepChanged: () => true,
    resendFrom: () => { resent++; }, goStep() {}, showFail: b => { errs = b; }, note() {}, hideFail() {}, advanceAndSend() {} };
  vm.createContext(c); vm.runInContext(fn('submitStep2'), c); c.submitStep2();
  expect(resent).toBe(0); expect(errs.length).toBeGreaterThan(0);
});
test('returning to the parents step with a cleared name shows errors and re-sends nothing', () => {
  let resent = 0; let errs = [];
  const c = { S: { d: { uiStep: 5, s1: { dob: '01/01/2000' }, s2: { father: {}, mother: {} } } }, $: () => bad, collectStep3() {},
    isParentBrnExemptClient: () => true, stepChanged: () => true, resendFrom: () => { resent++; }, goStep() {},
    showFail: b => { errs = b; }, note() {}, hideFail() {}, parentBrnWarnings: () => [], advanceAndSend() {} };
  vm.createContext(c); vm.runInContext(fn('submitStep3'), c); c.submitStep3();
  expect(resent).toBe(0); expect(errs.length).toBe(4);
});
test('the 2013 parents step waits for verification and keeps the previous step active', () => {
  const person = { nameBn: 'পরীক্ষা', nameEn: 'Test', brn: '12345678901234567', dob: '1980-01-01' };
  const form = { uiStep: 5, s1: { dob: '2013-01-01' }, s2: { father: person, mother: person } };
  const payload = { ...form.s2, applicantDob: form.s1.dob };
  const c = {
    S: { d: form, _passedOps: { SUBMIT_S2: true }, verify: { father: true, mother: true }, verifyReason: {} },
    OPS: [{ op: 'SUBMIT_S0' }, { op: 'SUBMIT_S1' }, { op: 'SUBMIT_S2' }],
    collectStep3() {}, isParentBrnExemptClient: () => false, hideFail() {}, note() {},
    stepChanged: () => true, payloadFor: () => payload, els: () => [], s2InFlight: () => false,
    beginParentVerifyUi: jest.fn(), autoSaveDraft: jest.fn(), parentSyncPending: () => false,
    goStep: jest.fn(), emitStep: jest.fn(),
  };
  vm.createContext(c);
  vm.runInContext(fn('submitStep3'), c);
  c.submitStep3();
  expect(c.emitStep).toHaveBeenCalledWith('SUBMIT_S2', payload);
  expect(c.goStep).not.toHaveBeenCalled();
  expect(form.uiStep).toBe(3);
  // NO-STOP (2026-12-18): no silent null reset + re-render — pending
  // badges, the one-click lock and the visible progress line are set
  // in place by beginParentVerifyUi (behaviour proven in
  // engines/bdris-apply/v2/tests/parent-verify-no-stop-frontend.test.js).
  expect(c.beginParentVerifyUi).toHaveBeenCalledTimes(1);
  expect(c.autoSaveDraft).toHaveBeenCalledWith(3);
});
test('a failed draft save on pause does not claim it was saved', () => {
  const notes = []; let home = 0;
  const c = { S: { d: {} }, opAbort() {}, directAckClear() {}, note: (m, k) => notes.push(k), setBtns() {},
    $: () => ({ firstElementChild: null }), renderHome: () => { home++; }, setTimeout: f => f(), saveDraft: (s, cb) => cb({ ok: false }) };
  vm.createContext(c); vm.runInContext(fn('abortChain'), c); c.abortChain();
  expect(notes).toEqual(['err']); expect(home).toBe(0);
});
test('a late file for another application does not replace the shown result', () => {
  const src = html.slice(html.indexOf("if (st === 'COMPLETED_ATTACHMENTS') {"), html.indexOf("if (st === 'ERROR') {"));
  const c = { S: { view: 'done', _done: { ackId: 'B-222' }, pdf: { base64: 'B' } }, showDone() { throw Error('must not render'); } };
  vm.createContext(c); vm.runInContext(fn('sameApplicationReceipt') + 'function h(st, d) {' + src + '}', c);
  c.h('COMPLETED_ATTACHMENTS', { ackId: 'A-111', pdf: { base64: 'A' } });
  expect(c.S.pdf.base64).toBe('B');
});
test('a late file for the same application matches by number even if the message changed', () => {
  const src = html.slice(html.indexOf("if (st === 'COMPLETED_ATTACHMENTS') {"), html.indexOf("if (st === 'ERROR') {"));
  const c = { S: { view: 'done', _done: { ackId: 'Accepted', ackNum: '123456789' }, _doneLocalAckId: 'demo' },
    showDone: jest.fn(), storeAckCopy: jest.fn() };
  vm.createContext(c); vm.runInContext(fn('sameApplicationReceipt') + 'function h(st, d) {' + src + '}', c);
  const pdf = { base64: 'fixture' };
  c.h('COMPLETED_ATTACHMENTS', { ackId: 'Final receipt', ackNum: '123456789', pdf });
  expect(c.storeAckCopy).toHaveBeenCalledWith('demo', pdf);
  expect(c.showDone).toHaveBeenCalledWith(expect.objectContaining({ pdf }), true);
});
test('only JPG and PNG photos are accepted', () => {
  const rule = /^image\/(?:jpe?g|pjpeg|png)$/i;
  expect(rule.test('image/jpeg')).toBe(true); expect(rule.test('image/png')).toBe(true);
  expect(rule.test('image/gif')).toBe(false); expect(rule.test('image/heic')).toBe(false); expect(rule.test('image/webp')).toBe(false);
  expect(html).not.toContain('/^image\\//.test(');
});

test('a delayed document read cannot attach to another draft or unlock its controls', async () => {
  let finishOldRead;
  const oldInput = { files: [{ name: 'old.png', type: 'image/png', size: 30 }] };
  const newInput = { files: [{ name: 'new.png', type: 'image/png', size: 30 }] };
  const oldButton = {};
  const newButton = {};
  const oldForm = { docs: [] };
  const newForm = { docs: [] };
  let elements = { docFile: oldInput, addDoc: oldButton };
  const context = {
    S: { d: oldForm }, $: id => elements[id],
    note: jest.fn(), noteOff: jest.fn(), hideFail: jest.fn(), els: () => [], renderDocRows: jest.fn(), busy: jest.fn(),
    prepareDocFile: file => file.name === 'old.png'
      ? new Promise(resolve => { finishOldRead = resolve; })
      : Promise.resolve({ doc: { name: file.name, base64: 'test', docType: '' } }),
  };
  vm.createContext(context);
  vm.runInContext(fn('bindDocumentPicker'), context);
  context.bindDocumentPicker();
  const oldRead = oldInput.onchange();

  context.S.d = newForm;
  elements = { docFile: newInput, addDoc: newButton };
  context.bindDocumentPicker();
  await newInput.onchange();
  expect(newForm.docs).toEqual([{ name: 'new.png', base64: 'test', docType: '' }]);

  context.renderDocRows.mockClear();
  context.busy.mockClear();
  finishOldRead({ name: 'old.png', base64: 'test' });
  await oldRead;
  expect(oldForm.docs).toEqual([]);
  expect(newForm.docs).toHaveLength(1);
  expect(context.renderDocRows).not.toHaveBeenCalled();
  expect(context.busy).not.toHaveBeenCalled();
});
