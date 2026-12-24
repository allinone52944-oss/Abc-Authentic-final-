'use strict';
/* New everify.bdris.gov.bd design (verified live 2026-12-24):
   React SPA. Checkbox is ALTCHA (proof-of-work): the CUSTOMER ticks
   it in our UI, their browser solves the challenge fetched from
   everify (/altcha/v1/challenge, proxied untouched), and the payload
   they produced is what we submit. Nothing here solves or fakes it.
   Search: POST /birth-death-verification-service/api/verification
   {recordType:'BIRTH',accountType:'BANGLADESH',accountNo,date
   (YYYY-MM-DD),nameEn,mobileNo,altcha} -> PDF report on success,
   JSON {message,fieldErrors} on failure ("No record found"). */

function buildVerificationBody({ brn, dob, nameEn, mobileNo, altcha }) {
  let date = String(dob || '').trim().replace(/\//g, '-');
  const dm = date.match(/^(\d{1,4})-(\d{1,2})-(\d{1,4})$/);
  if (dm) {
    if (dm[1].length === 4) date = `${dm[1]}-${dm[2].padStart(2, '0')}-${dm[3].padStart(2, '0')}`;
    else if (dm[3].length === 4) date = `${dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
  }
  return {
    recordType: 'BIRTH',
    accountType: 'BANGLADESH',
    accountNo: String(brn || '').trim(),
    date,
    nameEn: String(nameEn || '').trim(),
    mobileNo: String(mobileNo || '').trim(),
    altcha: String(altcha || ''),
  };
}

function isPdfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 4 && buf.slice(0, 4).toString('ascii') === '%PDF';
}

/* One premium line only: the real reason, in Bengali, no wrappers. */
function cleanVerifyError(status, json) {
  const msg = String((json && (json.message || json.error)) || '').trim();
  if (/no record found/i.test(msg)) {
    return { code: 'BDRIS_NO_RECORD', error: 'এই তথ্যে রেকর্ড পাওয়া যায়নি — নম্বর, তারিখ ও নাম মিলিয়ে দেখুন।' };
  }
  if (/altcha|captcha|robot/i.test(msg)) {
    return { code: 'ALTCHA_INVALID', error: '“আমি রোবট নই” ঘরে আবার টিক দিয়ে যাচাই করুন।' };
  }
  const fieldErrors = json && json.fieldErrors;
  if (fieldErrors && typeof fieldErrors === 'object') {
    const first = Object.values(fieldErrors).find(v => String(v || '').trim());
    if (first) return { code: 'BDRIS_FIELD_ERROR', error: String(first).trim() };
  }
  if (msg) return { code: 'BDRIS_REJECTED', error: msg };
  return { code: 'BDRIS_UPSTREAM_ERROR', error: 'BDRIS সার্ভার এই মুহূর্তে ফলাফল দিতে পারেনি — কিছুক্ষণ পর আবার চেষ্টা করুন।' };
}

const REPORT_LABELS = [
  ['name', /^name$/i, /^নাম$/],
  ['sex', /^sex$/i, /^লিঙ্গ$/],
  ['fatherName', /^father'?s name$/i, /^পিতার নাম$/],
  ['motherName', /^mother'?s name$/i, /^মাতার নাম$/],
  ['placeOfBirth', /^place of birth$/i, /^জন্মস্থান$/],
  ['permanentAddress', /^permanent address$/i, /^স্থায়ী ঠিকানা$/],
  ['dateOfRegistration', /^date of registration$/i, /^নিবন্ধনের তারিখ$/],
  ['registrationPlace', /^registration place$/i, /^নিবন্ধনের স্থান$/],
];
const BN_RE = /[ঀ-৿]/;

/* Map extracted report text (bilingual table) onto record fields.
   Tolerant: label line, then English/Bangla value lines in either
   column order. Entry values are the floor — a parse miss never
   loses BRN/DOB/name, and filled form values restore on top. */
function mapReportText(text, entry) {
  const data = {
    brn: entry.brn || '',
    dob: entry.dob || '',
    nameEn: entry.nameEn || '',
    recordType: 'birth',
  };
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const labelAt = lines.map(line => {
    for (const [key, en, bn] of REPORT_LABELS) {
      if (en.test(line) || bn.test(line)) return key;
    }
    return null;
  });
  for (let i = 0; i < lines.length; i++) {
    const key = labelAt[i];
    if (!key) continue;
    const values = [];
    for (let j = i + 1; j < lines.length && !labelAt[j] && values.length < 4; j++) {
      if (/^information \(/i.test(lines[j]) || /^nb:/i.test(lines[j])) continue;
      values.push(lines[j]);
    }
    const en = values.find(v => !BN_RE.test(v));
    const bn = values.find(v => BN_RE.test(v));
    if (key === 'name') { if (en) data.nameEn = en; if (bn) data.nameBn = bn; }
    else if (key === 'sex') { if (en || bn) data.sex = en || bn; }
    else if (key === 'fatherName') { if (en) data.fatherNameEn = en; if (bn) data.fatherNameBn = bn; }
    else if (key === 'motherName') { if (en) data.motherNameEn = en; if (bn) data.motherNameBn = bn; }
    else if (key === 'placeOfBirth') { if (en) data.placeOfBirthEn = en; if (bn) data.placeOfBirthBn = bn; }
    else if (key === 'permanentAddress') { if (en) data.permanentAddressEn = en; if (bn) data.permanentAddressBn = bn; }
    else if (key === 'dateOfRegistration') { if (en || bn) data.registrationDate = en || bn; }
    else if (key === 'registrationPlace') { if (en) data.office2 = en; if (bn && !data.office1) data.office1 = bn; }
  }
  return data;
}

module.exports = { buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText };
