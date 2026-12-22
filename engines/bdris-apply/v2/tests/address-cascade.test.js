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
