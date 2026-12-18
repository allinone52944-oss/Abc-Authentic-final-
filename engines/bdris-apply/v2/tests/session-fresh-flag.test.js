/**
 * Audit item 5 (2026-12-18) — session fresh flag + draft banner.
 * START_BDRIS_SESSION emitted fresh:true unconditionally, so a
 * 2-second network reconnect reusing the SAME verified session
 * (bot page untouched at its step) reset the UI to step 1, killed
 * a live OTP screen and replayed everything. Now fresh = a truly
 * new page only, READY carries the session id, and the tab
 * preserves its screen only on an exact id match; a new / different
 * / unknown session keeps the old honest fresh handling (draft
 * intact). Also: busy(false) clears its own waiting note, so
 * 'খসড়া প্রস্তুত হচ্ছে…' no longer lingers after the draft opens.
 * Synthetic only: fake pages/sockets, extracted frontend code.
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { BdrisEngineV2 } = require('../server');
const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'frontend', 'bdris-apply.html'), 'utf8');

/* ── server harness (same shape as server-session.test.js) ── */
function makePage() {
  const page = {
    dead: false, stepMarker: 'otp-step',
    url: () => 'https://bdris.gov.bd/br/application',
    goto: async () => {}, waitForSelector: async () => {}, waitForTimeout: async () => {},
    isClosed: () => page.dead,
    evaluate: async (fn, arg) => {
      if (page.dead) throw new Error('Target page, context or browser has been closed');
      const prev = global.document;
      global.document = {
        title: 'Birth Registration', body: { innerText: 'form content here' },
        querySelector: (sel) => {
          if (sel === 'form#birth_application_form' || sel === 'form') return {};
          if (sel === 'meta[name="_csrf"]') return { content: 'fixture' };
          if (sel === 'input[name="_csrf"]') return { value: 'fixture' };
          if (sel.includes('Div')) return { options: [{ value: '', text: '---' }] };
          return null;
        },
      };
      try { return await fn(arg); } finally { global.document = prev; }
    },
  };
  return page;
}
function makeSocket(userId) {
  const handlers = {}, emitted = [];
  return { abcUser: userId ? { id: userId } : null, handlers, emitted,
    on(ev, cb) { handlers[ev] = cb; }, emit(ev, p) { emitted.push([ev, p]); } };
}
function makeEngine() {
  let connectionCb = null;
  const io = { use: () => {}, on: (ev, cb) => { if (ev === 'connection') connectionCb = cb; } };
  const engine = new BdrisEngineV2(io, {});
  let creates = 0; const destroyed = [];
  const origDestroy = engine.sessionManager.destroy.bind(engine.sessionManager);
  engine.sessionManager.destroy = async (id) => { destroyed.push(id); return origDestroy(id); };
  engine.sessionManager.create = async (userId, metadata) => {
    creates++;
    const sess = { id: `sess_${creates}`, userId: userId || null, page: makePage(),
      createdAt: Date.now(), lastActivity: Date.now(), metadata, state: 'ACTIVE' };
    engine.sessionManager.sessions.set(sess.id, sess);
    return sess;
  };
  return { engine, connectionCb, destroyed, get creates() { return creates; } };
}
const readyOf = (sock) => sock.emitted.filter(([e, p]) => e === 'BOT_STATUS' && p.status === 'READY').map(([, p]) => p).pop();
async function start(h, userId, data) {
  const sock = makeSocket(userId); h.connectionCb(sock);
  await sock.handlers['START_BDRIS_SESSION'](data);
  return { sock, ready: readyOf(sock) };
}

