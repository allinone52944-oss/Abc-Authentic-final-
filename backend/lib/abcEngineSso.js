'use strict';

const engine = require('../../engines/abc-engine');
const db = require('../db');
const { watchAccess } = require('./abcEngineAccess');
const { serviceAcceptsNewWork } = require('./serviceAvailability');
const { readEngineSession } = require('./abcEngineSession');

function cookiesFrom(header) {
  const cookies = Object.create(null);
  for (const part of (header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

module.exports = async function abcEngineProxy(req, res) {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:", "img-src 'self' data: blob:", "connect-src 'self'",
    "frame-ancestors 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; '));
  res.set('X-Frame-Options', 'SAMEORIGIN');
  if (req.path === '/abc-engine') return res.redirect(308, engine.prefix);
  const root = req.path === engine.prefix && req.method === 'GET';
  const cookies = cookiesFrom(req.get('Cookie'));
  const user = readEngineSession(cookies);
  if (!user) {
    if (root) return res.redirect(302, '/abc-engine.html');
    return res.status(401).json({ error: 'LOGIN_REQUIRED' });
  }
  if (req.get('Sec-Fetch-Site') === 'cross-site' ||
      (req.get('Origin') && req.get('Origin') !== 'https://' + req.get('Host'))) {
    return res.sendStatus(403);
  }
  const config = engine.configuration();
  if (!config) return res.status(503).json({ error: 'ENGINE_UNAVAILABLE' });
  const target = engine.targetFor(config, req.originalUrl);
  if (!target) return res.sendStatus(400);
  if (!['GET', 'HEAD'].includes(req.method) &&
      !(target.pathname === '/api/auth' && ['POST', 'DELETE'].includes(req.method))) {
    return res.sendStatus(405);
  }
  try {
    const { rows } = await db.query(
      `SELECT s.id AS service_id, s.schedule
         FROM users u
         JOIN refresh_tokens rt ON rt.user_id = u.id AND rt.token_hash = $3
         JOIN services s ON s.engine_id = 'abc-engine' AND s.type = 'automated'
         LEFT JOIN user_services us ON us.user_id = u.id AND us.service_id = s.id
        WHERE u.id = $1 AND u.status = 'active' AND u.login_enabled = TRUE
          AND u.token_version = $2 AND s.status = 'active'
          AND rt.revoked = FALSE AND rt.expires_at > NOW()
          AND us.access_enabled IS TRUE`,
      [user.id, user.tv, user.sid]
    );
    if (rows.length !== 1 || !serviceAcceptsNewWork(rows[0])) {
      return res.status(403).json({ error: 'SERVICE_UNAVAILABLE' });
    }
    if (target.pathname === '/_access') {
      if (req.method !== 'GET') return res.sendStatus(405);
      if (req.get('Accept') !== 'text/event-stream') return res.status(204).end();
      return watchAccess(res, user.id, rows[0].service_id);
    }
  } catch {
    return res.status(503).json({ error: 'ENGINE_UNAVAILABLE' });
  }
  try {
    const upstreamCookie = cookies.bdv_sess;
    const session = /^[\x21-\x7e]{1,4096}$/.test(upstreamCookie || '') && !/[,;\\"]/.test(upstreamCookie)
      ? upstreamCookie : null;
    await engine.proxy(req, res, config, session, target);
  } catch {
    if (!res.headersSent) res.status(502).json({ error: 'ENGINE_CONNECTION_FAILED' });
    else res.destroy();
  }
};
