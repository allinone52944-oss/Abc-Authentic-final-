'use strict';
// Birth-final form value wiring: fill up -> Create payload.
// Every form field (incl. nationality + vcode) must carry its DOM
// value, with all aliases synced, so no verify-time value resurrects.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const page = fs.readFileSync(path.join(__dirname, '../../../frontend/birth-final.html'), 'utf8').replace(/\r\n/g, '\n');

function loadForm(record) {
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', dataset: {}, textContent: '', disabled: true });
    return nodes.get(id);
  };
  const context = { S: { record }, document: { getElementById } };
  vm.runInNewContext(
    page.slice(page.indexOf('const recordFields=['), page.indexOf('function showWalletBalance(')) +
    page.slice(page.indexOf('function applyVerifiedRecord('),page.indexOf('async function step2(')),
    context
  );
  return { ...context, getElementById };
}

test('filled form values all reach the create payload, aliases synced', () => {
  const record = {
    office1: 'Old Office', office2: 'Old Town', brn: '20000000000000001',
    nameBn: 'পুরনো', nameEn: 'Old Name', dob: '01/01/2000', sex: 'Male',
    registrationDate: '02/01/2000', issuanceDate: '03/01/2000',
    fatherNameBn: 'পুরনো পিতা', fatherNameEn: 'Old Father',
    fatherNationalityBn: 'পুরনো', fatherNationalityEn: 'Old',
    motherNameBn: 'পুরনো মাতা', motherNameEn: 'Old Mother',
    motherNationalityBn: 'পুরনো', motherNationalityEn: 'Old',
    placeOfBirthBn: 'পুরনো স্থান', placeOfBirthEn: 'Old Place',
    verificationCode: 'OLD1',
    permanentAddressBn: 'পুরনো ঠিকানা', permanentAddressEn: 'Old Address',
    dobWords: 'First of January  Two Thousand',
  };
  const form = loadForm(record);
  form.fillRecordFields(record);
  // User fills/edits every field in the DOM (no oninput fired).
  const filled = {
    office1: 'New Office', office2: 'New Town', brn: '20000000000000002',
    nameBn: 'নতুন নাম', nameEn: 'New Name', dob: '5-6-2001', sex: 'Female',
    regDate: '7-6-2001', issueDate: '8-6-2001',
    fatherNameBn: 'নতুন পিতা', fatherNameEn: 'New Father',
    fatherNatBn: 'বাংলাদেশী', fatherNatEn: 'Bangladeshi',
    motherNameBn: 'নতুন মাতা', motherNameEn: 'New Mother',
    motherNatBn: 'বাংলাদেশী', motherNatEn: 'Bangladeshi',
    pobBn: 'নতুন স্থান', pobEn: 'New Place', vcode: 'NEW9',
    permBn: 'লাইন এক\nলাইন দুই', permEn: 'Line One\nLine Two',
  };
  for (const [key, value] of Object.entries(filled)) form.getElementById('rec_' + key).value = value;
  const payload = form.collectRecordFromForm();
  for (const [key, value] of Object.entries(filled)) {
    const expected = ['dob', 'regDate', 'issueDate'].includes(key)
      ? value.split('-').map((p, i) => (i < 2 ? p.padStart(2, '0') : p)).join('/') : value;
    expect(payload[key]).toBe(expected);
  }
  // Aliases carry the same filled value, never the verify-time one.
  expect(payload.registrationDate).toBe('07/06/2001');
  expect(payload.issuanceDate).toBe('08/06/2001');
  expect(payload.fatherBn).toBe('নতুন পিতা');
  expect(payload.motherEn).toBe('New Mother');
  expect(payload.fatherNationalityEn).toBe('Bangladeshi');
  expect(payload.motherNationalityBn).toBe('বাংলাদেশী');
  expect(payload.placeOfBirthEn).toBe('New Place');
  expect(payload.verificationCode).toBe('NEW9');
  expect(payload.permanentAddressBn).toBe('লাইন এক\nলাইন দুই');
  expect(payload.dobWords).toBeUndefined();
});

