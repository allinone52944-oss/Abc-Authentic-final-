'use strict';

/**
 * AUDIT #9 (2026-12-18) — one FIFO lock per bot session page.
 *
 * Verified gap: only SUBMIT_S4_PREP/SUBMIT_S4_OTP had an op slot
 * (audit item 6). Every other step, the geo cascade and the DOM
 * mirror could drive the SAME page in parallel — a second tab of
 * the same user reuses the same session by design (reconnect must
 * keep working), so two tabs could interleave fills on one form,
 * and a timed-out op's zombie work kept driving the page while the
 * next op started on it.
 *
 * This lock serialises page work per session id. Waiting is always
 * bounded: a caller that cannot get the page in waitMs gets null
 * and must answer honestly (never a silent hang, never a stale op
 * running minutes later after its caller gave up — the waiter is
 * removed from the queue on timeout). onWait fires once, when the
 * caller actually has to queue, so the UI can say so in Bengali.
 * Release is idempotent and hands the page to the next waiter.
 */
class SessionLock {
  constructor() {
    this._held = new Map(); // id -> { label, waiters: [] }
  }

  isBusy(id) {
    return !!(id && this._held.has(String(id)));
  }

  holder(id) {
    const h = id ? this._held.get(String(id)) : null;
    return h ? h.label : null;
  }

  /**
   * @returns {Promise<Function|null>} release(), or null when the
   * bounded wait ran out (the caller answers honestly).
   */
  acquire(id, label, { waitMs = 30000, onWait = null } = {}) {
    if (!id) return Promise.resolve(() => {});
    const key = String(id);
    const held = this._held.get(key);
    if (!held) {
      this._held.set(key, { label: label || 'op', waiters: [] });
      return Promise.resolve(this._releaser(key));
    }
    if (typeof onWait === 'function') {
      try { onWait(held.label); } catch { /* progress must never break the op */ }
    }
    if (!(waitMs > 0)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { label: label || 'op', resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const h = this._held.get(key);
        if (h) h.waiters = h.waiters.filter((w) => w !== waiter);
        resolve(null); // bounded: never a silent hang, never a stale run
      }, waitMs);
      if (waiter.timer.unref) waiter.timer.unref();
      held.waiters.push(waiter);
    });
  }

  _releaser(key) {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const h = this._held.get(key);
      if (!h) return;
      const next = h.waiters.shift();
      if (!next) {
        this._held.delete(key);
        return;
      }
      clearTimeout(next.timer);
      h.label = next.label;
      next.resolve(this._releaser(key));
    };
  }

  /** Run fn under the lock; {locked:false} when the wait ran out. */
  async withLock(id, label, fn, opts = {}) {
    const release = await this.acquire(id, label, opts);
    if (!release) return { locked: false, holder: this.holder(id) };
    try {
      return { locked: true, value: await fn() };
    } finally {
      release();
    }
  }
}

module.exports = { SessionLock };
