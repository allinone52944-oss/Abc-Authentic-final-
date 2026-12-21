'use strict';
// MONEY + SENT-AT (2026-12-22). Live shape: submit charged ৳50, the
// filing never reached a proven outcome, every fresh code press then
// 400ed blind, and nothing showed the held money or logged the exit.
// (3) stage/view/op-lock are checked BEFORE charging, a post-charge
// abandon is traced by name, and the draft shows the server's held
// amount. (4) the OTP proof carries its sent-at: a same-filing,
// same-number re-press inside the conservative window returns to the
// live code first, an explicit second press always sends.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/bdris-apply.html'), 'utf8');
const slice = (from, to) => {
  const a = html.indexOf(from); const b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('slice missing: ' + from + ' .. ' + to);
  return html.slice(a, b);
};
const proofSrc = slice('function otpProofPhone()', 'function inFlightPrepPhone()');
const heldSrc = slice('function draftSubmitKeyFor(', 'async function renderDrafts()');
const shimSrc = slice('function chargeTrace(', 'async function showPrices()');

function proofCtx() {
  const notes = [];
  const c = { S: { d: { phone: '01700000000' } }, note: (m, cls) => notes.push([m, cls]), Date, console };
  vm.createContext(c); vm.runInContext(proofSrc, c);
  return { c, notes };
}