describe('item 5 server: fresh only for a truly new page', () => {
  it('new session is fresh:true with its id', async () => {
    const h = makeEngine();
    const { ready } = await start(h, 'u1', { sessionId: null });
    assert.strictEqual(ready.fresh, true);
    assert.strictEqual(ready.reused, false);
    assert.strictEqual(ready.sessionId, 'sess_1');
  });
  it('reconnect naming the same session: fresh:false, same id, same page at its step, nothing created', async () => {
    const h = makeEngine();
    const first = await start(h, 'u1', {});
    const page = h.engine.sessionManager.get('sess_1').page;
    const again = await start(h, 'u1', { sessionId: first.ready.sessionId }); // new socket = reconnect
    assert.strictEqual(again.ready.fresh, false);
    assert.strictEqual(again.ready.reused, true);
    assert.strictEqual(again.ready.sessionId, 'sess_1');
    assert.strictEqual(h.creates, 1, 'no new page, no replay needed');
    assert.strictEqual(h.engine.sessionManager.get('sess_1').page, page);
    assert.strictEqual(page.stepMarker, 'otp-step', 'bot page untouched');
  });
  it('same-socket repeat START is also not fresh', async () => {
    const h = makeEngine();
    const { sock } = await start(h, 'u1', {});
    await sock.handlers['START_BDRIS_SESSION']({ sessionId: 'sess_1' });
    assert.strictEqual(readyOf(sock).fresh, false);
    assert.strictEqual(h.creates, 1);
  });
  it('genuinely dead page: honest fresh, old destroyed, new id', async () => {
    const h = makeEngine();
    await start(h, 'u1', {});
    h.engine.sessionManager.get('sess_1').page.dead = true;
    const { ready } = await start(h, 'u1', { sessionId: 'sess_1' });
    assert.strictEqual(ready.fresh, true);
    assert.strictEqual(ready.sessionId, 'sess_2');
    assert.ok(h.destroyed.includes('sess_1'));
  });
  it('session gone from the map is never reported READY as reuse', async () => {
    const h = makeEngine();
    const { sock } = await start(h, 'u1', {});
    h.engine.sessionManager.sessions.delete('sess_1'); // expired / dropped
    await sock.handlers['START_BDRIS_SESSION']({ sessionId: 'sess_1' });
    assert.strictEqual(readyOf(sock).fresh, true);
    assert.strictEqual(readyOf(sock).sessionId, 'sess_2');
  });
  it('a foreign claimed id is ignored, never handed over', async () => {
    const h = makeEngine();
    await start(h, 'u1', {});
    const { ready } = await start(h, 'u2', { sessionId: 'sess_1' });
    assert.notStrictEqual(ready.sessionId, 'sess_1');
    assert.strictEqual(ready.fresh, true);
  });
  it('claimed session wins over another same-user session', async () => {
    const h = makeEngine();
    await start(h, 'u1', {});
    const other = { id: 'sess_other', userId: 'u1', page: makePage(), createdAt: Date.now(),
      lastActivity: Date.now(), metadata: {}, state: 'ACTIVE' };
    // insert other FIRST in iteration order by rebuilding the map
    const mine = h.engine.sessionManager.get('sess_1');
    h.engine.sessionManager.sessions.clear();
    h.engine.sessionManager.sessions.set('sess_other', other);
    h.engine.sessionManager.sessions.set('sess_1', mine);
    const { ready } = await start(h, 'u1', { sessionId: 'sess_1' });
    assert.strictEqual(ready.sessionId, 'sess_1');
    assert.strictEqual(ready.fresh, false);
  });
});

/* ── frontend: real READY branch + note/busy, extracted ── */
function extractFn(name) {
  const st = html.indexOf(`function ${name}(`); assert.ok(st >= 0, name);
  const open = html.indexOf('{', st); let d = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') d++; else if (html[i] === '}' && --d === 0) return html.slice(st, i + 1);
  }
  throw new Error(name);
}
function readyBranchSrc() {
  const st = html.indexOf("  if (st === 'READY') {"); assert.ok(st >= 0);
  const open = html.indexOf('{', st); let d = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') d++; else if (html[i] === '}' && --d === 0) return html.slice(st, i + 1);
  }
  throw new Error('READY');
}
function frontend(over = {}) {
  const calls = { fresh: [], notes: [], held: 0 };
  const noteEl = { className: 'livenote', innerHTML: '' };
  const c = {
    console, setTimeout, clearTimeout,
    S: { view: 'flow', cur: 6, otpStage: 'code', _otpSessionLive: true, _sentPhone: '01x',
      _botSessionId: 'sess_1', d: { uiStep: 6, docs: [{}] }, _readyQ: [], _opQ: [], ...over },
    $: (id) => (id === 'liveNote' ? noteEl : null),
    els: () => [], esc: (x) => String(x), san: (x) => String(x),
    hideBanner: () => {}, probeHttpPath: () => {},
    restoreHeldPrep: () => { calls.held++; },
    handleFreshReady: (d) => { calls.fresh.push(d); return true; },
  };
  vm.createContext(c);
  vm.runInContext([extractFn('note'), extractFn('sanitizeCls'), extractFn('noteOff'),
    extractFn('busy'), extractFn('opLockActive'), extractFn('armBusyWatchdog'), extractFn('readyIsSameSession'),
    `function readyBranch(d){ const st = d.status;\n${readyBranchSrc()}\n}`].join('\n'), c);
  return { c, calls, noteEl };
}

