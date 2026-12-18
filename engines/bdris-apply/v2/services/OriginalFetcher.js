/**
 * OriginalFetcher — আসল BDRIS PDF (কার্যালয়ের কপি) আনয়ন
 *
 * v1 (engines/bdris-apply/original-fetcher.js) থেকে migrate করা, live-proven
 * রেসিপি হুবহু রাখা হয়েছে (probe3c, 2026-10-11):
 *   ১) bdris.gov.bd → "জন্ম নিবন্ধন" nav hover → a[href="/application/print"]-এ CLICK
 *      (public পেজ, লগইন লাগে না; page.goto() দিয়ে সরাসরি গেলে WAF block দেয়)
 *   ২) ফর্ম: appType option value-ই এনক্রিপ্টেড `data`; appId/date/nameEn/mobileNo/email
 *   ৩) ক্যাপচা → লোকাল সলভার (captcha-solve2) → প্রার্থী-তালিকা
 *   ৪) প্রতি প্রার্থী: সাইটের callAjax('/api/application/print') → টোকেন →
 *      fetch('/application/print/preview?data='+টোকেন) → 200 application/pdf = জয়
 *
 * v2 পরিবর্তন:
 * - Class, কোনো global state নেই (browser/jobs সব instance-এর)
 * - BrowserManager থেকে isolated context — নিজস্ব browser instance নেই,
 *   idle-close নেই (browser lifecycle BrowserManager-এর)
 * - BUG FIX (v1): job 'running'-এ চিরতরে আটকে থাকত → ৫ মিনিটের job timeout;
 *   timeout-এ job.done সেট হয় (worker-রা abort করে), সব waiter-রা failure পায়
 * - BUG FIX (v1): jobs Map কখনো পরিষ্কার হতো না → finished job TTL-এর পর মুছে যায়
 * - Promise-based API (v1-এর onDone callback নয়)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');

// PREIUM-PRIVATE (2026-11-13): the private store rule is shared with the
// backend (backend/lib/storedOriginal) so writer and reader agree.
const {
  originalsDir: sharedOriginalsDir, isInsideWebRoot,
  markOriginalPending, clearOriginalPending, pendingOriginalKeys,
} = require('../../../../shared/originalsDir');

const { isCompleteForm1Pdf, storedForm1Size } = require('../../../../shared/form1Pdf');
const { SessionLock } = require('../core/sessionLock');
const { scrubLogText, maskLogId } = require('../core/logScrub');

const SITE = 'https://bdris.gov.bd';

// v1-এর default ছিল 150s; v2-তে ৫ মিনিট (task requirement + hanging-bug fix)
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_WORKERS = 1;
const DEFAULT_CAND_CAP = 24;
const DEFAULT_ROUNDS_PER_WORKER = 3;
// শেষ হওয়া job কতক্ষণ status-এর জন্য থাকবে, তারপর Map থেকে মুছে যাবে
const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000;

// PREMIUM-PROGRESS (2026-10-28): ফেচের লাইভ ধাপ — শুধু ধাপের নাম +
// দেখানোর লেখা; কোনো ব্যক্তিগত তথ্য (নম্বর/নাম/ফোন) কখনো এতে যায় না।
// সার্ভার step + label পাঠায়, ফ্রন্টএন্ড শুধু দেখায়।
const STEP_LABELS = {
  'print-page': '🖨️ প্রিন্ট পেজ খুলছে…',
  'captcha': '🔤 যাচাই চলছে…', // #17: engine-side step, plain customer wording
  'search': '🔍 রেকর্ড খোঁজা হচ্ছে…',
  'pdf': '📄 PDF বানানো হচ্ছে…',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (a, b) => a + Math.floor(Math.random() * Math.max(1, b - a));

// ── in-page ops (v1 probe3c থেকে হুবহু — সাইটের নিজের callAjax + প্লেইন fetch) ──
const PAGE_OPS = `
const __OPS = {
  async mint(A) {
    if (typeof callAjax !== 'function') return { err: 'no-global-callAjax' };
    return await new Promise((res) => {
      let done = false;
      let request;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        res(result);
      };
      const timer = setTimeout(() => {
        finish({ err: 'timeout' });
        try { request?.abort?.(); } catch {}
      }, A.waitMs);
      try {
        request = callAjax('/api/application/print', A.fields, 'POST',
          (data) => finish({ ok: true, token: (typeof data === 'string') ? data : JSON.stringify(data) }),
          (xhr) => finish({ ok: false, status: Number(xhr?.status) || 0 })
        );
      } catch { finish({ err: 'request-error' }); }
    });
  },
  async previewP(A) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), A.waitMs);
    try {
      const r = await fetch(A.url, { credentials: 'include', cache: 'no-store', signal: ctl.signal });
      const ct = r.headers.get('content-type') || '';
      if (r.status === 200 && ct.includes('pdf')) {
        const b = new Uint8Array(await r.arrayBuffer());
        if (b.length >= 5 && b[0] === 37 && b[1] === 80) {
          let s = ''; const CH = 0x8000;
          for (let i = 0; i < b.length; i += CH) s += String.fromCharCode.apply(null, b.subarray(i, i + CH));
          return { ok: true, status: 200, len: b.length, b64: btoa(s) };
        }
      }
      return { ok: false, status: r.status, err: 'not-pdf' };
    } catch {
      return { ok: false, err: ctl.signal.aborted ? 'timeout' : 'request-error' };
    } finally {
      clearTimeout(timer);
    }
  },
  async readCaptcha() {
    const ims = Array.from(document.querySelectorAll('img'));
    const im = ims.find((x) => /captcha/i.test(x.id + ' ' + x.className + ' ' + x.src));
    if (!im || !im.complete || !im.naturalWidth) return null;
    try {
      const cv = document.createElement('canvas');
      cv.width = im.naturalWidth; cv.height = im.naturalHeight;
      const cx = cv.getContext('2d');
      cx.drawImage(im, 0, 0);
      const d = cx.getImageData(0, 0, cv.width, cv.height).data;
      const gray = new Uint8Array(cv.width * cv.height);
      for (let i = 0; i < gray.length; i++) gray[i] = Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]);
      let s = ''; const CH = 0x8000;
      for (let i = 0; i < gray.length; i += CH) s += String.fromCharCode.apply(null, gray.subarray(i, i + CH));
      return { w: cv.width, h: cv.height, grayB64: btoa(s) };
    } catch (e) { return null; }
  },
  async fields() {
    const s = document.querySelector('#appType');
    return { data: s ? s.value : '' };
  }
};
`;

class OriginalFetcher {
  constructor(options = {}) {
    if (!options.browserManager) {
      throw new Error('OriginalFetcher requires browserManager');
    }
    this.browserManager = options.browserManager;
    // PREIUM-PRIVATE (2026-11-13): the Form-1 copy must never be written
    // into the web root — nginx serves frontend/ directly, so a file
    // there downloads for anyone who guesses the name (the backend
    // charge/owner gate never sees that request). Originals go to the
    // private dir outside the web root; the authenticated route / gate
    // are the only way to read one back.
    this.originalsDir = options.originalsDir && !isInsideWebRoot(options.originalsDir)
      ? path.resolve(options.originalsDir)
      : sharedOriginalsDir();
    this.archiveDir = options.archiveDir
      || path.join(__dirname, '..', '..', 'downloads');
    // v1-এর সাথে shared index (read/write — v1 ফাইল modify নয়, শুধু JSON read/write)
    this.indexFile = options.indexFile
      || path.join(__dirname, '..', '..', 'originals-index.json');
    this.solve2 = options.solve2 || require('../../captcha-solve2.js');
    this.workers = Math.max(1, parseInt(options.workers || DEFAULT_WORKERS, 10));
    this.jobTimeoutMs = options.jobTimeoutMs !== undefined ? Math.max(50, parseInt(options.jobTimeoutMs, 10)) : DEFAULT_JOB_TIMEOUT_MS;
    this.candCap = Math.max(4, parseInt(options.candCap || DEFAULT_CAND_CAP, 10));
    this.roundsPerWorker = Math.max(1, parseInt(options.roundsPerWorker || DEFAULT_ROUNDS_PER_WORKER, 10));
    this.jobTtlMs = Math.max(100, parseInt(options.jobTtlMs || DEFAULT_JOB_TTL_MS, 10));
    // AUDIT #9: the background drain was serial, but foreground
    // FETCH_ORIGINAL jobs for different acks opened Chromium contexts
    // in parallel beside the form sessions. One print job at a time;
    // the queue wait is outside the job timeout, and a job that
    // outlives its caller's window still caches its PDF for retry.
    this._jobLock = new SessionLock();

    this.jobs = new Map(); // appId -> { status, promise, result, startedAt, done }
    this.activeJobs = 0;
    this.backgroundQueue = new Set();
    this.backgroundRunning = false;
    this.stopping = false;
    this._tmplCache = null;
    this._log = options.log || ((...a) => console.log('[ORIG-v2]', ...a));
  }

  log(...a) { try { this._log(...a); } catch { /* ignore */ } }

  keyOf(appId) { return String(appId || '').replace(/\D/g, ''); }

  _templates() {
    if (!this._tmplCache) this._tmplCache = this.solve2.loadTemplates();
    return this._tmplCache;
  }

  // ── cache: আগেই আনা PDF ফাইল থাকলে সাথে সাথে ফেরত ──
  cachedOriginal(appId) {
    const key = this.keyOf(appId);
    if (!key) return null;
    const f = path.join(this.originalsDir, 'bdris-original-' + key + '.pdf');
    const bytes = storedForm1Size(f);
    return bytes ? { ok: true, url: '/bdris-original-' + key + '.pdf', path: f, bytes, cached: true } : null;
  }

  // ── job status (v1 originalStatus-এর সমতুল্য) ──
  getStatus(appId) {
    const j = this.jobs.get(this.keyOf(appId));
    return j ? { status: j.status, startedAt: j.startedAt, result: j.result } : null;
  }

  // ── shared index (v1-এর originals-index.json) — submit-সময়ের rec পড়া/লেখা ──
  loadRec(appId) {
    try {
      const m = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      return m[this.keyOf(appId)] || null;
    } catch { return null; }
  }

  saveRec(appId, rec) {
    try {
      let m = {};
      // AUDIT GROUP A #13: a corrupt index is BACKED UP, never silently
      // overwritten with a one-record file (the old catch lost every
      // earlier Form-1 history entry). Missing file is the only fresh
      // start; the write itself is tmp+rename atomic, so a crash
      // mid-write can no longer produce the corrupt file in the first
      // place. A non-object JSON value is corruption too.
      let raw = null;
      try { raw = fs.readFileSync(this.indexFile, 'utf8'); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
      if (raw !== null && raw.trim() !== '') {
        try {
          m = JSON.parse(raw);
          if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('index not an object');
        } catch {
          const bak = this.indexFile + '.corrupt-' + Date.now();
          fs.renameSync(this.indexFile, bak);
          console.log('ORIGINALS-INDEX-CORRUPT: backed up to ' + require('path').basename(bak) + ' — history preserved for manual recovery, new index started');
          m = {};
        }
      }
      m[this.keyOf(appId)] = rec;
      const tmp = this.indexFile + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(m, null, 1));
      fs.renameSync(tmp, this.indexFile);
      return true;
    } catch { return false; }
  }

  saveAndQueue(ack, rec) {
    const key = this.keyOf(ack);
    if (!key || key !== this.keyOf(rec?.appId) || !this.saveRec(ack, rec)) return false;
    this.queueOriginal(key);
    return true;
  }

  queueOriginal(key) {
    if (this.stopping || this.cachedOriginal(key) || this.jobs.has(key) || this.backgroundQueue.has(key)) return;
    this.backgroundQueue.add(key);
    this.updatePending(key, true);
    if (this.backgroundRunning) return;
    this.backgroundRunning = true;
    setImmediate(() => this.drainBackground());
  }

  resumeBackground() {
    for (const key of pendingOriginalKeys(this.originalsDir)) this.queueOriginal(key);
  }

  async drainBackground() {
    try {
      for (const key of this.backgroundQueue) {
        if (this.stopping) break;
        this.backgroundQueue.delete(key);
        try {
          const rec = this.loadRec(key);
          const job = this.jobs.get(key);
          if (rec && this.keyOf(rec.appId) === key && (!job || job.status === 'running')) {
            await this.ensureOriginal(rec);
          }
        } catch {
          this.log('Original PDF background job failed', 'appId=' + maskLogId(key));
        } finally {
          if (!this.stopping) this.updatePending(key, false);
        }
      }
    } finally {
      this.backgroundRunning = false;
    }
  }

  updatePending(key, pending) {
    try {
      (pending ? markOriginalPending : clearOriginalPending)(key, this.originalsDir);
    } catch {
      this.log('Original PDF state write failed', 'appId=' + maskLogId(key));
    }
  }

  // PREMIUM-PROGRESS: ধাপ একবারই সব listener-কে জানাও (একাধিক
  // worker একই ধাপে পৌঁছলেও স্প্যাম নয়; join করা কলারও ধাপ পায়)।
  _progress(job, step) {
    if (!job || !job.listeners || !STEP_LABELS[step]) return;
    if (!job.stepsSeen) job.stepsSeen = new Set();
    if (job.stepsSeen.has(step)) return;
    job.stepsSeen.add(step);
    for (const cb of [...job.listeners]) {
      try { cb(step); } catch { /* listener-এর ভুল job থামাবে না */ }
    }
  }

  /**
   * আসল PDF নিশ্চিত করো — cache → চলমান job-এ join → নতুন job।
   * সবসময় settle হয় (v1-এর hanging bug এখানে fix)।
   * onProgress(step) — লাইভ ধাপ (cache-hit-এ ডাকা হয় না, কারণ
   * সেখানে অপেক্ষাই নেই — সাথে সাথে ফেরত)।
   * @returns Promise<job> — job.result = { ok, url, bytes, ... }
   */
  async ensureOriginal(rec, onProgress) {
    const key = this.keyOf(rec && rec.appId);
    if (!key) throw new Error('MISSING_APPID');

    const cached = this.cachedOriginal(key);
    if (cached) return { status: 'done', result: cached };

    let job = this.jobs.get(key);
    if (job && job.status === 'running') {
      if (typeof onProgress === 'function') job.listeners.add(onProgress);
      return job.promise; // একই appId-র চলমান job-এ join
    }

    job = { status: 'running', result: null, startedAt: Date.now(), done: false, abortController: new AbortController(), promise: null, listeners: new Set(), stepsSeen: new Set() };
    if (typeof onProgress === 'function') job.listeners.add(onProgress);
    this.jobs.set(key, job);
    this.updatePending(key, true);

    job.promise = this._runWithTimeout(rec, job)
      .then((r) => {
        const res = r && typeof r === 'object' ? r : { ok: false, url: null, bytes: 0 };
        this._settleJob(key, job, res.ok ? 'done' : 'failed', res);
        return job;
      })
      .catch((e) => {
        const code = e && e.code;
        const reason = code === 'JOB_TIMEOUT' ? 'JOB_TIMEOUT'
          : ['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(code) ? 'STORAGE_UNAVAILABLE'
          : 'FETCH_FAILED';
        this.log('Original PDF failed', 'appId=' + maskLogId(key), reason);
        const res = { ok: false, url: null, bytes: 0, err: reason };
        this._settleJob(key, job, 'failed', res);
        return job;
      });

    return job.promise;
  }

  _settleJob(key, job, status, result) {
    if (job.status !== 'running') return;
    job.status = status;
    job.result = result;
    job.done = true;
    if (!this.stopping) this.updatePending(key, false);
    // v1 কখনো Map পরিষ্কার করত না (memory leak) — TTL-এর পর মুছে ফেলো
    const t = setTimeout(() => {
      if (this.jobs.get(key) === job) this.jobs.delete(key);
    }, this.jobTtlMs);
    if (t.unref) t.unref();
  }

  // ── v1 bug fix: job-level timeout — worker আটকে গেলেও job 'running'-এ থাকে না ──
  async _runWithTimeout(rec, job) {
    const release = await this._jobLock.acquire('original-print', 'FETCH_ORIGINAL', { waitMs: 15 * 60 * 1000 });
    if (!release) {
      const e = new Error('Original PDF queue wait timed out');
      e.code = 'JOB_TIMEOUT';
      throw e;
    }
    try {
      return await this._runJobTimed(rec, job);
    } finally {
      release();
    }
  }

  async _runJobTimed(rec, job) {
    let timer;
    const timeoutP = new Promise((_, reject) => {
      timer = setTimeout(() => {
        job.done = true;
        job.abortController.abort();
        const e = new Error(`Original PDF fetch timed out after ${Math.round(this.jobTimeoutMs / 1000)}s`);
        e.code = 'JOB_TIMEOUT';
        reject(e);
      }, this.jobTimeoutMs);
    });
    try {
      return await Promise.race([this._runJob(rec, job), timeoutP]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ── isolated worker context (BrowserManager — নিজস্ব browser নেই) ──
  async _newWorkerPage(signal) {
    const ctx = await this.browserManager.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'bn-BD',
      acceptDownloads: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      ignoreHTTPSErrors: true,
    });
    let closing;
    const close = () => {
      signal.removeEventListener('abort', close);
      closing ||= ctx.close().catch(() => {});
      return closing;
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      await ctx.route('**/google-analytics**', (r) => r.abort().catch(() => {}));
      await ctx.route('**/googletagmanager**', (r) => r.abort().catch(() => {}));
      const page = await ctx.newPage();
      signal.throwIfAborted();
      return { page, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async _runOp(page, op, args) {
    try {
      return await page.evaluate(
        new Function('A', PAGE_OPS + '; return __OPS[A.op](...A.args);'),
        { op, args }
      );
    } catch (e) {
      return { err: 'evaluate ' + String(e.message || e).split('\n')[0] };
    }
  }

  async _openPrintForm(page) {
    let accessError;
    let browserCheck = false;
    const recordResponse = response => {
      const request = response.request();
      if (!request.isNavigationRequest()) return;
      try {
        if (request.frame() !== page.mainFrame()) return;
      } catch {
        return;
      }
      const url = new URL(response.url());
      if (url.origin !== SITE) return;
      if (response.status() === 429) accessError = 'UPSTREAM_RATE_LIMITED';
      if (response.status() === 403) accessError = 'UPSTREAM_BROWSER_CHECK';
      browserCheck = /^\/TSPD(?:\/|$)/i.test(url.pathname);
    };
    const checkAccess = (afterFailure = false) => {
      const code = accessError || (afterFailure && browserCheck ? 'UPSTREAM_BROWSER_CHECK' : null);
      if (code) throw Object.assign(new Error(code), { code });
    };
    page.on('response', recordResponse);
    try {
      // The birth and death menus share a URL. Pick the birth link by label.
      await page.goto(SITE, { waitUntil: 'commit', timeout: 25000 });
      checkAccess();
      const printLink = page.locator('a[href="/application/print"]')
        .filter({ hasText: /জন্ম\s+নিবন্ধন\s+আবেদন.*প্রিন্ট/ }).first();
      await printLink.waitFor({ state: 'attached', timeout: 15000 });
      checkAccess();
      if (!await printLink.isVisible()) {
        const menu = page.locator('.navbar-collapse .dropdown.yamm-fw > a[href="/br/application"]').first();
        await menu.hover({ timeout: 8000 });
      }
      checkAccess();
      await printLink.click({ timeout: 10000 });
      checkAccess();
      await page.waitForSelector('#appId', { timeout: 25000 });
      checkAccess();
      await page.waitForFunction(() => typeof window.callAjax === 'function', { timeout: 10000 });
      checkAccess();
    } catch (error) {
      checkAccess(true);
      throw error;
    } finally {
      page.off('response', recordResponse);
    }
  }

  async _fillForm(page, rec) {
    await page.evaluate((cfg) => {
      const $ = window.jQuery;
      try { if ($ && $.validator && $.validator.methods) $.validator.methods.englishLettersOnly = function () { return true; }; } catch (e) {}
      const setV = (sel, val) => {
        const el = document.querySelector(sel);
        if (!el) return;
        if ($) { $(el).val(val).trigger('input').trigger('change'); }
        else { el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
      };
      const s = document.querySelector('#appType');
      if (s) { for (const o of s.options) if (o.text.includes('জন্ম নিবন্ধনের')) { if ($) $(s).val(o.value).trigger('change'); else s.value = o.value; } }
      setV('#appId', cfg.appId);
      setV('#date', cfg.date);
      setV('#nameEn', cfg.nameEn);
      setV('#mobileNo', cfg.mobileNo);
      setV('#email', cfg.email || '');
    }, rec);
  }

  async _readCaptchaReady(page) {
    for (let i = 0; i < 4; i++) {
      await page.waitForFunction(() => {
        const ims = Array.from(document.querySelectorAll('img'));
        const im = ims.find((x) => /captcha/i.test(x.id + ' ' + x.className + ' ' + x.src));
        return im && im.complete && im.naturalWidth > 0;
      }, { timeout: 8000 }).catch(() => {});
      const cap = await this._runOp(page, 'readCaptcha', []);
      if (cap && cap.grayB64) return cap;
      await sleep(400);
    }
    return null;
  }

  async _workerRun(rec, variants, job, wid, deadline) {
    const { page, close } = await this._newWorkerPage(job.abortController.signal);
    try {
      for (let round = 1; round <= this.roundsPerWorker; round++) {
        if (job.done || Date.now() > deadline) return null;
        const nameEn = variants[(wid + round - 1) % variants.length];
        this._progress(job, 'print-page');
        try { await this._openPrintForm(page); }
        catch (e) {
          if (job.done) return null;
          if (['UPSTREAM_BROWSER_CHECK', 'UPSTREAM_RATE_LIMITED'].includes(e.code)) {
            job.done = true;
            return { err: e.code };
          }
          this.log('W' + wid, 'open-fail', scrubLogText(String(e.message || e).split('\n')[0], 80));
          await sleep(jitter(1200, 2500));
          continue;
        }
        if (job.done) return null;
        await this._fillForm(page, { ...rec, nameEn }).catch(() => {});
        if (job.done) return null;
        this._progress(job, 'captcha');
        const cap = await this._readCaptchaReady(page);
        if (!cap) { this.log('W' + wid, 'captcha-miss round', round); continue; }
        const gray = Buffer.from(cap.grayB64, 'base64');
        let cands = [];
        try { cands = this.solve2.candidatesFromGray(gray, cap.w, cap.h, this._templates(), { cap: this.candCap }).list; }
        catch (e) { this.log('W' + wid, 'solve-err', scrubLogText(e.message || e, 100)); }
        if (!cands.length) cands = ['abc12'];
        const f = await this._runOp(page, 'fields', []);
        const base = { data: (f && f.data) || '', appId: rec.appId, date: rec.date, nameEn, mobileNo: rec.mobileNo, email: rec.email || '' };
        if (!base.data) { this.log('W' + wid, 'no-appType'); await sleep(800); continue; }
        this.log('Original PDF: worker', wid, 'round', round, 'verification started');
        let mintFails = 0;
        this._progress(job, 'search');
        for (const c of cands) {
          if (job.done || Date.now() > deadline) return null;
          const m = await this._runOp(page, 'mint', [{
            fields: { ...base, captchaAns: c },
            waitMs: Math.min(20000, Math.max(1, deadline - Date.now())),
          }]);
          if (!m || !m.ok || !m.token) {
            if (m?.err === 'timeout' || m?.status === 429 || m?.status >= 500) {
              this.log('Original PDF search unavailable', 'worker', wid, 'round', round, m.err || m.status);
              break;
            }
            mintFails++;
            if (mintFails >= 6) { this.log('W' + wid, 'mint-fail streak — reload'); break; }
            await sleep(jitter(120, 320));
            continue;
          }
          mintFails = 0;
          const url = SITE + '/application/print/preview?data=' + encodeURIComponent(String(m.token).trim());
          const p = await this._runOp(page, 'previewP', [{
            url,
            waitMs: Math.min(30000, Math.max(1, deadline - Date.now())),
          }]);
          if (p && p.ok && p.b64) return { b64: p.b64, bytes: p.len, answer: c, worker: wid, round };
          this.log('Original PDF preview unavailable', 'worker', wid, 'round', round, p?.status || (p?.err === 'timeout' ? 'timeout' : 'request-error'));
          await sleep(jitter(120, 320));
        }
      }
      return null;
    } finally {
      await close();
    }
  }

  async _runJob(rec, job) {
    const t0 = Date.now();
    const deadline = t0 + this.jobTimeoutMs;
    const variants = [...new Set([rec.nameEn, ...(rec.altNameEn || [])].map((s) => String(s || '').trim()).filter(Boolean))];
    if (!variants.length) variants.push('');
    this.activeJobs++;
    try {
      const workers = [];
      for (let w = 0; w < this.workers; w++) {
        workers.push(
          this._workerRun(rec, variants, job, w + 1, deadline)
            .then(result => {
              if (!result?.b64) return result?.err ? result : null;
              const pdf = Buffer.from(result.b64, 'base64');
              if (!isCompleteForm1Pdf(pdf)) return null;
              job.done = true;
              return { ...result, pdf };
            })
            .catch(() => null)
        );
      }
      const results = await Promise.all(workers);
      if (job.abortController.signal.aborted) return { ok: false };
      const hit = results.find(result => result?.pdf);
      if (hit) {
        this._progress(job, 'pdf');
        const buf = hit.pdf;
        const file = 'bdris-original-' + this.keyOf(rec.appId) + '.pdf';
        const target = path.join(this.originalsDir, file);
        const temp = target + '.' + randomUUID() + '.tmp';
        fs.mkdirSync(this.originalsDir, { recursive: true, mode: 0o700 });
        try {
          fs.writeFileSync(temp, buf, { flag: 'wx', mode: 0o600 });
          fs.renameSync(temp, target);
        } finally {
          try { fs.unlinkSync(temp); } catch { /* absent after rename */ }
        }
        try {
          fs.mkdirSync(this.archiveDir, { recursive: true });
          fs.writeFileSync(path.join(this.archiveDir, Date.now() + '-' + file), buf);
        } catch { /* সংরক্ষণ ঐচ্ছিক */ }
        this.log('HIT appId=' + rec.appId, buf.length + 'B', 'worker', hit.worker, 'round', hit.round, (Date.now() - t0) + 'ms');
        return { ok: true, url: '/' + file, path: target, bytes: buf.length, ms: Date.now() - t0, worker: hit.worker, round: hit.round };
      }
      job.done = true;
      const reason = results.find(result => result?.err)?.err || 'FETCH_FAILED';
      this.log('Original PDF unavailable', 'appId=' + maskLogId(rec.appId), reason, (Date.now() - t0) + 'ms');
      return { ok: false, url: null, bytes: 0, err: reason, ms: Date.now() - t0 };
    } finally {
      this.activeJobs--;
    }
  }

  async shutdown() {
    this.stopping = true;
    // BrowserManager-এর browser বন্ধ করি না — শুধু নিজের timer/job পরিষ্কার
    for (const [key, job] of this.jobs) {
      job.done = true;
      if (job.status === 'running') {
        job.abortController.abort();
        job.status = 'failed';
        job.result = { ok: false, url: null, bytes: 0, err: 'shutdown' };
      }
      this.jobs.delete(key);
    }
    this.activeJobs = 0;
  }
}

module.exports = { OriginalFetcher, STEP_LABELS };