describe('sent-at OTP bridge', () => {
  test('first re-press returns to the live code, explicit second press sends', () => {
    const { c, notes } = proofCtx();
    expect(c.recordOtpProof('01700000000')).toBe(true);
    expect(c.S._otpSentAt).toBeGreaterThan(0);
    let returned = 0;
    expect(c.holdFreshOtpResend(() => returned++)).toBe(true); // held: no send
    expect(returned).toBe(1);
    expect(notes[0][0]).toContain('আগের কোডটাই বসান');
    expect(notes[0][0]).not.toMatch(/captcha/i);
    expect(c.holdFreshOtpResend(() => returned++)).toBe(false); // second press: send for real
    expect(returned).toBe(1);
  });

  test('changed number, different filing, old or unknown sent-at never hold a send', () => {
    const { c } = proofCtx();
    c.recordOtpProof('01700000000');
    c.S.d.phone = '01800000000';
    expect(c.holdFreshOtpResend()).toBe(false);
    c.S.d = { phone: '01700000000' }; // another filing, same number
    expect(c.holdFreshOtpResend()).toBe(false);

    const old = proofCtx();
    old.c.recordOtpProof('01700000000');
    old.c.S._otpSentAt = Date.now() - 5 * 60 * 1000 - 1; // past the conservative window
    expect(old.c.holdFreshOtpResend()).toBe(false);

    const dead = proofCtx();
    dead.c.recordOtpProof('01700000000');
    dead.c.S._otpSessionLive = false; // session gone = no live code to return to
    expect(dead.c.holdFreshOtpResend()).toBe(false);
  });

  test('a replayed cached sent never re-stamps; unknown sent-at stays unknown', () => {
    const { c } = proofCtx();
    c.recordOtpProof('01700000000');
    const at = c.S._otpSentAt = Date.now() - 60000;
    c.recordOtpProof('01700000000', true);
    expect(c.S._otpSentAt).toBe(at);

    const fresh = proofCtx();
    fresh.c.recordOtpProof('01700000000', true); // replay with no original on record
    expect(fresh.c.S._otpSentAt).toBe(0);
    expect(fresh.c.holdFreshOtpResend()).toBe(false);
    expect(fresh.c.otpProofPhone()).toBe('01700000000'); // proof itself still counts
  });

  test('all three re-send presses consult the bridge; wording regex not widened', () => {
    expect(html.match(/holdFreshOtpResend\(/g).length).toBe(4); // definition + sendOtp + code view + preview
    expect(html).toContain('if (holdFreshOtpResend(() => renderOtpCode(true))) return;');
    // the reactive bridge still keys on the site's exact wording only
    expect(html).toContain("/মেয়াদ শেষ হয়নি|not expired/i.test(_allReasons)");
  });
});

function shimCtx() {
  const traces = []; const emitted = []; const charges = [];
  const c = {
    S: { d: { phone: '01700000000' }, view: 'flow', otpStage: 'submitting', draftId: '9' },
    window: {}, console, Date, Object,
    traceQ: (ev, op, info) => traces.push([ev, op, info]),
    emitStep: (op, payload) => { emitted.push([op, payload]); return true; },
    cachedSubmitToken: () => null,
    submitChargeKey: () => 'draft-9-submit',
    charge: async () => { charges.push(1); return 'tok'; },
    busy: () => {},
    localStorage: { setItem() {} },
    setTimeout,
  };
  vm.createContext(c); vm.runInContext(shimSrc, c);
  c.wrapEmitStep();
  return { c, traces, emitted, charges };
}

describe('before-charge checks and abandon trace', () => {
  test('happy submit charges once and emits with the token', async () => {
    const t = shimCtx();
    await t.c.window.emitStep('SUBMIT_S4_OTP', { otp: '123456' });
    expect(t.charges).toHaveLength(1);
    expect(t.emitted).toEqual([['SUBMIT_S4_OTP', { otp: '123456', _chargeToken: 'tok' }]]);
  });

  test('stage or view already moved on: no charge, no emit, traced', async () => {
    for (const move of [s => { s.otpStage = 'code'; }, s => { s.view = 'drafts'; }]) {
      const t = shimCtx(); move(t.c.S);
      expect(await t.c.window.emitStep('SUBMIT_S4_OTP', { otp: '123456' })).toBe(false);
      expect(t.charges).toHaveLength(0);
      expect(t.emitted).toHaveLength(0);
      expect(t.traces[0][0]).toBe('CHARGE_SKIPPED');
    }
  });

  test('submit already awaiting its ack: joins it, charges nothing', async () => {
    const t = shimCtx(); t.c.S._waitingAck = 'SUBMIT_S4_OTP';
    expect(await t.c.window.emitStep('SUBMIT_S4_OTP', { otp: '123456' })).toBe(true);
    expect(t.charges).toHaveLength(0);
    expect(t.emitted).toHaveLength(0);
    expect(t.traces).toEqual([['OP_LOCK_JOIN', 'SUBMIT_S4_OTP', { blocked: true, dropped: ['before-charge'] }]]);
  });

  test('view changes during the charge fetch: traced by name, paid token cached for the retry', async () => {
    const t = shimCtx();
    t.c.charge = async () => { t.c.S.view = 'drafts'; return 'tok'; };
    expect(await t.c.window.emitStep('SUBMIT_S4_OTP', { otp: '123456' })).toBe(false);
    expect(t.emitted).toHaveLength(0);
    expect(t.traces).toEqual([['CHARGE_ABANDONED', 'SUBMIT_S4_OTP', { blocked: true, dropped: ['view-not-flow'] }]]);
    expect(t.c.S._submitTok).toBe('tok');
  });

  test('op-lock taken during the charge fetch: traced, running op owns the page', async () => {
    const t = shimCtx();
    t.c.charge = async () => { t.c.S._waitingAck = 'SUBMIT_S4_OTP'; return 'tok'; };
    expect(await t.c.window.emitStep('SUBMIT_S4_OTP', { otp: '123456' })).toBe(true);
    expect(t.emitted).toHaveLength(0);
    expect(t.traces[0]).toEqual(['CHARGE_ABANDONED', 'SUBMIT_S4_OTP', { blocked: true, dropped: ['op-lock'] }]);
  });

  test('direct path and queue join trace their exits too', () => {
    expect(html).toContain("chargeTrace('CHARGE_SKIPPED', 'direct-' + block)");
    expect(html).toContain("'direct-filing-changed'");
    expect(html).toContain("traceQ('OP_LOCK_JOIN', op,");
    expect(html).toContain("traceQ('CHARGE_ABANDONED', 'SUBMIT_S4_OTP',");
  });
});

describe('held charge on the draft', () => {
  function heldCtx(fetchImpl) {
    const c = {
      S: { draftId: null }, console, Map, Array, JSON, Number,
      localStorage: { getItem: k => (k === 'bdris_submit_key_for_7' ? 'flow-saved' : null) },
      curAccessToken: () => 'jwt',
      fetch: fetchImpl,
      document: { querySelectorAll: () => [] },
    };
    vm.createContext(c); vm.runInContext(heldSrc, c);
    return c;
  }
  const slot = id => ({ dataset: { heldDraft: id }, textContent: '', isConnected: true });

  test('server amount painted verbatim, saved flow key used, unheld stays blank', async () => {
    let sent;
    const c = heldCtx(async (url, opts) => {
      sent = [url, JSON.parse(opts.body), opts.headers.Authorization];
      return { ok: true, json: async () => ({ ok: true, held: [{ key: 'draft-9-submit', amount: 50 }] }) };
    });
    const a = slot('9'); const b = slot('7');
    await c.paintHeldCharges({ querySelectorAll: () => [a, b] });
    expect(sent).toEqual(['/api/bdris-apply/charge/held',
      { idempotency_keys: ['draft-9-submit', 'flow-saved'] }, 'Bearer jwt']);
    expect(a.textContent).toBe('এই খসড়ায় ৳50 ধরা আছে — পরের জমায় আবার কাটবে না');
    expect(b.textContent).toBe('');
  });

  test('no server answer = no amount claimed', async () => {
    const c = heldCtx(async () => { throw new Error('offline'); });
    const a = slot('9');
    await c.paintHeldCharges({ querySelectorAll: () => [a] });
    expect(a.textContent).toBe('');
    expect(c.heldChargeText(0)).toBe('');
    expect(c.heldChargeText(55.5)).toContain('৳55.5');
  });

  test('draft list and resume both carry the held slot', () => {
    expect(html.match(/data-held-draft=/g).length).toBe(2);
    expect(html).toContain('paintHeldCharges(l);');
  });
});
