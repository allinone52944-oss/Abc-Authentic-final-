/**
 * PREMIUM (2026-10-28) — post-submit original copy, premium system:
 * - STEP_LABELS: exactly the 4 fetch steps, non-empty labels, no
 *   personal-data placeholders (no numbers, no names).
 * - ensureOriginal progress: a running job notifies every listener
 *   (creator + joiner) once per step, in order; a cached hit notifies
 *   nobody (instant — nothing to show); a throwing listener never
 *   breaks the job or other listeners.
 * No browser, no live contact, no personal data. Fixture values only.
 * Run: node --test engines/bdris-apply/v2/tests/premium-original.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OriginalFetcher, STEP_LABELS } = require('../services/OriginalFetcher');

function fetcher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orig-premium-'));
  return new OriginalFetcher({
    browserManager: {},
    originalsDir: path.join(dir, 'originals'),
    archiveDir: path.join(dir, 'archive'),
    indexFile: path.join(dir, 'originals-index.json'),
    log: () => {},
  });
}

const rec = { appId: '1234567', date: '2020-01-01', nameEn: 'TEST', mobileNo: '01000000000' };

describe('PREMIUM STEP_LABELS', () => {
  it('has exactly the 4 fetch steps with non-empty, personal-data-free labels', () => {
    assert.deepEqual(Object.keys(STEP_LABELS), ['print-page', 'captcha', 'search', 'pdf']);
    for (const label of Object.values(STEP_LABELS)) {
      assert.equal(typeof label, 'string');
      assert.ok(label.trim().length > 0, 'label must not be empty');
      assert.ok(!/\d{4}/.test(label), 'label must not carry numbers');
    }
  });
});

describe('PREMIUM ensureOriginal progress', () => {
  it('notifies the creator once per step, in order', async () => {
    const f = fetcher();
    f._runJob = async (r, job) => {
      for (const s of Object.keys(STEP_LABELS)) f._progress(job, s);
      return { ok: true, url: '/bdris-original-1234567.pdf', bytes: 9000 };
    };
    const seen = [];
    const job = await f.ensureOriginal(rec, (s) => seen.push(s));
    assert.equal(job.result.ok, true);
    assert.deepEqual(seen, ['print-page', 'captcha', 'search', 'pdf']);
  });

  it('drops duplicate step notifications', async () => {
    const f = fetcher();
    f._runJob = async (r, job) => {
      f._progress(job, 'captcha');
      f._progress(job, 'captcha');
      f._progress(job, 'print-page');
      return { ok: true, url: '/x.pdf', bytes: 9000 };
    };
    const seen = [];
    await f.ensureOriginal(rec, (s) => seen.push(s));
    assert.deepEqual(seen, ['captcha', 'print-page']);
  });

  it('notifies a joiner too, not just the creator', async () => {
    const f = fetcher();
    let release;
    const gate = new Promise((res) => { release = res; });
    f._runJob = async (r, job) => {
      await gate;
      for (const s of Object.keys(STEP_LABELS)) f._progress(job, s);
      return { ok: true, url: '/x.pdf', bytes: 9000 };
    };
    const seen1 = [];
    const seen2 = [];
    const p1 = f.ensureOriginal(rec, (s) => seen1.push(s));
    const p2 = f.ensureOriginal(rec, (s) => seen2.push(s));
    release();
    await Promise.all([p1, p2]);
    assert.deepEqual(seen1, ['print-page', 'captcha', 'search', 'pdf']);
    assert.deepEqual(seen2, ['print-page', 'captcha', 'search', 'pdf']);
  });

  it('a throwing listener breaks neither the job nor other listeners', async () => {
    const f = fetcher();
    let release;
    const gate = new Promise((res) => { release = res; });
    f._runJob = async (r, job) => {
      await gate;
      for (const s of Object.keys(STEP_LABELS)) f._progress(job, s);
      return { ok: true, url: '/x.pdf', bytes: 9000 };
    };
    const seen = [];
    const p1 = f.ensureOriginal(rec, () => { throw new Error('listener boom'); });
    const p2 = f.ensureOriginal(rec, (s) => seen.push(s));
    release();
    const [job] = await Promise.all([p1, p2]);
    assert.equal(job.result.ok, true);
    assert.deepEqual(seen, ['print-page', 'captcha', 'search', 'pdf']);
  });

  it('a cached hit notifies nobody', async () => {
    const f = fetcher();
    const dir = f.originalsDir;
    fs.mkdirSync(dir, { recursive: true });
    const buf = Buffer.alloc(9000, 0);
    buf.write('%PDF-1.4 fake', 0);
    buf.write('%%EOF', buf.length - 5);
    fs.writeFileSync(path.join(dir, 'bdris-original-1234567.pdf'), buf);
    const seen = [];
    const job = await f.ensureOriginal(rec, (s) => seen.push(s));
    assert.equal(job.result.cached, true);
    assert.deepEqual(seen, []);
  });

  it('keeps waiting after an incomplete PDF and stores the valid result', async () => {
    const f = fetcher();
    f.workers = 2;
    const partial = Buffer.from('%PDF-1.4\n' + 'A'.repeat(8100));
    const complete = Buffer.concat([partial, Buffer.from('\n%%EOF\n')]);
    f._workerRun = async (_record, _variants, job, worker) => {
      if (worker === 1) return { b64: partial.toString('base64'), worker, round: 1 };
      await new Promise(resolve => setImmediate(resolve));
      if (job.done) return null;
      return { b64: complete.toString('base64'), worker, round: 1 };
    };
    const job = await f.ensureOriginal(rec);
    assert.equal(job.result.ok, true);
    assert.deepEqual(fs.readFileSync(job.result.path), complete);
  });

  it('moves to a fresh print page when the search request times out', async () => {
    const f = fetcher();
    f.roundsPerWorker = 2;
    f.solve2 = { candidatesFromGray: () => ({ list: ['one', 'two'] }) };
    f._templates = () => [];
    f._newWorkerPage = async () => ({ page: {}, close: async () => {} });
    let navigations = 0;
    f._openPrintForm = async () => { navigations++; };
    f._fillForm = async () => {};
    f._readCaptchaReady = async () => ({ grayB64: 'AA==', w: 1, h: 1 });
    const calls = [];
    f._runOp = async (_page, op, args) => {
      if (op === 'fields') return { data: 'fixture' };
      calls.push([op, navigations]);
      if (op === 'mint' && navigations === 1) return { err: 'timeout' };
      if (op === 'mint') {
        assert.ok(args[0].waitMs <= 20000);
        return { ok: true, token: 'fixture' };
      }
      assert.ok(args[0].waitMs <= 30000);
      return { ok: true, b64: 'fixture', len: 9000 };
    };
    const job = { abortController: new AbortController(), done: false };
    const result = await f._workerRun(rec, [rec.nameEn], job, 1, Date.now() + 1000);
    assert.equal(result.round, 2);
    assert.deepEqual(calls, [['mint', 1], ['mint', 2], ['previewP', 2]]);
  });

  it('ends a job when the official browser check prevents loading the print form', async () => {
    const f = fetcher();
    const frame = {};
    let observe;
    let navigations = 0;
    let closed = 0;
    const page = {
      on: (_event, handler) => { observe = handler; },
      off: () => { observe = null; },
      mainFrame: () => frame,
      goto: async () => {
        navigations++;
        observe({
          request: () => ({ isNavigationRequest: () => true, frame: () => frame }),
          url: () => 'https://bdris.gov.bd/TSPD/',
          status: () => 200,
        });
      },
      locator: () => ({
        filter: () => ({
          first: () => ({ waitFor: async () => { throw Error('Print link did not appear'); } }),
        }),
      }),
    };
    f._newWorkerPage = async () => ({ page, close: async () => { closed++; } });
    const job = await f.ensureOriginal(rec);
    assert.equal(job.result.err, 'UPSTREAM_BROWSER_CHECK');
    assert.equal(navigations, 1);
    assert.equal(closed, 1);
    assert.equal(observe, null);
  });

  it('closes a worker stuck on the print page as soon as the job times out', async () => {
    const f = fetcher();
    f.workers = 1;
    f.jobTimeoutMs = 50;
    let rejectNavigation;
    const page = {};
    let closed = 0;
    f._openPrintForm = () => new Promise((_, reject) => { rejectNavigation = reject; });
    f.browserManager.newContext = async () => ({
      route: async () => {},
      newPage: async () => page,
      close: async () => {
        closed++;
        rejectNavigation(new Error('Browser context closed'));
      },
    });
    const job = await f.ensureOriginal(rec);
    assert.equal(job.result.err, 'JOB_TIMEOUT');
    assert.equal(closed, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.activeJobs, 0);
  });
});

it('queues a saved submission once without requiring a connected browser session', async () => {
  const { isOriginalPending } = require('../../../../shared/originalsDir');
  const f = fetcher();
  let resolveJob;
  let jobStarted;
  const started = new Promise(resolve => { jobStarted = resolve; });
  const wait = new Promise(resolve => { resolveJob = resolve; });
  let calls = 0;
  f._runJob = async () => {
    calls++;
    jobStarted();
    await wait;
    return { ok: false };
  };
  assert.equal(f.saveAndQueue(rec.appId, rec), true);
  assert.equal(f.saveAndQueue(rec.appId, rec), true);
  assert.equal(isOriginalPending(rec.appId, f.originalsDir), true);
  await started;
  assert.equal(calls, 1);
  resolveJob();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(isOriginalPending(rec.appId, f.originalsDir), false);
});
