/**
 * Audit items 3+4 (2026-12-18) — relation never substituted,
 * gender/child order never defaulted. Synthetic only: fake DOM,
 * extracted frontend helpers, no live site, no real data.
 *
 * 3: pre-2013 minor with মাতা/পিতামহ chosen was declared পিতা
 *    (SELF forced -> not visible -> FATHER); any unseen relation
 *    became vis[0]; the auto form never refreshed the relation
 *    list when the child's DOB was typed. Now: exact chosen radio
 *    with read-back, or an honest stop naming the site's real list
 *    + correction path (draft intact, nothing uploaded); DOB change
 *    refreshes the auto list in place.
 * 4: no empty option meant unchosen = পুরুষ + ১ম; paste "Female"
 *    unrecognised, ১১ম read as ১ম. Now: নির্বাচন করুন + required at
 *    the field, exact digit groups, paste spellings mapped, bot
 *    gate before Next, no invented defaults in draft or bot.
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { StepHandler, thChildNumber, normalizeGender, relationStopReason } = require('../services/StepHandler');

const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'frontend', 'bdris-apply.html'), 'utf8');
const handlerSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'StepHandler.js'), 'utf8');

/* ── fake docs page (same shape as documents-next harness) ── */
function makeState(relations, over = {}) {
  const state = {
    uploads: [], startClicks: 0, nextCalls: 0, contact: false,
    declaration: { checked: false, disabled: false, dispatchEvent: () => {}, click() { this.checked = !this.checked; } },
    applicantName: { value: '', offsetParent: {}, removeAttribute: () => {}, dispatchEvent: () => {} },
    radios: [], clicked: [], currentTypeEl: null, ...over,
  };
  state.radios = relations.map((v) => ({
    value: typeof v === 'string' ? v : v.value,
    checked: !!(v && v.checked),
    form: v && v.form,
    disabled: !!(v && v.disabled),
    offsetParent: v && v.hidden ? null : {},
    getClientRects: () => (v && v.hidden ? [] : [{}]),
    click() { state.clicked.push(this.value); state.radios.forEach((r) => { r.checked = r === this; }); },
  }));
  return state;
}
function fakePage(state) {
  const doc = {
    body: { innerText: '' },
    querySelector: (sel) => {
      const s = String(sel);
      if (s.includes('relationWithApplicant') && s.includes(':checked')) return state.radios.find((r) => r.checked) || null;
      if (s.startsWith('#otp,')) return state.otp || null;
      if (s.includes('declaration')) return state.declaration;
      if (s === '#applicantName') return state.applicantName;
      if (s === 'form') return {};
      return null;
    },
    querySelectorAll: (sel) => (String(sel).includes('relationWithApplicant') ? state.radios : []),
  };
  return {
    evaluate: async (fn, arg) => {
      const prev = global.document; global.document = doc;
      try { return await fn(arg); } finally { global.document = prev; }
    },
    waitForTimeout: async () => {},
    $: async (sel) => (String(sel).includes('input[type="file"]')
      ? { setInputFiles: async (f) => { state.uploads.push(f[0].name); } } : null),
    waitForSelector: async () => {
      const e = { value: '', options: [{ value: '40' }, { value: '41' }], dispatchEvent: () => {} };
      state.currentTypeEl = e;
      return { selectOption: async (v) => { e.value = v; }, evaluate: async (fn, arg) => fn(e, arg) };
    },
    locator: () => ({ first: () => ({ elementHandle: async () => ({ click: async () => { state.startClicks += 1; } }) }) }),
    waitForFunction: async () => true,
  };
}
function makeHandler(state) {
  const h = new StepHandler({ page: fakePage(state) }, { emit: () => {} });
  h._waitVisible = async (sels) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => s.includes('relationWithApplicant'))) return { anchor: true };
    if (list.some((s) => s.includes('#email'))) return state.contact ? { anchor: true } : null;
    return null;
  };
  h._clickNextAndWait = async () => { state.nextCalls += 1; state.contact = true; return { ok: true }; };
  return h;
}
const docs = () => {
  const b64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fixture-image')]).toString('base64');
  return [
    { name: 'a.jpg', mimeType: 'image/jpeg', base64: b64, docType: '40' },
    { name: 'b.jpg', mimeType: 'image/jpeg', base64: b64, docType: '41' },
  ];
};
const data = (over = {}) => ({ docs: docs(), s1: { firstNameEn: 'Demo', lastNameEn: 'Person' }, ...over });
const MINOR = ['FATHER', 'MOTHER', 'GRANDFATHER', 'GRANDMOTHER', 'GUARDIAN', 'OTHERS'];

