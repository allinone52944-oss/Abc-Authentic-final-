'use strict';
/* New everify design: body shape, premium errors, report mapping.
   Run: node --test engines/birth-final/tests/new-verify.test.js */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText, extractPdfTextJs } = require('../new-verify');

describe('buildVerificationBody', () => {
  it('new-design fields, date normalized', () => {
    assert.deepStrictEqual(
      buildVerificationBody({ brn: '20001112223334445', dob: '02-10-2022', nameEn: 'Test Child', mobileNo: '01000000000', altcha: 'PAYLOAD' }),
      { recordType: 'BIRTH', accountType: 'BANGLADESH', accountNo: '20001112223334445', date: '2022-10-02', nameEn: 'Test Child', mobileNo: '01000000000', altcha: 'PAYLOAD' });
  });
  it('slash date', () => {
    assert.strictEqual(buildVerificationBody({ dob: '02/10/2022' }).date, '2022-10-02');
  });
});

describe('cleanVerifyError', () => {
  it('no record -> one Bengali line', () => {
    const r = cleanVerifyError(400, { message: 'No record found' });
    assert.strictEqual(r.code, 'BDRIS_NO_RECORD');
    assert.ok(!/No record/.test(r.error));
  });
  it('altcha rejection -> retick line', () => {
    assert.strictEqual(cleanVerifyError(400, { message: 'Invalid altcha' }).code, 'ALTCHA_INVALID');
  });
  it('field error surfaces verbatim', () => {
    assert.strictEqual(cleanVerifyError(400, { fieldErrors: { mobileNo: 'Mobile Number is required.' } }).error,
      'Mobile Number is required.');
  });
});

describe('isPdfBuffer', () => {
  it('pdf magic only', () => {
    assert.ok(isPdfBuffer(Buffer.from('%PDF-1.7 x')));
    assert.ok(!isPdfBuffer(Buffer.from('{"message":"No record found"}')));
  });
});

describe('mapReportText', () => {
  it('bilingual table maps, entry floor kept', () => {
    const text = [
      'Birth Verification Report', 'Information (English)', 'Information (Bangla)',
      'Name', 'Test Child', 'টেস্ট শিশু',
      'Sex', 'Male', 'পুরুষ',
      "Father's Name", 'Father En', 'পিতা বাংলা',
      "Mother's Name", 'Mother En', 'মাতা বাংলা',
      'Place of Birth', 'Dhaka', 'ঢাকা',
      'Permanent Address', 'Address En', 'ঠিকানা বাংলা',
      'Date of Registration', '05-10-2022',
      'Registration Place', 'Office En', 'অফিস বাংলা',
    ].join('\n');
    const d = mapReportText(text, { brn: '20001112223334445', dob: '02-10-2022', nameEn: 'Test Child' });
    assert.strictEqual(d.brn, '20001112223334445');
    assert.strictEqual(d.nameBn, 'টেস্ট শিশু');
    assert.strictEqual(d.sex, 'Male');
    assert.strictEqual(d.fatherNameEn, 'Father En');
    assert.strictEqual(d.motherNameBn, 'মাতা বাংলা');
    assert.strictEqual(d.placeOfBirthEn, 'Dhaka');
    assert.strictEqual(d.permanentAddressBn, 'ঠিকানা বাংলা');
    assert.strictEqual(d.registrationDate, '05-10-2022');
    assert.strictEqual(d.office2, 'Office En');
  });
  it('empty text keeps entry values', () => {
    const d = mapReportText('', { brn: '1'.repeat(17), dob: '01-01-2000', nameEn: 'A B' });
    assert.strictEqual(d.nameEn, 'A B');
    assert.strictEqual(d.brn.length, 17);
  });

  it('inline label: value layout maps', () => {
    const text = ['Name: Test Child', 'Sex: Female', "Father's Name: Father En", 'Registration Place: Office En'].join('\n');
    const d = mapReportText(text, { brn: '2'.repeat(17), dob: '01-01-2020', nameEn: '' });
    assert.strictEqual(d.nameEn, 'Test Child');
    assert.strictEqual(d.sex, 'Female');
    assert.strictEqual(d.fatherNameEn, 'Father En');
    assert.strictEqual(d.office2, 'Office En');
  });
  it('pure-JS PDF fallback extracts Tj text', () => {
    const zlib = require('zlib');
    const content = 'BT (Name) Tj (Test Child) Tj (Sex) Tj (Male) Tj ET';
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj<</Length ' + content.length + '>>stream\n'),
      zlib.deflateSync(Buffer.from(content)), Buffer.from('\nendstream endobj %%EOF')]);
    const text = extractPdfTextJs(pdf);
    assert.ok(text.includes('Test Child'));
    const d = mapReportText(text, { brn: '2'.repeat(17), dob: '01-01-2020', nameEn: '' });
    assert.strictEqual(d.sex, 'Male');
  });
});

describe('engine child lifecycle (orphan/diag fix)', () => {
  const fs = require('fs'); const path = require('path');
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const srv = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'backend', 'server.js'), 'utf8');
  it('adapter exports stop and forwards verify diag to journal', () => {
    assert.ok(/async function stop\(\)/.test(idx));
    assert.ok(idx.includes('birth-verify-(map|diag)'));
    assert.ok(/module\.exports = \{[^}]*stop/.test(idx));
  });
  it('backend shutdown stops birth engine child', () => {
    assert.ok(srv.includes('let bdrisEngine = null;'));
    assert.ok(srv.includes('bdrisEngine.stop()'));
  });
});
