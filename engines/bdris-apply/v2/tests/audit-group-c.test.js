'use strict';
/* Audit group C (2026-12-18) — item 9 Chromium capacity, item 11
   foreign birth / embassy. Synthetic only: no live site, no OTP, no
   submit, no real data, no browser launch.
   Verified in code first: no session cap/queue existed, KEEPALIVE
   fired for any open tab forever, only S4 prep/OTP had an op slot
   (other steps + geo + DOM mirror drove one page in parallel, a
   second tab reuses the session by design), withTimeout never
   cancelled the zombie and only legacy SUBMIT dropped its session,
   warm pages were re-navigated at create, and a non-BD country was
   already seatable but every layer still demanded the BD cascade
   while the mission was never captured. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { SessionManager, sessionCapForMemory } = require('../core/SessionManager');
const { SessionLock } = require('../core/sessionLock');
const { CommandExecutor, pageCommandWaitMs } = require('../core/CommandExecutor');
const { StepHandler, isForeignCountry } = require('../services/StepHandler');
const { OriginalFetcher } = require('../services/OriginalFetcher');

const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
const serverJs = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function extractFn(name) {
  let start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  if (html.slice(start - 6, start) === 'async ') start -= 6;
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
function fakeBrowser() {
  let n = 0;
  return {
    pages: () => n,
    newPage: async () => ({ id: ++n, url: () => '', isClosed: () => false }),
    closePage: async () => {},
  };
}
function manager(opts = {}) {
  return new SessionManager({ browserManager: fakeBrowser(), sessionTimeoutMs: 60000, ...opts });
}

describe('item 9: session cap + FIFO queue (956MB server)', () => {
  it('RAM-aware cap, env wins and is clamped', () => {
    assert.equal(sessionCapForMemory(956 * 1024 ** 2, undefined), 2);
    assert.equal(sessionCapForMemory(2 * 1024 ** 3, undefined), 3);
    assert.equal(sessionCapForMemory(8 * 1024 ** 3, undefined), 5);
    assert.equal(sessionCapForMemory(956 * 1024 ** 2, '4'), 4);
    assert.equal(sessionCapForMemory(956 * 1024 ** 2, '99'), 20);
    assert.equal(sessionCapForMemory(956 * 1024 ** 2, 'junk'), 2);
  });

  it('at cap the next user queues with a real position, then takes the freed seat', async () => {
    const sm = manager({ maxSessions: 1, queueHeartbeatMs: 20 });
    const a = await sm.create('u1');
    const seen = [];
    let created = null;
    const pending = sm.create('u2', {}, { onQueue: (q) => seen.push(q) })
      .then((s) => { created = s; });
    await sleep(50);
    assert.equal(created, null, 'no second Chromium page at cap');
    assert.ok(seen.length >= 2, 'initial position + heartbeat, never silence');
    assert.deepEqual(
      { p: seen[0].position, a: seen[0].active, m: seen[0].max }, { p: 1, a: 1, m: 1 });
    assert.equal(sm.getStats().queued, 1);
    await sm.destroy(a.id);
    await pending;
    assert.equal(created.userId, 'u2');
    await sm.closeAll();
  });

  it('FIFO: a newcomer never jumps the queue', async () => {
    const sm = manager({ maxSessions: 1 });
    const a = await sm.create('u1');
    const order = [];
    const p2 = sm.create('u2').then(() => order.push('u2'));
    const p3 = sm.create('u3').then(() => order.push('u3'));
    await sleep(20);
    await sm.destroy(a.id);
    await p2;
    assert.deepEqual(order, ['u2'], 'only the head of the queue starts');
    const [live] = [...sm.sessions.values()];
    await sm.destroy(live.id);
    await p3;
    assert.deepEqual(order, ['u2', 'u3']);
    await sm.closeAll();
  });

  it('bounded wait: queue timeout is an honest Bengali error, draft named safe', async () => {
    const sm = manager({ maxSessions: 1, queueTimeoutMs: 40 });
    await sm.create('u1');
    await assert.rejects(() => sm.create('u2'), (e) => {
      assert.equal(e.code, 'SESSION_QUEUE_TIMEOUT');
      assert.match(e.message, /সব আসন ব্যস্ত/);
      assert.match(e.message, /খসড়া অক্ষত/);
      return true;
    });
    assert.equal(sm.getStats().queued, 0, 'timed-out waiter leaves the queue');
    await sm.closeAll();
  });

  it('two tabs of one user racing START create ONE session', async () => {
    const browser = fakeBrowser();
    const slow = { ...browser, newPage: async () => { await sleep(40); return browser.newPage(); } };
    const sm = new SessionManager({ browserManager: slow, maxSessions: 5 });
    const [a, b] = await Promise.all([sm.create('u1'), sm.create('u1')]);
    assert.equal(a.id, b.id);
    assert.equal(browser.pages(), 1);
    await sm.closeAll();
  });

  it('a failed page creation hands its seat to the queue', async () => {
    let calls = 0;
    const sm = new SessionManager({
      maxSessions: 1,
      browserManager: {
        newPage: async () => { if (++calls === 1) { await sleep(30); throw new Error('launch failed'); } return { isClosed: () => false }; },
        closePage: async () => {},
      },
    });
    const bad = sm.create('u1').catch((e) => e);
    const good = sm.create('u2');
    assert.match((await bad).message, /launch failed/);
    assert.equal((await good).userId, 'u2');
    await sm.closeAll();
  });
});

describe('item 9: idle death never kills active work', () => {
  it('busy session survives the idle clock, idle one expires, touch cannot revive', async () => {
    const sm = manager({ maxSessions: 5, sessionTimeoutMs: 40 });
    const busy = await sm.create('u1');
    const release = await sm.lock.acquire(busy.id, 'SUBMIT_S4_OTP');
    await sleep(70);
    assert.ok(sm.get(busy.id), 'active submit is never expired');
    await sm.expire(busy.id);
    assert.ok(sm.sessions.has(busy.id), 'cleanup pass spares the busy page');
    release();
    busy.lastActivity = Date.now() - 1000;
    sm.touch(busy.id); // late keepalive must not revive
    await sleep(10);
    assert.equal(sm.get(busy.id), null);
    await sm.closeAll();
  });

  it('frontend keepalive: typing/OTP/op keep it, a truly idle tab lets it die', () => {
    const ctx = { S: {}, _lastUserActivity: 0, Date };
    vm.createContext(ctx);
    vm.runInContext(extractFn('shouldKeepAlive'), ctx);
    ctx._lastUserActivity = 1000000;
    assert.equal(ctx.shouldKeepAlive(1000000 + 19 * 60 * 1000), true, 'recent typing');
    assert.equal(ctx.shouldKeepAlive(1000000 + 21 * 60 * 1000), false, 'idle tab');
    ctx.S.otpStage = 'code';
    assert.equal(ctx.shouldKeepAlive(1000000 + 90 * 60 * 1000), true, 'waiting for the code');
    ctx.S = { _opBusy: true };
    assert.equal(ctx.shouldKeepAlive(1000000 + 90 * 60 * 1000), true, 'op running');
    assert.match(html, /st === 'QUEUED'/);
    assert.match(html, /if \(S\.starting\) armStartWatchdog\(\)/);
  });

  it('warm page is not re-navigated, warm refill yields RAM at capacity (server wiring)', () => {
    assert.match(serverJs, /sess\.pagePreloaded[\s\S]{0,300}state\.formContent/);
    assert.match(serverJs, /if \(this\.sessionManager\.atCapacity\(\)\) return;/);
    assert.match(serverJs, /lock\.isBusy\(sid\)\) return true/, 'reuse check never destroys a busy page');
    assert.match(serverJs, /status: 'QUEUED', queuePosition: position/);
  });
});

describe('item 9: per-session page lock + zombie cleanup', () => {
  it('lock serialises FIFO and a bounded wait returns null', async () => {
    const lock = new SessionLock();
    const r1 = await lock.acquire('s', 'A');
    let waited = '';
    const p2 = lock.acquire('s', 'B', { waitMs: 500, onWait: (h) => { waited = h; } });
    assert.equal(await lock.acquire('s', 'C', { waitMs: 30 }), null);
    assert.equal(waited, 'A');
    r1();
    const r2 = await p2;
    assert.equal(lock.holder('s'), 'B');
    r2(); r2(); // idempotent
    assert.equal(lock.isBusy('s'), false);
  });

  it('different steps on one page serialise; the queued tab is told', async () => {
    const ex = new CommandExecutor({});
    const events = [];
    ex.register('SUBMIT_S1', async () => { events.push('s1-start'); await sleep(60); events.push('s1-end'); return {}; });
    ex.register('SUBMIT_S2', async () => { events.push('s2-start'); return {}; });
    const emitted = [];
    const ctx = { session: { id: 's1', userId: 'u1' }, emit: (e, p) => emitted.push([e, p]) };
    await Promise.all([
      ex.execute('SUBMIT_S1', { a: 1 }, ctx),
      ex.execute('SUBMIT_S2', { b: 2 }, ctx),
    ]);
    assert.deepEqual(events, ['s1-start', 's1-end', 's2-start']);
    assert.ok(emitted.some(([, p]) => p && p.status === 'QUEUED' && /অপেক্ষায়/.test(p.message)));
  });

  it('a second tab past the bounded wait is refused honestly, never interleaved', async () => {
    const ex = new CommandExecutor({ lockWaitMs: 30 });
    ex.register('SUBMIT_S2B', async () => { await sleep(200); return {}; });
    ex.register('SUBMIT_S1', async () => { throw new Error('must not run'); });
    const ctx = { session: { id: 's1', userId: 'u1' }, emit: () => {} };
    const first = ex.execute('SUBMIT_S2B', {}, ctx);
    await sleep(10);
    const r = await ex.execute('SUBMIT_S1', {}, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'OP_IN_FLIGHT');
    assert.match(r.message, /আরেকটি ট্যাবে/);
    assert.match(r.failed[0].reason, /খসড়া অক্ষত/);
    await first;
  });

  it('isolated PDF / status commands never queue behind the form page', async () => {
    assert.equal(pageCommandWaitMs('FETCH_ORIGINAL'), 0);
    assert.equal(pageCommandWaitMs('HTTP_PATH_STATUS'), 0);
    assert.ok(pageCommandWaitMs('SUBMIT_S1') > 0 && pageCommandWaitMs('GET_ADDRESS_OPTIONS') > 0);
    const ex = new CommandExecutor({});
    ex.register('SUBMIT_S1', async () => { await sleep(150); return {}; });
    ex.register('FETCH_ORIGINAL', async () => ({ pdf: true }));
    const ctx = { session: { id: 's1', userId: 'u1' }, emit: () => {} };
    const first = ex.execute('SUBMIT_S1', {}, ctx);
    await sleep(10);
    const r = await ex.execute('FETCH_ORIGINAL', {}, ctx);
    assert.equal(r.pdf, true, 'ran while the form op held the page');
    await first;
  });

  it('timeout aborts, drops the session, and holds the lock until the zombie settles', async () => {
    const dropped = [];
    const ex = new CommandExecutor({
      zombieGraceMs: 5000,
      onCommandTimeout: async (cmd, ctx) => { dropped.push([cmd, ctx.session.id]); },
    });
    let signal = null; let letGo;
    const gate = new Promise((r) => { letGo = r; });
    ex.register('GET_ADDRESS_OPTIONS', async (p, ctx) => { signal = ctx.signal; await gate; return {}; }, { timeoutMs: 30 });
    const ctx = { session: { id: 's1', userId: 'u1' }, emit: () => {} };
    const r = await ex.execute('GET_ADDRESS_OPTIONS', {}, ctx);
    assert.equal(r.error, 'TIMEOUT', 'honest ack shape unchanged');
    assert.equal(signal.aborted, true);
    assert.deepEqual(dropped, [['GET_ADDRESS_OPTIONS', 's1']], 'geo zombie drops its session too, not only SUBMIT');
    assert.equal(ex.lock.isBusy('s1'), true, 'no parallel fill into the zombie page');
    letGo();
    await sleep(20);
    assert.equal(ex.lock.isBusy('s1'), false);
  });

  it('a zombie that never settles still frees the lock after the bounded grace', async () => {
    const ex = new CommandExecutor({ zombieGraceMs: 40 });
    ex.register('SUBMIT_S1', async () => new Promise(() => {}), { timeoutMs: 20 });
    const r = await ex.execute('SUBMIT_S1', {}, { session: { id: 's1', userId: 'u1' }, emit: () => {} });
    assert.equal(r.error, 'TIMEOUT');
    await sleep(90);
    assert.equal(ex.lock.isBusy('s1'), false);
  });

  it('original-PDF print jobs run one Chromium context at a time', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orig-groupc-'));
    const f = new OriginalFetcher({
      browserManager: {}, originalsDir: path.join(dir, 'o'),
      archiveDir: path.join(dir, 'a'), indexFile: path.join(dir, 'i.json'), log: () => {},
    });
    const events = [];
    let letGo; const gate = new Promise((r) => { letGo = r; });
    f._runJob = async (rec) => {
      events.push('start-' + rec.appId);
      if (rec.appId === '111') await gate;
      events.push('end-' + rec.appId);
      return { ok: false, url: null, bytes: 0, err: 'FETCH_FAILED' };
    };
    const p1 = f.ensureOriginal({ appId: '111' });
    const p2 = f.ensureOriginal({ appId: '222' });
    await sleep(40);
    assert.deepEqual(events, ['start-111'], 'second print job queued');
    letGo();
    await Promise.all([p1, p2]);
    assert.deepEqual(events, ['start-111', 'end-111', 'start-222', 'end-222']);
  });
});

describe('item 11: foreign birthplace (server)', () => {
  it('only a stated non-BD country is foreign; old empty drafts stay BD', () => {
    assert.equal(isForeignCountry(''), false);
    assert.equal(isForeignCountry('বাংলাদেশ'), false);
    assert.equal(isForeignCountry('Bangladesh'), false);
    assert.equal(isForeignCountry('যুক্তরাজ্য'), true);
    assert.equal(isForeignCountry('ইটালি'), true);
  });

  function addressHandler() {
    const h = new StepHandler({
      page: { evaluate: async () => true, waitForTimeout: async () => {} },
      waitForOptions: async () => true,
    }, {});
    h.selects = []; h.texts = [];
    h._selectFirstMatch = async (sels, cands, label) => { h.selects.push([label, cands]); return { ok: true }; };
    h._typeInto = async (sels, value, label, opts) => { h.texts.push([label, value, !!(opts && opts.required)]); return { ok: true }; };
    return h;
  }

  it('foreign: exact country + city only — stale BD cascade never seated, no invented ward/post', async () => {
    const h = addressHandler();
    const failed = [];
    await h._fillAddressSection('birthPlace', {
      country: 'যুক্তরাজ্য', birthCityBn: 'লন্ডন', birthCityEn: 'London',
      division: 'ঢাকা', district: 'ঢাকা', cityCorpUpazila: 'সাভার',
      paurasavaUnion: 'সাভার ইউনিয়ন', ward: 'ওয়ার্ড - ১', // stale draft cascade
    }, failed);
    assert.deepEqual(h.selects, [['দেশ', ['যুক্তরাজ্য']]]);
    assert.deepEqual(h.texts, [
      ['গ্রাম/পাড়া/মহল্লা', 'লন্ডন', true],
      ['গ্রাম/পাড়া/মহল্লা (ইংরেজি)', 'London', true],
    ], 'city is the area; unstated post office is not invented');
    assert.deepEqual(failed, []);
  });

  it('Bangladesh cascade is unchanged', async () => {
    const h = addressHandler();
    h.page.evaluate = async () => true; // country + option probes
    const failed = [];
    await h._fillAddressSection('birthPlace', {
      country: 'বাংলাদেশ', division: 'ঢাকা', district: 'ঢাকা', cityCorpUpazila: 'সাভার',
      paurasavaUnion: 'সাভার ইউনিয়ন', ward: 'ওয়ার্ড - ১',
      postBn: 'সাভার', postEn: 'Savar', vilBn: 'পাড়া', vilEn: 'Para',
    }, failed);
    assert.deepEqual(h.selects.map(([l]) => l),
      ['দেশ', 'বিভাগ', 'জেলা', 'সিটি কর্পোরেশন/উপজেলা', 'পৌরসভা/ইউনিয়ন', 'ওয়ার্ড']);
    assert.ok(h.texts.some(([l, , req]) => l === 'ডাকঘর (বাংলা)' && req));
  });

  function missionHandler(states, seat) {
    const h = new StepHandler({ page: {}, waitForOptions: async () => true }, {});
    h._missionFieldState = async (n) => states[n]
      || { present: false, visible: false, required: false, options: [], value: '' };
    h.seated = [];
    h._selectFirstMatch = async (sels, cands, label) => {
      h.seated.push([label, cands[0]]);
      return seat ? seat(cands[0], label) : { ok: true };
    };
    return h;
  }
  const vis = (required, options = [], value = '') => ({ present: true, visible: true, required, options, value });

  it('mission: exact country/city/office seated in cascade order', async () => {
    const h = missionHandler({
      officeAddrCountry: vis(true, ['যুক্তরাজ্য']),
      officeAddrCity: vis(true, ['লন্ডন']),
      officeAddrOffice: vis(true, ['লন্ডন হাই কমিশন']),
    });
    const failed = await h._fillMissionSelection({
      s0: { missionCountry: 'যুক্তরাজ্য', missionCity: 'লন্ডন', missionOffice: 'লন্ডন হাই কমিশন' },
    });
    assert.deepEqual(failed, []);
    assert.deepEqual(h.seated.map(([, v]) => v), ['যুক্তরাজ্য', 'লন্ডন', 'লন্ডন হাই কমিশন']);
  });

  it('mission: required but unstated = named field + real options, nothing invented', async () => {
    const h = missionHandler({ officeAddrOffice: vis(true, ['লন্ডন হাই কমিশন', 'বার্মিংহাম']) });
    const failed = await h._fillMissionSelection({ s0: {} });
    assert.equal(failed.length, 1);
    assert.match(failed[0].reason, /নিজে থেকে কোনো মিশন বসানো হয়নি/);
    assert.match(failed[0].reason, /লন্ডন হাই কমিশন/);
    assert.deepEqual(h.seated, []);
  });

  it('mission: absent or optional fields never block — the site decides', async () => {
    const h = missionHandler({ officeAddrCity: vis(false, ['লন্ডন']) });
    assert.deepEqual(await h._fillMissionSelection({ s0: {} }), []);
    const h2 = missionHandler({});
    assert.deepEqual(await h2._fillMissionSelection({ s0: { missionCity: 'লন্ডন' } }), [],
      'no such field on the site: captured data stays in the draft, Next decides');
  });

  it('mission: a stated value that does not match exactly fails named, never near-seated', async () => {
    const h = missionHandler(
      { officeAddrCity: vis(false, ['লন্ডন']) },
      () => ({ ok: false, field: 'দূতাবাসের শহর', reason: 'দূতাবাসের শহর: "লন্ডনন" সাইটের তালিকায় ঠিকমতো মেলেনি — কাছাকাছি মান বসানো হয়নি।' }),
    );
    const failed = await h._fillMissionSelection({ s0: { missionCity: 'লন্ডনন' } });
    assert.equal(failed.length, 1);
    assert.match(failed[0].reason, /কাছাকাছি মান বসানো হয়নি/);
  });
});

describe('item 11: foreign birthplace (own form)', () => {
  function feCtx(extra = {}) {
    const ctx = { console, ...extra };
    vm.createContext(ctx);
    vm.runInContext([extractFn('isForeignCountryClient'), extractFn('foreignBirthErrors')].join('\n'), ctx);
    return ctx;
  }

  it('own validation: exact country + city, no BD ward, no forced post office', () => {
    const ctx = feCtx();
    assert.deepEqual(
      [...ctx.foreignBirthErrors({ country: 'যুক্তরাজ্য', birthCityBn: 'লন্ডন', birthCityEn: 'London' })], []);
    assert.equal(ctx.foreignBirthErrors({ country: '', birthCityBn: 'লন্ডন', birthCityEn: 'London' }).length, 1);
    assert.equal(ctx.foreignBirthErrors({ country: 'যুক্তরাজ্য' }).length, 2);
    assert.equal(ctx.isForeignCountryClient('বাংলাদেশ'), false);
    assert.equal(ctx.isForeignCountryClient(''), false);
  });

  it('auto validation: foreign filing passes without division/ward/post; BD still demands them', () => {
    const base = {
      s1: {
        firstNameBn: 'শিশু', firstNameEn: 'Child', dob: '2020-01-01', thChild: '১ম', gender: 'মহিলা',
        country: 'যুক্তরাজ্য', birthCityBn: 'লন্ডন', birthCityEn: 'London',
      },
      s2: {
        father: { nameBn: 'পিতা', nameEn: 'Father', brn: '1'.repeat(17), dob: '1990-01-01' },
        mother: { nameBn: 'মাতা', nameEn: 'Mother', brn: '2'.repeat(17), dob: '1992-01-01' },
      },
      s2b: { permCopy: true, presCopy: true },
      phone: '01700000000', email: '', relation: 'পিতা',
    };
    const ctx = feCtx({
      S: { d: JSON.parse(JSON.stringify(base)) },
      $: () => ({ classList: { add() {} } }),
      isParentBrnExemptClient: () => false,
      syncOtherFromDom: () => {}, otherPersonErrors: () => [],
      normalizeRelation: (r) => r, relationsForAge: () => ['পিতা'],
      docTypeStatus: () => ({ n: 2, has40: true, has41: true, untyped: 0 }),
    });
    vm.runInContext(extractFn('validateAuto'), ctx);
    assert.deepEqual([...ctx.validateAuto()], [], 'foreign auto filing is not trapped');
    ctx.S.d.s1.country = 'বাংলাদেশ';
    const bad = [...ctx.validateAuto()];
    assert.ok(bad.includes('বিভাগ') && bad.includes('ওয়ার্ড'), 'BD rules untouched');
  });

  it('auto collect: stale BD cascade cleared, exact city + mission captured', () => {
    const fields = {};
    const set = (id, value) => { fields[id] = { value, checked: false }; };
    ['a_f_bn', 'a_l_bn', 'a_f_en', 'a_l_en', 'a_child', 'a_gender', 'a_postBn', 'a_postEn',
      'a_vilBn', 'a_vilEn', 'a_houseBn', 'a_houseEn', 'a_email'].forEach((id) => set(id, ''));
    set('a_country', 'যুক্তরাজ্য');
    set('geo_division', 'ঢাকা'); set('geo_district', 'ঢাকা');
    set('geo_cityCorpUpazila', 'সাভার'); set('geo_paurasavaUnion', 'সাভার ইউনিয়ন'); set('geo_ward', 'ওয়ার্ড - ১');
    set('a_birthCityBn', 'লন্ডন'); set('a_birthCityEn', 'London');
    set('a_missionCountry', 'যুক্তরাজ্য'); set('a_missionCity', 'লন্ডন'); set('a_missionOffice', 'লন্ডন হাই কমিশন');
    set('a_phone', '01700000000');
    fields.a_emb = { checked: true };
    fields.sp_same = { checked: true }; fields.rp_same = { checked: true };
    const ctx = feCtx({
      S: { d: { s0: { addressType: 'BIRTHPLACE' }, s2b: {} } },
      $: (id) => fields[id] || null,
      readDobIso: () => '2020-01-01', dobCollect: () => ({ dob: '2020-01-01' }), readPersonAuto: () => ({}),
      readAddrFields: () => ({}), normalizePhoneBd: (v) => v,
    });
    vm.runInContext([extractFn('readMissionFields'), extractFn('collectAuto')].join('\n'), ctx);
    ctx.collectAuto();
    assert.equal(ctx.S.d.s1.country, 'যুক্তরাজ্য');
    assert.equal(ctx.S.d.s1.division, '');
    assert.equal(ctx.S.d.s1.ward, '');
    assert.equal(ctx.S.d.s1.birthCityEn, 'London');
    assert.equal(ctx.S.d.s0.missionOffice, 'লন্ডন হাই কমিশন');
    assert.equal(ctx.S.d.s0.embassy, true);
  });

  it('manual: other-country capture, foreign section, mission fields, preview (wiring)', () => {
    assert.match(html, /value="__OTHER__"/);
    assert.match(html, /birthCountryChanged\(\)/);
    assert.equal((html.match(/missionFieldsHtml\('/g) || []).length, 2, 'manual basis + auto form');
    assert.equal((html.match(/birthCityFieldsHtml\('/g) || []).length, 2, 'manual step 2 + auto form');
    assert.match(html, /r\('মিশন'/);
    assert.match(html, /isForeignCountryClient\(data\.country\)\) \{ applyForeignBirthUi\(\); return; \}/,
      'foreign draft never loads the BD cascade');
  });
});
