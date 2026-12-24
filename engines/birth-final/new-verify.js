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

/* Last resort for image-only reports: OCR a rendered page image
   (server renders via its existing Chrome). English+Bangla.
   Guarded: missing dep returns ''. Canvas rendering is NOT used:
   @napi-rs/canvas segfaulted in testing — never crash the engine. */
async function ocrFromPng(pngBuf) {
  let Tesseract;
  try { Tesseract = require('tesseract.js'); } catch (_) { return ''; }
  try {
    const { data } = await Tesseract.recognize(pngBuf, 'eng+ben');
    return (data && data.text) || '';
  } catch (_) { return ''; }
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

module.exports = { fetchAltchaChallenge, buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText, extractPdfTextJs, extractPdfTextPdfjs, ocrFromPng, pdfStructureDiag };