test('a cleared field stays cleared in every alias', () => {
  const record = { fatherNameEn: 'Old Father', verificationCode: 'OLD1', placeOfBirthBn: 'পুরনো' };
  const form = loadForm(record);
  form.fillRecordFields(record);
  form.getElementById('rec_fatherNameEn').value = '';
  form.getElementById('rec_vcode').value = '';
  form.getElementById('rec_pobBn').value = '';
  const payload = form.collectRecordFromForm();
  expect(payload.fatherNameEn).toBe('');
  expect(payload.fatherEn).toBe('');
  expect(payload.verificationCode).toBe('');
  expect(payload.placeOfBirthBn).toBe('');
});

test('sex is a Male/Female dropdown carrying the payload value', () => {
  expect(page).toContain("key==='sex'?'select'");
  expect(page).toContain("['Male','Male (পুরুষ)']");
  expect(page).toContain("['Female','Female (মহিলা)']");
  expect(page).toContain("['Other','Other (অন্যান্য)']");
  const form = loadForm({});
  // Verify-time spellings seat on the matching option value.
  expect(form.normalizeSexValue('MALE')).toBe('Male');
  expect(form.normalizeSexValue('female')).toBe('Female');
  expect(form.normalizeSexValue('পুরুষ')).toBe('Male');
  expect(form.normalizeSexValue('নারী')).toBe('Female');
  expect(form.normalizeSexValue('Others')).toBe('Other');
  expect(form.normalizeSexValue('')).toBe('');
  // An existing non-standard value is preserved, not dropped.
  expect(form.normalizeSexValue('Hijra')).toBe('Hijra');
  const record = { sex: 'FEMALE' };
  const filled = loadForm(record);
  filled.fillRecordFields(record);
  expect(filled.getElementById('rec_sex').value).toBe('Female');
  filled.getElementById('rec_sex').value = 'Male';
  expect(filled.collectRecordFromForm().sex).toBe('Male');
});

test('create and pdf collect from the form before sending', () => {
  expect(page).toContain('const record=manual?collectManualFromForm():collectRecordFromForm();');
  expect(page).toContain("key==='permBn'||key==='permEn'?'textarea':'input'");
});

test('entry form values normalize and carry into the record form', () => {
  const form = loadForm(null);
  // Bengali digits + grouped paste in BRN, slash date in DOB.
  form.getElementById('brn').value = '২০০০ ১২৩৪-৫৬৭৮ ৯০১২৩';
  form.getElementById('dob').value = '৫/৬/২০০১';
  form.getElementById('nameEn').value = 'Example Person';
  form.getElementById('mobile').value = '01900000000';
  const identity = form.readEntryIdentity();
  expect(identity.error).toBe('');
  expect(identity.brn).toBe('20001234567890123');
  expect(identity.dob).toBe('05-06-2001');
  // Written back normalized, and seated in the record form below.
  expect(form.getElementById('brn').value).toBe('20001234567890123');
  expect(form.getElementById('dob').value).toBe('05-06-2001');
  expect(form.getElementById('rec_brn').value).toBe('20001234567890123');
  expect(form.getElementById('rec_dob').value).toBe('05/06/2001');
});

test('entry date accepts ddmmyyyy and yyyymmdd, rejects impossible dates', () => {
  const form = loadForm(null);
  expect(form.normalizeEntryDob('05062001')).toBe('05-06-2001');
  expect(form.normalizeEntryDob('20010605')).toBe('05-06-2001');
  expect(form.normalizeEntryDob('5.6.2001')).toBe('05-06-2001');
  expect(form.normalizeEntryDob('32-13-2001')).toBe('');
  expect(form.normalizeEntryDob('31-02-2001')).toBe('');
  form.getElementById('brn').value = '20001234567890123';
  form.getElementById('dob').value = '31-02-2001';
  expect(form.readEntryIdentity().error).toContain('জন্ম তারিখ');
});

test('entry press re-reads fields and Enter submits the entry form', () => {
  expect(page).toContain('const identity=readEntryIdentity();\n  if(identity.error){S.createAfterVerify=false;showErr(identity.error);return;}');
  expect(page).toContain('identity.nameEn!==S.nameEn||identity.mobile!==S.mobile)resetRobot();');
  expect(page).toContain("if(event.key==='Enter'){event.preventDefault();openCaptcha();}");
  expect(page).toContain('bindEntryForm();');
  // No maxlength truncating a grouped/pasted BRN before normalization.
  expect(page).not.toContain('id="brn" inputmode="numeric" maxlength="17"');
});

