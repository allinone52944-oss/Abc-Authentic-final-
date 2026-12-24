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
  const inline = lines.map(line => {
    for (const [key, en, bn] of REPORT_LABELS) {
      const m = line.match(new RegExp('^(?:' + en.source.slice(1, -1) + '|' + bn.source.slice(1, -1) + ')\\s*[:：-]?\\s+(.+)$', 'i'));
      if (m) return { key, value: m[1].trim() };
    }
    return null;
  });
  const labelAt = lines.map((line, idx) => {
    if (inline[idx]) return inline[idx].key;
    const bare = line.replace(/[:：]\s*$/, '');
    for (const [key, en, bn] of REPORT_LABELS) {
      if (en.test(bare) || bn.test(bare)) return key;
    }
    return null;
  });
  for (let i = 0; i < lines.length; i++) {
    const key = labelAt[i];
    if (!key) continue;
    const values = inline[i] ? [inline[i].value] : [];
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

/* Pure-JS PDF text fallback (no PyMuPDF dependency): inflate
   streams, read Tj/TJ strings, decode hex via ToUnicode bfchar. */
function extractPdfTextJs(buf) {
  const zlib = require('zlib');
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const streams = [];
  let idx = 0;
  while (true) {
    const a = raw.indexOf('stream', idx); if (a < 0) break;
    let start = a + 6;
    if (raw[start] === 13) start++;
    if (raw[start] === 10) start++;
    const b = raw.indexOf('endstream', start); if (b < 0) break;
    const chunk = raw.slice(start, b);
    try { streams.push(zlib.inflateSync(chunk).toString('latin1')); }
    catch (_) { streams.push(chunk.toString('latin1')); }
    idx = b + 9;
  }
  const cmap = {};
  for (const st of streams) {
    for (const m of st.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      if (m[1].length <= 4 && m[2].length >= 4) {
        try { cmap[m[1].toUpperCase().padStart(4, '0')] = Buffer.from(m[2], 'hex').toString('utf16le').split('').map((c, i, arr) => i % 2 ? '' : String.fromCharCode((arr[i].charCodeAt(0) << 8) | (arr[i + 1] ? arr[i + 1].charCodeAt(0) : 0))).join(''); } catch (_) {}
      }
    }
  }
  const decodeHex = (hex) => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      const code = hex.slice(i, i + 4).toUpperCase();
      out += cmap[code] || String.fromCharCode(parseInt(code, 16));
    }
    if (hex.length % 4 === 2) out += String.fromCharCode(parseInt(hex.slice(-2), 16));
    return out;
  };
  const unesc = (t) => t.replace(/\\([nrtbf()\\])/g, (m, c) => ({ n: '\n', r: '', t: ' ', b: '', f: '', '(': '(', ')': ')', '\\': '\\' }[c]));
  const lines = [];
  for (const st of streams) {
    if (!/(Tj|TJ|BT)/.test(st)) continue;
    for (const m of st.matchAll(/\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]+)>\s*(?:Tj|'|")|\[((?:[^\]]|\](?!\s*TJ))*)\]\s*TJ/g)) {
      let text = '';
      if (m[1]) text = decodeHex(m[1].replace(/\s/g, ''));
      else if (m[2] !== undefined) {
        for (const part of m[2].matchAll(/\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>/g)) {
          text += part[1] ? decodeHex(part[1].replace(/\s/g, '')) : unesc(part[0].slice(1, -1));
        }
      } else text = unesc(m[0].slice(1, m[0].lastIndexOf(')')));
      text = text.trim();
      if (text) lines.push(text);
    }
  }
  return lines.join('\n');
}

module.exports = { buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText, extractPdfTextJs };
