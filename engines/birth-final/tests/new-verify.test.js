'use strict';
/* New everify design: body shape, premium errors, report mapping.
   Run: node --test engines/birth-final/tests/new-verify.test.js */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText } = require('../new-verify');

describe('buildVerificationBody', () => {
  it('new-design fields, date normalized', () => {
    assert.deepStrictEqual(
      buildVerificationBody({ brn: '20221517411127629', dob: '02-10-2022', nameEn: 'Mohammad Ayan', mobileNo: '01829456033', altcha: 'PAYLOAD' }),
      { recordType: 'BIRTH', accountType: 'BANGLADESH', accountNo: '20221517411127629', date: '2022-10-02', nameEn: 'Mohammad Ayan', mobileNo: '01829456033', altcha: 'PAYLOAD' });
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
      'Name', 'Mohammad Ayan', 'মোহাম্মদ আয়ান',
      'Sex', 'Male', 'পুরুষ',
      "Father's Name", 'Father En', 'পিতা বাংলা',
      "Mother's Name", 'Mother En', 'মাতা বাংলা',
      'Place of Birth', 'Dhaka', 'ঢাকা',
      'Permanent Address', 'Address En', 'ঠিকানা বাংলা',
      'Date of Registration', '05-10-2022',
      'Registration Place', 'Office En', 'অফিস বাংলা',
    ].join('\n');
    const d = mapReportText(text, { brn: '20221517411127629', dob: '02-10-2022', nameEn: 'Mohammad Ayan' });
    assert.strictEqual(d.brn, '20221517411127629');
    assert.strictEqual(d.nameBn, 'মোহাম্মদ আয়ান');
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
});
