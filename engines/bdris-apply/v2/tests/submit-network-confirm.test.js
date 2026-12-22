'use strict';
/* SUBMIT-NETWORK-CONFIRM + recoverable-error bridges (2026-12-22).
   Live: OTP 200, one click, clickOk, 53s DOM silence, UNKNOWN —
   and nothing had been sent. Now the tap names the stage, a POST
   in flight is waited out, nothing-sent / session / seating /
   transient errors take bounded bridges in the same press with the
   exact true data, substantive rejections stop with the site's own
   sentence, and an unknown POST is watched by the engine.
   Synthetic only: fake page + scripted network, fixture numbers. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');
const { StepHandler, isSubmitTokenConsumed } = require('../services/StepHandler');
const { tapSubmitNetwork, classifySubmitError, postErrorSentence } = require('../services/submitNetwork');

const OTP = '123456'; const PHONE = '01712345678'; const ACK = '265370215';
const SUCCESS_HTML = `<html><body><div>আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে</div>
  <p>আবেদনপত্র নম্বর : ${ACK}</p><a href="/admin/br/application/print?id=9">প্রিন্ট</a></body></html>`;
const errHtml = (t) => `<html><body><form><div class="alert alert-danger">${t}</div>
  <input name="personName" value="Fixture Name"></form></body></html>`;

function token(ref) {
  const head = `v1.u1.submit.${ref}.${Date.now()}`;
  return `${head}.${nodeCrypto.createHmac('sha256', 'test-secret-netconfirm').update(head).digest('hex')}`;
}

function harness(opts = {}) {
  const state = { banners: [], errs: [], body: '', links: [], toasts: [], otp: '',
    clicks: 0, polls: 0, emitted: [], scheduled: [], replayCalls: [] };
  const vis = { offsetParent: {}, getClientRects: () => [{}] };
  const bannerEls = () => state.banners.map(t => ({ innerText: t, className: 'alert-success', id: '', querySelector: () => null, ...vis }));
  const otpEl = { get value() { return state.otp; }, innerText: '', ...vis };
  const doc = {
    body: { get innerText() { return [state.body, ...state.banners].filter(Boolean).join('\n'); } },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('alert-success')) return bannerEls();
      if (s.includes('text-danger')) return state.errs.map(t => ({ innerText: t, className: 'text-danger', querySelector: () => null, ...vis }));
      if (s.includes('jq-toast')) return state.toasts.map(t => ({ innerText: t.text, className: 'jq-toast-single ' + t.cls, querySelector: () => null, ...vis }));
      if (s.startsWith('a[')) return state.links.map(h => ({ getAttribute: () => h, ...vis }));
      return [];
    },
    querySelector: (sel) => {
      const s = String(sel);
      if (s === '.alert-success') return bannerEls()[0] || null;
      if (s.includes('otp')) return otpEl;
      return null;
    },
  };
  const listeners = {};
  const fire = async (ev, arg) => { for (const fn of (listeners[ev] || []).slice()) await fn(arg); };
  // Scripted site network. The verify URL deliberately carries the
  // code + phone in its query, as the real one does.
  const net = {
    async verify(status = 200, isVerified = true) {
      const req = { method: () => 'POST', url: () => `https://bdris.gov.bd/api/otp/verify?otp=${OTP}&phone=${PHONE}` };
      await fire('request', req);
      await fire('response', { request: () => req, url: req.url, status: () => status,
        text: async () => JSON.stringify({ isVerified, phone: PHONE, otp: OTP }) });
    },
    async verifyFail() {
      const req = { method: () => 'POST', url: () => `https://bdris.gov.bd/api/otp/verify?otp=${OTP}` };
      await fire('request', req); await fire('requestfailed', req);
    },
    async postStart() {
      const req = { method: () => 'POST', url: () => 'https://bdris.gov.bd/br/application' };
      state._postReq = req; await fire('request', req); return req;
    },
    async postAnswer(status = 200, html = SUCCESS_HTML) {
      const req = state._postReq || await net.postStart();
      await fire('response', { request: () => req, url: req.url, status: () => status, text: async () => html });
      state._postReq = null;
    },
    async post(status = 200, html = SUCCESS_HTML) { await net.postStart(); await net.postAnswer(status, html); },
    async postFail() { const req = await net.postStart(); await fire('requestfailed', req); state._postReq = null; },
    async success() { await net.verify(); await net.post(); },
    atPoll(n, fn) { state.scheduled.push({ n, fn }); },
  };
  const page = {
    on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    off: (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
    evaluate: async (fn, arg) => { const p = global.document; global.document = doc;
      try { return await fn(arg); } finally { global.document = p; } },
    waitForTimeout: async (ms) => {
      if (ms === 600) {
        state.polls++;
        for (const j of state.scheduled.filter(j => j.n === state.polls)) await j.fn();
      }
    },
    waitForEvent: async () => null,
    screenshot: async () => Buffer.from('fakepng'),
    url: () => 'https://bdris.gov.bd/br/application?x=' + PHONE,
  };
  const h = new StepHandler({ page }, { emit: (ev, p) => state.emitted.push({ ev, p }), userId: 'u1',
    submitTiming: { unknownWatchPollMs: 5, unknownWatchMs: 2000, ...(opts.timing || {}) } });
  h._ensureOtpStep = async () => ({ ok: true });
  h._detectSubmitConfirm = async () => null;
  h._typeInto = async (sels, v) => { state.otp = String(v); return { ok: true }; };
  h._waitVisible = async (sels) => (String(sels).includes('PDF') ? null : { click: async () => {} });
  h._robustClick = async () => { state.clicks++; if (opts.onClick) await opts.onClick(state.clicks, net, state); return true; };
  h._submitReseatBridge = opts.reseat || (async () => ({ withCinno: true, notes: [], valid: true, errs: [] }));
  h._replayForSubmit = opts.replay || (async (d, o) => { state.replayCalls.push(o); return { ok: true, replayed: 'fresh-session' }; });
  return { h, state, net };
}
async function run(h, ref, keepSecret = false) {
  const prev = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-netconfirm';
  const tok = token(ref);
  const lines = []; const orig = console.log;
  console.log = (...a) => lines.push(a.map(String).join(' '));
  try {
    const r = await h.submitS4({ otp: OTP, _chargeToken: tok, s1: { firstNameEn: 'Fixture' },
      s2: {}, s2b: {}, s3: {}, s4prep: { phone: PHONE } });
    return { r, tok, lines };
  } finally {
    console.log = orig;
    if (!keepSecret) { if (prev === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prev; }
  }
}
const outcome = (lines) => JSON.parse(lines.find(l => l.startsWith('S4OTP-OUTCOME:')).slice(15));
const completed = (st) => st.emitted.filter(e => e.p && e.p.status === 'COMPLETED');

describe('tap: stages, scrubbing, classification', () => {
  it('summary carries stage/status/timing/last-4 only — never code, phone, query or full number', async () => {
    const h2 = harness();
    const tap = tapSubmitNetwork(h2.h.page);
    await h2.net.success();
    assert.equal(tap.stage(), 'post_response');
    assert.equal(tap.post.ackNum, ACK, 'receipt number in memory');
    const line = JSON.stringify(tap.summary());
    for (const v of [OTP, PHONE, ACK, 'otp=', 'Fixture']) assert.ok(!line.includes(v), `${v} in ${line}`);
    assert.match(line, /"ackTail":"0215"/);
    assert.match(line, /"isVerified":true/);
  });
  it('error sentence comes from the error box only, digit-scrubbed', () => {
    assert.equal(postErrorSentence(errHtml(`প্রয়োজনীয় ফাইল আপলোড করা হয়নি ${PHONE}`)), 'প্রয়োজনীয় ফাইল আপলোড করা হয়নি •••');
    assert.equal(postErrorSentence('<html><body><form><input value="x"></form></body></html>'), '');
  });
  it('recoverable vs substantive classes', () => {
    assert.equal(classifySubmitError('', 403), 'session');
    assert.equal(classifySubmitError('প্রয়োজনীয় ফাইল আপলোড করা হয়নি', 200), 'reseat');
    assert.equal(classifySubmitError('ঘোষণা আবশ্যক', 200), 'reseat');
    assert.equal(classifySubmitError('', 500), 'transient');
    assert.equal(classifySubmitError('এই নম্বরে আজ ৫ বার কোড পাঠানো হয়েছে', 400), 'cap');
    assert.equal(classifySubmitError('শিশুটি ইতিমধ্যে নিবন্ধিত', 200), 'duplicate');
    assert.equal(classifySubmitError('Multiple Birth Record Found With Father UBRN | required', 200), 'duplicate');
    assert.equal(classifySubmitError('এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে', 200), 'duplicate');
    assert.equal(classifySubmitError('OTP সঠিক নয়', 200), 'substantive');
  });
  it('probe sees phrase, print link, application success toast, URL path only', async () => {
    const { h, state } = harness();
    state.body = 'আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে';
    state.links = ['/admin/br/application/print?id=9'];
    state.toasts = [{ text: 'আবেদন সাবমিট সফল', cls: 'jq-icon-success' }, { text: 'কোড যাচাই সফল', cls: 'jq-icon-success' }];
    const p = await h._probeSubmitPost();
    assert.equal(p.successPhrase, true); assert.equal(p.printLink, true);
    assert.equal(p.urlPath, '/br/application');
    assert.ok(p.succTexts.some(t => t.includes('আবেদন সাবমিট সফল')));
    assert.ok(!p.succTexts.some(t => t.includes('কোড যাচাই')), 'a verified-code toast is not a filing');
  });
});

describe('same-press bridges (exact data, bounded)', () => {
  it('live case: click sent nothing -> reseat bridge -> submitted in the same press', async () => {
    const { h, state } = harness({ onClick: async (n, net) => { if (n === 2) await net.success(); } });
    const { r, lines } = await run(h, 'nothing-reseat');
    assert.equal(r.ok, true); assert.equal(r.ackNum, ACK); assert.equal(state.clicks, 2);
    const o = outcome(lines);
    assert.deepEqual(o.bridges, ['reseat']); assert.equal(o.stage, 'post_response');
    assert.ok(!lines.join(' ').includes(OTP) && !lines.join(' ').includes(PHONE));
  });
  it('nothing sent and every bridge spent = proven not submitted, signed refund proof, bounded clicks', async () => {
    const { h, state } = harness({});
    const { r, lines } = await run(h, 'nothing-all');
    assert.equal(r.ok, false); assert.equal(r.filingFailed, true, 'proven not-submitted refunds');
    assert.ok(r.failureProof); assert.equal(state.clicks, 3, 'initial + reseat + replay, no loop');
    assert.match(r.failed[0].reason, /জমা হয়নি/);
    assert.equal(outcome(lines).stage, 'no_verify_request');
  });
  it('verify 5xx (nothing submitted) -> one transient bridge -> submitted', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      if (n === 1) await net.verify(500, null); else await net.success(); } });
    const { r, lines } = await run(h, 'verify-5xx');
    assert.equal(r.ok, true); assert.equal(state.clicks, 2);
    assert.deepEqual(outcome(lines).bridges, ['transient-verify']);
  });
  it('verify ok but no POST -> one careful completion (POST proven absent)', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      if (n === 1) await net.verify(); else await net.post(); } });
    const { r, lines } = await run(h, 'verify-ok-no-post');
    assert.equal(r.ok, true); assert.equal(state.clicks, 2);
    assert.deepEqual(outcome(lines).bridges, ['verify-ok-complete']);
  });
  it('verify formatting refusal (no POST) -> reseat bridge -> submitted', async () => {
    const { h, state } = harness({ onClick: async (n, net, st) => {
      if (n === 1) { await net.verify(400, false); st.errs = ['নামে অগ্রহণযোগ্য অক্ষর আছে']; }
      else { st.errs = []; await net.success(); } } });
    const { r, lines } = await run(h, 'verify-format');
    assert.equal(r.ok, true); assert.equal(state.clicks, 2);
    assert.deepEqual(outcome(lines).bridges, ['reseat']);
  });
  it('POST session/CSRF refusal -> fresh replay of the exact draft -> submitted', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      if (n === 1) { await net.verify(); await net.post(403, errHtml('Invalid CSRF token')); }
      else await net.success(); } });
    const { r, lines } = await run(h, 'post-csrf');
    assert.equal(r.ok, true); assert.deepEqual(state.replayCalls, [{ fresh: true }]);
    assert.deepEqual(outcome(lines).bridges, ['replay']);
  });
  it('POST documents-not-seated refusal -> replay (exact docs machinery) -> submitted', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      if (n === 1) { await net.verify(); await net.post(200, errHtml('প্রয়োজনীয় ফাইল আপলোড করা হয়নি')); }
      else await net.success(); } });
    const { r } = await run(h, 'post-docs');
    assert.equal(r.ok, true); assert.equal(state.replayCalls.length, 1);
  });
  it('reseat bridge itself: declaration/relation, exact phone, single-name logic', async () => {
    const { h } = harness();
    delete h._submitReseatBridge;
    const calls = [];
    h._ensureDocsAttestation = async (o) => { calls.push(['attest', o.wantRelation]); };
    h._ensureExactPhone = async () => { calls.push(['phone']); return { ok: true }; };
    let probes = 0;
    h._validateFormProbe = async () => (++probes === 1 ? { valid: false, errs: ['শেষ নাম আবশ্যক'] } : { valid: true, errs: [] });
    const r = await StepHandler.prototype._submitReseatBridge.call(h, {
      data: { relation: 'SELF', s4prep: { phone: PHONE }, s1: {} },
      fd: { s1: {}, s3: {}, singleName: { bn: true } }, cinnos: [] });
    assert.ok(calls.some(c => c[0] === 'attest') && calls.some(c => c[0] === 'phone'));
    assert.ok(r.notes.includes('single-name'));
  });
});

describe('network-bound wait and honest stops', () => {
  it('slow POST (~90s virtual, past the old 50s) is waited out with progress, one click', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      await net.verify(); await net.postStart();
      net.atPoll(150, () => net.postAnswer()); } });
    const { r, lines } = await run(h, 'slow-post');
    assert.equal(r.ok, true); assert.equal(state.clicks, 1);
    assert.ok(state.polls >= 150);
    assert.ok(state.emitted.some(e => /সার্ভার ধীর/.test(JSON.stringify(e.p))), 'visible progress feeds the silence guard');
    assert.equal(outcome(lines).network.post.status, 200);
  });
  it('wrong code: substantive, site sentence alone, no bridge, refund proof', async () => {
    const { h, state } = harness({ onClick: async (n, net, st) => {
      await net.verify(200, false); st.errs = ['OTP সঠিক নয়']; } });
    const { r, lines } = await run(h, 'wrong-code');
    assert.equal(r.failed[0].reason, 'OTP সঠিক নয়');
    assert.equal(r.filingFailed, true); assert.equal(state.clicks, 1);
    assert.deepEqual(outcome(lines).bridges, []);
    assert.equal(outcome(lines).stage, 'verify_rejected');
  });
  it('duplicate record in POST HTML: never forced, exact site sentence', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      await net.verify(); await net.post(200, errHtml('শিশুটি ইতিমধ্যে নিবন্ধিত আছে')); } });
    const { r } = await run(h, 'duplicate');
    assert.equal(r.failed[0].reason, 'শিশুটি ইতিমধ্যে নিবন্ধিত আছে');
    assert.equal(state.clicks, 1); assert.equal(state.replayCalls.length, 0);
  });
  it('five-use cap: asks a fresh number in-flow, invents none', async () => {
    const { h, state } = harness({ onClick: async (n, net, st) => {
      await net.verify(400, false); st.errs = ['এই নম্বরে আজ ৫ বার কোড পাঠানো হয়েছে']; } });
    const { r } = await run(h, 'cap');
    assert.match(r.failed[0].reason, /অন্য একটি মোবাইল নম্বর/);
    assert.equal(state.clicks, 1);
  });
  it('POST 5xx may have landed: unknown, money held, never re-sent', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      await net.verify(); await net.post(500, '<html><body><h1>Server Error</h1></body></html>'); } });
    const { r, tok } = await run(h, 'post-5xx');
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN'); assert.equal(r.watching, true);
    assert.ok(!r.filingFailed); assert.equal(isSubmitTokenConsumed(tok), false);
    assert.equal(state.clicks, 1);
  });
  it('POST network drop -> engine watch finds the late number -> DONE, no login wall', async () => {
    const { h, state } = harness({ onClick: async (n, net) => { await net.verify(); await net.postFail(); } });
    const { r, tok } = await run(h, 'watch-1', true);
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN');
    state.body = 'আবেদনপত্র নম্বর : ' + ACK; // the site had taken it after all
    await new Promise(res => setTimeout(res, 80));
    assert.equal(completed(state).length, 1);
    assert.equal(completed(state)[0].p.ackNum, ACK);
    assert.ok(completed(state)[0].p.submissionProof);
    assert.equal(isSubmitTokenConsumed(tok), true, 'consumed once, at real acceptance');
    delete process.env.JWT_SECRET;
  });
  it('executor window and frontend primary/secondary (source)', () => {
    const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    assert.match(server, /\['SUBMIT_S4_OTP', 'submitS4', 600000\]/);
    const fe = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
    const i = fe.indexOf('ফল খোঁজা হচ্ছে — পেজ খোলা রাখুন');
    assert.ok(i > 0 && i < fe.indexOf('আবেদনের অবস্থা যাচাই করুন', i), 'watch primary, status secondary');
    assert.match(fe, /st === 'SUBMIT_WATCHING'/);
    assert.match(fe, /refreshOpWatchdog\(\);[\s\S]{0,200}opProgressShow/, 'silence guard fed by progress');
  });
});

describe('outcome truncation + redirect final (live 31s case)', () => {
  it('live shape: POST answered, nothing recognisable -> unknown, 1 click, no bridge (the ~31s path)', async () => {
    const { h, state } = harness({ onClick: async (n, net) => {
      await net.verify(); await net.post(302, ''); } });
    const { r, lines } = await run(h, 'live-31s');
    assert.equal(r.code, 'SUBMIT_OUTCOME_UNKNOWN');
    assert.equal(state.clicks, 1, 'POST may have landed: bridges rightly never ran');
    const o = outcome(lines);
    assert.equal(o.stage, 'post_response');
    assert.equal(o.network.post.status, 302);
    assert.deepEqual(o.bridges, []);
    // Stage is first: even a 300-char cap can no longer eat the cause.
    const line = lines.find(l => l.startsWith('S4OTP-OUTCOME:'));
    assert.match(line.slice(0, 300), /"stage":"post_response"/);
    assert.ok(line.length < 2000, 'fits the adapter outcome cap');
  });
  it('adapter forwards outcome lines whole, keeps 300 elsewhere, buffers chunks', () => {
    const idx = fs.readFileSync(path.join(__dirname, '../../index.js'), 'utf8');
    assert.match(idx, /S4OTP-OUTCOME\|S4OTP-WATCH\|S4PREP-OUTCOME/);
    assert.match(idx, /\? 2000 : 300/);
    assert.match(idx, /_stdoutRest/);
  });
  it('redirect final page is read: 302 empty POST + document GET success', async () => {
    const listeners = {};
    const page = { on: (e, f) => (listeners[e] = listeners[e] || []).push(f), off: () => {} };
    const tap = tapSubmitNetwork(page);
    const fire = async (e, a) => { for (const f of listeners[e] || []) await f(a); };
    const req = { method: () => 'POST', url: () => 'https://bdris.gov.bd/br/application' };
    await fire('request', req);
    await fire('response', { request: () => req, url: req.url, status: () => 302,
      headers: () => ({ location: '/br/application?done=1' }), text: async () => '' });
    assert.equal(tap.post.locationPath, '/br/application');
    const get = { method: () => 'GET', url: () => 'https://bdris.gov.bd/br/application?done=1', resourceType: () => 'document' };
    await fire('response', { request: () => get, url: get.url, status: () => 200, text: async () => SUCCESS_HTML });
    assert.equal(tap.post.successPhrase, true);
    assert.equal(tap.post.ackNum, ACK);
    assert.equal(tap.summary().post.finalStatus, 200);
    assert.ok(!JSON.stringify(tap.summary()).includes(ACK), 'summary last-4 only');
  });
  it('JSON refusal sentence is captured, scrubbed', () => {
    assert.equal(postErrorSentence(JSON.stringify({ message: 'প্রয়োজনীয় ফাইল আপলোড করা হয়নি ' + PHONE })),
      'প্রয়োজনীয় ফাইল আপলোড করা হয়নি •••');
  });
  it('watch expiry emits SUBMIT_WATCH_END (source + frontend)', () => {
    const sh = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');
    assert.match(sh, /status: 'SUBMIT_WATCH_END'/);
    const fe = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
    assert.match(fe, /st === 'SUBMIT_WATCH_END'/);
    assert.match(fe, /সরকারি সাইটে নম্বর পাওয়া যায়নি/);
  });
});