test('record form is open before verify, create stays verify-gated', () => {
  // Fieldset and Create button ship enabled: every field (incl. the
  // Male/Female dropdown) is manually fillable before verify.
  expect(page).toContain('<fieldset id="recordFields" class="birth-record-fields" aria-label="সনদের তথ্য">');
  expect(page).not.toContain('id="recordFields" class="birth-record-fields" aria-label="সনদের তথ্য" disabled');
  expect(page).toContain('id="b3" onclick="step3()">সনদ তৈরি করুন');
  expect(page).toContain("document.getElementById('b3').disabled=pending||S.creating;");
  // Manual pre-verify values sit in the DOM; collect yields no payload
  // until a verified record exists. Verify seats the record, then the
  // filled values are restored so output carries what was filled.
  const form = loadForm(null);
  form.getElementById('rec_nameEn').value = 'Manual Name';
  form.getElementById('rec_sex').value = 'Female';
  expect(form.collectRecordFromForm()).toBeNull();
  const manual = form.snapshotManualRecordValues();
  const record = { nameEn: 'Verified Name', sex: 'MALE' };
  form.S.record = record;
  form.fillRecordFields(record);
  form.restoreManualRecordValues(manual);
  expect(form.getElementById('rec_nameEn').value).toBe('Manual Name');
  expect(form.getElementById('rec_sex').value).toBe('Female');
  expect(form.collectRecordFromForm().nameEn).toBe('Manual Name');
  expect(form.getElementById('recordFields').disabled).toBe(false);
});


test('Create before verification starts verify in the same press, no preview request', async () => {
  const openCaptcha = jest.fn();
  const api = jest.fn();
  const nodes = { b3: { disabled: false } };
  const context = { S: { record: null, creating: false, createAfterVerify: false },
    document: { getElementById: id => nodes[id] }, openCaptcha, ABC: { api } };
  vm.runInNewContext(page.slice(page.indexOf('async function step3(){'), page.indexOf('function reportEngineFailure(')), context);
  await context.step3();
  expect(context.S.createAfterVerify).toBe(true);
  expect(openCaptcha).toHaveBeenCalledTimes(1);
  expect(api).not.toHaveBeenCalled();
  // Verify success continues straight to Create; closing the dialog
  // or editing identity cancels the pending create.
  expect(page).toContain('createNow=S.createAfterVerify;');
  expect(page).toContain("}finally{captchaBusy('b2',false);syncVerificationControls();}\n  if(createNow)await step3();");
  expect(page).toContain('if(!keepPendingCreate)S.createAfterVerify=false;');
});

test('direct PDF gets a render timeout and guarded Create', () => {
  expect(page).toContain("timeout:75000,retryNetwork:false");
  expect(page).not.toContain('id="certFrame"');
  // Auto-create after verify cannot double-fire with a manual press.
  expect(page).toContain('if(create.disabled||S.creating)return;');
  expect(page).toContain('S.creating=true;');
  expect(page).toContain('S.creating=false;');
  // A PDF failure after a paid verify is not an engine failure report.
  expect(page).not.toContain("reportEngineFailure('birth-final',S.brn,'সনদ তৈরি ব্যর্থ')");
});

function loadDownload(api) {
  const busy = jest.fn();
  const showErr = jest.fn();
  const show = jest.fn();
  const link = { click: jest.fn(), remove: jest.fn() };
  const nodes = { b3: { disabled: false }, bManualCreate: { disabled: false }, err: { scrollIntoView: jest.fn() } };
  const record = { brn: '12345678901234567', nameEn: 'Example Person' };
  const context = {
    S: { record, attemptKey: 'same-attempt', manualAttempts: new Map(), creating: false }, API: '/engine',
    document: { getElementById: id => nodes[id], createElement: () => link, body: { appendChild: jest.fn() } },
    showErr, showOk: jest.fn(), ServiceSuccess: { show }, ABC: { api }, busy, collectRecordFromForm: () => record,
    collectManualFromForm: () => record, normalizeEntryBrn: value => String(value).replace(/\D/g, ''),
    window: { crypto: true }, crypto: { randomUUID: jest.fn().mockReturnValueOnce('first-key').mockReturnValueOnce('second-key') },
    showWalletBalance: jest.fn(), syncVerificationControls: () => {}, setTimeout: jest.fn(),
    URL: { createObjectURL: () => 'blob:example' }, reportEngineJob: jest.fn().mockResolvedValue(true),
  };
  vm.runInNewContext(page.slice(page.indexOf('async function dlPdf(manual){'), page.lastIndexOf('renderRecordFields();')), context);
  vm.runInNewContext(page.slice(page.indexOf('function manualCreate(){'), page.indexOf('function reportEngineFailure(')), context);
  return { context, link, show, showErr, busy };
}

