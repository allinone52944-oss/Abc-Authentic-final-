/**
 * SessionManager — User session lifecycle
 *
 * Principles:
 * - Each session is isolated (own browser context)
 * - Sessions expire after timeout
 * - Automatic cleanup
 * - No shared state between sessions
 *
 * AUDIT #9 (2026-12-18) — Chromium capacity on the 956MB server.
 * Verified gaps: a session is created on page load (the user's
 * 2026-10-17 instruction — kept, not removed), there was NO global
 * cap or queue at all, an open idle tab's 4-minute KEEPALIVE kept
 * its Chromium page alive forever, two tabs of one user racing
 * START could create two sessions, and expiry could in principle
 * close a page under a running op. Now:
 * - a conservative RAM-aware cap (BDRIS_MAX_SESSIONS overrides),
 *   with a FIFO queue: the waiter is told its position in Bengali
 *   (onQueue, heartbeat included) and the wait is bounded — a
 *   queue timeout is an honest Bengali error, never a silent hang
 *   and never an OOM thrash that slows everyone;
 * - concurrent creates for the same user coalesce into one session;
 * - a session with page work in flight (the per-session lock) is
 *   NEVER expired — an active code-send/submit cannot be killed by
 *   the idle clock; it expires on a later pass once truly idle;
 * - touch() cannot revive a session already past its idle limit.
 * The frontend half (activity-aware KEEPALIVE) lives in
 * frontend/bdris-apply.html: typing/OTP-waiting keeps the session,
 * a truly idle tab lets it die and the draft stays.
 */

const os = require('node:os');
const { SessionLock } = require('./sessionLock');
// Names-only submit/verify request logging (alternative path 2,
// 2026-10-25): warm-pool pages bypass BrowserManager.newPage, so
// attach here too. attach() is idempotent (marker on the page), so a
// page already carrying the listener is left alone. OFF by default.
const { attachRequestNameLog } = require('../services/RequestNameLog');

/** RAM-aware session cap. Env wins (1..20); the 956MB live server
 *  gets 2 form pages (+ its 1 warm page) instead of unbounded
 *  contexts swapping each other out. */
function sessionCapForMemory(totalBytes, envVal) {
  const raw = parseInt(envVal, 10);
  if (Number.isFinite(raw) && raw > 0) return Math.min(20, Math.max(1, raw));
  const gb = (Number(totalBytes) || 0) / 1024 ** 3;
  if (gb > 0 && gb < 1.5) return 2;
  if (gb > 0 && gb < 3) return 3;
  return 5;
}

const QUEUE_TIMEOUT_BN = 'এখন সব আসন ব্যস্ত — অন্য আবেদন চলছে বলে সংযোগ দেওয়া যায়নি। আপনার তথ্য ও খসড়া অক্ষত আছে; কিছুক্ষণ পর আবার চেষ্টা করুন।';

class SessionManager {
  constructor(options = {}) {
    this.sessions = new Map(); // sessionId -> session
    this.browserManager = options.browserManager;
    this.sessionTimeoutMs = options.sessionTimeoutMs || 25 * 60 * 1000; // 25 min
    this.cleanupInterval = null;
    this.onSessionExpired = options.onSessionExpired || (() => {});
    this.maxSessions = options.maxSessions
      || sessionCapForMemory(os.totalmem(), process.env.BDRIS_MAX_SESSIONS);
    const qRaw = parseInt(process.env.BDRIS_SESSION_QUEUE_MS, 10);
    this.queueTimeoutMs = options.queueTimeoutMs
      || (Number.isFinite(qRaw) && qRaw > 0 ? qRaw : 3 * 60 * 1000);
    this.queueHeartbeatMs = options.queueHeartbeatMs || 10000;
    this.lock = options.lock || new SessionLock(); // per-session page lock (#9)
    this._reserved = 0; // slots held by creates still loading a page
    this._waiters = []; // FIFO capacity queue
    this._creating = new Map(); // userId -> { promise, listeners }
    this._closing = false;
  }

