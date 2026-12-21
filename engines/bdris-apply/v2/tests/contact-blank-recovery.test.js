/**
 * CONTACT-BLANK (2026-12-21) — mock only, fixture values only.
 * Live shape: adult born 2006 (pre-2013, parent names only),
 * relation নিজ, documents 40+41, code-send pressed on a slow
 * BDRIS day; the bot page had NO step fields and the user got
 * "পেজ পাওয়া যায়নি (কোনো ধাপের ঘরই দেখা যাচ্ছে না)" +
 * "পুনঃচেষ্টা — submitS0 ব্যর্থ" under a "তথ্যগুলো ঠিক করুন" heading.
 * Root cause: _ensureBasisStep passes a blank page, so submitS0's
 * self-repair never ran; the replay then dropped the step's real
 * failed[] reason. Now: generous heartbeat waits, one reload,
 * S0 blank repair, bounded fresh-session replay of the exact
 * draft, never after a send click, honest server failure.
 * Run: node --test engines/bdris-apply/v2/tests/contact-blank-recovery.test.js
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { StepHandler } = require('../services/StepHandler');

function fakePage(state) {
  const phoneEl = { value: '01900000000', offsetParent: null, getClientRects: () => [] };
  const doc = {
    querySelector: (sel) => (String(sel).includes('#phone') ? phoneEl : null),
    querySelectorAll: () => [],
    body: { innerText: '' },
  };
  return {
    evaluate: async (fn, arg) => {
      const prev = global.document;
      global.document = doc;
      try { return await fn(arg); } finally { global.document = prev; }
    },
    waitForTimeout: async () => {},
    reload: async () => {
      state.reloads += 1;
      if (state.reloadThrows) throw new Error('page.reload: Target closed');
      if (state.reloadLoadsContact) state.contactVisible = true;
    },
  };
}

const DRAFT = {
  email: 'test@example.com', phone: '01900000000', relation: 'SELF',
  s0: { addressType: 'BIRTHPLACE' },
  s1: { firstNameBn: 'Fixture', dob: '2006-01-01' },
  s2: { father: { nameBn: 'Fixture Father', nameEn: 'Fixture` Father' }, mother: { nameBn: 'Fixture Mother' } },
  s2b: { perm: {} },
  docs: [
    { name: 'a.jpg', docType: '40', base64: 'AAAA' },
    { name: 'b.jpg', docType: '41', base64: 'BBBB' },
  ],
};

function make(state) {
  Object.assign(state, {
    contactVisible: false, siteStep: 0, reloads: 0, freshPages: 0,
    gotoForms: 0, clicks: [], progress: [], order: [], args: {},
    probe: { contact: false, docs: false, start: false, form: false, bodyLen: 500 },
    ...state,
  });
  const nav = { page: fakePage(state) };
  const h = new StepHandler(nav, {
    emit: (ev, msg) => state.progress.push(String((msg && msg.message) || msg || '')),
    pageTiming: { contactAnchorMs: 30000, recoveryAnchorMs: 30000, heartbeatMs: 10000, reloadMs: 1000 },
  });
  h._waitVisible = async (sels) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => s.includes('#email') || s.includes('email'))) {
      if (state.slowChunks > 0) { state.slowChunks -= 1; return null; }
      return state.contactVisible ? { anchor: true } : null;
    }
    if (list.some((s) => s.includes('ওটিপি পাঠান') || s.includes('sendOtp'))) return { button: true };
    return null;
  };
  h._typeInto = async () => ({ ok: true });
  h._robustClick = async (t, label) => { state.clicks.push(label || ''); return true; };
  h._waitOtpEvidence = async () => ({ ok: true, note: 'mock' });
  h._detectSiteStep = async () => ({ step: state.siteStep, probe: state.probe });
  nav.createFreshPage = async () => { state.freshPages += 1; state.fresh = true; return fakePage(state); };
  nav.gotoForm = async () => {
    state.gotoForms += 1;
    if (state.gotoThrows) throw new Error('form content not loaded');
  };
  for (const m of ['submitS0', 'submitS1', 'submitS2', 'submitS2B', 'submitS3']) {
    h[m] = async (a) => {
      state.order.push(m); state.args[m] = a;
      if (state.stepImpl) return state.stepImpl(m, a, state);
      if (m === 'submitS3') state.contactVisible = true;
      return { ok: true };
    };
  }
  return { h, state, nav };
}
const pageMissingS0 = () => ({ ok: false, step: 1, failed: [{ field: 'আবেদনের ভিত্তি', code: 'BDRIS_PAGE_NOT_LOADED', reason: 'সরকারি সাইটের ফর্ম আসেনি' }] });

describe('contact-blank recovery', () => {
  it('blank page, one reload loads contact: no replay, one send', async () => {
    const { h, state } = make({ reloadLoadsContact: true });
    const out = await h.submitS4Prep({ ...DRAFT });
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(out.otpSent, true);
    assert.strictEqual(state.reloads, 1);
    assert.deepStrictEqual(state.order, [], 'seated page must not be replayed');
    assert.strictEqual(state.freshPages, 0);
    assert.strictEqual(state.clicks.filter((c) => c.includes('ওটিপি')).length, 1);
  });

  it('dead session: fresh context replays exact pre-2013 draft + 40/41, then sends once', async () => {
    const { h, state } = make({
      reloadThrows: true,
      stepImpl: (m, a, st) => {
        if (!st.fresh && m === 'submitS0') return pageMissingS0();
        if (m === 'submitS3') st.contactVisible = true;
        return { ok: true };
      },
    });
    const out = await h.submitS4Prep({ ...DRAFT });
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(out.otpSent, true);
    assert.strictEqual(out.s4prepReplay.replayed, 'fresh-session');
    assert.strictEqual(state.freshPages, 1);
    assert.deepStrictEqual(state.order.slice(-5),
      ['submitS0', 'submitS1', 'submitS2', 'submitS2B', 'submitS3']);
    // Pre-2013 shape: DOB rides along, no parent BRN assumed/invented.
    assert.strictEqual(state.args.submitS2.applicantDob, '2006-01-01');
    assert.ok(!JSON.stringify(state.args.submitS2).includes('ubrn'));
    assert.strictEqual(state.args.submitS2.father.nameEn, 'Fixture` Father', 'backtick exact');
    assert.deepStrictEqual(state.args.submitS3.docs.map((d) => d.docType), ['40', '41']);
    assert.strictEqual(state.args.submitS3.relation, 'SELF');
    assert.strictEqual(state.clicks.filter((c) => c.includes('ওটিপি')).length, 1);
  });

  it('slow page inside the generous wait: heartbeat progress, no recovery', async () => {
    const { h, state } = make({ slowChunks: 2, contactVisible: true });
    const out = await h.submitS4Prep({ ...DRAFT });
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.ok(state.progress.some((m) => m.includes('সার্ভার ধীর')), state.progress.join(' | '));
    assert.ok(!state.progress.join(' ').toLowerCase().includes('captcha'));
    assert.strictEqual(state.reloads, 0);
    assert.strictEqual(state.freshPages, 0);
  });

  it('truly down: bounded 2 fresh attempts, honest server failure, no data blame, no send', async () => {
    const { h, state } = make({
      reloadThrows: true, gotoThrows: true,
      stepImpl: (m) => (m === 'submitS0' ? pageMissingS0() : { ok: true }),
    });
    const out = await h.submitS4Prep({ ...DRAFT });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.otpSent, false);
    assert.strictEqual(out.code, 'CONTACT_ANCHORS_MISSING');
    assert.strictEqual(state.freshPages, 2, 'exactly the bound, never a loop');
    assert.strictEqual(out.failed[0].engineFailure, true);
    assert.match(out.failed[0].reason, /আপনার তথ্যের ভুল নয়/);
    assert.match(out.message, /সরকারি সাইট/);
    assert.ok(!JSON.stringify(out.failed).includes('submitS0 ব্যর্থ'), 'real reason, not the bare method name');
    assert.strictEqual(state.clicks.filter((c) => c.includes('ওটিপি')).length, 0);
  });

  it('data error is never re-filed in a fresh session', async () => {
    const { h, state } = make({
      stepImpl: (m) => (m === 'submitS1'
        ? { ok: false, failed: [{ field: 'জন্ম তারিখ', reason: 'তারিখটি মিলছে না' }] }
        : { ok: true }),
    });
    const out = await h.submitS4Prep({ ...DRAFT });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(state.freshPages, 0);
    assert.ok(JSON.stringify(out.failed).includes('তারিখটি মিলছে না'), 'step real reason survives');
  });

  it('OTP already clicked (proven or ambiguous): recovery refuses, never re-sends', async () => {
    const { h, state } = make({});
    h._otpSendClicked = true;
    const r = await h._freshReplayToContact({ ...DRAFT });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'OTP_SEND_ALREADY_CLICKED');
    assert.strictEqual(state.freshPages, 0);
    assert.deepStrictEqual(state.order, []);
  });

  it('submitS0 blank page opens the form itself (root cause)', async () => {
    const { h, state } = make({});
    delete h.submitS0; // restore prototype method
    let radioWaits = 0;
    h._ensureBasisStep = async () => ({ ok: true }); // blank page passes the gate
    h._waitVisible = async () => null; // no embassy checkbox
    h._waitVisibleHeartbeat = async (sels) => {
      const list = Array.isArray(sels) ? sels : [sels];
      if (list.some((s) => s.includes('officeAddressType'))) {
        radioWaits += 1;
        return state.gotoForms ? { check: async () => {} } : null;
      }
      return { anchor: true }; // person step advanced
    };
    h._clickNextAndWait = async () => ({ ok: true });
    h.page.evaluate = async () => true;
    const out = await h.submitS0({ addressType: 'BIRTHPLACE' });
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(state.gotoForms, 1, 'blank page must trigger the form navigation');
    assert.strictEqual(radioWaits, 2);
  });

  it('frontend: engine failure is never data blame (no heading at all); timeouts wired', () => {
    const root = path.join(__dirname, '..', '..', '..', '..');
    const html = fs.readFileSync(path.join(root, 'frontend/bdris-apply.html'), 'utf8');
    assert.match(html, /function isEngineFailure/);
    assert.ok(!html.includes('অনুগ্রহ করে নিচের তথ্যগুলো ঠিক করুন:<ul>'), 'premium errors: no fix-your-fields heading for a blank page');
    assert.match(html, /সরকারি সাইটের ফর্ম খোলা যায়নি/);
    assert.match(html, /showFail\(_failLines, isEngineFailure\(failed\)\)/);
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(server.includes("['SUBMIT_S4_PREP', 'submitS4Prep', 600000]"));
    assert.ok(server.includes("['SUBMIT_S0', 'submitS0', 180000]"));
    assert.match(server, /CONTACT-BLANK: step commands get the same fresh-page/);
  });
});