test('verified Create downloads directly once and shows success only after the PDF arrives', async () => {
  const api = jest.fn().mockResolvedValue({ ok: true, headers: { get: () => 'application/pdf' }, blob: async () => 'fake PDF' });
  const { context, link, show } = loadDownload(api);
  await Promise.all([context.step3(), context.step3()]);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith('/engine/generate-pdf', expect.objectContaining({
    body: expect.objectContaining({ idempotency_key: 'same-attempt' }),
  }));
  expect(link.click).toHaveBeenCalledTimes(1);
  expect(show).toHaveBeenCalledTimes(1);
});

test('Create reports a failed PDF and restores the button without re-verifying', async () => {
  const api = jest.fn().mockResolvedValue({ ok: true, headers: { get: () => 'text/html' } });
  const { context, link, show, showErr, busy } = loadDownload(api);
  await context.step3();
  expect(api).toHaveBeenCalledTimes(1);
  expect(showErr.mock.calls[0][0]).toContain('PDF পাওয়া যায়নি');
  expect(link.click).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(busy).toHaveBeenLastCalledWith('b3', false);
});

test('Manual Create retries a paid BRN and assigns a fresh payment key to a different BRN', async () => {
  const approvals = [];
  const renders = [];
  const api = jest.fn(async (url, options) => {
    if (url.endsWith('/manual-preview')) {
      approvals.push(options.body.idempotency_key);
      return { ok: true, json: async () => ({ success: true, html: '<main />' }) };
    }
    if (url.endsWith('/manual-pdf')) {
      renders.push(options.body.idempotency_key);
      if (renders.length === 1) return { ok: false, json: async () => ({ message: 'fixture failure' }) };
      return { ok: true, headers: { get: () => 'application/pdf' }, blob: async () => 'fixture PDF' };
    }
    return { ok: true, json: async () => ({ user: {} }) };
  });
  const { context } = loadDownload(api);
  await context.dlPdf(true);
  context.S.record.nameEn = 'Corrected Name';
  context.S.record.dob = '10/04/1996';
  context.S.record.permEn = 'Corrected Address';
  await context.dlPdf(true);
  context.S.record.brn = '22222222222222222';
  await context.dlPdf(true);
  context.S.record.brn = '12345678901234567';
  await context.dlPdf(true);
  expect(approvals).toEqual(['first-key', 'first-key', 'second-key', 'first-key']);
  expect(renders).toEqual(approvals);
});

test('Manual Create rejects a missing or incomplete BRN before requesting payment', async () => {
  const api = jest.fn();
  const { context, showErr } = loadDownload(api);
  context.S.record.brn = '';
  await context.dlPdf(true);
  context.S.record.brn = '1234';
  await context.dlPdf(true);
  expect(api).not.toHaveBeenCalled();
  expect(showErr).toHaveBeenCalledTimes(2);
  expect(showErr).toHaveBeenLastCalledWith(expect.stringContaining('১৭ সংখ্যার'));
});

test('Sanad API defaults missing parent pairs only and allows later edits', () => {
  const form=loadForm(null);
  form.S.server=2;
  form.applyVerifiedRecord({});
  const record=form.collectRecordFromForm();
  for(const parent of ['father','mother']){
    expect(record[parent+'NationalityBn']).toBe('বাংলাদেশি');
    expect(record[parent+'NationalityEn']).toBe('Bangladeshi');
  }
  form.getElementById('rec_motherNatEn').value='';
  expect(form.collectRecordFromForm().motherNationalityEn).toBe('');
  const other=loadForm(null);
  other.S.server=2;
  other.getElementById('rec_fatherNatEn').value='Canadian';
  other.applyVerifiedRecord({motherNationalityEn:'British'});
  expect(other.collectRecordFromForm()).toMatchObject({fatherNationalityEn:'Canadian',motherNationalityEn:'British',fatherNatBn:'',motherNatBn:''});
});
