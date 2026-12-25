'use strict';
// Form-filled values must win over verify-time aliases in
// toTemplateFields, including cleared fields and edited vcode/dob.
process.env.ABC_JWT_SECRET = process.env.ABC_JWT_SECRET || 'test-secret';
process.env.ENGINE_SECRET = process.env.ENGINE_SECRET || 'test-engine-secret';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { toTemplateFields } = require('../server');

describe('birth form value wiring (server mapping)', () => {
  it('edited form fields override stale aliases', () => {
    const t = toTemplateFields({
      fatherNameEn: 'New Father', fatherEn: 'Old Father',
      motherNameBn: 'নতুন মাতা', motherBn: 'পুরনো মাতা',
      fatherNatEn: 'Bangladeshi', fatherNationalityEn: 'Old',
      motherNatBn: 'বাংলাদেশী', motherNationalityBn: 'পুরনো',
      vcode: 'NEW9', verificationCode: 'OLD1',
      pobEn: 'New Place', placeOfBirthEn: 'Old Place, Bangladesh',
      permBn: 'নতুন ঠিকানা', permanentAddressBn: 'পুরনো ঠিকানা',
      regDate: '07/06/2001', registrationDate: '02/01/2000',
    });
    assert.equal(t.fatherEn, 'New Father');
    assert.equal(t.motherBn, 'নতুন মাতা');
    assert.equal(t.fatherNatEn, 'Bangladeshi');
    assert.equal(t.motherNatBn, 'বাংলাদেশী');
    assert.equal(t.verificationCode, 'NEW9');
    assert.equal(t.pobEn, 'New Place, Bangladesh');
    assert.equal(t.permBn, 'নতুন ঠিকানা');
    assert.equal(t.regDate, '07/06/2001');
  });

  it('cleared form field does not resurrect its alias', () => {
    const t = toTemplateFields({ fatherNameEn: '', fatherEn: 'Old Father', vcode: '', verificationCode: 'OLD1' });
    assert.equal(t.fatherEn, '');
    assert.equal(t.verificationCode, '');
  });

  it('dashed form dob normalizes and dobWords recomputes', () => {
    const t = toTemplateFields({ dob: '5-6-2001', dobWords: 'First of January  Two Thousand' });
    assert.equal(t.dob, '05/06/2001');
    assert.match(t.dobWords, /^Fifth of June/);
  });
  it('dobWords year style: Nineteen Ninety Six, no Hundred', () => {
    assert.equal(toTemplateFields({ dob: '18/06/1996' }).dobWords, 'Eighteenth of June  Nineteen Ninety Six');
    assert.equal(toTemplateFields({ dob: '03/01/2000' }).dobWords, 'Third of January  Two Thousand');
    assert.equal(toTemplateFields({ dob: '02/10/2022' }).dobWords, 'Second of October  Two Thousand Twenty Two');
    assert.equal(toTemplateFields({ dob: '01/01/1968' }).dobWords, 'First of January  Nineteen Sixty Eight');
  });
});