  generateId() {
    return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  activeCount() {
    return [...this.sessions.values()].filter(s => s.state === 'ACTIVE').length;
  }

  /** True while no new session may start (cap reached or a queue
   *  already waiting — a newcomer never jumps the queue). */
  atCapacity() {
    return this.activeCount() + this._reserved >= this.maxSessions || this._waiters.length > 0;
  }

  _queueInfo(waiter) {
    return {
      position: this._waiters.indexOf(waiter) + 1,
      waiting: this._waiters.length,
      active: this.activeCount(),
      max: this.maxSessions,
    };
  }

  _notifyQueue(waiter) {
    for (const cb of [...waiter.listeners]) {
      try { cb(this._queueInfo(waiter)); } catch { /* progress must never break the queue */ }
    }
  }

  /** Reserve one capacity slot, queueing FIFO with Bengali-visible
   *  progress when full. Bounded: rejects SESSION_QUEUE_TIMEOUT. */
  _acquireSlot(listeners) {
    if (!this.atCapacity()) {
      this._reserved++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { listeners, resolve, reject, timer: null, heartbeat: null };
      this._waiters.push(waiter);
      const drop = () => {
        clearTimeout(waiter.timer);
        clearInterval(waiter.heartbeat);
        this._waiters = this._waiters.filter((w) => w !== waiter);
      };
      waiter.drop = drop;
      waiter.timer = setTimeout(() => {
        drop();
        const e = new Error(QUEUE_TIMEOUT_BN);
        e.code = 'SESSION_QUEUE_TIMEOUT';
        reject(e);
      }, this.queueTimeoutMs);
      if (waiter.timer.unref) waiter.timer.unref();
      // Heartbeat: the tab's start watchdog measures silence, so a
      // queued user keeps hearing their real position instead of
      // being told "try again" while their place is held.
      waiter.heartbeat = setInterval(() => this._notifyQueue(waiter), this.queueHeartbeatMs);
      if (waiter.heartbeat.unref) waiter.heartbeat.unref();
      this._notifyQueue(waiter);
    });
  }

  _releaseSlot() {
    // Hand the freed slot to the next waiter (it stays reserved for
    // them), or give it back to the pool.
    if (this._waiters.length && this._reserved > 0) {
      const next = this._waiters[0];
      next.drop();
      next.resolve(); // reservation transfers, _reserved unchanged
      this._waiters.forEach((w) => this._notifyQueue(w));
      return;
    }
    if (this._reserved > 0) this._reserved--;
  }

  /** A session ended: a queued create may start now. */
  _wakeQueue() {
    while (this._waiters.length && this.activeCount() + this._reserved < this.maxSessions) {
      const next = this._waiters[0];
      next.drop();
      this._reserved++;
      next.resolve();
    }
    this._waiters.forEach((w) => this._notifyQueue(w));
  }

  async create(userId, metadata = {}, hooks = {}) {
    // Two tabs of one user racing START used to create two Chromium
    // pages (findByUser ran before either existed). Concurrent
    // creates coalesce; every caller still hears queue progress.
    const key = userId ? String(userId) : null;
    if (key && this._creating.has(key)) {
      const entry = this._creating.get(key);
      if (typeof hooks.onQueue === 'function') entry.listeners.add(hooks.onQueue);
      return entry.promise;
    }
    const listeners = new Set(typeof hooks.onQueue === 'function' ? [hooks.onQueue] : []);
    const promise = this._create(userId, metadata, listeners);
    if (key) {
      this._creating.set(key, { promise, listeners });
      promise.then(
        () => { if (this._creating.get(key)?.promise === promise) this._creating.delete(key); },
        () => { if (this._creating.get(key)?.promise === promise) this._creating.delete(key); },
      );
    }
    return promise;
  }

