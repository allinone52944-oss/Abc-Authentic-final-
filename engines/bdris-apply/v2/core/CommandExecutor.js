/**
 * CommandExecutor — Executes commands with guarantees
 *
 * Principles:
 * - Every command gets a response (never hangs)
 * - Timeout with defined fallback
 * - Deduplication by command ID
 * - Progress events for long operations
 * - Structured errors
 */

// FINAL-SOLUTION (2026-10-30, problem-map #5): stable in-flight
// join key for one press. Volatile per-emit fields are excluded
// (_opId: the frontend mints a fresh one per emit, so including it
// would defeat the join; _commandId/_timeoutMs likewise), while
// the payload itself — including the charge token — stays in the
// key, so a genuinely new attempt (new code, new charge) still
// runs separately. Long strings (doc base64) are sampled, never
// fully hashed, and the key itself is never logged (it can carry
// phone/name material in hashed form only, and even that is
// never printed).
const { BDRIS_TIMEOUT_BN } = require('./bdrisReachability');
const { SessionLock } = require('./sessionLock');

// AUDIT #9 (2026-12-18): commands that drive (or read) the session's
// ONE bot page. FETCH_ORIGINAL is deliberately absent — it runs in
// its own isolated context and must never queue behind a form op —
// and so is HTTP_PATH_STATUS (no page at all). Bounded lock waits:
// a step waits out a short geo mirror, but a second tab's step is
// refused honestly instead of interleaving fills on one form or
// running stale minutes later.
const PAGE_COMMAND_WAIT_MS = {
  GET_ADDRESS_OPTIONS: 20000,
  ENSURE_READY: 20000,
  HTTP_PROBE_STAGE_A: 20000,
  SUBMIT_HTTP_CHAIN: 60000,
};
function pageCommandWaitMs(name) {
  if (name.startsWith('SUBMIT_')) return PAGE_COMMAND_WAIT_MS[name] || 60000;
  return PAGE_COMMAND_WAIT_MS[name] || 0;
}
const PAGE_BUSY_BN = 'এই আবেদনের আরেকটি কাজ এখনো চলছে (হতে পারে আরেকটি ট্যাবে) — সেটা শেষ হলে আবার চাপুন। আপনার তথ্য ও খসড়া অক্ষত আছে।';

function stableOpKey(value, depth = 0) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') {
    if (value.length <= 64) return JSON.stringify(value);
    return `str:${value.length}:${value.slice(0, 32)}|${value.slice(-32)}`;
  }
  if (typeof value !== 'object' || depth > 4) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableOpKey(v, depth + 1)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => !['_opId', '_commandId', '_timeoutMs', '_submitSource'].includes(k)).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableOpKey(value[k], depth + 1)}`).join(',')}}`;
}

class CommandExecutor {
  constructor(options = {}) {
    this.handlers = new Map(); // commandName -> handler
    this.defaultTimeoutMs = options.defaultTimeoutMs || 60000;
    this.completedCommands = new Map(); // commandId -> result (for dedup)
    this.maxCacheSize = 100;
    this.inflightCommands = new Map(); // join key -> promise (for in-flight dedup)
    this.inflightOps = new Map(); // user|op -> join key (code send/submit slot)
    // #9: the server passes the SessionManager's lock so socket DOM
    // work, executor ops and idle expiry all see the same page state;
    // standalone executors (tests) keep their own.
    this.lock = options.lock || new SessionLock();
    this.onCommandTimeout = options.onCommandTimeout || null;
    this.zombieGraceMs = options.zombieGraceMs || 15000;
    this.lockWaitMs = options.lockWaitMs || null; // test override
  }

  register(name, handler, options = {}) {
    this.handlers.set(name, {
      fn: handler,
      timeoutMs: options.timeoutMs || this.defaultTimeoutMs,
    });
  }

