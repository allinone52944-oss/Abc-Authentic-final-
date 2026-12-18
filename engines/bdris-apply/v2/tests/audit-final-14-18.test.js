'use strict';
/* Audit final (2026-12-18) — items 14-18. Synthetic only: no live
   site, no OTP, no submit, no real data, no browser launch.
   Verified in code first: manual steps had no typing autosave (auto
   form did), client-minted draft ids defeated identity dedupe and
   writeVersion was a clock an old tab could win; "same" nulled the
   typed separate address in the draft and the book minted an id per
   save; a wrong date was erased as "missing", house/road had no
   read-back, Abdul-Karim welded to AbdulKarim; every unreachable
   navigation paid the full timeout with English errors; several
   log lines carried raw reasons, typed values or the ack number. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const origLoad = Module._load;
Module._load = function (req, ...a) {
  if (req === 'playwright') return { chromium: {} };
  if (['express', 'cors', 'socket.io'].includes(req)) return () => ({});
  return origLoad.call(this, req, ...a);
};
const { saveDraftRecord, draftsDirFor } = require('../server');
Module._load = origLoad;
const { cleanName, transitName, buildCinnos, houseRoadReadBack, StepHandler } = require('../services/StepHandler');
const { BdrisCircuitBreaker, isBdrisUnreachable, BDRIS_UNREACHABLE_BN } = require('../core/bdrisReachability');
const { scrubLogText, maskLogId } = require('../core/logScrub');
const { toStepAck } = require('../core/stepAck');
const { upsertAddress } = require('../../../../shared/bdrisAddressBook');
const { STEP_LABELS } = require('../services/OriginalFetcher');

const root = path.join(__dirname, '../../../..');
const html = fs.readFileSync(path.join(root, 'frontend/bdris-apply.html'), 'utf8');
function extractFn(name, src = html) {
  let start = src.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  const open = src.indexOf('{', start); let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(name);
}
const UID = 'test-14-18-' + Date.now().toString(36);
const cleanup = () => { try { fs.rmSync(draftsDirFor(UID), { recursive: true, force: true }); } catch {} };
const filing = (extra = {}) => ({ mode: 'manual', uiStep: 2, s1: { firstNameBn: 'পরীক্ষা', lastNameBn: 'এক', dob: '2010-01-01' }, ...extra });

describe('item 14: draft dedupe + old-tab guard', () => {
  it('two client-minted ids for one filing become one draft; stale copy cannot overwrite', () => {
    try {
      const a = saveDraftRecord(UID, filing({ draftId: 'draft-tab-a', writeVersion: 100, baseWriteVersion: 0, phone: 'newer' }));
      // Second tab minted its own id and saves LATER (newer clock)
      // from a stale copy: same draft, refused, saved record intact.
      const b = saveDraftRecord(UID, filing({ draftId: 'draft-tab-b', writeVersion: 999999, baseWriteVersion: 0, phone: 'stale' }));
      assert.equal(b.draftId, a.draftId);
      assert.equal(b.obsolete, true);
      const files = fs.readdirSync(draftsDirFor(UID)).filter((f) => f.endsWith('.json'));
      assert.equal(files.length, 1);
      assert.equal(JSON.parse(fs.readFileSync(path.join(draftsDirFor(UID), files[0]), 'utf8')).phone, 'newer');
    } finally { cleanup(); }
  });
  it('the owning tab keeps saving; a tab based on the current version may save', () => {
    try {
      saveDraftRecord(UID, filing({ draftId: 'draft-a', writeVersion: 100, baseWriteVersion: 0 }));
      const next = saveDraftRecord(UID, filing({ draftId: 'draft-a', writeVersion: 101, baseWriteVersion: 100, uiStep: 3 }));
      assert.equal(next.obsolete, undefined);
      const old = saveDraftRecord(UID, filing({ draftId: 'draft-a', writeVersion: 10 ** 12, baseWriteVersion: 100, uiStep: 2 }));
      assert.equal(old.obsolete, true, 'clock never wins over base version');
    } finally { cleanup(); }
  });
  it('different / nameless filings are never merged', () => {
    try {
      const a = saveDraftRecord(UID, filing({ draftId: 'draft-a' }));
      const b = saveDraftRecord(UID, { mode: 'manual', draftId: 'draft-b', s1: { firstNameBn: 'অন্য', dob: '2011-01-01' } });
      const c = saveDraftRecord(UID, { mode: 'manual', draftId: 'draft-c', s1: {} });
      assert.equal(new Set([a.draftId, b.draftId, c.draftId]).size, 3);
    } finally { cleanup(); }
  });
  it('manual typing autosave: debounced, live step only, filing-scoped', () => {
    const timers = [];
    const ctx = {
      S: { mode: 'manual', view: 'flow', cur: 3, d: { s2: {} } },
      document: { addEventListener: () => {} },
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => { timers.length = 0; },
      $: (id) => (id === 'stepBody' ? { contains: () => true } : id === 'father_brn' ? {} : null),
      collected: 0, saved: [],
    };
    vm.createContext(ctx);
    vm.runInContext(`
      function collectStep3(){ collected++; }
      function autoSaveDraft(n){ saved.push(n); }
      let _manualInputSaveT = null;
      ${extractFn('collectManualStep')}
      ${extractFn('scheduleManualAutosave')}
    `, ctx);
    ctx.scheduleManualAutosave({ target: {} });
    ctx.scheduleManualAutosave({ target: {} }); // debounce: one timer
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 3000);
    timers[0].fn();
    assert.equal(ctx.collected, 1); assert.deepEqual(ctx.saved, [3]);
    ctx.S.mode = 'auto'; ctx.scheduleManualAutosave({ target: {} });
    assert.equal(timers.length, 1, 'auto form keeps its own autosave');
    assert.match(html, /draft\.baseWriteVersion = scope\.version/);
    assert.match(html, /scope\.conflict = true/);
  });
});

describe('item 15: same-address restore, book dedupe, dropdown degrade', () => {
  it('tick keeps the typed separate address out of the engine shape; untick restores it', () => {
    const els = { sp_same: { checked: true }, rp_same: { checked: false } };
    const ctx = {
      S: { d: { s2b: {} } }, $: (id) => els[id] || null,
      readAddrFields: (p) => (p === 'sp' ? { division: 'ঢাকা', houseBn: 'বাসা ৫' } : { division: 'খুলনা' }),
    };
    vm.createContext(ctx);
    vm.runInContext([extractFn('collectStep4'), extractFn('s2bEnginePayload')].join('\n'), ctx);
    let z = ctx.collectStep4();
    assert.equal(z.perm, null);
    assert.equal(z.permSeparate.houseBn, 'বাসা ৫');
    assert.equal('permSeparate' in ctx.s2bEnginePayload(), false, 'engine shape unchanged');
    assert.equal(ctx.s2bEnginePayload().permCopy, true);
    // Reload + untick: fields re-render from permSeparate, collect
    // reads them back as the separate address.
    els.sp_same.checked = false;
    z = ctx.collectStep4();
    assert.equal(z.perm.houseBn, 'বাসা ৫');
    assert.match(html, /z\.perm \|\| z\.permSeparate/);
  });
  it('book: exact re-save reuses, different name/address stays', () => {
    const a = { name: 'বাসা', division: 'ঢাকা', district: 'ঢাকা', ward: 'ওয়ার্ড - ১' };
    let r = upsertAddress([], a);
    r = upsertAddress(r.list, { ...a, name: ' বাসা ' });
    assert.equal(r.deduped, true); assert.equal(r.list.length, 1);
    r = upsertAddress(r.list, { ...a, name: 'অফিস' });
    assert.equal(r.list.length, 2);
    r = upsertAddress(r.list, { ...a, ward: 'ওয়ার্ড - ২' });
    assert.equal(r.list.length, 3, 'never merged or deleted');
  });
  it('dropdown: geo-data failure degrades book to text; guards present', () => {
    assert.match(html, /ঠিকানার তালিকা আসেনি — ঘরগুলোতে লিখে সেভ করুন/);
    assert.match(html, /node\.selectedOptions && node\.selectedOptions\[0\]/);
    assert.match(extractFn('fillSelOpts'), /typeof o === 'string'/);
    assert.match(html, /geoLoad\(k, Ls, data, wantOv\)\.catch\(warmFailNote\)/);
  });
});

describe('item 16: wrong date, house/road, hyphen', () => {
  const ctx = { $: (id) => ctx._els[id] || null, _els: {} };
  vm.createContext(ctx);
  vm.runInContext(['bnDigits', 'dobDisplay', 'dobParse', 'readDobIso', 'dobCollect', 'dobErrorBn']
    .map((n) => extractFn(n)).join('\n'), ctx);
  it('typed wrong date is kept, dob stays empty, reason is real Bengali', () => {
    ctx._els.d = { value: '31/02/2010' };
    assert.deepEqual({ ...ctx.dobCollect('d') }, { dob: '', dobRaw: '31/02/2010' });
    assert.match(ctx.dobErrorBn('31/02/2010', 'জন্ম তারিখ'), /এই দিনটি ওই মাসে নেই/);
    assert.match(ctx.dobErrorBn('10/13/2010', 'জন্ম তারিখ'), /মাস ১২-এর বেশি/);
    assert.match(ctx.dobErrorBn('01/01/2099', 'জন্ম তারিখ'), /ভবিষ্যতের/);
    assert.match(ctx.dobErrorBn('hello', 'জন্ম তারিখ'), /পড়া যায়নি/);
    assert.match(ctx.dobErrorBn('', 'জন্ম তারিখ'), /দিন\/মাস\/বছর/);
    ctx._els.d = { value: '10/10/2008' };
    assert.deepEqual({ ...ctx.dobCollect('d') }, { dob: '2008-10-10' });
    assert.match(html, /s1\.dob \|\| s1\.dobRaw/);
  });
  it('house/road read-back: exact/case pass, truncation and change are honest', () => {
    assert.equal(houseRoadReadBack('House 5, Road 2', 'HOUSE 5, ROAD 2', 'বাসা'), null);
    assert.match(houseRoadReadBack('House 5, Road 2, Block C, Long Area', 'House 5, Road 2', 'বাসা ও সড়ক'), /কেটে দিয়েছে.*কাটা ঠিকানা জমা দেওয়া হয়নি/);
    assert.match(houseRoadReadBack('House 5', '', 'বাসা'), /বসেনি/);
    assert.match(houseRoadReadBack('House 5', 'House 9', 'বাসা'), /হুবহু বসেনি/);
    assert.equal(houseRoadReadBack('', '', 'বাসা'), null);
  });
  it('_typeInto readBack fails a truncated house/road, passes exact', async () => {
    const h = new StepHandler({ page: { keyboard: { press: async () => {} } } }, {});
    h.progress = () => {};
    let got = 'House 5';
    h._waitVisible = async () => ({ fill: async () => {}, inputValue: async () => got });
    const bad = await h._typeInto(['#x'], 'House 5, Road 2, Block C', 'বাসা ও সড়ক (ইংরেজি)', { readBack: true });
    assert.equal(bad.ok, false); assert.equal(bad.code, 'HOUSE_ROAD_READBACK');
    got = 'House 5, Road 2, Block C';
    assert.equal((await h._typeInto(['#x'], got, 'বাসা', { readBack: true })).ok, true);
  });
  it('hyphen: spaced on the site, exact in draft/preview, no new relaxation', () => {
    assert.equal(transitName('Abdul-Karim'), 'Abdul Karim');
    assert.equal(cleanName('Abdul-Karim`.'), 'Abdul Karim`.', 'cinno/dot logic intact');
    assert.equal(transitName('Md. Rahim`'), 'Md Rahim');
    assert.equal(transitName('-Karim-'), 'Karim');
    const c = buildCinnos({ s1: { firstNameEn: 'Abdul-Karim', lastNameEn: '' }, singleName: { en: true } });
    assert.ok(!JSON.stringify(c).includes('Abdul-Karim'), 'final restore never needs a validator relaxation');
    assert.match(html, /id="hyphenHint"/);
    assert.match(html, /খসড়া ও প্রিভিউতে হুবহু আছে/);
  });
});

describe('item 17: circuit breaker + Bengali errors', () => {
  it('opens after 3, answers fast, one half-open probe, success closes', () => {
    let now = 1000;
    const b = new BdrisCircuitBreaker({ now: () => now, openMs: 60000 });
    const down = new Error('page.goto: net::ERR_TIMED_OUT at https://bdris.gov.bd/');
    for (let i = 0; i < 3; i++) { assert.equal(b.allow(), true); b.recordFailure(down); }
    assert.equal(b.isOpen(), true);
    assert.equal(b.allow(), false);
    now += 60001;
    assert.equal(b.allow(), true, 'one probe');
    assert.equal(b.allow(), false, 'no pile-up');
    b.recordSuccess();
    assert.equal(b.isOpen(), false); assert.equal(b.allow(), true);
  });
  it('non-network failures never open it; classification + Bengali text', () => {
    const b = new BdrisCircuitBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure(new Error('selector not found'));
    assert.equal(b.isOpen(), false);
    assert.equal(isBdrisUnreachable(new Error('form content not loaded on https://bdris.gov.bd/br/application')), true);
    assert.equal(isBdrisUnreachable(new Error('ward mismatch')), false);
    assert.match(BDRIS_UNREACHABLE_BN, /খুলছে না.*খসড়া অক্ষত/);
    const ack = toStepAck({ ok: false, error: 'TIMEOUT' });
    assert.equal(ack.code, 'TIMEOUT', 'internal branch code unchanged');
    assert.doesNotMatch(ack.failed[0].reason, /TIMEOUT|timed out/);
    assert.match(ack.failed[0].reason, /সময়মতো উত্তর দেয়নি/);
  });
  it('no customer-facing captcha word; breaker wired before navigation', () => {
    assert.ok(!Object.values(STEP_LABELS).join(' ').includes('ক্যাপচা'));
    const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    assert.match(server, /_bdrisNavigation\(async \(\) => \{\s*\n\s*const page = await this\.browserManager\.newPage\(\)/);
    assert.match(server, /_customerSessionError/);
    assert.doesNotMatch(html, /\(SESSION_EXPIRED\)/);
  });
});

describe('item 18: log privacy', () => {
  it('names in quotes, phones, BRNs, emails, queries masked; diagnosis survives', () => {
    const line = scrubLogText("fill('Abdul Karim') phone 01712345678 brn 20101234567890123 a@b.com https://x.test/p?otp=123456 type 40 HTTP 400 180 days");
    for (const secret of ['Abdul', '01712345678', '20101234567890123', 'a@b.com', '123456']) assert.ok(!line.includes(secret), secret);
    assert.match(line, /type 40/); assert.match(line, /HTTP 400/); assert.match(line, /180 days/);
    assert.equal(maskLogId('BR202612345678'), '•••5678');
  });
  it('engine log lines go through the scrub (no raw reason/value/ack)', () => {
    const files = ['../server.js', '../services/StepHandler.js', '../services/HttpPathRunner.js', '../services/OriginalFetcher.js'];
    const src = files.map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    assert.doesNotMatch(src, /console\.log\('S2B-BLOCK-\d:', b\d\.reason\)/);
    assert.doesNotMatch(src, /fill:`, e\.message\)/);
    assert.doesNotMatch(src, /'appId=' \+ (key|rec\.appId)\)/);
    assert.doesNotMatch(src, /d\.dropped\.slice/);
    assert.match(src, /scrubLogText\(message, 400\)/);
  });
});