describe('item 5 frontend: same session preserves screen + OTP', () => {
  it('reconnect same session: no fresh reset, OTP screen/state survive, queue flushed', () => {
    const { c, calls } = frontend();
    let flushed = 0; c.S._readyQ = [() => flushed++];
    c.readyBranch({ status: 'READY', fresh: false, reused: true, sessionId: 'sess_1' });
    assert.deepStrictEqual(calls.fresh, [], 'handleFreshReady must not run');
    assert.strictEqual(c.S.otpStage, 'code');
    assert.strictEqual(c.S._otpSessionLive, true);
    assert.strictEqual(c.S.cur, 6);
    assert.strictEqual(c.S.d.uiStep, 6);
    assert.strictEqual(flushed, 1);
    assert.strictEqual(c.S.ready, true);
  });
  it('in-flight op on the same session is untouched (stuck guard still owns it)', () => {
    const { c, calls } = frontend({ _waitingAck: 'SUBMIT_S2', _opBusy: true, otpStage: 'review', cur: 3 });
    c.readyBranch({ status: 'READY', fresh: false, sessionId: 'sess_1' });
    assert.deepStrictEqual(calls.fresh, []);
    assert.strictEqual(c.S._waitingAck, 'SUBMIT_S2');
    assert.strictEqual(calls.held, 0);
  });
  it('different / new / unknown / id-less sessions keep honest fresh handling', () => {
    for (const [over, d] of [
      [{}, { status: 'READY', fresh: false, sessionId: 'sess_9' }],          // different
      [{}, { status: 'READY', fresh: true, sessionId: 'sess_1' }],           // truly new page
      [{ _botSessionId: null }, { status: 'READY', fresh: false, sessionId: 'sess_1' }], // unknown first
      [{}, { status: 'READY', fresh: false }],                                // no id = no proof
    ]) {
      const { c, calls } = frontend(over);
      const draft = c.S.d;
      c.readyBranch(d);
      assert.strictEqual(calls.fresh.length, 1, JSON.stringify(d));
      assert.strictEqual(calls.fresh[0].fresh, true);
      assert.strictEqual(c.S.d, draft, 'draft object intact');
    }
  });
  it('new session id is remembered for the next reconnect; startSession sends it', () => {
    const { c } = frontend();
    c.readyBranch({ status: 'READY', fresh: true, sessionId: 'sess_2' });
    assert.strictEqual(c.S._botSessionId, 'sess_2');
    assert.match(html, /START_BDRIS_SESSION', \{ sessionId: S\._botSessionId \|\| null \}/);
  });
});

describe('item 5 draft banner: busy(false) clears its own note only', () => {
  it('খসড়া প্রস্তুত হচ্ছে… clears when the draft is ready', () => {
    const { c, noteEl } = frontend();
    c.busy(true, 'খসড়া প্রস্তুত হচ্ছে…');
    assert.match(noteEl.className, /on/);
    assert.match(noteEl.innerHTML, /খসড়া প্রস্তুত হচ্ছে/);
    c.busy(false); // openDraft: draft loaded, Continue available
    assert.strictEqual(noteEl.className, 'livenote', 'banner gone');
  });
  it('an error/success note shown since is never erased by busy(false)', () => {
    const { c, noteEl } = frontend();
    c.busy(true, 'খসড়া প্রস্তুত হচ্ছে…');
    c.note('খসড়া খোলা যায়নি — আবার চেষ্টা করুন', 'err');
    c.busy(false);
    assert.match(noteEl.className, /on err/);
    c.busy(true, '⏳ কাজ চলছে…');
    c.note('✅ হয়ে গেছে', 'ok');
    c.busy(false);
    assert.match(noteEl.className, /on ok/);
  });
  it('info notes stay silent and do not orphan the busy banner', () => {
    const { c, noteEl } = frontend();
    c.busy(true, 'খসড়া প্রস্তুত হচ্ছে…');
    c.note('নীরব', 'info');
    c.busy(false);
    assert.strictEqual(noteEl.className, 'livenote');
  });
});
