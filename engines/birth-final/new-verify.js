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
  ['fatherName', /^father'?s? name$/i, /^পিতার নাম$/],
  ['motherName', /^mother'?s? name$/i, /^মাতার নাম$/],
  ['placeOfBirth', /^place of birth$/i, /^জন্মস্থান$/],
  ['permanentAddress', /^permanent address$/i, /^স্থায়ী ঠিকানা$/],
  ['dateOfRegistration', /^date of registration$/i, /^নিবন্ধনের তারিখ$/],
  ['registrationPlace', /^registration place$/i, /^নিবন্ধনের স্থান$/],
];
const BN_RE = /[ঀ-৿]/;
/* OCR of the image-only report (live 2026-12-26) returns each row as
   ONE mixed line, Bangla column first: "Father's Name <বাংলা> <EN> |",
   and the NB footer landed in fatherNameEn because script was never
   split and the footer was only skipped at line start. Split every
   value by script, drop header/footer lines anywhere, and accept
   OCR-bent labels (missing apostrophe, "Gender", label mid-line). */
const OCR_LABEL_PATTERNS = [
  ['fatherNationality', /father['’]?s?\s*nationality|(?:পিতার|বাবার)\s*জাতী(?:য়|য়)তা/i],
  ['motherNationality', /mother['’]?s?\s*nationality|(?:মাতার|মায়ের|মায়ের)\s*জাতী(?:য়|য়)তা/i],
  ['fatherName', /father'?s?\s*name|পিতার\s*নাম/i],
  ['motherName', /mother'?s?\s*name|মাতার\s*নাম/i],
  ['placeOfBirth', /place\s*(?:of\s*)?birth|birth\s*place|birthplace|জন্ম\s*স্থান|জন্মস্থান/i],
  ['permanentAddress', /permanent\s*addres+s?|permenent\s*addres+s?|স্থা(?:য়|য়)ী\s*ঠিকানা/i],
  ['dateOfRegistration', /date\s*of\s*registration|registration\s*date|নিবন্ধনের\s*তারিখ/i],
  ['dateOfIssue', /date\s*of\s*issu\w*|issuance\s*date|issue\s*date|ইস্যুর\s*তারিখ|প্রদানের\s*তারিখ/i],
  ['registrationPlace', /registration\s*(?:place|office)|register\s*office|নিবন্ধনের\s*স্থান|নিবন্ধন\s*কার্যালয়/i],
  ['nationality', /\bnationality\b|জাতীয়তা/i],
  ['sex', /\bsex\b|\bgender\b|লিঙ্গ/i],
  ['name', /registered\s+person(?:['’]s)?\s+name|নিবন্ধিত\s*ব্যক্তির\s*নাম|\bname\b|নাম/i],
];
const REGISTER_OFFICE_LOCATION_RE = /location\s+of\s+the\s+register\s+office\s*[:：]\s*([\s\S]*)/i;
const REPORT_FOOTER_RE = /[©@]?\s*\bN\.?\s*B\.?\s*:|this record is retriev(?:ed|d)|birth and death registration database/i;
/* Live OCR (2026-12-26) left next-row label fragments trailing the
   parent values: father Bn "... জাতীয়তা", father En "... From",
   mother Bn "... মাতার জাতীয়তা". Strip label fragments from value
   edges so they never seat in a name field. */
function stripLabelFragments(v) {
  let s = String(v || '');
  s = s.replace(/(?:পিতার|মাতার|বাবার|মায়ের)?\s*জাতীয়তা\s*$/u, '');
  s = s.replace(/^\s*(?:পিতার|মাতার|বাবার|মায়ের)?\s*জাতীয়তা\s*/u, '');
  s = s.replace(/\b(?:father'?s?|mother'?s?)?\s*nationality\s*$/i, '');
  s = s.replace(/\bfrom\s*$/i, '');
  return s.replace(/\s+/g, ' ').trim();
}
const BN_DIGITS = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
function extractDate(v) {
  const s = String(v || '').replace(/[০-৯]/g, d => BN_DIGITS[d]);
  const m = s.match(/\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}-\d{1,2}-\d{1,2}/);
  if (m) return m[0];
  const months = 'january|february|march|april|may|june|july|august|september|october|november|december';
  const m2 = s.match(new RegExp(`\\d{1,2}\\s+(?:${months})\\s+\\d{4}|(?:${months})\\s+\\d{1,2},?\\s+\\d{4}`, 'i'));
  return m2 ? m2[0] : '';
}
const REPORT_NOISE_RE = /information\s*\(|this record is retrieved|birth and death registration database|government of|office of the registrar|local government division|birth verification report|^\s*[©@]?\s*nb\b/i;
function splitScript(value) {
  const v = String(value || '').replace(/[|©*]/g, ' ').replace(/\s+/g, ' ').trim();
  const bn = (v.match(/[ঀ-৿][ঀ-৿\s.,-]*[ঀ-৿]|[ঀ-৿]/g) || []).join(' ').replace(/\s+/g, ' ').trim();
  const en = v.replace(/[ঀ-৿]+/g, ' ').replace(/\s+/g, ' ')
    .replace(/^[\s:：,-]+|[\s:：,-]+$/g, '').trim();
  return { en: /[A-Za-z0-9]/.test(en) ? en : '', bn };
}
// The report puts the registration and identity headings above their
// values. Consume these grouped rows before scanning the bilingual table.
function mapReportHeader(lines, data) {
  const date = String.raw`(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})`;
  const registrationValues = new RegExp(`^\\W*(${date})\\s*[| ]*([A-Za-zঀ-৿][A-Za-zঀ-৿0-9 .,'’()&-]*?)(?:[| ]+(${date}))?\\s*[| ]*$`);
  const identityValues = new RegExp(`^\\W*(${date})\\s*[| ]*(\\d{17})\\s*[| ]*(female|male|other)?\\s*[| ]*$`, 'i');
  return lines.filter((line, index) => {
    if (/registration\s+date.*reg(?:istration|sitration)\s+office/i.test(line)) {
      const found = lines[index + 1]?.match(registrationValues);
      if (found) {
        data.registrationDate = found[1];
        data.office1 = found[2].trim();
        if (found[3]) data.issuanceDate = found[3];
        lines[index + 1] = '';
      }
      return false;
    }
    if (/date\s+of\s+birth.*birth\s+reg(?:istration|sitration)\s+number/i.test(line)) {
      const found = lines[index + 1]?.match(identityValues);
      if (found) {
        if (found[3]) data.sex = found[3][0].toUpperCase() + found[3].slice(1).toLowerCase();
        lines[index + 1] = '';
      }
      return false;
    }
    return line && !/^শিরোনাম\s*[| ]*(?:নাম\s+)?বাংলা(?:য়|য়)?\s*[| ]*(?:name\s+in\s+)?english\s*[| ]*$/i.test(line);
  });
}

function mapReportText(text, entry) {
  const data = {
    brn: entry.brn || '',
    dob: entry.dob || '',
    nameEn: entry.nameEn || '',
    recordType: 'birth',
  };
  const report = String(text || '');
  const location = report.match(REGISTER_OFFICE_LOCATION_RE)?.[1].trim();
  if (location) data.officeLocationRaw = 'Location of the Register office: ' + location.replace(/\s+/g, ' ');
  const rawLines = report.split(REPORT_FOOTER_RE, 1)[0].split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .filter(l => !REPORT_NOISE_RE.test(l));
  /* Expand each line into {key,value} segments: a label may sit
     mid-line and several rows may share one OCR line. */
  const segments = [];
  for (const line of mapReportHeader(rawLines, data)) {
    let rest = line;
    let found = true;
    while (found && rest) {
      found = false;
      let best = null;
      for (const [key, re] of OCR_LABEL_PATTERNS) {
        const m = rest.match(re);
        if (m && (!best || m.index < best.m.index)) best = { key, m };
      }
      if (best) {
        const before = rest.slice(0, best.m.index).trim();
        if (before && segments.length) segments[segments.length - 1].value += ' ' + before;
        rest = rest.slice(best.m.index + best.m[0].length).replace(/^[\s:：-]+/, '');
        segments.push({ key: best.key, value: '' });
        found = true;
        /* value runs until the next label in the same line */
        let nextAt = -1;
        for (const [, re] of OCR_LABEL_PATTERNS) {
          const m = rest.match(re);
          if (m && (nextAt < 0 || m.index < nextAt)) nextAt = m.index;
        }
        if (nextAt >= 0) {
          segments[segments.length - 1].value = rest.slice(0, nextAt).trim();
          rest = rest.slice(nextAt);
        } else {
          segments[segments.length - 1].value = rest.trim();
          rest = '';
        }
      }
    }
    if (rest && segments.length && !segments[segments.length - 1].value) {
      segments[segments.length - 1].value = rest;
    } else if (rest && segments.length) {
      segments[segments.length - 1].value += ' ' + rest;
    }
  }
  let lastParent = '';
  for (const seg of segments) {
    if (!seg.value || REPORT_NOISE_RE.test(seg.value)) continue;
    if (seg.key === 'fatherName' || seg.key === 'fatherNationality') lastParent = 'father';
    if (seg.key === 'motherName' || seg.key === 'motherNationality') lastParent = 'mother';
    const { en: enRaw, bn: bnRaw } = splitScript(seg.value);
    const en = stripLabelFragments(enRaw);
    const bn = stripLabelFragments(bnRaw);
    const key = seg.key;
    if (key === 'name') { if (en && !data._nameSeen) data.nameEn = en; if (bn) data.nameBn = bn; data._nameSeen = true; }
    else if (key === 'sex') {
      const s = seg.value;
      if (/female|মহিলা|নারী/i.test(s)) data.sex = 'Female';
      else if (/male|পুরুষ/i.test(s)) data.sex = 'Male';
      else if (/other|অন্যান্য/i.test(s)) data.sex = 'Other';
    }
    else if (key === 'fatherName') { if (en) data.fatherNameEn = en; if (bn) data.fatherNameBn = bn; }
    else if (key === 'fatherNationality' || key === 'motherNationality') {
      if (en) data[key + 'En'] = en;
      if (bn) data[key + 'Bn'] = bn;
    }
    else if (key === 'motherName') { if (en) data.motherNameEn = en; if (bn) data.motherNameBn = bn; }
    else if (key === 'fatherNationality' || (key === 'nationality' && lastParent === 'father')) {
      if (en) data.fatherNationalityEn = en; if (bn) data.fatherNationalityBn = bn;
    }
    else if (key === 'motherNationality' || (key === 'nationality' && lastParent === 'mother')) {
      if (en) data.motherNationalityEn = en; if (bn) data.motherNationalityBn = bn;
    }
    else if (key === 'placeOfBirth') { if (en) data.placeOfBirthEn = en; if (bn) data.placeOfBirthBn = bn; }
    else if (key === 'permanentAddress') { if (en) data.permanentAddressEn = en; if (bn) data.permanentAddressBn = bn; }
    else if (key === 'dateOfRegistration') {
      const dm = extractDate(seg.value);
      if (dm) data.registrationDate = dm;
    }
    else if (key === 'dateOfIssue') {
      const dm = extractDate(seg.value);
      if (dm) data.issuanceDate = dm;
    }
    else if (key === 'registrationPlace') {
      if (en) { data.registrationOffice = en; data.office2 = en; }
      if (bn && !data.office1) data.office1 = bn;
    }
  }
  delete data._nameSeen;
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

/* Structure diag (counts only, never values): why extraction got
   zero text live (2026-12-24, pdfBytes=115178 textLen=0). Tells
   image-only vs CID-font vs object-stream apart in one journal line. */
function pdfStructureDiag(buf) {
  const zlib = require('zlib');
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const latin = raw.toString('latin1');
  let streams = 0, inflated = 0, tj = 0, images = 0;
  const filters = {};
  let idx = 0;
  while (true) {
    const a = latin.indexOf('stream', idx); if (a < 0) break;
    if (latin.slice(a - 3, a) === 'end') { idx = a + 6; continue; }
    let start = a + 6;
    if (raw[start] === 13) start++;
    if (raw[start] === 10) start++;
    const b = latin.indexOf('endstream', start); if (b < 0) break;
    streams++;
    const dict = latin.slice(Math.max(0, a - 600), a);
    const fm = dict.match(/\/Filter\s*(?:\[\s*)?\/([A-Za-z0-9]+)/);
    if (fm) filters[fm[1]] = (filters[fm[1]] || 0) + 1;
    if (/\/Subtype\s*\/Image/.test(dict)) images++;
    try {
      const out = zlib.inflateSync(raw.slice(start, b)).toString('latin1');
      inflated++;
      tj += (out.match(/\b(Tj|TJ)\b/g) || []).length;
    } catch (_) { /* image/font file streams do not inflate as text */ }
    idx = b + 9;
  }
  const count = (re) => (latin.match(re) || []).length;
  return {
    streams, inflated, tj, images,
    objStm: count(/\/ObjStm/g),
    type0: count(/\/Subtype\s*\/Type0/g),
    cidFont: count(/\/Subtype\s*\/CIDFontType[02]/g),
    trueType: count(/\/Subtype\s*\/TrueType/g),
    type1: count(/\/Subtype\s*\/Type1/g),
    type3: count(/\/Subtype\s*\/Type3/g),
    toUnicode: count(/\/ToUnicode/g),
    encrypted: /\/Encrypt\b/.test(latin) ? 1 : 0,
    filters: Object.entries(filters).map(([k, v]) => k + ':' + v).join(',') || '-',
  };
}

let _pdfjs;
async function loadPdfjs() {
  if (_pdfjs !== undefined) return _pdfjs;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    try {
      pdfjs.GlobalWorkerOptions.workerSrc =
        require('url').pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
    } catch (_) {}
    _pdfjs = pdfjs;
  } catch (_) { _pdfjs = null; }
  return _pdfjs;
}

/* Primary extraction: pdf.js handles object streams, CID fonts,
   ToUnicode maps and Form XObjects the hand-rolled JS path cannot.
   Items emitted row-wise (y desc, x asc), one per line, so the
   bilingual table reads label -> English -> Bangla for the mapper. */
async function extractPdfTextPdfjs(buf) {
  const pdfjs = await loadPdfjs();
  if (!pdfjs) return '';
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buf), disableFontFace: true, useSystemFonts: false,
      standardFontDataUrl: (() => { try { return require('path').dirname(require.resolve('pdfjs-dist/package.json')) + '/standard_fonts/'; } catch (_) { return undefined; } })(),
    }).promise;
    const lines = [];
    for (let p = 1; p <= Math.min(doc.numPages, 4); p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const items = tc.items
        .filter(i => i.str && i.str.trim())
        .map(i => ({ s: i.str.trim(), x: i.transform[4], y: i.transform[5] }))
        .sort((a, b) => (Math.abs(b.y - a.y) > 3 ? b.y - a.y : a.x - b.x));
      for (const i of items) lines.push(i.s);
    }
    return lines.join('\n');
  } catch (_) { return ''; }
  finally { try { if (doc) await doc.destroy(); } catch (_) {} }
}

/* Image-only report (live diag 2026-12-26: pdfBytes=117225
   streams=2 images=1 tj=1 filters=FlateDecode:2, via=ocr
   textLen=0): the report page is ONE FlateDecode image XObject.
   Chrome-render screenshot OCR returned zero (viewer/file/timing
   fragile on the small server), so extract that image directly:
   inflate raw pixels, undo PNG predictor, encode PNG in pure JS.
   DCTDecode passes through as JPEG. No canvas, no native deps. */
const _crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function _crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = _crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function encodePng(width, height, rgba) {
  const zlib = require('zlib');
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(_crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
function undoPredictor(data, width, height, comps, predictor, columns) {
  if (!predictor || predictor === 1) return data;
  const rowBytes = columns || width * comps;
  if (predictor === 2) { // TIFF horizontal differencing
    const out = Buffer.from(data);
    for (let y = 0; y < height; y++) {
      const off = y * rowBytes;
      for (let i = comps; i < rowBytes; i++) out[off + i] = (out[off + i] + out[off + i - comps]) & 0xFF;
    }
    return out;
  }
  if (predictor >= 10) { // PNG row filters, 1 tag byte per row
    const out = Buffer.alloc(rowBytes * height);
    let prev = Buffer.alloc(rowBytes);
    for (let y = 0; y < height; y++) {
      const srcOff = y * (rowBytes + 1);
      const tag = data[srcOff];
      const row = Buffer.from(data.slice(srcOff + 1, srcOff + 1 + rowBytes));
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= comps ? row[i - comps] : 0;
        const b = prev[i];
        const c = i >= comps ? prev[i - comps] : 0;
        if (tag === 1) row[i] = (row[i] + a) & 0xFF;
        else if (tag === 2) row[i] = (row[i] + b) & 0xFF;
        else if (tag === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xFF;
        else if (tag === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xFF;
        }
      }
      row.copy(out, y * rowBytes);
      prev = row;
    }
    return out;
  }
  return data;
}
/* Returns largest image as {buf, width, height, kind} or null.
   Diag counts only via optional diag object (never values). */
function extractPdfImage(buf, diag) {
  const zlib = require('zlib');
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const latin = raw.toString('latin1');
  let best = null;
  let idx = 0;
  while (true) {
    const a = latin.indexOf('stream', idx); if (a < 0) break;
    if (latin.slice(a - 3, a) === 'end') { idx = a + 6; continue; }
    let start = a + 6;
    if (raw[start] === 13) start++;
    if (raw[start] === 10) start++;
    const b = latin.indexOf('endstream', start); if (b < 0) break;
    idx = b + 9;
    const dict = latin.slice(Math.max(0, latin.lastIndexOf('obj', a)), a);
    if (!/\/Subtype\s*\/Image/.test(dict)) continue;
    const num = (re) => { const m = dict.match(re); return m ? parseInt(m[1], 10) : 0; };
    const width = num(/\/Width\s+(\d+)/), height = num(/\/Height\s+(\d+)/);
    const bpc = num(/\/BitsPerComponent\s+(\d+)/) || 8;
    const filter = (dict.match(/\/Filter\s*(?:\[\s*)?\/([A-Za-z0-9]+)/) || [])[1] || '';
    const cs = (dict.match(/\/ColorSpace\s*(?:\[\s*)?\/([A-Za-z0-9]+)/) || [])[1] || '';
    if (diag) { diag.imgW = width; diag.imgH = height; diag.imgFilter = filter || '-'; diag.imgCs = cs || '-'; diag.imgBpc = bpc; }
    if (!width || !height || width * height > 40000000) continue;
    let end = b;
    while (end > start && (raw[end - 1] === 10 || raw[end - 1] === 13)) end--;
    const stream = raw.slice(start, end);
    try {
      if (filter === 'DCTDecode') {
        const cand = { buf: Buffer.from(stream), width, height, kind: 'jpeg' };
        if (!best || width * height > best.width * best.height) best = cand;
        continue;
      }
      if (filter && filter !== 'FlateDecode' && filter !== 'Fl') { if (diag) diag.imgErr = 'filter-' + filter; continue; }
      if (bpc !== 8) { if (diag) diag.imgErr = 'bpc-' + bpc; continue; }
      const comps = /CMYK/.test(cs) ? 4 : /RGB/.test(cs) ? 3 : 1;
      let pixels = filter ? zlib.inflateSync(stream) : Buffer.from(stream);
      pixels = undoPredictor(pixels, width, height, comps,
        num(/\/Predictor\s+(\d+)/), num(/\/Columns\s+(\d+)/));
      if (pixels.length < width * height * comps) { if (diag) diag.imgErr = 'short-pixels'; continue; }
      const rgba = Buffer.alloc(width * height * 4);
      for (let i = 0, n = width * height; i < n; i++) {
        const sOff = i * comps, dOff = i * 4;
        if (comps === 3) { rgba[dOff] = pixels[sOff]; rgba[dOff + 1] = pixels[sOff + 1]; rgba[dOff + 2] = pixels[sOff + 2]; }
        else if (comps === 4) {
          rgba[dOff] = 255 - Math.min(255, pixels[sOff] + pixels[sOff + 3]);
          rgba[dOff + 1] = 255 - Math.min(255, pixels[sOff + 1] + pixels[sOff + 3]);
          rgba[dOff + 2] = 255 - Math.min(255, pixels[sOff + 2] + pixels[sOff + 3]);
        } else { rgba[dOff] = rgba[dOff + 1] = rgba[dOff + 2] = pixels[sOff]; }
        rgba[dOff + 3] = 255;
      }
      const cand = { buf: encodePng(width, height, rgba), width, height, kind: 'png' };
      if (!best || width * height > best.width * best.height) best = cand;
    } catch (e) { if (diag) diag.imgErr = (e && e.code) || 'decode-failed'; }
  }
  if (diag && best) { diag.imgBytes = best.buf.length; diag.imgKind = best.kind; }
  return best;
}

function readNativeReportImage(image) {
  const { execFile } = require('node:child_process');
  return new Promise(resolve => {
    const proc = execFile('tesseract', ['stdin', 'stdout', '-l', 'eng+ben', '--psm', '3'], {
      encoding: 'utf8', timeout: 14000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
      windowsHide: true, env: { ...process.env, OMP_THREAD_LIMIT: '1' },
    }, (error, text) => resolve(error ? '' : text));
    proc.stdin.on('error', () => {});
    proc.stdin.end(image);
  });
}

function applyParentNationalityDefaults(record) {
  const defaulted = [];
  for (const parent of ['father', 'mother']) {
    const bn = parent + 'NationalityBn';
    const en = parent + 'NationalityEn';
    if (record[bn] || record[en]) continue;
    record[bn] = 'বাংলাদেশি';
    record[en] = 'Bangladeshi';
    defaulted.push(parent);
  }
  if (defaulted.length) record.defaultedNationalities = defaulted;
  return record;
}

const OCR_IDLE_MS = 60000;
const ocrWorkers = new Map();

async function recognizeReportImage(Tesseract, langs, image, cachePath, diag) {
  let slot = ocrWorkers.get(langs);
  if (!slot) {
    slot = { worker: null, tail: Promise.resolve(), idle: null };
    ocrWorkers.set(langs, slot);
  }
  const job = slot.tail.then(async () => {
    clearTimeout(slot.idle);
    slot.idle = null;
    let deadline;
    try {
      if (diag) diag.ocrStage = slot.worker ? 'recognize' : 'worker';
      slot.worker ??= await Tesseract.createWorker(langs, undefined, { cachePath });
      if (diag) diag.ocrStage = 'recognize';
      const { data } = await Promise.race([
        slot.worker.recognize(image),
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error('ocr-timeout')), 90000);
          deadline.unref();
        }),
      ]);
      return (data && data.text) || '';
    } catch (error) {
      if (slot.worker) await slot.worker.terminate().catch(() => {});
      slot.worker = null;
      throw error;
    } finally {
      clearTimeout(deadline);
      if (slot.tail === pending) {
        slot.idle = setTimeout(() => {
          ocrWorkers.delete(langs);
          slot.worker?.terminate().catch(() => {});
        }, OCR_IDLE_MS);
        slot.idle.unref();
      }
    }
  });
  const pending = job.catch(() => {});
  slot.tail = pending;
  return job;
}

/* OCR an image buffer (eng+ben). Traineddata downloads once from
   CDN and caches under the engine dir (writable deploy tree);
   if ben fails (download/cache), retry eng-only so English
   fields still map. Diag: stage/langs/textLen/error-name only. */
async function ocrFromPng(pngBuf, diag) {
  let Tesseract;
  try { Tesseract = require('tesseract.js'); } catch (_) { if (diag) diag.ocrErr = 'no-tesseract'; return ''; }
  const path = require('path');
  const cachePath = path.join(__dirname, '.tessdata-cache');
  for (const langs of ['eng+ben', 'eng']) {
    try {
      if (diag) diag.ocrLangs = langs;
      const text = await recognizeReportImage(Tesseract, langs, pngBuf, cachePath, diag);
      if (diag) { diag.ocrTextLen = text.length; diag.ocrStage = 'done'; }
      if (text.trim().length >= 40 || langs === 'eng') return text;
    } catch (e) {
      if (diag) diag.ocrErr = String((e && (e.code || e.message)) || 'ocr-failed').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 60);
    }
  }
  return '';
}


/* Fetch ALTCHA challenge untouched from everify. One bounded retry on
   upstream 5xx/network (everify returned 503 HTML "Service
   Unavailable" on 2026-12-24 23:13 Dhaka while home was also 503 —
   tick failed with no journal line because the error was swallowed).
   Diag: status/host/content-type only, never challenge values. */
async function fetchAltchaChallenge({ fetchImpl, base, ua, timeoutMs = 18000, log = console.log, sleep } = {}) {
  const doFetch = fetchImpl || fetch;
  const wait = sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  let last = { status: 0, code: 'ALTCHA_FETCH_FAILED', error: 'যাচাই ঘর আনা যায়নি — আবার টিক দিন।' };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await doFetch(base + '/altcha/v1/challenge', {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': ua, 'Accept': 'application/json', 'Referer': base + '/' },
      });
      const ctype = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
      const j = await r.json().catch(() => null);
      log(`[birth-altcha] attempt=${attempt} host=${new URL(base).host} status=${r.status} ctype=${ctype.split(';')[0] || '-'} ok=${!!(r.ok && j && j.challenge && j.salt && j.signature)}`);
      if (r.ok && j && j.challenge && j.salt && j.signature) return { ok: true, challenge: j };
      last = r.status >= 500
        ? { status: r.status, code: 'BDRIS_DOWN', error: 'BDRIS সার্ভার এই মুহূর্তে down আছে — কিছুক্ষণ পর আবার টিক দিন, অথবা Manual mode ব্যবহার করুন।' }
        : { status: r.status, code: 'ALTCHA_FETCH_FAILED', error: 'যাচাই ঘর আনা যায়নি — আবার টিক দিন।' };
      if (r.status < 500) break;
    } catch (e) {
      log(`[birth-altcha] attempt=${attempt} host=${new URL(base).host} status=0 err=${(e && (e.cause && e.cause.code || e.name)) || 'fetch-failed'}`);
      last = { status: 0, code: 'BDRIS_UNREACHABLE', error: 'BDRIS সার্ভারে পৌঁছানো যাচ্ছে না — কিছুক্ষণ পর আবার টিক দিন, অথবা Manual mode ব্যবহার করুন।' };
    }
    if (attempt === 1) await wait(800);
  }
  return { ok: false, ...last };
}

function mergeMappedRecords(a, b) {
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b || {})) if (v && !out[k]) out[k] = v;
  return out;
}
module.exports = { mergeMappedRecords, fetchAltchaChallenge, buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText, extractPdfTextJs, extractPdfTextPdfjs, ocrFromPng, extractPdfImage, readNativeReportImage, applyParentNationalityDefaults, encodePng, pdfStructureDiag };
