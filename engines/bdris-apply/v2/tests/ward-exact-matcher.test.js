/**
 * Audit item 1 (2026-12-18) — ward/zone/union EXACT matcher + read-back.
 * Synthetic only: fake DOM / mock geo, no live site, no real data.
 * Old substring layers seated ward ১ for ward ১২ (১-৯ listed), bare
 * ১ could seat ১০, a long union matched a short different one, ✔
 * anyway, no read-back. One shared matcher now: geoMatch, navigator
 * (source-injected), HttpGeoService, frontend (byte-identical copy).
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { exactGeoMatchIndex: m, findGeoEntry } = require('../http/geoMatch');
const { BdrisNavigator } = require('../services/BdrisNavigator');
const { StepHandler } = require('../services/StepHandler');
const { HttpGeoService } = require('../services/HttpGeoService');

const bn = (n) => String(n).replace(/[0-9]/g, (d) => '০১২৩৪৫৬৭৮৯'[d]);
const wards = (n) => Array.from({ length: n }, (_, i) => `ওয়ার্ড - ${bn(i + 1)}`);

describe('exact matcher: digits are a hard gate', () => {
  it('ward ১২ with only ১-৯ listed = NO match (never ward ১)', () => {
    assert.strictEqual(m(wards(9), 'ওয়ার্ড - ১২'), -1);
    assert.strictEqual(m(wards(9), 'ওয়ার্ড - 12'), -1);
    assert.strictEqual(m(wards(9), '১২'), -1);
  });
  it('ward ১২ present seats exactly ১২ (Bengali, ASCII, bare)', () => {
    assert.strictEqual(wards(15)[m(wards(15), 'ওয়ার্ড - ১২')], 'ওয়ার্ড - ১২');
    assert.strictEqual(wards(15)[m(wards(15), 'ওয়ার্ড-12')], 'ওয়ার্ড - ১২');
    assert.strictEqual(wards(15)[m(wards(15), '১২')], 'ওয়ার্ড - ১২');
    assert.strictEqual(wards(15)[m(wards(15), '12')], 'ওয়ার্ড - ১২');
  });
  it('১ never seats ১০/১১, ১০ never seats ১', () => {
    assert.strictEqual(m(['ওয়ার্ড - ১০'], '১'), -1);
    assert.strictEqual(m(['ওয়ার্ড - ১০', 'ওয়ার্ড - ১১'], 'ওয়ার্ড - ১'), -1);
    assert.strictEqual(wards(15)[m(wards(15), '১')], 'ওয়ার্ড - ১');
    assert.strictEqual(m(wards(9), 'ওয়ার্ড - ১০'), -1);
  });
  it('real site label shape: ওয়ার্ড নং-০১ = ওয়ার্ড - ১ (leading zero)', () => {
    assert.strictEqual(m(['ওয়ার্ড নং-০১', 'ওয়ার্ড নং-০২'], 'ওয়ার্ড - ১'), 0);
    assert.strictEqual(m(['ওয়ার্ড নং-০১', 'ওয়ার্ড নং-১০'], '১০'), 1);
  });
  it('zone: অঞ্চল ১ vs ১০, Zone-8 = অঞ্চল - ৮, জোন = অঞ্চল, ward != zone', () => {
    assert.strictEqual(m(['অঞ্চল - ১', 'অঞ্চল - ১০'], 'অঞ্চল - ১'), 0);
    assert.strictEqual(m(['অঞ্চল - ৭', 'অঞ্চল - ৮'], 'Zone-8'), 1);
    assert.strictEqual(m(['অঞ্চল - ৭', 'অঞ্চল - ৮'], 'জোন ৮'), 1);
    assert.strictEqual(m(['ওয়ার্ড - ৮'], 'অঞ্চল - ৮'), -1);
    assert.strictEqual(m(['Ward-68'], 'ওয়ার্ড - ৬৮'), 0);
  });
  it('numbered want never matches unnumbered option', () => {
    assert.strictEqual(m(['বাগোয়ান ইউনিয়ন'], '৩নং বাগোয়ান'), -1);
    assert.strictEqual(m(['১', '২', '৩', '১১'], '১'), 0); // thChild shape
  });
});

describe('exact matcher: text', () => {
  it('long union never matches short different union; exact long wins', () => {
    assert.strictEqual(m(['গুনাইঘর'], 'উত্তর গুনাইঘর'), -1);
    assert.strictEqual(m(['উত্তর গুনাইঘর', 'দক্ষিণ গুনাইঘর', 'গুনাইঘর'], 'উত্তর গুনাইঘর'), 0);
    assert.strictEqual(m(['কক্সবাজার'], 'কক্সবাজার সদর'), -1);
    assert.strictEqual(m(['সাভার ইউনিয়ন'], 'সাভার পৌরসভা'), -1);
  });
  it('ambiguous = no guess', () => {
    assert.strictEqual(m(['সাভার ইউনিয়ন', 'সাভার পৌরসভা'], 'সাভার'), -1);
    assert.strictEqual(m(['ঢাকা উত্তর সিটি কর্পোরেশন', 'ঢাকা দক্ষিণ সিটি কর্পোরেশন'], 'ঢাকা'), -1);
    assert.strictEqual(m(['ওয়ার্ড - ১২', 'অঞ্চল - ১২'], '১২'), -1);
    assert.strictEqual(m(['বাগোয়ান', 'বাগোয়ান'], 'বাগোয়ান'), -1);
  });
  it('live-proven success shapes unchanged', () => {
    assert.strictEqual(m(['চট্টগ্রাম বিভাগ', 'ঢাকা বিভাগ'], 'চট্টগ্রাম'), 0);
    assert.strictEqual(m(['PMKhali'], 'P.M. Khali'), 0);
    assert.strictEqual(m(['পি.এম. খালী'], 'পিএমখালী'), 0);
    assert.strictEqual(m(['বাগোয়ান ইউনিয়ন পরিষদ'], 'বাগোয়ান'), 0);
    assert.strictEqual(m(['ঢাকা উত্তর সিটি কর্পোরেশন', 'ঢাকা দক্ষিণ সিটি কর্পোরেশন'], 'ঢাকা দক্ষিণ সিটি কর্পোরেশন'), 1);
    assert.strictEqual(m(['পুরুষ', 'মহিলা', 'তৃতীয় লিঙ্গ'], 'মহিলা'), 1);
    assert.strictEqual(m(['বাংলাদেশী'], 'বাংলাদেশী'), 0);
    assert.strictEqual(m(['বাংলাদেশ'], 'বাংলাদেশ'), 0);
    assert.strictEqual(m(['ঝিলংজা'], 'ঝিলংঝা'), -1); // letter variant stays geo-id job
  });
  it('findGeoEntry (HTTP chain) uses the same rules', () => {
    const e = wards(9).map((nameBn, i) => ({ id: String(i + 1), nameBn }));
    assert.strictEqual(findGeoEntry(e, 'ওয়ার্ড - ১২'), null);
    assert.strictEqual(findGeoEntry(e, 'ওয়ার্ড - ৯').id, '9');
  });
});

// Fake DOM page (phase1 shape); `snap` simulates a site handler
// that resets/overrides the field, for the read-back proof.
function makePage(options, snap) {
  const state = { value: '' };
  const node = {
    options: [{ value: '', text: '--- নির্বাচন করুন ---' }, ...options],
    get value() { return state.value; },
    set value(v) { state.value = snap !== undefined ? snap : v; },
    get selectedIndex() { return this.options.findIndex((o) => o.value === state.value); },
    dispatchEvent() {},
    _state: state,
  };
  return {
    node,
    async evaluate(fn, arg) {
      const prev = global.document;
      global.document = { querySelector: () => node };
      try { return await fn(arg); } finally { global.document = prev; }
    },
    async waitForTimeout() {},
  };
}
const wardOpts = (n) => wards(n).map((text, i) => ({ value: String(100 + i + 1), text }));

describe('navigator: exact + read-back before ✔', () => {
  it('ward ১২ absent -> false, field untouched', async () => {
    const page = makePage(wardOpts(9));
    assert.strictEqual(await new BdrisNavigator(page).selectOption('#w', 'ওয়ার্ড - ১২'), false);
    assert.strictEqual(page.node._state.value, '');
  });
  it('ward ১২ present -> seats its own id', async () => {
    const page = makePage(wardOpts(15));
    assert.strictEqual(await new BdrisNavigator(page).selectOption('#w', 'ওয়ার্ড - ১২'), true);
    assert.strictEqual(page.node._state.value, '112');
  });
  it('read-back mismatch (site resets field) -> false, never ✔', async () => {
    const page = makePage(wardOpts(15), '');
    assert.strictEqual(await new BdrisNavigator(page).selectOption('#w', 'ওয়ার্ড - ১২'), false);
    const page2 = makePage(wardOpts(15), '101'); // snaps to ward ১
    assert.strictEqual(await new BdrisNavigator(page2).selectOption('#w', 'ওয়ার্ড - ১২'), false);
  });
  it('value-first path also read-back verified; success unchanged', async () => {
    const page = makePage([{ value: '5689', text: 'ঝিলংজা' }]);
    assert.strictEqual(await new BdrisNavigator(page).selectOptionByValue('#u', '5689'), true);
    const bad = makePage([{ value: '5689', text: 'ঝিলংজা' }], '');
    assert.strictEqual(await new BdrisNavigator(bad).selectOptionByValue('#u', '5689'), false);
  });
  it('_selectFirstMatch miss: real Bengali reason + site options, no ✔', async () => {
    const page = makePage(wardOpts(9));
    const lines = [];
    const h = new StepHandler(new BdrisNavigator(page), { emit: (_e, v) => lines.push(String(v)) });
    h._waitVisible = async () => ({});
    const r = await h._selectFirstMatch(['#w'], ['ওয়ার্ড - ১২'], 'ওয়ার্ড');
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /ওয়ার্ড - ১২/);
    assert.match(r.reason, /কাছাকাছি মান বসানো হয়নি/);
    assert.match(r.reason, /সাইটে আছে: ওয়ার্ড - ১/);
    assert.match(r.reason, /সঠিক ওয়ার্ড বাছুন/);
    assert.match(r.reason, /ড্রাফটের বাকি তথ্য অপরিবর্তিত/);
    assert.ok(!lines.some((l) => l.includes('✔')), lines.join('|'));
    assert.strictEqual(page.node._state.value, '');
  });
});

describe('HttpGeoService zone lookup + frontend copy', () => {
  it('অঞ্চল ১২ with ১-৯ zones -> GEO_NOT_FOUND naming real zones', async () => {
    const svc = new HttpGeoService({ client: {} });
    svc.ensureBootstrapped = async () => ({ getGeo: async () => ({ entries: [], targetGeoOrder: 5 }) });
    svc.getZoneOptions = async () => ({
      options: Array.from({ length: 9 }, (_, i) => ({ id: String(i + 1), name: `অঞ্চল - ${bn(i + 1)}` })),
      zoneTargetOrder: 5, isCityCorp: true,
    });
    await assert.rejects(() => svc.getWardOptions({ zone: 'অঞ্চল - ১২' }, 'birth'),
      (e) => e.code === 'GEO_NOT_FOUND' && /সাইটে আছে: অঞ্চল - ১/.test(e.message));
  });
  it('frontend holds the byte-identical matcher and no geo substring layer', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
    assert.ok(html.includes(require('../http/geoMatch').exactGeoMatchIndex.toString()));
    assert.ok(!/norm\(o\.text\)\.includes\(wN\)|kN\.includes\(wN\)/.test(html));
    assert.match(html, /তালিকা থেকে সঠিকটা বাছুন/, 'mismatch named, dropdown is the correction — never a near value');
    // Run the frontend setSelByText itself against a fake select.
    const fn = (name, next) => html.slice(html.indexOf(`function ${name}`), html.indexOf(next, html.indexOf(`function ${name}`)));
    const nodes = {};
    const $ = (id) => nodes[id];
    const setSelByText = new Function('$', `${require('../http/geoMatch').exactGeoMatchIndex.toString()}\n${fn('setSelByText', '\nfunction degradeToText')}\nreturn setSelByText;`)($);
    const mk = (opts, snap) => {
      const st = { v: '' };
      return { tagName: 'SELECT', options: [{ value: '', text: '--- নির্বাচন করুন ---' }, ...opts],
        get value() { return st.v; }, set value(x) { st.v = snap !== undefined ? snap : x; },
        get selectedOptions() { return this.options.filter((o) => o.value === st.v); } };
    };
    nodes.w = mk(wardOpts(9));
    assert.strictEqual(setSelByText('w', 'ওয়ার্ড - ১২'), false);
    assert.strictEqual(nodes.w.value, '');
    nodes.w = mk(wardOpts(15));
    assert.strictEqual(setSelByText('w', '১২'), true);
    assert.strictEqual(nodes.w.value, '112');
    nodes.w = mk(wardOpts(15), '101');
    assert.strictEqual(setSelByText('w', 'ওয়ার্ড - ১২'), false); // read-back
    nodes.z = mk([{ value: '7', text: 'অঞ্চল - ৭' }, { value: '8', text: 'অঞ্চল - ৮' }]);
    assert.strictEqual(setSelByText('z', 'Zone-8'), true);
    assert.strictEqual(nodes.z.value, '8');
  });
});
