/**
 * Address cascade (2026-12-22 live) — mock only.
 * Replay submitS1: country reset made division options late; old
 * code seated division with no wait/read-back, Next failed
 * "বিভাগ — যেকোনো একটি নির্বাচন করুন!".
 * Run: node --test engines/bdris-apply/v2/tests/address-cascade.test.js
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { StepHandler } = require('../services/StepHandler');

function handler(state) {
  const h = new StepHandler({
    page: {
      evaluate: async (fn, arg) => {
        if (Array.isArray(arg) && arg.join(' ').includes('Div')) return state.readback();
        if (Array.isArray(arg)) return { value: '9', text: 'ঢাকা' };
        return true;
      },
      waitForTimeout: async () => {},
    },
    waitForOptions: async (sel) => { state.waits.push(sel); return true; },
  }, {});
  h._selectFirstMatch = async (sels, cands, label, value) => {
    state.seats.push([label, cands, value]);
    return state.seat(label);
  };
  h._typeInto = async () => ({ ok: true });
  return h;
}
const BD = { country: 'বাংলাদেশ', division: 'ঢাকা', divisionEn: 'Dhaka', divisionId: '3',
  district: 'ঢাকা', cityCorpUpazila: 'সাভার', paurasavaUnion: 'সাভার ইউনিয়ন', ward: 'ওয়ার্ড - ১',
  postBn: 'সাভার', postEn: 'Savar', vilBn: 'পাড়া', vilEn: 'Para' };

describe('address cascade seat', () => {

  it('accepts the exact official locality label after the saved ID changes', async () => {
    const state = { waits: [], seats: [], seat: () => ({ ok: true }),
      readback: () => ({ value: 'new-id', text: 'ঢাকা বিভাগ' }) };
    const h = handler(state);
    const failed = [];
    await h._fillAddressSection('birthPlace', BD, failed);
    assert.deepEqual(failed, []);
    assert.equal(h._cascadeStateOk({ value: 'new-id', text: 'চট্টগ্রাম' }, '3', ['ঢাকা']), false);
    assert.equal(h._cascadeStateOk({ value: '', text: 'ঢাকা' }, '3', ['ঢাকা']), false);
  });

  it('late/reset division: wait, seat, read-back empty, reseat once, ok', async () => {
    let reads = 0;
    const state = { waits: [], seats: [],
      seat: () => ({ ok: true }),
      readback: () => (++reads === 1 ? { value: '', text: 'নির্বাচন করুন' } : { value: '3', text: 'ঢাকা' }) };
    const failed = [];
    await handler(state)._fillAddressSection('birthPlace', BD, failed);
    assert.deepEqual(failed, []);
    assert.equal(state.seats.filter(([l]) => l === 'বিভাগ').length, 2, 'division reseated once');
    assert.ok(state.waits.some((s) => s.includes('birthPlaceDiv')), 'division options waited');
    const div = state.seats.find(([l]) => l === 'বিভাগ');
    assert.deepEqual(div[1], ['ঢাকা', 'Dhaka'], 'Bangla+English exact candidates');
    assert.equal(div[2], '3', 'id first');
  });

  it('seat fails first (late options), succeeds on reseat', async () => {
    let divSeats = 0;
    const state = { waits: [], seats: [],
      seat: (label) => (label === 'বিভাগ' && ++divSeats === 1
        ? { ok: false, field: label, reason: 'miss' } : { ok: true }),
      readback: () => ({ value: '3', text: 'ঢাকা' }) };
    const failed = [];
    await handler(state)._fillAddressSection('birthPlace', BD, failed);
    assert.deepEqual(failed, []);
    assert.equal(divSeats, 2);
  });

  it('empty division in draft: named by section, never silent skip', async () => {
    const state = { waits: [], seats: [], seat: () => ({ ok: true }),
      readback: () => ({ value: '9', text: 'ঢাকা' }) };
    const failed = [];
    await handler(state)._fillAddressSection('permAddr', { ...BD, division: '', divisionEn: '', divisionId: '' }, failed);
    assert.equal(failed.length, 1);
    assert.match(failed[0].field, /স্থায়ী ঠিকানার বিভাগ/);
    assert.ok(!state.seats.some(([l]) => l === 'বিভাগ'));
  });

  it('reset twice: named failure with section, journal level only', async () => {
    const logs = [];
    const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
    try {
      const state = { waits: [], seats: [], seat: () => ({ ok: true }),
        readback: () => ({ value: '', text: 'নির্বাচন করুন' }) };
      const failed = [];
      await handler(state)._fillAddressSection('birthPlace', BD, failed);
      assert.ok(failed.some((f) => /জন্মস্থানের বিভাগ/.test(f.field)));
      assert.ok(logs.some((l) => l.includes('ADDR-CASCADE-READBACK-FAIL') && l.includes('"level":"division"')));
      assert.ok(!logs.join(' ').includes('ঢাকা'), 'no values in journal');
    } finally { console.log = orig; }
  });
});

describe('address cascade late reset (live reset-twice shape)', () => {
  function statefulHandler(opts = {}) {
    const state = {
      seats: [], sigPolls: 0,
      div: { value: '', text: 'নির্বাচন করুন' },
      dist: { value: '', text: 'নির্বাচন করুন' },
      upa: { value: '', text: 'নির্বাচন করুন' },
      wipePending: false, upaSeats: 0,
    };
    const wipe = () => {
      state.div = { value: '', text: 'নির্বাচন করুন' };
      state.dist = { value: '', text: 'নির্বাচন করুন' };
      state.upa = { value: '', text: 'নির্বাচন করুন' };
    };
    const h = new StepHandler({
      page: {
        evaluate: async (fn, arg) => {
          if (arg && arg.kind === 'cascade-signature') {
            state.sigPolls++;
            // options reload: count grows once, then stable
            return { value: '', optCount: state.sigPolls === 1 ? 1 : 9, optSig: state.sigPolls === 1 ? '' : '1,2,3' };
          }
          if (Array.isArray(arg)) {
            const j = arg.join(' ');
            if (j.includes('Country')) return opts.countryExact === false
              ? { value: '', text: 'নির্বাচন করুন' } : { value: '1', text: 'বাংলাদেশ' };
            if (j.includes('Div')) return state.div;
            if (j.includes('Dist')) return state.dist;
            if (j.includes('CityCorpCantOrUpazila')) return state.upa;
            return { value: '9', text: 'অঞ্চল' };
          }
          return true;
        },
        waitForTimeout: async () => {},
      },
      waitForOptions: async () => true,
    }, {});
    h._selectFirstMatch = async (sels, cands, label) => {
      state.seats.push(label);
      if (label === 'বিভাগ') state.div = { value: '3', text: 'ঢাকা' };
      if (label === 'জেলা') state.dist = { value: '4', text: 'ঢাকা' };
      if (label === 'সিটি কর্পোরেশন/উপজেলা') {
        state.upa = { value: '5', text: 'সাভার' };
        state.upaSeats++;
        // late async reset lands after this level's read-back,
        // while later levels seat — per-level proof passes, the
        // whole chain is wiped underneath.
        if (opts.wipe === 'always' || (opts.wipe === 'once' && state.upaSeats === 1)) state.wipePending = true;
      }
      if ((label === 'পৌরসভা/ইউনিয়ন' || label === 'অঞ্চল') && state.wipePending) {
        state.wipePending = false;
        wipe();
      }
      return { ok: true };
    };
    h._typeInto = async () => ({ ok: true });
    return { h, state };
  }

  it('country already exact BD: never re-seated; late chain wipe reseated whole, ok', async () => {
    const logs = [];
    const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
    try {
      const { h, state } = statefulHandler({ wipe: 'once' });
      const failed = [];
      await h._fillAddressSection('birthPlace', BD, failed);
      assert.deepEqual(failed, []);
      assert.equal(state.seats.filter((l) => l === 'দেশ').length, 0, 'exact country not re-seated');
      assert.equal(state.seats.filter((l) => l === 'বিভাগ').length, 2, 'division reseated in chain pass');
      assert.equal(state.div.value, '3');
      assert.equal(state.dist.value, '4');
      assert.equal(state.upa.value, '5');
      assert.ok(logs.some((l) => l.includes('ADDR-CASCADE-RESET') && l.includes('"level":"division"')));
      assert.ok(!logs.join(' ').includes('ঢাকা'), 'no values in journal');
    } finally { console.log = orig; }
  });

  it('late reset twice: named failures per wiped level, journal cause only', async () => {
    const logs = [];
    const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
    try {
      const { h, state } = statefulHandler({ wipe: 'always' });
      const failed = [];
      await h._fillAddressSection('birthPlace', BD, failed);
      assert.ok(failed.some((f) => /জন্মস্থানের বিভাগ/.test(f.field)));
      assert.ok(failed.some((f) => /জন্মস্থানের জেলা/.test(f.field)));
      assert.equal(state.seats.filter((l) => l === 'দেশ').length, 0);
      assert.ok(logs.some((l) => l.includes('reset-after-reseat')));
      assert.ok(!logs.join(' ').includes('ঢাকা'), 'no values in journal');
    } finally { console.log = orig; }
  });

  it('country not exact: seated once, cascade settle waited before division', async () => {
    const { h, state } = statefulHandler({ countryExact: false });
    const failed = [];
    await h._fillAddressSection('birthPlace', BD, failed);
    assert.deepEqual(failed, []);
    assert.equal(state.seats.filter((l) => l === 'দেশ').length, 1);
    assert.ok(state.sigPolls >= 2, 'settle polled until stable signature');
    assert.ok(state.seats.indexOf('দেশ') < state.seats.indexOf('বিভাগ'));
  });
});
