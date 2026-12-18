'use strict';

const crypto = require('node:crypto');

function signApplication(userId, ackNo) {
  const secret = process.env.JWT_SECRET || process.env.ABC_JWT_SECRET;
  if (!secret || !userId || !/^\d{4,20}$/.test(String(ackNo))) return null;
  return crypto.createHmac('sha256', secret)
    .update(JSON.stringify(['bdris-submission', String(userId), String(ackNo)]))
    .digest('hex');
}

function verifyApplication(proof, userId, ackNo) {
  if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false;
  const expected = signApplication(userId, ackNo);
  return !!expected && crypto.timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(expected, 'hex'));
}

// FAILED-FILING REFUND (2026-12-18): a client report alone must never
// move money — anyone could POST "failed" after a success. The ENGINE
// signs a failure only at a proven-definitive exit (no click ever
// happened, or BDRIS itself answered with a fresh rejection), bound to
// the user and the exact payment ref from the verified charge token.
// Silence / timeout / exception / in-flight exits get NO proof, so the
// backend can record them but can never refund them.
function validSubmitRef(ref) {
  return typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(ref);
}
function signFilingFailure(userId, ref) {
  const secret = process.env.JWT_SECRET || process.env.ABC_JWT_SECRET;
  if (!secret || !userId || !validSubmitRef(ref)) return null;
  return crypto.createHmac('sha256', secret)
    .update(JSON.stringify(['bdris-filing-failed', String(userId), ref]))
    .digest('hex');
}
function verifyFilingFailure(proof, userId, ref) {
  if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false;
  const expected = signFilingFailure(userId, ref);
  return !!expected && crypto.timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(expected, 'hex'));
}

module.exports = { signApplication, verifyApplication, signFilingFailure, verifyFilingFailure, validSubmitRef };