describe('item 3: exact relation on the site', () => {
  it('pre-2013 minor, মাতা chosen: MOTHER seated + read back, never father', async () => {
    const st = makeState(MINOR);
    const out = await makeHandler(st).submitS3(data({ relation: 'মাতা', applicantDob: '2010-05-01' }));
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(st.radios.find((r) => r.checked).value, 'MOTHER');
    assert.deepStrictEqual(st.clicked, ['MOTHER']);
    assert.strictEqual(out.relationBn, 'মাতা');
  });
  it('pre-2013 minor, পিতামহ chosen: GRANDFATHER exactly', async () => {
    const st = makeState(MINOR);
    const out = await makeHandler(st).submitS3(data({ relation: 'পিতামহ', applicantDob: '2011-01-01' }));
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(st.radios.find((r) => r.checked).value, 'GRANDFATHER');
    assert.strictEqual(out.relationBn, 'পিতামহ');
  });
  it('pre-2013 adult, নিজ chosen: SELF unchanged (chosen, not substituted)', async () => {
    const st = makeState(['SELF', 'OTHERS']);
    const out = await makeHandler(st).submitS3(data({ relation: 'নিজ', applicantDob: '1980-01-01' }));
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(st.radios.find((r) => r.checked).value, 'SELF');
  });
  it('a wrong visible check (father) is corrected only to the chosen mother', async () => {
    const st = makeState([{ value: 'FATHER', checked: true }, 'MOTHER', 'OTHERS']);
    const out = await makeHandler(st).submitS3(data({ relation: 'মাতা', applicantDob: '2010-05-01' }));
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(st.radios.find((r) => r.checked).value, 'MOTHER');
  });
  it('missing relation: honest stop with the REAL list, nothing clicked/uploaded', async () => {
    const st = makeState(['SELF', 'OTHERS']); // adult list, mother chosen in draft
    const out = await makeHandler(st).submitS3(data({ relation: 'মাতা', applicantDob: '1980-01-01' }));
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.blocked, true);
    assert.strictEqual(out.code, 'RELATION_NOT_ON_SITE');
    assert.match(out.failed[0].reason, /সম্পর্কটি \(মাতা\) পাওয়া যায়নি — সাইটে এখন আছে: নিজ, অন্যান্য/);
    assert.match(out.failed[0].reason, /অন্য কোনো সম্পর্ক বসানো হয়নি, খসড়া অক্ষত আছে/);
    assert.match(out.failed[0].reason, /ডকুমেন্ট ধাপে ফিরে/);
    assert.deepStrictEqual(st.clicked, [], 'vis[0] must never be clicked');
    assert.deepStrictEqual(st.uploads, []);
    assert.strictEqual(st.nextCalls, 0);
  });
  it('hidden chosen radio counts as missing (jQuery-validate trap), list = visible only', async () => {
    const st = makeState(['SELF', { value: 'MOTHER', hidden: true }, 'OTHERS']);
    const out = await makeHandler(st).submitS3(data({ relation: 'মাতা' }));
    assert.strictEqual(out.code, 'RELATION_NOT_ON_SITE');
    assert.match(out.failed[0].reason, /সাইটে এখন আছে: নিজ, অন্যান্য/);
    assert.deepStrictEqual(st.clicked, []);
  });
  it('no radios at all: honest list-missing stop, no invention', async () => {
    const st = makeState([]);
    const out = await makeHandler(st).submitS3(data({ relation: 'পিতা' }));
    assert.strictEqual(out.code, 'RELATION_NOT_ON_SITE');
    assert.match(out.failed[0].reason, /তালিকাই দেখা যাচ্ছে না/);
    assert.deepStrictEqual(st.uploads, []);
  });
  it('অন্যান্য still matches the site OTHER spelling; unknown site value named as-is', async () => {
    const st = makeState(['SELF', 'OTHER']);
    const h = makeHandler(st);
    h._fillOthersPerson = async () => ({ ok: true });
    const out = await h.submitS3(data({ relation: 'অন্যান্য', other: { en: 'Demo Other' } }));
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(st.radios.find((r) => r.checked).value, 'OTHER');
    assert.match(relationStopReason('মাতা', [{ value: 'UNCLE', label: 'চাচা' }]), /সাইটে এখন আছে: চাচা/);
  });
  it('attestation re-proof: exact only, absent = click nothing', async () => {
    const st = makeState(['FATHER', 'OTHERS']);
    const r = await makeHandler(st)._ensureDocsAttestation({ wantRelation: 'MOTHER' });
    assert.strictEqual(r.relationExact, false);
    assert.deepStrictEqual(st.clicked, []);
    const st2 = makeState([{ value: 'FATHER', checked: true }, 'MOTHER']);
    const r2 = await makeHandler(st2)._ensureDocsAttestation({ wantRelation: 'MOTHER' });
    assert.strictEqual(r2.relationExact, true);
    assert.strictEqual(r2.relation, 'MOTHER');
  });
  it('reads the exact checked relation inside the collapsed OTP form', async () => {
    const form = {};
    const otp = { form, offsetParent: {}, getClientRects: () => [{}] };
    const retained = { value: 'SELF', checked: true, hidden: true, form };
    const st = makeState([retained, { value: 'OTHERS', hidden: true, form }], { otp });
    const h = makeHandler(st);
    const exact = await h._ensureDocsAttestation({ wantRelation: 'SELF' });
    assert.strictEqual(exact.relationExact, true);
    assert.strictEqual(exact.relationVisible, false);
    assert.strictEqual((await h._ensureDocsAttestation({ wantRelation: 'OTHERS' })).relationExact, false);
    assert.deepStrictEqual(st.clicked, []);
    const disabled = makeState([{ ...retained, disabled: true }], { otp });
    assert.strictEqual((await makeHandler(disabled)._ensureDocsAttestation({ wantRelation: 'SELF' })).relationExact, false);
    const unrelated = makeState([{ ...retained, form: {} }], { otp });
    assert.strictEqual((await makeHandler(unrelated)._ensureDocsAttestation({ wantRelation: 'SELF' })).relationExact, false);
  });
  it('no substitution chain survives in the bot; S4 autofix is exact-or-nothing', () => {
    assert.doesNotMatch(handlerSrc, /vis\.find\(\(r\) => r\.value === 'SELF'\)/);
    assert.doesNotMatch(handlerSrc, /\|\| vis\[0\]/);
    assert.match(handlerSrc, /data\.relation \? await this\._pickExactRelation\(relationSiteValue\(data\.relation\)\) : null/);
  });
});

