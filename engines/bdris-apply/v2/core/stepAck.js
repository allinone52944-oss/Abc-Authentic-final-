'use strict';

/**
 * S4PREP silent-timeout fix (2026-10-28) — STEP_CHANGE_ACK shaping.
 *
 * Root cause (live-proven 2026-10-28, then code-proven): the executor
 * returns a TIMEOUT as {ok:false, error:'TIMEOUT', message} with NO
 * failed list, and the legacy SUBMIT handler forwarded it verbatim as
 * STEP_CHANGE_ACK {ok:false, failed:[], message}. manualStepAck's
 * failure branch requires d.blocked || failed.length, so a TIMEOUT
 * SKIPPED the failure branch and landed in the success branch's
 * S4_PREP block, which renders the OTP 'sending' view whenever
 * otpSent !== true (and skips busy(false) unless otpStage === 'code'):
 * the timeout masqueraded as 'sending' forever, with disabled
 * buttons and no error. toStepAck guarantees every !ok result
 * carries a non-empty failed list, so the failure branch always
 * fires (fail box + retry banner + busy freed). Success shapes pass
 * through unchanged; an existing failed list is never replaced.
 *
 * shouldDropSession pins the zombie rule: withTimeout never cancels
 * the underlying Playwright work, so a timed-out op keeps driving
 * the shared session.page in the background, and sessions are
 * reused across reloads (SessionManager.findByUser, same-user
 * takeover). A timed-out op's page is therefore untrusted: the
 * caller must drop the session so the next op bootstraps a fresh
 * page instead of fighting the zombie. Only TIMEOUT drops — a
 * cleanly returned failure leaves the page in a known state.
 */

/* OP-LOCK (audit item 6): every ack carries the op + the _opId
   the tab minted at emit, so the frontend credits it to that one
   in-flight op only — a late ack from an aborted/timed-out op is
   never read as the waiting op's result. The id is shape-checked
   (op name + short random suffix), never echoed blindly. */
function opStamp(op, opId) {
  const out = {};
  if (typeof op === 'string' && /^[A-Z0-9_]{1,32}$/.test(op)) out.op = op;
  if (typeof opId === 'string' && /^[\w#.-]{1,80}$/.test(opId)) out.opId = opId;
  return out;
}
function toStepAck(result, stamp) {
  const r = result || {};
  const failed = Array.isArray(r.failed) ? r.failed.slice() : [];
  if (r.ok === false && failed.length === 0) {
    failed.push({ reason: r.message || (r.error === 'TIMEOUT'
      ? 'সরকারি সাইট সময়মতো উত্তর দেয়নি — আপনার তথ্য ও খসড়া অক্ষত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।'
      : 'কাজটি শেষ করা যায়নি — আপনার তথ্য ও খসড়া অক্ষত আছে, আবার চেষ্টা করুন।') }); // #17: never a bare English code
  }
  return {
    ...opStamp(stamp && stamp.op, stamp && stamp.opId),
    step: r.step || 0,
    message: r.message || '',
    failed,
    blocked: r.blocked || undefined,
    ok: r.ok,
    resumable: r.resumable || undefined,
    otpSent: r.otpSent,
    // Top-level failure code always: the result's own, else the
    // first coded failure — OTP_SEND_DISABLED used to arrive
    // undefined here, so no client could branch on it.
    code: r.code || (failed.find((f) => f && f.code) || {}).code || (r.error === 'TIMEOUT' ? 'TIMEOUT' : undefined),
    warnings: Array.isArray(r.warnings) ? r.warnings : undefined,
    relationBn: r.relationBn,
    verifyStatus: r.verifyStatus,
    verifyState: r.verifyState,
    verifyReason: r.verifyReason,
    brnNote: r.brnNote,
    // Last 4 of the number the attempt carried, so the banner names
    // the submitted number even if the field changed mid-op.
    submitUnknown: r.submitUnknown === true || undefined,
    // FAILED-FILING REFUND: the engine-signed definitive-failure proof
    // (+ its payment ref) must reach the page, shape-checked — it is
    // the only thing the backend will refund on. Unknown exits carry
    // neither field.
    filingFailed: r.filingFailed === true || undefined,
    chargeRef: /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(String(r.chargeRef || '')) ? String(r.chargeRef) : undefined,
    failureProof: /^[a-f0-9]{64}$/.test(String(r.failureProof || '')) ? String(r.failureProof) : undefined,
    phoneTail: /^\d{4}$/.test(String(r.phoneTail || '')) ? String(r.phoneTail) : undefined,
  };
}

function shouldDropSession(result) {
  return !!(result && result.error === 'TIMEOUT');
}

/**
 * Progress wire contract (2026-12-18): StepHandler emits PROGRESS
 * as a string, or {message, parent?, verifyState?, reason?} when a
 * per-parent verify outcome is known. The server socket boundary
 * for step commands translates ONLY that event to
 * BOT_STATUS {status:'PROGRESS', message, op?, parent?,
 * verifyState?, reason?}; every other event/payload passes through
 * untouched, so other listeners keep their exact shapes. Unknown
 * meta keys are dropped, never forwarded blindly.
 */
function translateProgressEmit(emit, op, opId) {
  return (event, payload) => {
    if (event !== 'PROGRESS') return emit(event, payload);
    const p = (payload && typeof payload === 'object') ? payload : { message: payload };
    const out = { status: 'PROGRESS', message: p.message == null ? '' : String(p.message) };
    Object.assign(out, opStamp(op, opId)); // zombie progress is identifiable, not just op-named
    if (p.parent === 'father' || p.parent === 'mother') out.parent = p.parent;
    if (typeof p.verifyState === 'string' && p.verifyState) out.verifyState = p.verifyState;
    if (p.reason !== undefined) out.reason = p.reason;
    return emit('BOT_STATUS', out);
  };
}

module.exports = { toStepAck, shouldDropSession, translateProgressEmit, opStamp };
