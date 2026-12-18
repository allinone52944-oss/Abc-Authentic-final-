'use strict';
/** Dot/cinno names (2026-12-18) — synthetic only. Dot is a name
 * character like cinno: transit/verify mark-free so nothing stops,
 * final name step exact, marks-only never a fake name. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { StepHandler, cleanName, transitName, buildCinnos } = require('../services/StepHandler');

describe('name marks pure logic', () => {
  const cases = [
    ['Mst. Fatema', 'Mst. Fatema', 'Mst Fatema'],
    ['Rahim.', 'Rahim.', 'Rahim'],
    ['Rahim`.', 'Rahim`.', 'Rahim'],
    ['Rahim`', 'Rahim`', 'Rahim'],
    ['  Md.   Rahim`.  ', 'Md. Rahim`.', 'Md Rahim'],
    ['মোছা. ফাতেমা', 'মোছা. ফাতেমা', 'মোছা ফাতেমা'],
    ['রহিম`.', 'রহিম`.', 'রহিম'],
    ['...', '', ''], ['`.', '', ''], ['* /', '', ''],
  ];
  for (const [inp, exact, transit] of cases) it(JSON.stringify(inp), () => {
    assert.strictEqual(cleanName(inp), exact);
    assert.strictEqual(transitName(inp), transit);
  });
  it('final entries: applicant 4 fields + joins + parents exact, single once', () => {
    const fd = {
      s1: { firstNameBn: 'রহিম`.', lastNameBn: '', firstNameEn: 'Rahim`.', lastNameEn: '' },
      s2: { father: { nameBn: 'মো. করিম', nameEn: 'Md. Karim`.' },
            mother: { nameBn: 'মোছা. ফাতেমা', nameEn: 'Mst. Fatema.' } },
      singleName: { bn: true, en: true },
    };
    const c = buildCinnos(fd);
    const by = (id) => c.filter(([s]) => s[0] === id).map(([, t, cl]) => [t, cl]);
    assert.deepStrictEqual(by('#personFirstNameEn'), [['Rahim`.', 'Rahim']]);
    assert.deepStrictEqual(by('#personNameEn'), [['Rahim`.', 'Rahim']], 'single once, never doubled');
    assert.deepStrictEqual(by('#personNameBn'), [['রহিম`.', 'রহিম']]);
    assert.deepStrictEqual(by('#fatherNameEn'), [['Md. Karim`.', 'Md Karim']]);
    assert.deepStrictEqual(by('#motherNameEn'), [['Mst. Fatema.', 'Mst Fatema']]);
    assert.deepStrictEqual(by('#fatherNameBn'), [['মো. করিম', 'মো করিম']]);
    assert.deepStrictEqual(by('#motherNameBn'), [['মোছা. ফাতেমা', 'মোছা ফাতেমা']]);
  });
  it('split name join carries dot+backtick; marks-only last adds nothing', () => {
    const c = buildCinnos({ s1: { firstNameBn: 'মো.', lastNameBn: 'রহিম`', firstNameEn: 'Md.', lastNameEn: 'Rahim`.' }, s2: {} });
    assert.ok(c.some(([s, t]) => s[0] === '#personNameEn' && t === 'Md. Rahim`.'));
    assert.ok(c.some(([s, t]) => s[0] === '#personNameBn' && t === 'মো. রহিম`'));
    const c2 = buildCinnos({ s1: { firstNameBn: 'রহিম', lastNameBn: '...', firstNameEn: 'Rahim', lastNameEn: '`.' }, s2: {}, singleName: { bn: true, en: true } });
    assert.ok(!c2.some(([, t]) => /\.\.\.|Rahim Rahim/.test(t)), 'no fake/doubled name');
  });
});

// Parent registration verify: BRN+DOB only — name punctuation is
// never a gate, refill loop, or mismatch (no name comparison exists).
const F = '12345678901234567', M = '12345678901234568';
function harness(verify, advanced = true) {
  const calls = { next: 0, verify: { 0: 0, 1: 0 }, typed: [] };
  const h = new StepHandler({ page: { waitForTimeout: async () => {}, evaluate: async () => ({}) } }, { emit: () => {} });
  h._ensureSiteStep = async () => ({ ok: true });
  h._typeInto = async (s, value, label) => { calls.typed.push({ label, value }); return { ok: true }; };
  h._typeMaskedDate = async () => ({ ok: true });
  h._selectFirstMatch = async () => ({ ok: true });
  h._dismissNotices = async () => false;
  h._readParentLanded = async () => ({ brn: F, dob: '01/01/1980' });
  h._clickVerify = async (i) => { calls.verify[i]++; return verify[i]; };
  h._clickNextAndWait = async () => { calls.next++; return { ok: true }; };
  h._detectValidationBlock = async () => ({ blocked: false });
  h._waitVisible = async (sels) => {
    const l = Array.isArray(sels) ? sels : [sels];
    if (l.some((s) => /permAddr|prsntAddr/.test(String(s)))) return {};
    return advanced ? null : {};
  };
  return { h, calls };
}
const data = () => ({ applicantDob: '2020-01-01',
  father: { nameBn: 'রহিম`.', nameEn: 'Rahim`.', brn: F, dob: '1980-01-01' },
  mother: { nameBn: 'মোছা. ফাতেমা.', nameEn: 'Mst. Fatema.', brn: M, dob: '1982-02-02' } });

describe('parent verify with dot/backtick names', () => {
  it('success: transit mark-free, one press each, Next, draft exact', async () => {
    const { h, calls } = harness({ 0: { verified: true }, 1: { verified: true } });
    const d = data(), before = JSON.stringify(d);
    const out = await h.submitS2(d);
    assert.strictEqual(out.ok, true); assert.strictEqual(calls.next, 1);
    assert.deepStrictEqual(calls.verify, { 0: 1, 1: 1 });
    assert.strictEqual(calls.typed.find((t) => t.label === 'পিতা-এর নাম (English)').value, 'Rahim');
    assert.strictEqual(calls.typed.find((t) => t.label === 'মাতা-এর নাম (English)').value, 'Mst Fatema');
    assert.strictEqual(JSON.stringify(d), before, 'exact names kept for final step');
  });
  it('duplicate + dot names: quiet, Next attempted, no false verified/loop', async () => {
    const DUP = 'Error! এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে';
    const { h, calls } = harness({ 0: { verified: null, kind: 'duplicate', reason: DUP }, 1: { verified: null, kind: 'duplicate', reason: DUP } });
    const out = await h.submitS2(data());
    assert.strictEqual(out.ok, true); assert.strictEqual(calls.next, 1);
    assert.deepStrictEqual(calls.verify, { 0: 1, 1: 1 });
    assert.deepStrictEqual(out.verifyState, { father: 'duplicate', mother: 'duplicate' });
  });
  it('mismatch/timeout + single-dot: own gate none; BDRIS block honest', async () => {
    const { h, calls } = harness({ 0: { verified: false, reason: 'No record' }, 1: { verified: null, kind: 'timeout', reason: 't' } }, false);
    const out = await h.submitS2(data());
    assert.strictEqual(calls.next, 1, 'Next still attempted');
    assert.strictEqual(out.ok, false); assert.strictEqual(out.blocked, true);
    assert.ok(!/সফল/.test(out.message) || /দিচ্ছে না/.test(out.message), 'no fake success; frontend sync-pending takes over');
  });
});
