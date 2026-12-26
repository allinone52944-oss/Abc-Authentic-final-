'use strict';

const jwt = require('jsonwebtoken');
const { createHmac } = require('node:crypto');
const { hashRefreshToken } = require('../auth');

const prefix = '/abc-engine/';
const cookieName = '__Secure-abc_engine';
const options = { path: prefix, httpOnly: true, secure: true, sameSite: 'lax' };

function sessionKey() {
  return createHmac('sha256', process.env.JWT_SECRET).update('abc-engine.session.v1').digest();
}

function clearEngineSession(res) {
  res.clearCookie(cookieName, options);
  res.clearCookie('bdv_sess', options);
}

// A navigation cannot set a bearer header. Give only this path a short
// session proof, bound to the refresh row so revocation takes effect immediately.
function setEngineSession(res, tokens, login = false) {
  if (login) clearEngineSession(res);
  const claims = jwt.decode(tokens.access_token);
  if (!claims?.id || !claims.exp || !tokens.refresh_token) return;
  const proof = jwt.sign({
    id: claims.id, tv: claims.tv, exp: claims.exp,
    sid: hashRefreshToken(tokens.refresh_token),
  }, sessionKey(), { audience: 'abc-engine', algorithm: 'HS256' });
  res.cookie(cookieName, proof, options);
}

function readEngineSession(cookies) {
  try {
    return jwt.verify(cookies[cookieName], sessionKey(), { algorithms: ['HS256'], audience: 'abc-engine' });
  } catch {
    return null;
  }
}

module.exports = { setEngineSession, clearEngineSession, readEngineSession, prefix, options };
