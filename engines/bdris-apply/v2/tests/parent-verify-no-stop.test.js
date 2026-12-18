'use strict';
/**
 * Parent-verify NO-STOP (2026-12-18) — synthetic only, no live/OTP/
 * login/payment/real data. Real 17-digit BRN+DOB present => verify
 * outcome alone never hard-gates; legitimate Next always attempted,
 * BDRIS decides. Missing/invalid required data still stops pre-Next.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { StepHandler, isDuplicateRecordText } = require('../services/StepHandler');
const { toStepAck, translateProgressEmit } = require('../core/stepAck');

const FBRN = '12345678901234567';
const MBRN = '12345678901234568';

function harness(opts = {}) {
  const events = [];
  const calls = { next: 0, verify: { 0: 0, 1: 0 }, typed: [], dates: [] };
  const page = {
    waitForTimeout: async () => {},
    evaluate: async () => ({ fBn: '', fEn: '', mBn: '', mEn: '' }),
  };
  const h = new StepHandler({ page }, { emit: (ev, p) => events.push([ev, p]) });
  h._ensureSiteStep = async () => ({ ok: true });
  h._typeInto = async (sels, value, label) => {
    calls.typed.push({ label, value });
    if (opts.failFill && opts.failFill.test(label)) return { ok: false, field: label, reason: label + ' বসেনি' };
    return { ok: true };
  };
  h._typeMaskedDate = async (sels, value, label) => { calls.dates.push({ label, value }); return { ok: true }; };
  h._selectFirstMatch = async () => ({ ok: true });
  h._dismissNotices = async () => false;
  h._readParentLanded = opts.landed || (async () => ({ brn: FBRN, dob: '01/01/1980' }));
  const seq = opts.verify || { 0: [{ verified: true }], 1: [{ verified: true }] };
  h._clickVerify = async (index) => {
    calls.verify[index]++;
    const q = seq[index] || [{ verified: true }];
    const v = q.length > 1 ? q.shift() : q[0];
    if (v instanceof Error) throw v;
    return v;
  };
  h._clickNextAndWait = async () => { calls.next++; return opts.next || { ok: true }; };
  h._detectValidationBlock = opts.detect || (async () => ({ blocked: false }));
  // advanced by default: parents gone, address anchor present
  h._waitVisible = async (sels) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => /permAddr|prsntAddr/.test(String(s)))) return { fill: async () => {} };
    return opts.advanced === false ? { fill: async () => {} } : null;
  };
  return { h, events, calls };
}

const args = (dob = '2020-01-01', over = {}) => ({
  applicantDob: dob,
  father: { nameBn: 'পিতা', nameEn: 'Father', brn: FBRN, dob: '1980-01-01', ...(over.father || {}) },
  mother: { nameBn: 'মাতা', nameEn: 'Mother', brn: MBRN, dob: '1982-02-02', ...(over.mother || {}) },
});

describe('progress translator + ack contract', () => {
  it('string and meta PROGRESS become BOT_STATUS; other events untouched', () => {
    const out = [];
    const emit = translateProgressEmit((ev, p) => out.push([ev, p]), 'SUBMIT_S2');
    emit('PROGRESS', '🔄 ধাপ ৩');
    emit('PROGRESS', { message: '⚠ x', parent: 'father', verifyState: 'inconclusive', reason: 'r', brn: FBRN });
    emit('BOT_STATUS', { status: 'COMPLETED', ackNum: '1' });
    emit('PROGRESS', { message: 'y', parent: 'uncle' });
    assert.deepStrictEqual(out[0], ['BOT_STATUS', { status: 'PROGRESS', message: '🔄 ধাপ ৩', op: 'SUBMIT_S2' }]);
    assert.deepStrictEqual(out[1], ['BOT_STATUS', { status: 'PROGRESS', message: '⚠ x', op: 'SUBMIT_S2', parent: 'father', verifyState: 'inconclusive', reason: 'r' }]);
    assert.deepStrictEqual(out[2], ['BOT_STATUS', { status: 'COMPLETED', ackNum: '1' }]);
    assert.strictEqual(out[3][1].parent, undefined);
  });
  it('stepAck passes verifyState and preserves null status/reason', () => {
    const ack = toStepAck({ ok: true, step: 4, verifyStatus: { father: null, mother: true },
      verifyState: { father: 'inconclusive', mother: 'verified' }, verifyReason: { father: 'r', mother: null } });
    assert.strictEqual(ack.verifyStatus.father, null);
    assert.deepStrictEqual(ack.verifyState, { father: 'inconclusive', mother: 'verified' });
    assert.strictEqual(ack.verifyReason.father, 'r');
  });
});

describe('verify never own hard gate when real BRN+DOB present', () => {
  it('success: verified/verified, Next once', async () => {
    const { h, calls } = harness();
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, true);
    assert.deepStrictEqual(out.verifyState, { father: 'verified', mother: 'verified' });
    assert.strictEqual(calls.next, 1);
  });

  it('timeout/inconclusive: null not false, no second 15s press, Next attempted, site advance wins', async () => {
    const { h, calls, events } = harness({ verify: {
      0: [{ verified: null, kind: 'timeout', reason: 'ফলাফল সময়মতো পাওয়া যায়নি' }],
      1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.verifyStatus.father, null);
    assert.strictEqual(out.verifyState.father, 'inconclusive');
    assert.strictEqual(calls.verify[0], 1);
    assert.strictEqual(calls.next, 1);
    assert.deepStrictEqual(out.failed, []);
    const meta = events.map(([, p]) => p).find((p) => p && p.parent === 'father' && p.verifyState);
    assert.strictEqual(meta.verifyState, 'inconclusive');
    assert.ok(!JSON.stringify(events).includes(FBRN), 'no BRN value on progress wire');
  });

  it('button missing: one bounded retry, still inconclusive, Next attempted', async () => {
    const { h, calls } = harness({ verify: {
      0: [{ verified: null, missing: true, kind: 'missing', reason: 'Verify নিয়ন্ত্রণ পাওয়া যায়নি' }],
      1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.verifyStatus.father, null);
    assert.strictEqual(out.verifyState.father, 'inconclusive');
    assert.strictEqual(calls.verify[0], 2, 'exactly one retry');
    assert.strictEqual(calls.next, 1);
  });

  it('session/feedback throw: unreachable, no crash, Next attempted, no fake verified', async () => {
    const { h, calls } = harness({ verify: { 0: [new Error('page closed')], 1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.verifyStatus.father, null);
    assert.strictEqual(out.verifyState.father, 'unreachable');
    assert.strictEqual(calls.next, 1);
  });

  it('mismatch with landed data: no repeated pressing, reason kept (identifiers scrubbed), Next attempted', async () => {
    const { h, calls } = harness({ verify: {
      0: [{ verified: false, reason: `No birth record found ${FBRN} 01/01/1980` }],
      1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, true, 'site advanced; verify alone does not block');
    assert.strictEqual(out.verifyStatus.father, false);
    assert.strictEqual(out.verifyState.father, 'mismatch');
    assert.match(out.verifyReason.father, /No birth record found/);
    assert.ok(!out.verifyReason.father.includes(FBRN));
    assert.strictEqual(calls.verify[0], 1);
    assert.strictEqual(calls.next, 1);
  });

  it('empty landing: exact same BRN/DOB refilled once + retry once', async () => {
    const { h, calls } = harness({
      landed: async () => ({ brn: '', dob: '' }),
      verify: { 0: [{ verified: null, kind: 'timeout', reason: 't' }, { verified: true }],
                1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.verifyState.father, 'verified');
    assert.strictEqual(calls.verify[0], 2);
    assert.strictEqual(calls.typed.filter((t) => t.label === 'পিতা-এর BRN' && t.value === FBRN).length, 2);
    assert.strictEqual(calls.dates.filter((t) => t.label === 'পিতা-এর জন্ম তারিখ' && t.value === '01/01/1980').length, 2);
  });

  it('genuine BDRIS block after Next: real reason, blocked, no fake success/verified', async () => {
    const reason = 'সাইট এগোতে দিচ্ছে না — Father birth record not verified [father.ubrn]';
    const { h, calls } = harness({
      detect: async () => ({ blocked: true, reason }),
      verify: { 0: [{ verified: null, kind: 'timeout', reason: 't' }], 1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(calls.next, 1);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.blocked, true);
    assert.strictEqual(out.reason, reason);
    assert.strictEqual(out.verifyStatus.father, null);
    assert.strictEqual(out.verifyState.father, 'inconclusive');
    assert.strictEqual(out.verifyUncertain, true);
  });

  it('fill failure: Next still attempted, but advanced proof refuses success (integrity)', async () => {
    const { h, calls } = harness({ failFill: /নাম \(English\)/ });
    const out = await h.submitS2(args());
    assert.strictEqual(calls.next, 1);
    assert.strictEqual(out.ok, false);
    assert.ok(out.failed.length > 0);
  });
});

describe('2013 logic unchanged', () => {
  for (const dob of ['2013-01-01', '2013-12-31', '2014-01-01', '2026-01-01']) {
    it(`${dob}: non-exempt, verify attempted, inconclusive still reaches Next`, async () => {
      const { h, calls } = harness({ verify: {
        0: [{ verified: null, kind: 'timeout', reason: 't' }], 1: [{ verified: true }] } });
      const out = await h.submitS2(args(dob));
      assert.strictEqual(out.ok, true);
      assert.strictEqual(calls.verify[0], 1);
      assert.strictEqual(calls.next, 1);
    });
  }
  it('missing BRN: hard stop, NO Next, state missing', async () => {
    const { h, calls } = harness();
    const out = await h.submitS2(args('2013-01-01', { mother: { brn: '' } }));
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.blocked, true);
    assert.strictEqual(out.verifyState.mother, 'missing');
    assert.strictEqual(out.verifyStatus.mother, false);
    assert.strictEqual(calls.next, 0);
  });
  it('invalid BRN / missing parent DOB: hard stop, NO Next', async () => {
    for (const over of [{ father: { brn: '123' } }, { father: { dob: '' } }]) {
      const { h, calls } = harness();
      const out = await h.submitS2(args('2020-01-01', over));
      assert.strictEqual(out.verifyState.father, 'missing');
      assert.strictEqual(calls.next, 0);
    }
  });
  it('pre-2013: skipped-pre2013 unchanged, no verify', async () => {
    const { h, calls } = harness();
    h._readSiteApplicantDob = async () => null;
    h._relaxParentBrnGate = async () => 'ok';
    let waits = 0;
    const orig = h._waitVisible;
    h._waitVisible = async (sels) => { waits++; return waits <= 2 ? { fill: async () => {} } : orig(sels); };
    const out = await h.submitS2(args('2012-12-31'));
    assert.deepStrictEqual(out.verifyStatus, { father: 'skipped-pre2013', mother: 'skipped-pre2013' });
    assert.deepStrictEqual(out.verifyState, { father: 'skipped-pre2013', mother: 'skipped-pre2013' });
    assert.strictEqual(calls.verify[0] + calls.verify[1], 0);
  });
});

describe('exact data preservation', () => {
  it('Bangla digits normalised (format only); single/cinno/dot parent names not altered or doubled', async () => {
    const { h, calls } = harness({ verify: {
      0: [{ verified: null, kind: 'timeout', reason: 't' }], 1: [{ verified: false, reason: 'No record' }] } });
    const data = args('2020-01-01', {
      father: { brn: '১২৩৪৫৬৭৮৯০১২৩৪৫৬৭', nameBn: 'রহিম`', nameEn: 'Rahim`' },
      mother: { nameBn: 'মোছা. ফাতেমা', nameEn: 'Mst. Fatema' },
    });
    const before = JSON.stringify(data);
    const out = await h.submitS2(data);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(JSON.stringify(data), before, 'draft data never mutated (cinno/dot kept for final step)');
    assert.strictEqual(calls.typed.find((t) => t.label === 'পিতা-এর BRN').value, FBRN);
    // Existing transitName rule: BDRIS transit is backtick/dot-free,
    // letters exact, single name once — never doubled/substituted.
    assert.strictEqual(calls.typed.find((t) => t.label === 'পিতা-এর নাম (English)').value, 'Rahim');
    assert.strictEqual(calls.typed.find((t) => t.label === 'মাতা-এর নাম (English)').value, 'Mst Fatema');
  });
});

describe('replay uncertainty', () => {
  it('advanced uncertain S2 (ok) flows through replay; verifyUncertain+gone also continues', async () => {
    const { h } = harness();
    h.submitS2 = async () => ({ ok: false, blocked: true, verifyUncertain: true, message: 'uncertain' });
    h.submitS2B = async () => ({ ok: true });
    h.submitS3 = async () => ({ ok: true });
    const out = await h._replayToContact(3, { s2: {}, s1: { dob: '2020-01-01' } });
    assert.strictEqual(out.ok, true);
  });
});

describe('duplicate / multiple-records verify error (2026-12-18)', () => {
  const DUP = 'Error! এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে';
  it('exact wording recognised narrowly; mismatch/success never match', () => {
    assert.strictEqual(isDuplicateRecordText(DUP), true);
    assert.strictEqual(isDuplicateRecordText(DUP + ' ' + FBRN), true);
    assert.strictEqual(isDuplicateRecordText('রেকর্ড পাওয়া যায়নি'), false);
    assert.strictEqual(isDuplicateRecordText('যাচাই সফল'), false);
    assert.strictEqual(isDuplicateRecordText(''), false);
  });
  for (const [who, seq, key] of [
    ['father', { 0: [{ verified: null, kind: 'duplicate', reason: DUP + ' ' + FBRN }], 1: [{ verified: true }] }, 'father'],
    ['mother', { 0: [{ verified: true }], 1: [{ verified: null, kind: 'duplicate', reason: DUP }] }, 'mother'],
    ['both', { 0: [{ verified: null, kind: 'duplicate', reason: DUP }], 1: [{ verified: null, kind: 'duplicate', reason: DUP }] }, null],
  ]) {
    it(who + ': quiet non-gating, one verify press, Next attempted, no false verified', async () => {
      const { h, calls, events } = harness({ verify: seq });
      const out = await h.submitS2(args());
      assert.strictEqual(out.ok, true, 'site advance wins');
      assert.strictEqual(calls.next, 1);
      assert.strictEqual(calls.verify[0], 1, 'no repeat verify loop');
      assert.strictEqual(calls.verify[1], 1, 'no repeat verify loop');
      for (const k of key ? [key] : ['father', 'mother']) {
        assert.strictEqual(out.verifyState[k], 'duplicate');
        assert.strictEqual(out.verifyStatus[k], null, 'never true, never mismatch-false');
        assert.match(out.verifyReason[k], /একাধিক জন্মের রেকর্ড/);
      }
      assert.ok(!JSON.stringify(events).includes(FBRN), 'identifier scrubbed from wire');
      assert.ok(events.some(([, x]) => x && /তথ্য অপরিবর্তিত রেখে পরবর্তী/.test(x.message || '')), 'quiet progress, no dead-end banner');
    });
  }
  it('genuine Next block: duplicate real reason returned, no fake success', async () => {
    const { h, calls } = harness({ advanced: false, verify: {
      0: [{ verified: null, kind: 'duplicate', reason: DUP }], 1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.blocked, true);
    assert.strictEqual(calls.next, 1, 'Next was attempted');
    assert.match(out.reason, /একাধিক জন্মের রেকর্ড/);
    assert.match(out.reason, /তথ্য অপরিবর্তিত আছে/);
  });
  it('validation block carrying duplicate text: real reason, not fill-the-field copy', async () => {
    const { h } = harness({ detect: async () => ({ blocked: true, reason: 'সাইট এগোতে দিচ্ছে না — ' + DUP }),
      verify: { 0: [{ verified: null, kind: 'duplicate', reason: DUP }], 1: [{ verified: true }] } });
    const out = await h.submitS2(args());
    assert.strictEqual(out.ok, false);
    assert.match(out.message, /একাধিক জন্মের রেকর্ড/);
    assert.ok(!/ঘরটি পূরণ করে/.test(out.message));
  });
});
