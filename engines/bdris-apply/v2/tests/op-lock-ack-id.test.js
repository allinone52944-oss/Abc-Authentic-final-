'use strict';
/* Audit item 6: op-owned lock + ack identity. Real frontend
   functions extracted from bdris-apply.html under a fake clock;
   real stepAck + CommandExecutor server-side. Synthetic only:
   no live site, no real data, no code ever sent. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
const { toStepAck, translateProgressEmit } = require('../core/stepAck');
const { CommandExecutor } = require('../core/CommandExecutor');
function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
function load() {
  let now = 1000000, seq = 0;
  const timers = new Map();
  const calls = { emits: [], notes: [], fail: [], unconfirmed: 0 };
  const buttons = [{ disabled: false, dataset: {} }, { disabled: false, dataset: {} }];
  const boxes = '123456'.split('').map(v => ({ value: v }));
  const S = { view: 'flow', ready: true, otpStage: 'code', _opQ: [], _passedOps: {}, _sentP: {},
    d: { s0: {}, s1: {}, s2: {}, s2b: {}, phone: '01000000000', email: '', relation: '', other: {} } };
  const ctx = { S, console, OPS: [],
    Date: { now: () => now },
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + (ms || 0) }); return id; },
    clearTimeout: id => timers.delete(id),
    els: sel => sel === '.otpbox' ? boxes : buttons,
    socket: { connected: true, emit: (op, payload) => calls.emits.push({ op, payload }) },
    traceQ: () => {}, note: (m, c) => calls.notes.push({ m, c }), noteOff: () => {},
    showFail: l => calls.fail.push(l), showUnconfirmedSocketSubmission: () => { calls.unconfirmed++; },
    opProgressClear: () => {}, opProgressShow: () => {}, unlockStep3: () => {},
    settlePendingVerify: () => {}, ensureReady: cb => cb(),
    docsMetaSig: () => 'd', sigOf: p => JSON.stringify(p),
  };
  vm.createContext(ctx);
  vm.runInContext(['busy', 'opLockActive', 'armBusyWatchdog', 'refreshOpWatchdog',
    'ackMatchesInFlight', 'progressMatchesInFlight', 'clearTypedOtp',
    'takeQueuedPrep', 'opLabel', 'guardOpBusy', 'emitStep', 'pumpOpQ', 'opFinish', 'opAbort',
  ].map(extractFn).join('\n'), ctx);
  const advance = ms => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn();
    }
    now = until;
  };
  return { ctx, S, calls, buttons, boxes, advance };
}
const locked = h => h.buttons.every(b => b.disabled);

describe('item 6 frontend: one op owns the lock', () => {
  it('progress keeps the lock far past 90s (replay + cooldown, ~3min)', () => {
    const h = load();
    h.ctx.busy(true, 'কোড পাঠানো হচ্ছে…');
    h.ctx.emitStep('SUBMIT_S4_PREP', { phone: '01000000000' });
    assert.ok(locked(h));
    for (let i = 0; i < 7; i++) { h.advance(30000); h.ctx.refreshOpWatchdog(); assert.ok(locked(h), `still locked at ${(i + 1) * 30}s`); }
    assert.strictEqual(h.S._waitingAck, 'SUBMIT_S4_PREP');
    assert.deepStrictEqual(h.calls.fail, []);
  });
  it('no progress: locked through the old 90s, then honest stuck + unlock at bounded silence', () => {
    const h = load();
    h.ctx.busy(true, 'কোড পাঠানো হচ্ছে…');
    h.ctx.emitStep('SUBMIT_S4_PREP', { phone: '01000000000' });
    h.advance(100000);
    assert.ok(locked(h), '90s alone never unlocks a running send');
    h.advance(80000); // >150s of true silence
    assert.ok(!locked(h), 'stuck op never locks forever');
    assert.strictEqual(h.S._waitingAck, null);
    assert.match(JSON.stringify(h.calls.fail), /সার্ভারের জবাব আসেনি/, 'real reason, not a generic retry');
  });
  it('non-op busy keeps its old fixed window (normal unchanged)', () => {
    const h = load();
    h.ctx.busy(true, 'খসড়া প্রস্তুত হচ্ছে…');
    h.advance(91000);
    assert.ok(!locked(h));
  });
  it('double click = one send; duplicate submit likewise; other steps still queue', () => {
    const h = load();
    h.ctx.busy(true);
    assert.strictEqual(h.ctx.emitStep('SUBMIT_S4_PREP', { phone: '01000000000' }), true);
    assert.strictEqual(h.ctx.emitStep('SUBMIT_S4_PREP', { phone: '01999999999' }), true, 'joined, buttons stay held');
    assert.strictEqual(h.calls.emits.filter(e => e.op === 'SUBMIT_S4_PREP').length, 1);
    assert.strictEqual(h.S._opQ.length, 0, 'no second SMS queued behind it');
    h.ctx.emitStep('SUBMIT_S1', { x: 1 });
    assert.strictEqual(h.S._opQ.length, 1, 'edited step still queues normally');
    const g = load();
    g.ctx.emitStep('SUBMIT_S4_OTP', { otp: '111111' });
    g.ctx.emitStep('SUBMIT_S4_OTP', { otp: '222222' });
    assert.strictEqual(g.calls.emits.length, 1);
  });
  it('held + typed old code die when a new send starts; nothing auto-submits', () => {
    const h = load();
    h.S._pendingSubmit = { op: 'SUBMIT_S4_OTP', payload: { otp: '123456' } };
    h.S._lastDirectOtp = '123456';
    h.ctx.emitStep('SUBMIT_S4_PREP', { phone: '01000000000' });
    assert.strictEqual(h.S._pendingSubmit, null);
    assert.strictEqual(h.S._lastDirectOtp, null);
    assert.ok(h.boxes.every(b => b.value === ''), 'typed old code cleared at send start');
    assert.ok(!/_pendingSubmit[\s\S]{0,600}emitStep\(/.test(extractFn('manualStepAck')), 'no held auto-submit in the ack handler (held PREP restore is a different, kept path)');
    assert.ok(!html.includes('স্বয়ংক্রিয়ভাবে জমা হবে'), 'no auto-submit promise in copy');
  });
  it('late / mismatched ack and zombie progress are ignored; own ack counts', () => {
    const h = load();
    h.ctx.emitStep('SUBMIT_S4_PREP', { phone: '01000000000' });
    const id = h.S._inFlight.opId;
    assert.ok(id);
    assert.strictEqual(h.ctx.ackMatchesInFlight({ op: 'SUBMIT_S4_PREP', opId: id }), true);
    assert.strictEqual(h.ctx.ackMatchesInFlight({ op: 'SUBMIT_S4_PREP', opId: 'SUBMIT_S4_PREP#old' }), false, 'late same-op ack');
    assert.strictEqual(h.ctx.ackMatchesInFlight({ op: 'SUBMIT_S2', opId: id }), false, 'wrong op');
    assert.strictEqual(h.ctx.ackMatchesInFlight({}), true, 'id-less legacy only while waiting');
    assert.strictEqual(h.ctx.progressMatchesInFlight({ op: 'SUBMIT_S4_PREP', opId: 'x#old' }), false);
    assert.strictEqual(h.ctx.progressMatchesInFlight({ op: 'SUBMIT_S4_PREP', opId: id }), true);
    h.ctx.opAbort();
    assert.strictEqual(h.ctx.ackMatchesInFlight({ op: 'SUBMIT_S4_PREP', opId: id }), false, 'nothing waiting = nothing credited');
    assert.match(html, /STEP_CHANGE_ACK[\s\S]{0,400}ackMatchesInFlight\(d\)/, 'socket handler gates on it');
  });
});

describe('item 6 server: stamped ack/progress, duplicate op refused', () => {
  it('ack + progress carry op+opId; junk ids are dropped', () => {
    const ack = toStepAck({ ok: true, otpSent: true }, { op: 'SUBMIT_S4_PREP', opId: 'SUBMIT_S4_PREP#abc123' });
    assert.strictEqual(ack.op, 'SUBMIT_S4_PREP'); assert.strictEqual(ack.opId, 'SUBMIT_S4_PREP#abc123');
    assert.strictEqual(ack.otpSent, true);
    assert.strictEqual(toStepAck({ ok: true }, { op: 'x;drop', opId: 'a b' }).opId, undefined);
    let out; translateProgressEmit((e, m) => { out = m; }, 'SUBMIT_S4_PREP', 'SUBMIT_S4_PREP#abc123')('PROGRESS', 'চলছে');
    assert.strictEqual(out.opId, 'SUBMIT_S4_PREP#abc123'); assert.strictEqual(out.op, 'SUBMIT_S4_PREP');
  });
  it('different send while one runs is refused honestly; identical joins; fresh after settle', async () => {
    const ex = new CommandExecutor();
    let runs = 0, release;
    ex.register('SUBMIT_S4_PREP', async p => { runs++; await new Promise(r => { release = r; }); return { otpSent: true, phone: p.phone }; }, { timeoutMs: 5000 });
    const ctx = { userId: 'u1' };
    const first = ex.execute('SUBMIT_S4_PREP', { phone: '01000000000', _opId: 'a#1' }, ctx);
    const dup = await ex.execute('SUBMIT_S4_PREP', { phone: '01999999999', _opId: 'a#2' }, ctx);
    assert.strictEqual(dup.ok, false); assert.strictEqual(dup.code, 'OP_IN_FLIGHT');
    assert.match(dup.failed[0].reason, /এখনো চলছে/);
    const joined = ex.execute('SUBMIT_S4_PREP', { phone: '01000000000', _opId: 'a#3' }, ctx);
    release();
    assert.strictEqual((await first).otpSent, true);
    assert.strictEqual((await joined).otpSent, true);
    assert.strictEqual(runs, 1, 'one execution, one SMS');
    const again = ex.execute('SUBMIT_S4_PREP', { phone: '01999999999' }, ctx);
    release(); assert.strictEqual((await again).ok, true); assert.strictEqual(runs, 2, 'settled slot frees');
  });
  it('another user is not blocked by the slot', async () => {
    const ex = new CommandExecutor(); const releases = [];
    ex.register('SUBMIT_S4_PREP', async () => { await new Promise(r => releases.push(r)); return { otpSent: true }; }, { timeoutMs: 5000 });
    const a = ex.execute('SUBMIT_S4_PREP', { phone: '01' }, { userId: 'u1' });
    const b = ex.execute('SUBMIT_S4_PREP', { phone: '02' }, { userId: 'u2' });
    assert.strictEqual(releases.length, 2);
    releases.forEach(r => r());
    assert.strictEqual((await a).ok, true); assert.strictEqual((await b).ok, true);
  });
});
