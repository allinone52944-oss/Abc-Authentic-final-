'use strict';
/* Audit group B (2026-12-18) — item 8 guardian/others, item 10 upload.
   Synthetic only: no live site, no OTP, no submit, no real data.
   Verified-in-code first: the own form ALREADY had the other-person
   fields (BRN + DOB + English name — the site block has no Bangla
   name), draft, preview and server fill; the real gaps were the
   the S4 autofix refilling the
   subject's name, docsMetaSig ignoring the other person (a
   correction was never re-sent), marks-only names, the 2MB hard
   reject, order/dropdown typing, unreadable formats passing on
   claimed mime, and a head/tail hash missing a middle change. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { StepHandler, buildCinnos, transitName, applicantNameTransit,
  isOtherPersonRelation, docMagicKind, validateDocUpload, DOC_MAX_BYTES } = require('../services/StepHandler');

const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
function extractFn(name) {
  let start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  if (html.slice(start - 6, start) === 'async ') start -= 6;
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fixture')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture')]);
const b64 = (b) => b.toString('base64');

describe('item 8: guardian/others name — exact person, single, site-accepted form', () => {
  const fd = (relation, en) => ({ s1: { firstNameBn: 'শিশু', firstNameEn: 'Child' }, s2: {}, relation, other: { brn: '1'.repeat(17), dob: '1990-01-01', en } });
  it('filer name travels in the mark-free form the site accepts, single word once', () => {
    assert.equal(transitName('Md. Karim`.'), 'Md Karim');
    assert.equal(transitName('Karim`'), 'Karim'); // once, never doubled
    assert.equal(transitName('Karim'), 'Karim');
  });
  it('subject/parents name handling unchanged', () => {
    const c = buildCinnos({ s1: { firstNameBn: 'মো.', lastNameBn: 'রহিম', firstNameEn: 'Md.', lastNameEn: 'Rahim' },
      s2: { father: { nameBn: 'আব্দুল`', nameEn: 'Abdul`' }, mother: {} } });
    assert.ok(c.some(([x]) => x.includes('#personFirstNameEn')));
    assert.ok(c.some(([x]) => x.includes('#fatherNameEn')));
  });
  it('S4 autofix name is the filer for guardian/others, the subject otherwise', () => {
    const s1 = { firstNameEn: 'Child', lastNameEn: 'Name' };
    assert.equal(applicantNameTransit({ relation: 'অভিভাবক', other: { en: 'Md. Karim`' }, s1 }), 'Md Karim');
    assert.equal(applicantNameTransit({ relation: 'OTHERS', s3: { other: { en: 'Selim' } }, s1 }), 'Selim');
    assert.equal(applicantNameTransit({ relation: 'পিতা', other: { en: 'Stale' }, s1 }), 'Child Name');
    assert.equal(isOtherPersonRelation('GUARDIAN'), true);
    assert.equal(isOtherPersonRelation(''), false);
  });
  it('_fillOthersPerson: marks-only name fails named, never doubled/invented', async () => {
    const h = new StepHandler({ page: { evaluate: async () => ({ brn: '#b', dob: '#d', en: '#e' }) } }, {});
    let typed = 0;
    h._typeInto = async () => { typed++; return { ok: true }; };
    h._typeMaskedDate = async () => ({ ok: true });
    const r = await h._fillOthersPerson({ brn: '1'.repeat(17), dob: '1990-01-01', en: '..``' }, 'GUARDIAN');
    assert.equal(r.ok, false);
    assert.match(r.reason, /অভিভাবক-এর নাম/);
    assert.equal(typed, 0, 'nothing typed for a non-name');
  });
  it('frontend: fields in both forms, draft, preview, payloads (already present, locked)', () => {
    assert.equal((html.match(/otherPersonSection\(\) \+/g) || []).length, 2, 'manual step 5 + auto form');
    assert.match(html, /other: dr\.other \|\| \{\}/);                    // draft open
    assert.match(html, /relation: S\.d\.relation \|\| '', other: S\.d\.other \|\| \{\}, docs:/); // draft save
    assert.match(html.slice(html.indexOf('function pvSheetHtml'), html.indexOf('function bindPvEdits')), /isOtherRelation\(relation\)[\s\S]*আবেদনকারীর জন্ম নিবন্ধন নম্বর/);
    assert.match(extractFn('payloadFor'), /SUBMIT_S3_DOCS'\) return \{ relation:[^}]*other:/);
    assert.match(html, /এক-শব্দের নাম একবারই চলবে/);
  });
  it('frontend errors: marks-only named, single word and dotted name pass the form check', () => {
    const ctx = { S: { d: { relation: 'অন্যান্য', other: {} } }, normalizeBrnField: (v) => String(v || '').replace(/\D/g, '') };
    vm.createContext(ctx);
    vm.runInContext([extractFn('isOtherRelation'), extractFn('otherPersonErrors')].join('\n'), ctx);
    ctx.S.d.other = { brn: '1'.repeat(17), dob: '1990-01-01', en: '..' };
    assert.equal(ctx.otherPersonErrors().length, 1);
    ctx.S.d.other.en = 'Karim`';
    assert.equal(ctx.otherPersonErrors().length, 0);
    ctx.S.d.other.en = 'Md. Karim';
    assert.equal(ctx.otherPersonErrors().length, 0);
    ctx.S.d.relation = 'পিতা'; ctx.S.d.other = {};
    assert.equal(ctx.otherPersonErrors().length, 0);
  });
});

describe('item 10: server upload validation (bytes + explicit type)', () => {
  it('magic kinds', () => {
    assert.equal(docMagicKind(JPG), 'jpeg');
    assert.equal(docMagicKind(PNG), 'png');
    assert.equal(docMagicKind(Buffer.from('%PDF-1.4 x')), 'pdf');
    assert.equal(docMagicKind(Buffer.from('RIFFxxxxWEBPyy')), 'webp');
    assert.equal(docMagicKind(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic')])), 'heic');
    assert.equal(docMagicKind(Buffer.from('plain text')), '');
  });
  it('real JPG/PNG with explicit type pass; mime/extension normalised to the bytes', () => {
    const v = validateDocUpload({ name: 'scan.jpg', mimeType: 'image/jpeg', base64: b64(PNG), docType: '41' });
    assert.equal(v.ok, true);
    assert.deepEqual([v.doc.mimeType, v.doc.name, v.doc.docType], ['image/png', 'scan.png', '41']);
  });
  it('untyped is never defaulted to 40', () => {
    for (const t of ['', undefined, '42', 0]) {
      const v = validateDocUpload({ name: 'a.jpg', base64: b64(JPG), docType: t });
      assert.equal(v.ok, false); assert.match(v.reason, /ধরন.*বাছা হয়নি/);
    }
    assert.equal(validateDocUpload({ name: 'a.jpg', base64: b64(JPG), docType: 40 }).ok, true, 'numeric 40 from an old draft');
  });
  it('HEIC/WebP/PDF/spoofed mime rejected with the real Bengali reason', () => {
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic')]);
    assert.match(validateDocUpload({ name: 'a.jpg', mimeType: 'image/jpeg', base64: b64(heic), docType: '40' }).reason, /HEIC/);
    assert.match(validateDocUpload({ name: 'a.jpg', mimeType: 'image/jpeg', base64: b64(Buffer.from('RIFFxxxxWEBPyy')), docType: '40' }).reason, /WEBP/);
    assert.match(validateDocUpload({ name: 'a.pdf', base64: b64(Buffer.from('%PDF-1.4')), docType: '40' }).reason, /PDF নেয় না/);
    assert.match(validateDocUpload({ name: 'a.jpg', mimeType: 'image/jpeg', base64: b64(Buffer.from('not an image')), docType: '40' }).reason, /আসল JPG\/PNG ছবি নয়/);
  });
  it('over 2MB named with the re-add path; exactly 2MB passes', () => {
    const big = Buffer.concat([JPG, Buffer.alloc(DOC_MAX_BYTES)]);
    assert.match(validateDocUpload({ name: 'a.jpg', base64: b64(big), docType: '40' }).reason, /২ MB-এর বেশি/);
    const exact = Buffer.concat([JPG, Buffer.alloc(DOC_MAX_BYTES - JPG.length)]);
    assert.equal(validateDocUpload({ name: 'a.jpg', base64: b64(exact), docType: '40' }).ok, true);
  });
});

function loadUpload(stubs = {}) {
  const calls = { decode: 0, encode: [] };
  const ctx = {
    console, Set, Uint8Array, Array, String, Math,
    esc: (s) => String(s ?? ''),
    DOC_TYPES: [{ v: '40', t: 'সনদ' }, { v: '41', t: 'প্রমাণ' }],
    b64Of: (d) => String(d).slice(String(d).indexOf(',') + 1),
    FileReader: class { readAsDataURL(b) { this.result = 'data:x;base64,' + (b._b64 || 'QUJD'); this.onload(); } },
    decodeDocImage: stubs.decode || (async () => { calls.decode++; return { width: 4000, height: 3000, close() {} }; }),
    docCanvasJpeg: stubs.encode || (async (src, w, h, q) => { calls.encode.push([w, h, q]); return { size: Math.round(w * h * q * 0.6), _b64: 'SlBH' }; }),
  };
  vm.createContext(ctx);
  vm.runInContext('const DOC_MAX_BYTES = 2 * 1024 * 1024;\n' +
    ['docMagicKindClient', 'docFileKind', 'docEncodeAttempts', 'docJpegName', 'blobToDoc', 'prepareDocFile', 'docPickerHtml']
      .map(extractFn).join('\n'), ctx);
  return { ctx, calls };
}
const fakeFile = (name, type, size, bytes) => ({
  name, type, size, _b64: 'T1JJRw==',
  slice: () => ({ arrayBuffer: async () => new Uint8Array(bytes).buffer }),
});
const JPG_B = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4];
const WEBP_B = [...Buffer.from('RIFFxxxxWEBPyy')];
const HEIC_B = [0, 0, 0, 24, ...Buffer.from('ftypheic')];

describe('item 10: frontend prepare (slots, compression, conversion)', () => {
  it('labelled 40/41 slots, no generic add button, PDF named in the hint', () => {
    const { ctx } = loadUpload();
    const h = ctx.docPickerHtml();
    assert.match(h, /data-doc-slot="40"/); assert.match(h, /data-doc-slot="41"/);
    assert.match(h, /PDF মূল সাইট নেয় না/);
    assert.ok(!html.includes('id="addDoc"'), 'order/dropdown picker gone');
    assert.equal((html.match(/docPickerHtml\(\)/g) || []).length, 3, 'definition call sites: manual + auto (+1 in fn name count check below)');
  });
  it('encode ladder: legibility first, never upscales, aspect kept', () => {
    const { ctx } = loadUpload();
    const a = ctx.docEncodeAttempts(4000, 3000);
    assert.deepEqual([a[0].width, a[0].height, a[0].quality], [2600, 1950, .90]);
    assert.ok(a.every(x => Math.abs(x.width / x.height - 4 / 3) < 0.01));
    const small = ctx.docEncodeAttempts(800, 600);
    assert.ok(small.every(x => x.width <= 800 && x.height <= 600));
  });
  it('within-limit JPG goes through untouched, slot type kept, no decode', async () => {
    const { ctx, calls } = loadUpload();
    const r = await ctx.prepareDocFile(fakeFile('nid.jpg', 'image/jpeg', 500000, JPG_B), '41');
    assert.deepEqual([r.doc.docType, r.doc.mimeType, r.doc.base64, r.note], ['41', 'image/jpeg', 'T1JJRw==', '']);
    assert.equal(calls.decode, 0);
  });
  it('big phone photo is compressed only until it fits, with a Bengali note', async () => {
    const { ctx, calls } = loadUpload();
    const r = await ctx.prepareDocFile(fakeFile('photo.jpg', 'image/jpeg', 6 * 1024 * 1024, JPG_B), '40');
    assert.equal(r.doc.docType, '40');
    assert.match(r.note, /পড়া-যায় এমন রেখেই ছোট/);
    assert.ok(calls.encode.length >= 2 && calls.encode.length < 12, 'stops at the first fit: ' + calls.encode.length);
    const [w, h, q] = calls.encode[calls.encode.length - 1];
    assert.ok(w * h * q * 0.6 <= 2 * 1024 * 1024 && w >= 1500, 'still a readable document size');
  });
  it('WebP and decodable HEIC (Safari) convert to JPG; undecodable HEIC gets the way out', async () => {
    const { ctx } = loadUpload();
    const w = await ctx.prepareDocFile(fakeFile('a.webp', 'image/webp', 300000, WEBP_B), '40');
    assert.deepEqual([w.doc.name, w.doc.mimeType], ['a.jpg', 'image/jpeg']);
    const h = await ctx.prepareDocFile(fakeFile('b.heic', 'image/heic', 300000, HEIC_B), '41');
    assert.equal(h.doc.mimeType, 'image/jpeg');
    const no = loadUpload({ decode: async () => null });
    const e = await no.ctx.prepareDocFile(fakeFile('b.heic', 'image/heic', 300000, HEIC_B), '41');
    assert.match(e.error, /HEIC/); assert.match(e.error, /Most Compatible/);
  });
  it('PDF and non-images: clear Bengali, nothing added', async () => {
    const { ctx } = loadUpload();
    assert.match((await ctx.prepareDocFile(fakeFile('c.pdf', 'application/pdf', 1000, [...Buffer.from('%PDF-1.4')]), '40')).error, /PDF নেয় না.*স্ক্রিনশট/);
    assert.match((await ctx.prepareDocFile(fakeFile('c.txt', 'text/plain', 100, [104, 105]), '40')).error, /ছবি নয়/);
    assert.match((await ctx.prepareDocFile(fakeFile('c.jpg', 'image/jpeg', 0, JPG_B), '40')).error, /খালি/);
  });
  it('a file that cannot fit even at the last step fails honestly', async () => {
    const { ctx } = loadUpload({ encode: async () => ({ size: 3 * 1024 * 1024 }) });
    assert.match((await ctx.prepareDocFile(fakeFile('x.jpg', 'image/jpeg', 9e6, JPG_B), '40')).error, /২ MB-এর মধ্যে আনা যায়নি/);
  });
});

describe('item 10+8: signature — changed file / corrected person re-send', () => {
  function sig() {
    const ctx = {}; vm.createContext(ctx);
    vm.runInContext([extractFn('docsPartialHash'), extractFn('docsMetaSig')].join('\n'), ctx);
    return ctx.docsMetaSig;
  }
  it('same name/size/head/tail, middle changed -> different signature', () => {
    const f = sig();
    const head = 'A'.repeat(5000), tail = 'B'.repeat(5000);
    const a = { relation: 'পিতা', docs: [{ name: 'x.jpg', docType: '40', mimeType: 'image/jpeg', base64: head + 'CCCC' + tail }] };
    const b = { relation: 'পিতা', docs: [{ name: 'x.jpg', docType: '40', mimeType: 'image/jpeg', base64: head + 'DDDD' + tail }] };
    assert.notEqual(f(a), f(b));
    assert.equal(f(a), f(JSON.parse(JSON.stringify(a))));
    assert.ok(!f(a).includes('AAAAAA'), 'no content in the signature');
  });
  it('corrected guardian BRN/name changes the step signature; stale other for father does not', () => {
    const f = sig();
    const docs = [{ name: 'x.jpg', docType: '40', base64: 'QUJD' }];
    const a = { relation: 'অভিভাবক', other: { brn: '1'.repeat(17), dob: '1990-01-01', en: 'Karim' }, docs };
    assert.notEqual(f(a), f({ ...a, other: { ...a.other, en: 'Md. Karim' } }));
    assert.notEqual(f(a), f({ ...a, other: { ...a.other, brn: '2'.repeat(17) } }));
    const p = { relation: 'পিতা', other: { en: 'Stale' }, docs };
    assert.equal(f(p), f({ ...p, other: { en: 'Other' } }));
  });
});