  async _create(userId, metadata, listeners) {
    if (this._closing) throw new Error('Session manager is shutting down');
    await this._acquireSlot(listeners);
    let session = null;
    try {
      const sessionId = this.generateId();
      // 2026-10-25 warm-up: warm page থাকলে সেটাই নাও — নতুন পেজ +
      // form-load এর খরচ বাঁচে। না থাকলে আগের মতো নতুন পেজ।
      let page = null;
      if (typeof this.browserManager.takeWarmPage === 'function') {
        page = this.browserManager.takeWarmPage();
      }
      const pagePreloaded = !!page; // warm = form already loaded+verified at pool time
      if (!page) page = await this.browserManager.newPage();
      // Belt-and-braces attach for warm-pool pages (no-op when OFF,
      // no-op when already attached, failures swallowed).
      attachRequestNameLog(page);

      session = {
        id: sessionId,
        userId: userId || null,
        page,
        pagePreloaded,
        createdAt: Date.now(),
        lastActivity: Date.now(),
        metadata,
        state: 'ACTIVE', // ACTIVE | EXPIRED | CLOSED
      };

      this.sessions.set(sessionId, session);
      this.startCleanup();
      return session;
    } finally {
      // The reservation becomes the live session itself, or is
      // handed to the next waiter when page creation failed.
      if (session) {
        if (this._reserved > 0) this._reserved--;
        this._wakeQueue();
      } else {
        this._releaseSlot();
      }
    }
  }

  get(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (s.state !== 'ACTIVE') return null;
    if (Date.now() - s.lastActivity > this.sessionTimeoutMs && !this.lock.isBusy(s.id)) {
      this.expire(s.id);
      return null;
    }
    return s;
  }

  touch(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s || s.state !== 'ACTIVE') return;
    // A keepalive arriving after the idle limit must not revive a
    // session the cleanup pass is about to close (a half-dead page
    // reported ready). Busy sessions always touch: work is activity.
    if (Date.now() - s.lastActivity > this.sessionTimeoutMs && !this.lock.isBusy(s.id)) {
      this.expire(s.id).catch(() => {});
      return;
    }
    s.lastActivity = Date.now();
  }

  async expire(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s || s.state !== 'ACTIVE') return;
    // Never close a page under a running op: an active code-send or
    // submit finishes with its honest ack, and a later cleanup pass
    // expires the session once it is truly idle.
    if (this.lock.isBusy(sessionId)) return;
    s.state = 'EXPIRED';
    await this.destroy(sessionId);
    this.onSessionExpired(sessionId, s.userId);
  }

  async destroy(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.state = 'CLOSED';
    if (s.page) {
      await this.browserManager.closePage(s.page).catch(() => {});
    }
    this.sessions.delete(sessionId);
    if (this.sessions.size === 0) {
      this.stopCleanup();
    }
    this._wakeQueue(); // a queued user takes the freed seat at once
  }

  // Find active session for a user (for same-user takeover)
  findByUser(userId) {
    if (!userId) return null;
    for (const s of this.sessions.values()) {
      if (s.state === 'ACTIVE' && String(s.userId) === String(userId)) {
        if (Date.now() - s.lastActivity <= this.sessionTimeoutMs || this.lock.isBusy(s.id)) {
          return s;
        }
      }
    }
    return null;
  }

  startCleanup() {
    if (this.cleanupInterval) return;
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      for (const [id, s] of this.sessions) {
        if (s.state === 'ACTIVE' && now - s.lastActivity > this.sessionTimeoutMs) {
          this.expire(id).catch(() => {}); // expire() itself spares busy pages
        }
      }
    }, 60000); // Check every minute
    if (this.cleanupInterval.unref) this.cleanupInterval.unref();
  }

  stopCleanup() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  async closeAll() {
    this._closing = true;
    this.stopCleanup();
    for (const w of [...this._waiters]) {
      w.drop();
      const e = new Error(QUEUE_TIMEOUT_BN);
      e.code = 'SESSION_QUEUE_TIMEOUT';
      w.reject(e);
    }
    this._waiters = [];
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.destroy(id).catch(() => {});
    }
  }

  getStats() {
    return {
      active: this.activeCount(),
      total: this.sessions.size,
      max: this.maxSessions,
      queued: this._waiters.length,
    };
  }
}

module.exports = { SessionManager, sessionCapForMemory, QUEUE_TIMEOUT_BN };