  async execute(commandName, params = {}, context = {}) {
    const handler = this.handlers.get(commandName);
    if (!handler) {
      return { ok: false, error: 'UNKNOWN_COMMAND', message: `Unknown command: ${commandName}` };
    }

    // Deduplication
    const cmdId = params._commandId;
    if (cmdId && this.completedCommands.has(cmdId)) {
      return this.completedCommands.get(cmdId);
    }

    const emit = context.emit || (() => {});
    const timeoutMs = params._timeoutMs || handler.timeoutMs;

    // FINAL-SOLUTION (2026-10-30, problem-map #5): socket-path
    // in-flight join. The HTTP chain got its guard at 3cc84c5, but
    // the socket path never had one: tonight's journal shows a bot
    // SUBMIT_S4_OTP enqueued TWICE from one user press, and the
    // completed-only _commandId dedup cannot catch it (the
    // frontend's _opId differs per emit and is never mapped to
    // _commandId). A concurrent identical SUBMIT_* op for the same
    // user now JOINS the in-flight run and receives its result —
    // never a second execution. Sequential replays (after the
    // first run settles) still run: only concurrent duplicates
    // join. Failures are never cached — a joined caller gets the
    // first run's outcome, and a later retry runs fresh.
    // Restricted to SUBMIT_* (the page-mutating ops): read-only
    // commands keep their existing behaviour.
    let joinKey = null;
    let opSlot = null;
    let user = 'anon';
    if (commandName.startsWith('SUBMIT_')) {
      try {
        user = (context && (context.userId || (context.session && context.session.userId))) || 'anon';
        joinKey = `${user}|${commandName}|${stableOpKey(params)}`;
      } catch {
        joinKey = null; // unhashable payload → old behaviour (run), never a wrong join
      }
      if (joinKey) {
        const inflight = this.inflightCommands.get(joinKey);
        if (inflight) {
          console.log(`EXECUTOR-JOIN: ${commandName} joined in-flight run`);
          return inflight;
        }
        // OP-LOCK (audit item 6): identical payloads join above,
        // but a DIFFERENT code send/submit for the same user while
        // one runs (second tab, edited number, double press that
        // changed ctx) used to drive the same page in parallel —
        // a second SMS, cap burned. It is refused honestly; the
        // running op's ack is the one that counts, and a press
        // after it settles runs fresh. Other steps keep the old
        // join-only behaviour.
        if (commandName === 'SUBMIT_S4_PREP' || commandName === 'SUBMIT_S4_OTP') {
          const slot = `${user}|${commandName}`;
          if (this.inflightOps.has(slot)) {
            console.log(`EXECUTOR-OP-IN-FLIGHT: ${commandName} refused, one already running`);
            const reason = commandName === 'SUBMIT_S4_PREP'
              ? 'আগের কোড পাঠানো এখনো চলছে — সেটা শেষ না হওয়া পর্যন্ত আরেকটা কোড পাঠানো হবে না'
              : 'আগের জমা এখনো চলছে — সেটা শেষ না হওয়া পর্যন্ত আবার জমা দেওয়া হবে না';
            return { ok: false, code: 'OP_IN_FLIGHT', message: reason, failed: [{ code: 'OP_IN_FLIGHT', reason }] };
          }
          opSlot = slot;
        }
      }
    }

    const runPromise = (async () => {
      // #9 per-session page lock. The executor timeout below starts
      // only AFTER the page is ours, so queueing behind a short geo
      // mirror never eats the step's own window.
      const sessionId = context && context.session && context.session.id;
      const _pageWait = pageCommandWaitMs(commandName);
      const waitMs = _pageWait ? (this.lockWaitMs != null ? this.lockWaitMs : _pageWait) : 0;
      let release = null;
      let releaseDeferred = false;
      if (sessionId && waitMs > 0) {
        release = await this.lock.acquire(sessionId, commandName, {
          waitMs,
          onWait: () => {
            try {
              emit('BOT_STATUS', { status: 'QUEUED', message: '⏳ এই আবেদনের আগের কাজটি শেষ হওয়ার অপেক্ষায় আছেন — আপনার জায়গা ধরা আছে, পেজ বন্ধ করবেন না।' });
            } catch { /* progress must never break the op */ }
          },
        });
        if (!release) {
          console.log(`EXECUTOR-PAGE-BUSY: ${commandName} refused, page held by ${this.lock.holder(sessionId) || 'another op'}`);
          return { ok: false, code: 'OP_IN_FLIGHT', error: 'OP_IN_FLIGHT', message: PAGE_BUSY_BN, failed: [{ code: 'OP_IN_FLIGHT', reason: PAGE_BUSY_BN }] };
        }
      }
      const abort = new AbortController();
      let handlerPromise = null;
      try {
        handlerPromise = (async () => handler.fn(params, { ...context, emit, signal: abort.signal }))();
        const result = await this.withTimeout(
          handlerPromise,
          timeoutMs,
          commandName
        );

      const response = { ok: true, ...result };

      // Cache for dedup
      if (cmdId) {
        this.completedCommands.set(cmdId, response);
        if (this.completedCommands.size > this.maxCacheSize) {
          const firstKey = this.completedCommands.keys().next().value;
          this.completedCommands.delete(firstKey);
        }
      }

        return response;
      } catch (e) {
        if (e.code === 'COMMAND_TIMEOUT') {
          // #9 zombie cleanup: withTimeout only stops WAITING — the
          // Playwright work kept driving the shared page while the
          // next op started on it. Now the op is aborted, the server
          // drops the untrusted session (closing the page is the real
          // Playwright abort; the ack below stays the honest TIMEOUT
          // the frontend already handles, submit-unknown included),
          // and the page lock is held until the zombie actually
          // settles or a bounded grace runs out — never released into
          // a parallel fill, never held forever.
          try { abort.abort(); } catch { /* already settled */ }
          if (this.onCommandTimeout && sessionId && waitMs > 0) { // page ops only: an isolated PDF job never drops the form session
            try { await this.onCommandTimeout(commandName, context); } catch { /* cleanup is best-effort */ }
          }
          if (release && handlerPromise) {
            releaseDeferred = true;
            const grace = setTimeout(() => release(), this.zombieGraceMs);
            if (grace.unref) grace.unref();
            handlerPromise.then(
              () => { clearTimeout(grace); release(); },
              () => { clearTimeout(grace); release(); },
            );
          }
          // S4PREP silent-timeout fix (2026-10-28): a timeout used to
          // leave zero journal trace — the op died silently while the
          // frontend showed 'sending' forever. Log every timeout
          // (command + window only, never params: a submit payload
          // can carry a phone number).
          console.log(`EXECUTOR-TIMEOUT: ${commandName} after ${timeoutMs}ms`);
          return {
            ok: false,
            error: 'TIMEOUT',
            message: BDRIS_TIMEOUT_BN, // #17: code stays TIMEOUT for the frontend branches; the customer never reads English
          };
        }
        // Same silence rule for failures: command + code only.
        console.log(`EXECUTOR-FAILED: ${commandName} ${e.code || 'ERROR'}`);
        return {
          ok: false,
          error: 'EXECUTION_FAILED',
          message: e.message || 'Command execution failed',
        };
      } finally {
        if (release && !releaseDeferred) release();
      }
    })();
    if (opSlot) this.inflightOps.set(opSlot, joinKey);
    if (joinKey) {
      this.inflightCommands.set(joinKey, runPromise);
      try {
        return await runPromise;
      } finally {
        // Delete only if this run still owns the slot (a later
        // run for the same key must never be evicted by this one).
        if (this.inflightCommands.get(joinKey) === runPromise) this.inflightCommands.delete(joinKey);
        if (opSlot && this.inflightOps.get(opSlot) === joinKey) this.inflightOps.delete(opSlot);
      }
    }
    return runPromise;
  }

  withTimeout(promise, ms, name) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const e = new Error(`${name} timed out`);
        e.code = 'COMMAND_TIMEOUT';
        reject(e);
      }, ms);

      promise.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); }
      );
    });
  }

  getRegisteredCommands() {
    return [...this.handlers.keys()];
  }
}

module.exports = { CommandExecutor, pageCommandWaitMs, PAGE_BUSY_BN };