/* ── frontend helpers, extracted ── */
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const open = html.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}') { depth -= 1; if (depth === 0) return html.slice(start, i + 1); }
  }
  throw new Error(`unbalanced ${name}`);
}
function extractConst(name) {
  const start = html.indexOf(`const ${name} = `);
  assert.ok(start >= 0, `const ${name}`);
  // FB spans lines with arrays; end at the first ";\n" after balance
  let depth = 0;
  for (let i = start; i < html.length; i++) {
    if ('{['.includes(html[i])) depth += 1;
    else if ('}]'.includes(html[i])) depth -= 1;
    else if (html[i] === ';' && depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function loadFrontend(over = {}) {
  const els = {};
  const ctx = {
    S: { d: { s1: {} } },
    esc: (s) => String(s == null ? '' : s),
    bnDigits: (s) => String(s || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d))),
    $: (id) => els[id] || null,
    els: () => [],
    toggleOtherSec: () => {},
    wireRelationCards: () => { ctx._wired = (ctx._wired || 0) + 1; },
    readDobIso: () => ctx._dob || '',
    ...over,
  };
  ctx._els = els;
  vm.createContext(ctx);
  vm.runInContext([
    extractConst('RELATIONS'), extractConst('REL_ADULT'), extractConst('REL_MINOR'),
    extractConst('REL_CODE_TO_LABEL'), extractConst('FB'),
    extractFn('relationsForAge'), extractFn('normalizeRelation'), extractFn('relationRenderState'),
    extractFn('relationCardsHtml'), extractFn('relationNoteHtml'), extractFn('refreshAutoRelation'),
    extractFn('reqSel'), extractFn('thChildFromText'), extractFn('genderFromText'),
  ].join('\n'), ctx);
  return ctx;
}

describe('item 3: auto DOB refresh', () => {
  function setup(relation, dob) {
    const c = loadFrontend();
    c.S.d.relation = relation;
    c._els.relGrid = { innerHTML: '', dataset: {} };
    c._els.relNoteWrap = { innerHTML: '' };
    c._dob = dob;
    return c;
  }
  it('child DOB typed after নিজ: minor list, নিজ cleared WITH visible note', () => {
    const c = setup('নিজ', '2016-03-01');
    assert.strictEqual(c.refreshAutoRelation(), true);
    assert.strictEqual(c.S.d.relation, '', 'never silently father/other');
    assert.match(c._els.relGrid.innerHTML, /data-rel="মাতা"/);
    assert.doesNotMatch(c._els.relGrid.innerHTML, /data-rel="নিজ"/);
    assert.match(c._els.relNoteWrap.innerHTML, /নিজ.*এই বয়সের তালিকায় নেই — আবার বেছে নিন/);
  });
  it('still-valid choice survives the refresh (মাতা stays মাতা, selected)', () => {
    const c = setup('মাতা', '2010-05-01');
    assert.strictEqual(c.refreshAutoRelation(), true);
    assert.strictEqual(c.S.d.relation, 'মাতা');
    assert.match(c._els.relGrid.innerHTML, /rcard rsm sel" data-rel="মাতা"/);
    assert.strictEqual(c._els.relNoteWrap.innerHTML, '');
  });
  it('adult DOB: নিজ/অন্যান্য only; partial date clears nothing', () => {
    const c = setup('পিতা', '1980-01-01');
    c.refreshAutoRelation();
    assert.strictEqual(c.S.d.relation, '');
    assert.match(c._els.relGrid.innerHTML, /data-rel="নিজ"/);
    assert.doesNotMatch(c._els.relGrid.innerHTML, /data-rel="পিতা"/);
    const c2 = setup('মাতা', '');
    assert.strictEqual(c2.refreshAutoRelation(), false);
    assert.strictEqual(c2.S.d.relation, 'মাতা');
  });
  it('payloads invent no relation; defaultRelation is gone', () => {
    assert.doesNotMatch(html, /function defaultRelation/);
    assert.doesNotMatch(html, /relation \|\| defaultRelation/);
    assert.match(html, /aDob\.addEventListener\('input', refreshAutoRelation\)/);
  });
});

describe('item 4: gender / child order', () => {
  it('exact digits: ১১ম/11th/১১ = 11, ১ম = 1, out of range = nothing', () => {
    const c = loadFrontend();
    for (const [v, want] of [['১১ম', '১১তম'], ['11th', '১১তম'], ['১১তম', '১১তম'], ['১ম সন্তান', '১ম'],
      ['১০ম', '১০ম'], ['3rd', '৩য়'], ['৩', '৩য়'], ['প্রথম', '১ম'], ['একাদশ', '১১তম'], ['eleventh', '১১তম'],
      ['১২ম', ''], ['111', ''], ['', ''], ['জানা নেই', '']]) {
      assert.strictEqual(c.thChildFromText(v), want, v);
    }
    assert.strictEqual(thChildNumber('১১ম'), 11);
    assert.strictEqual(thChildNumber('11th child'), 11);
    assert.strictEqual(thChildNumber(''), null);
  });
  it('paste gender: Female is মহিলা (not male), নারী/মেয়ে/Male/ছেলে/তৃতীয়', () => {
    const c = loadFrontend();
    for (const [v, want] of [['Female', 'মহিলা'], ['FEMALE', 'মহিলা'], ['Male', 'পুরুষ'], ['নারী', 'মহিলা'],
      ['মহিলা', 'মহিলা'], ['মেয়ে', 'মহিলা'], ['পুরুষ', 'পুরুষ'], ['ছেলে', 'পুরুষ'], ['তৃতীয় লিঙ্গ', 'তৃতীয় লিঙ্গ'],
      ['Third Gender', 'তৃতীয় লিঙ্গ'], ['F', 'মহিলা'], ['M', 'পুরুষ'], ['', ''], ['অজানা', '']]) {
      assert.strictEqual(c.genderFromText(v), want, v);
      assert.strictEqual(normalizeGender(v), want, `bot ${v}`);
    }
  });
  it('reqSel: নির্বাচন করুন empty first; saved canonical value unchanged', () => {
    const c = loadFrontend();
    const G = ['পুরুষ', 'মহিলা', 'তৃতীয় লিঙ্গ']; const T = ['১ম', '২য়', '৩য়', '৪র্থ', '৫ম', '৬ষ্ঠ', '৭ম', '৮ম', '৯ম', '১০ম', '১১তম'];
    const empty = c.reqSel('a_gender', G, '');
    assert.match(empty, /<option value="" selected>নির্বাচন করুন<\/option>/);
    assert.doesNotMatch(empty, /<option selected>পুরুষ/);
    assert.match(c.reqSel('a_gender', G, 'মহিলা'), /<option selected>মহিলা<\/option>/);
    assert.match(c.reqSel('a_child', T, '১১তম'), /<option selected>১১তম<\/option>/);
    assert.match(c.reqSel('x', G, 'bogus'), /value="" selected/);
  });
  it('both forms use reqSel + field gates; English paste labels recognised', () => {
    assert.match(html, /reqSel\('s1_gender', FB\.gender, genderFromText\(s1\.gender\)\)/);
    assert.match(html, /reqSel\('a_child', FB\.thChild, thChildFromText\(s1\.thChild\)\)/);
    assert.strictEqual((html.match(/লিঙ্গ বেছে নিন/g) || []).length >= 2, true);
    assert.strictEqual((html.match(/কততম সন্তান বেছে নিন/g) || []).length >= 2, true);
    assert.match(html, /লিঙ্গ\|gender\|sex/);
  });

  function s1Handler() {
    const calls = { selects: [], next: 0 };
    const h = new StepHandler({
      page: {
        evaluate: async () => ({ fBn: 'ডেমো', lBn: 'টেস্ট', fEn: 'Demo', lEn: 'Test' }),
        waitForTimeout: async () => {},
      },
    }, { emit: () => {} });
    h._ensureSiteStep = async () => ({ ok: true });
    h.fillInput = async () => ({ ok: true });
    h.selectDropdown = async (sel, label, v) => { calls.selects.push([label, v]); return { ok: true }; };
    h._clickNextAndWait = async () => { calls.next += 1; return { ok: true }; };
    return { h, calls };
  }
  const person = { firstNameBn: 'ডেমো', lastNameBn: 'টেস্ট', firstNameEn: 'Demo', lastNameEn: 'Test' };
  it('bot: gender unchosen blocks BEFORE Next with a clear Bengali ask', async () => {
    const { h, calls } = s1Handler();
    const out = await h.submitS1({ ...person, thChild: '২য়', gender: '', division: 'ঢাকা', district: 'ঢাকা', vilBn: 'x' });
    assert.strictEqual(out.ok, false);
    assert.ok(out.failed.some((f) => f.code === 'GENDER_UNCHOSEN' && /লিঙ্গ বেছে নিন/.test(f.reason)));
    assert.deepStrictEqual(calls.selects, []);
    assert.strictEqual(calls.next, 0, 'site default must never ride a Next');
  });
  it('bot: order unchosen/out-of-range blocks; ১১ম + Female seat ১১ + মহিলা', async () => {
    const a = s1Handler();
    const out = await a.h.submitS1({ ...person, thChild: '১২ম', gender: 'মহিলা' });
    assert.ok(out.failed.some((f) => f.code === 'CHILD_ORDER_UNCHOSEN'));
    const b = s1Handler();
    await b.h.submitS1({ ...person, thChild: '১১ম', gender: 'Female' }); // no address: honest fail after selects
    assert.deepStrictEqual(b.calls.selects, [['কততম সন্তান', '১১'], ['লিঙ্গ', 'মহিলা']]);
  });
  it('bot: normal canonical draft unchanged', async () => {
    const { h, calls } = s1Handler();
    await h.submitS1({ ...person, thChild: '১ম', gender: 'পুরুষ' });
    assert.deepStrictEqual(calls.selects, [['কততম সন্তান', '১'], ['লিঙ্গ', 'পুরুষ']]);
  });
});
