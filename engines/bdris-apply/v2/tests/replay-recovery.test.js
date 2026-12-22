/**
 * Replay recovery (2026-12-22 live) — mock only, fixture values.
 * Deploy cleared the engine session; code-send replayed from
 * step 1, S1 Next clicked, parents anchor never appeared, reason
 * "...-এর পর পরের ধাপের ঘর দেখা যায়নি". Fresh recovery never ran:
 * _isPageMissingFailure looked for "পরের ধাপ আসেনি". Validation
 * text was never read on that path, anchor wait was 8s, journal
 * had no method/step/probe.
 * Run: node --test engines/bdris-apply/v2/tests/replay-recovery.test.js
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { StepHandler } = require('../services/StepHandler');

function clickHandler(errors) {
  const waits = [];
  const progress = [];
  const cand = {
    isVisible: async () => true,
    boundingBox: async () => ({ y: 100 }),
    evaluate: async () => '"পরবর্তী" @person',
    isEnabled: async () => true,
    waitFor: async () => {},
  };
  const page = {
    locator: () => ({ count: async () => 1, nth: () => cand }),
    waitForTimeout: async () => {},
    waitForFunction: async () => {},
    url: () => 'https://example.invalid/form',
    evaluate: async () => '',
  };
  const h = new StepHandler({ page }, {
    emit: (ev, msg) => progress.push(String((msg && msg.message) || msg || '')),
    pageTiming: { heartbeatMs: 10000 },
  });
  h._robustClick = async () => true;
  h._waitVisible = async (sels, ms) => { waits.push(ms); return null; };
  h._detectValidationBlock = async () => ({ blocked: errors.length > 0, errors });
  return { h, waits, progress };
}

const DRAFT = {
  email: 'test@example.com', phone: '01900000000', relation: 'SELF',
  s0: { addressType: 'BIRTHPLACE' },
  s1: { firstNameBn: 'Fixture', dob: '2006-01-01' },
  s2: { father: { nameBn: 'Fixture Father' }, mother: { nameBn: 'Fixture Mother' } },
  s2b: { perm: {} },
  docs: [
    { name: 'a.jpg', docType: '40', base64: 'AAAA' },
    { name: 'b.jpg', docType: '41', base64: 'BBBB' },
  ],
};

function prepHandler(stepImpl) {
  const state = { contactVisible: false, fresh: false, freshPages: 0, order: [], clicks: [] };
  const fakePage = () => ({
    evaluate: async (fn, arg) => {
      const prev = global.document;
      const phoneEl = { value: '01900000000', offsetParent: null, getClientRects: () => [] };
      global.document = {
        querySelector: (sel) => (String(sel).includes('#phone') ? phoneEl : null),
        querySelectorAll: () => [], body: { innerText: '' },
      };
      try { return await fn(arg); } finally { global.document = prev; }
    },
    waitForTimeout: async () => {},
    reload: async () => {},
  });
  const nav = { page: fakePage() };
  const h = new StepHandler(nav, {
    emit: () => {},
    pageTiming: { contactAnchorMs: 30000, recoveryAnchorMs: 30000, heartbeatMs: 10000, reloadMs: 1000 },
  });
  h._waitVisible = async (sels) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => s.includes('email'))) return state.contactVisible ? { anchor: true } : null;
    if (list.some((s) => s.includes('ওটিপি পাঠান'))) return { button: true };
    return null;
  };
  h._typeInto = async () => ({ ok: true });
  h._robustClick = async (t, label) => { state.clicks.push(label || ''); return true; };
  h._waitOtpEvidence = async () => ({ ok: true, note: 'mock' });
  h._detectSiteStep = async () => ({
    step: 1,
    probe: { contact: false, docs: false, start: true, form: true, bodyLen: 500 },
  });
  nav.createFreshPage = async () => { state.freshPages += 1; state.fresh = true; return fakePage(); };
  nav.gotoForm = async () => {};
  for (const m of ['submitS0', 'submitS1', 'submitS2', 'submitS2B', 'submitS3']) {
    h[m] = async (a) => {
      state.order.push(m);
      const r = stepImpl(m, state);
      if (r) return r;
      if (m === 'submitS3') state.contactVisible = true;
      return { ok: true };
    };
  }
  return { h, state };
}

describe('replay recovery', () => {
  it('page-missing classification: live phrase + code, validation never', () => {
    const { h } = clickHandler([]);
    assert.strictEqual(h._isPageMissingFailure({
      reason: 'পরবর্তী (ধাপ ২): "পরবর্তী (ধাপ ২)"-এর পর পরের ধাপের ঘর দেখা যায়নি',
    }), true);
    assert.strictEqual(h._isPageMissingFailure({ code: 'NEXT_ANCHOR_MISSING' }), true);
    assert.strictEqual(h._isPageMissingFailure({
      code: 'NEXT_VALIDATION_BLOCKED',
      reason: 'ওয়ার্ড — অনুগ্রহ করে ঘরটি পূরণ করুন! পরের ধাপের ঘর দেখা যায়নি',
    }), false, 'named validation must never fresh-replay');
    assert.strictEqual(h._isPageMissingFailure({ code: 'DOCS_NEXT_BLOCKED' }), false);
  });

  it('anchor missing + validation: named field, instruction filtered, 20s heartbeat wait', async () => {
    const { h, waits, progress } = clickHandler([
      { text: 'আবেদনপত্রটি সাবমিট করার পূর্বে সকল তথ্য ঠিক আছে কিনা দেখে নিন ও আবেদনকারীকে দেখান।', field: '', label: '' },
      { text: 'অনুগ্রহ করে ঘরটি পূরণ করুন!', field: 'birthPlaceWardInPaurasavaOrUnion', label: 'ওয়ার্ড' },
    ]);
    const out = await h._clickNextAndWait('পরবর্তী (ধাপ ২)', {
      nextAnchor: ['#fatherBrn'], nextAnchorMs: 20000,
    });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.code, 'NEXT_VALIDATION_BLOCKED');
    assert.strictEqual(out.field, 'ওয়ার্ড');
    assert.ok(out.reason.includes('ওয়ার্ড — অনুগ্রহ করে ঘরটি পূরণ করুন!'), out.reason);
    assert.ok(!out.reason.includes('সাবমিট করার পূর্বে'), 'instruction is never the reason');
    assert.deepStrictEqual(waits, [10000, 10000], '20s in heartbeat chunks');
    assert.ok(progress.some((m) => m.includes('সার্ভার ধীর')), progress.join(' | '));
    assert.strictEqual(h._isPageMissingFailure(out), false);
  });

  it('anchor missing, only stale instruction/duplicate: page-missing, modal hook before wait', async () => {
    const { h } = clickHandler([
      { text: 'আবেদনপত্রটি সাবমিট করার পূর্বে সকল তথ্য ঠিক আছে কিনা দেখে নিন।', field: '', label: '' },
      { text: 'এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে', field: 'fatherBrn', label: '' },
    ]);
    const order = [];
    const origWait = h._waitVisible;
    h._waitVisible = async (...a) => { order.push('wait'); return origWait(...a); };
    const out = await h._clickNextAndWait('পরবর্তী (ধাপ ২)', {
      nextAnchor: ['#fatherBrn'], nextAnchorMs: 20000,
      onAfterClick: async () => { order.push('modal'); },
    });
    assert.strictEqual(out.code, 'NEXT_ANCHOR_MISSING');
    assert.strictEqual(h._isPageMissingFailure(out), true);
    assert.strictEqual(order[0], 'modal', 'modal dismissed before anchor wait');
  });

  it('live shape: S1 anchor-missing in replay -> one fresh session same press, sends once', async () => {
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      const { h, state } = prepHandler((m, st) => {
        if (!st.fresh && m === 'submitS1') {
          return {
            ok: false,
            failed: [{
              field: 'পরবর্তী (ধাপ ২)', code: 'NEXT_ANCHOR_MISSING',
              reason: '"পরবর্তী (ধাপ ২)"-এর পর পরের ধাপের ঘর দেখা যায়নি',
            }],
          };
        }
        return null;
      });
      const out = await h.submitS4Prep({ ...DRAFT });
      assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
      assert.strictEqual(out.otpSent, true);
      assert.strictEqual(state.freshPages, 1, 'exactly one fresh session');
      assert.strictEqual(state.clicks.filter((c) => c.includes('ওটিপি')).length, 1, 'one send click');
      const failLog = logs.find((l) => l.startsWith('S4PREP-REPLAY-FAIL:'));
      assert.ok(failLog, logs.join('\n'));
      const parsed = JSON.parse(failLog.slice('S4PREP-REPLAY-FAIL: '.length));
      assert.strictEqual(parsed.method, 'submitS1');
      assert.strictEqual(parsed.code, 'NEXT_ANCHOR_MISSING');
      assert.strictEqual(parsed.stepAfter, 1);
      assert.ok(parsed.probe && parsed.probe.form === true);
      assert.ok(!failLog.includes('01900000000'), 'no phone in journal');
    } finally { console.log = origLog; }
  });

  it('validation in replay: named reason stands, no fresh session, no send', async () => {
    const { h, state } = prepHandler((m) => {
      if (m === 'submitS1') {
        return {
          ok: false,
          failed: [{
            field: 'ওয়ার্ড', code: 'NEXT_VALIDATION_BLOCKED',
            reason: 'ওয়ার্ড — অনুগ্রহ করে ঘরটি পূরণ করুন!',
          }],
        };
      }
      return null;
    });
    const out = await h.submitS4Prep({ ...DRAFT });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.otpSent, false);
    assert.strictEqual(state.freshPages, 0, 'data error never fresh-replays');
    assert.ok(JSON.stringify(out.failed).includes('ওয়ার্ড — অনুগ্রহ করে ঘরটি পূরণ করুন!'),
      JSON.stringify(out.failed));
    assert.strictEqual(state.clicks.filter((c) => c.includes('ওটিপি')).length, 0);
  });

  it('keepalive: draft save touches session; contact anchor wait not shortened without proof', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const saveBlock = server.slice(server.indexOf("socket.on('SAVE_DRAFT'"));
    assert.ok(saveBlock.slice(0, 600).includes('sessionManager.touch(sessionId)'),
      'own-flow draft save keeps bot session alive');
    const { h } = clickHandler([]);
    assert.strictEqual(h._pageTiming.contactAnchorMs, 30000,
      '30s anchor wait kept: fresh/dead session not provable at prep entry');
  });
});
