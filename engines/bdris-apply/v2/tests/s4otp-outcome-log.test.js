'use strict';
/* S4OTP-OUTCOME + OTP-SEND-NET readable journal (2026-12-22).
   Live: a final SUBMIT_S4_OTP failed in ~18s with NO journal lines
   between EMIT and ACK (progress() is socket-only), and the prep
   OTP-SEND-NET line scrubbed JSON.stringify(seen), so the site's
   own 400 sentence reached the journal as '•••'. Now: exactly one
   S4OTP-OUTCOME line per final submit on every exit, and
   OTP-SEND-NET structured with the message scrubbed as TEXT.
   Synthetic only: fake page, fixture numbers, no live site, no
   real code, nothing submitted. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');
const { StepHandler } = require('../services/StepHandler');
const { scrubLogText, scrubLogReason } = require('../core/logScrub');
const handlerSrc = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');

const OTP = '123456';
const PHONE = '01712345678';
const BRN = '12345678901234567';
const ACK = '265370215';

function token(ref) {
  const head = `v1.u1.submit.${ref}.${Date.now()}`;
  return `${head}.${nodeCrypto.createHmac('sha256', 'test-secret-s4otp-log').update(head).digest('hex')}`;
}
// Same fake-page shape as submit-honesty.test.js.
function harness(opts = {}) {
  const state = { banners: opts.banners || [], errs: opts.errs || [], body: opts.body || '',
    otp: '', clicks: 0, polls: 0, emitted: [] };
  const vis = { offsetParent: {}, getClientRects: () => [{}] };
  const bannerEls = () => state.banners.map(t => ({ innerText: t, className: 'alert-success', id: '', querySelector: () => null, ...vis }));
  const otpEl = { get value() { return state.otp; }, innerText: '', ...vis };
  const doc = {
    body: { get innerText() { return [state.body, ...state.banners].filter(Boolean).join('\n'); } },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('alert-success')) return bannerEls();
      if (s.includes('text-danger')) return state.errs.map(t => ({ innerText: t, className: 'text-danger', querySelector: () => null, ...vis }));
      return [];
    },
    querySelector: (sel) => {
      const s = String(sel);
      if (s === '.alert-success') return bannerEls()[0] || null;
      if (s.includes('otp')) return otpEl;
      return null;
    },
  };
  const page = {
    evaluate: async (fn) => { const p = global.document; global.document = doc;
      try { return await fn(); } finally { global.document = p; } },
    waitForTimeout: async (ms) => { if (ms === 600) { state.polls++; if (opts.onPoll) opts.onPoll(state); } },
    waitForEvent: async () => null,
    screenshot: async () => Buffer.from('fakepng'),
    url: () => 'https://bdris.gov.bd/br/application',
  };
  const h = new StepHandler({ page }, { emit: (ev, p) => state.emitted.push({ ev, p }), userId: 'u1' });
  h._ensureOtpStep = async () => ({ ok: true });
  h._detectSubmitConfirm = async () => null;
  h._typeInto = async (sels, v) => { state.otp = String(v); return { ok: true }; };
  h._waitVisible = async (sels) => (String(sels).includes('PDF') ? null : { click: async () => {} });
  h._robustClick = async () => { state.clicks++; if (opts.onSubmit) opts.onSubmit(state); return true; };
  return { h, state };
}
async function capture(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.map(String).join(' '));
  try { return { value: await fn(), lines }; }
  finally { console.log = orig; }
}
function outcome(lines) {
  const hits = lines.filter(l => l.startsWith('S4OTP-OUTCOME:'));
  assert.equal(hits.length, 1, `exactly one outcome line, got ${hits.length}: ${lines.join(' | ')}`);
  return { line: hits[0], obj: JSON.parse(hits[0].slice('S4OTP-OUTCOME:'.length)) };
}
async function run(h, ref, extra = {}, before = null) {
  const prev = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-s4otp-log';
  const tok = token(ref);
  if (before) before(tok);
  try {
    const { value, lines } = await capture(() => h.submitS4({
      otp: OTP, _chargeToken: tok, s1: {}, s2: {}, s2b: {}, s3: {},
      s4prep: { phone: PHONE }, ...extra }));
    return { r: value, lines, tok };
  } finally {
    if (prev === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prev;
  }
}
const noSecrets = (line, tok) => {
  for (const v of [OTP, PHONE, BRN, ACK, tok].filter(Boolean)) {
    assert.ok(!line.includes(v), `journal line must never carry ${v.length}-char fixture value: ${line}`);
  }
};

describe('scrubLogReason: wording survives, identifiers do not', () => {
  it('keeps Bengali + English wording and short diagnostic numbers', () => {
    const bn = scrubLogReason('সাইটের সেন্ড-জবাব: 400 — এই মোবাইল নম্বরে আজ ৫ বার কোড পাঠানো হয়েছে, 180 মিনিট পর চেষ্টা করুন');
    assert.match(bn, /এই মোবাইল নম্বরে আজ ৫ বার কোড পাঠানো হয়েছে/);
    assert.match(bn, /400/); assert.match(bn, /180/);
    assert.match(scrubLogReason('Maximum OTP limit reached, document type 40/41'), /Maximum OTP limit reached, document type 40\/41/);
    assert.match(scrubLogReason('OTP সঠিক নয়'), /OTP সঠিক নয়/);
    assert.match(scrubLogReason('SUBMIT_OUTCOME_UNKNOWN officeAddressType'), /SUBMIT_OUTCOME_UNKNOWN officeAddressType/);
  });
  it('masks 6-digit codes (spaced too), 11/17-digit numbers, ack, dates, emails, tokens', () => {
    const s = scrubLogReason(`কোড ${OTP} বা 123 456, নম্বর ${PHONE} +8801712345678, BRN ${BRN}, আবেদন ${ACK}, জন্ম 2010-01-01, মেইল a.b@example.com, token=v1.u1.submit.ref9.1234567890.abcdef0123456789`);
    for (const v of [OTP, '123 456', PHONE, '8801712345678', BRN, ACK, '2010', 'a.b@example.com', 'abcdef0123456789']) {
      assert.ok(!s.includes(v), `${v} survived: ${s}`);
    }
    assert.match(s, /কোড/); assert.match(s, /আবেদন/);
    const bn = scrubLogReason('নম্বর ০১৭১২৩৪৫৬৭৮ কোড ১২৩৪৫৬');
    assert.ok(!/[০-৯]{4,}/.test(bn), bn);
    assert.ok(!scrubLogReason('id ABC1234567XY বাকি').includes('ABC1234567XY'));
  });
  it('scrubLogText is unchanged for its existing callers (quoted + JSON still mask whole)', () => {
    assert.equal(scrubLogText("fill('পরীক্ষা নাম')"), "fill('•••')");
    const j = scrubLogText(JSON.stringify([{ path: '/api/otp/sent', status: 400, msg: 'এই নম্বরে কোড গেছে' }]));
    assert.ok(!j.includes('কোড গেছে') && !j.includes('/api/otp/sent'), j);
    assert.match(scrubLogReason("fill('পরীক্ষা নাম') বাকি"), /fill\('•••'\) বাকি/,
      'quoted values (where names sit) stay masked in reasons too');
  });
});

describe('OTP-SEND-NET structured entries', () => {
  it('status + path + readable message; query, phone and code never carried', () => {
    const h = new StepHandler({ page: {} });
    const entries = h._otpSendNetLogEntries([
      { path: `/api/otp/sent?phone=${PHONE}`, status: 400,
        msg: `এই মোবাইল নম্বরে আজ ৫ বার কোড পাঠানো হয়েছে (${PHONE}, কোড ${OTP})` },
      { path: '/api/otp/sent', status: 200 },
    ]);
    assert.equal(entries[0].path, '/api/otp/sent');
    assert.equal(entries[0].status, 400);
    assert.match(entries[0].msg, /এই মোবাইল নম্বরে আজ ৫ বার কোড পাঠানো হয়েছে/);
    assert.deepEqual(entries[1], { path: '/api/otp/sent', status: 200 });
    const line = JSON.stringify(entries);
    assert.ok(!line.includes(PHONE) && !line.includes(OTP) && !line.includes('phone='), line);
    assert.deepEqual(h._otpSendNetLogEntries(null), []);
  });
  it('call site no longer JSON-scrubs (source)', () => {
    assert.ok(!handlerSrc.includes('scrubLogText(JSON.stringify(net.seen))'));
    assert.match(handlerSrc, /'OTP-SEND-NET:', JSON\.stringify\(this\._otpSendNetLogEntries\(net\.seen\)\)/);
  });
});

describe('S4OTP-OUTCOME: one line per exit class', () => {
  it('early gate: no page', async () => {
    const h = new StepHandler({ page: null }, { userId: 'u1' });
    const { lines } = await capture(() => h.submitS4({ otp: OTP }));
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'NO_PAGE'); assert.equal(obj.clicked, false);
    assert.equal(typeof obj.durationMs, 'number'); noSecrets(line);
  });
  it('early gate: charge token unverified, code never logged', async () => {
    const { h } = harness();
    const { lines } = await capture(() => h.submitS4({ otp: OTP, _chargeToken: 'bogus', s4prep: { phone: PHONE } }));
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'CHARGE_TOKEN_UNVERIFIED');
    assert.equal(obj.phoneTail, '5678'); noSecrets(line);
  });
  it('early gate: wrong-length code', async () => {
    const { h } = harness();
    const { lines, tok } = await run(h, 'log-len-1', { otp: '12345' });
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'OTP_LENGTH_INVALID'); assert.equal(obj.clicked, false);
    assert.ok(!line.includes('12345'), line); noSecrets(line, tok);
  });
  it('early gate: page not on the OTP step keeps its code', async () => {
    const { h } = harness();
    h._ensureOtpStep = async () => ({ ok: false, message: 'পেজ কোডের ধাপে নেই', pageState: {} });
    const { lines, tok } = await run(h, 'log-step-1');
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'BOT_PAGE_NOT_ON_OTP_STEP');
    assert.equal(obj.code, 'BOT_PAGE_NOT_ON_OTP_STEP');
    assert.match(obj.reason, /পেজ কোডের ধাপে নেই/); noSecrets(line, tok);
  });
  it('definitive: fresh site error named readably, flags true, no code/phone', async () => {
    const { h } = harness({ onSubmit: (s) => {
      s.errs = [`BDRIS: OTP সঠিক নয় — কোড ${OTP}, নম্বর ${PHONE}, BRN ${BRN}`]; } });
    const { r, lines, tok } = await run(h, 'log-fresh-1');
    assert.equal(r.ok, false);
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'DEFINITIVE_FAILURE');
    assert.equal(obj.definitive, true);
    assert.equal(obj.clicked, true); assert.equal(obj.submitClicks, 1); assert.equal(obj.clickOk, true);
    assert.equal(obj.freshError, true); assert.ok(obj.freshErrorCount >= 1);
    assert.equal(obj.confirmSeen, false);
    assert.match(obj.reason, /OTP সঠিক নয়/);
    assert.equal(obj.phoneTail, '5678'); noSecrets(line, tok);
  });
  it('unknown: silence is logged unknown, never definitive', async () => {
    const { h } = harness();
    const { r, lines, tok } = await run(h, 'log-unknown-1');
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN');
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'SUBMIT_OUTCOME_UNKNOWN');
    assert.equal(obj.unknown, true); assert.equal(obj.definitive, false);
    assert.equal(obj.clicked, true); assert.equal(obj.freshError, false);
    noSecrets(line, tok);
  });
  it('success: flags true, application number never in the line', async () => {
    const { h } = harness({ onSubmit: (s) => {
      s.banners = ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে']; s.body = `আবেদনপত্র নম্বর : ${ACK}`; } });
    const { r, lines, tok } = await run(h, 'log-success-1');
    assert.equal(r.ok, true);
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'SUCCESS'); assert.equal(obj.ok, true); assert.equal(obj.sawSuccess, true);
    noSecrets(line, tok);
  });
  it('confirm flags: warning seen + confirmed once, then success', async () => {
    const { h, state } = harness();
    let warned = false;
    h._detectSubmitConfirm = async () => (warned ? null : (warned = true, 'নিশ্চিত করুন'));
    h._confirmSubmitDialog = async () => {
      state.banners = ['আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে'];
      state.body = `আবেদনপত্র নম্বর : ${ACK}`; return true;
    };
    const { r, lines, tok } = await run(h, 'log-confirm-1');
    assert.equal(r.ok, true, JSON.stringify(r.failed || r.message));
    const { line, obj } = outcome(lines);
    assert.equal(obj.confirmSeen, true); assert.equal(obj.confirmClicked, true);
    assert.equal(obj.submitClicks, 1); noSecrets(line, tok);
  });
  it('exception: rethrown exact, one EXCEPTION line, exact code/token/phone redacted', async () => {
    let lines = [];
    const h2 = harness().h;
    const prev = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-secret-s4otp-log';
    const tok2 = token('log-exc-2');
    h2._ensureOtpStep = async () => {
      throw new Error(`page.fill timeout otp ${OTP} ১২৩৪৫৬ token ${tok2} phone ${PHONE} — সার্ভার ধীর`);
    };
    try {
      const c = await capture(async () => {
        await assert.rejects(() => h2.submitS4({ otp: OTP, _chargeToken: tok2, s4prep: { phone: PHONE } }), /page\.fill timeout/);
      });
      lines = c.lines;
    } finally {
      if (prev === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prev;
    }
    const { line, obj } = outcome(lines);
    assert.equal(obj.exit, 'EXCEPTION'); assert.equal(obj.clicked, false);
    assert.match(obj.reason, /সার্ভার ধীর/);
    assert.ok(!line.includes('১২৩৪৫৬'), line);
    noSecrets(line, tok2);
  });
});
