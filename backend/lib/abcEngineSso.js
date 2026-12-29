'use strict';

const gzip = require('node:util').promisify(require('node:zlib').gzip);
const engine = require('../../engines/abc-engine');
const db = require('../db');
// Share the same fetch pool as signedPage. Drain a tiny static asset so
// the next request can reuse TLS, even after the previous socket expired.
let nextConnect = 0;
function connectOrigin(origin) {
  if (Date.now() < nextConnect) return;
  nextConnect = Date.now() + 15000;
  fetch(origin + '/config.js', {dispatcher: require('./abcTransport'), redirect:'error', signal:AbortSignal.timeout(1500)})
    .then(response => response.arrayBuffer()).catch(()=>{});
}
const { findRemote } = require('./abcRemoteSearch');
const { watchAccess } = require('./abcEngineAccess');
const { serviceAcceptsNewWork } = require('./serviceAvailability');
const { readEngineSession } = require('./abcEngineSession');
const serviceCredits = require('./serviceCredits');
const { notifySuccess } = require('./telegramNotify');
const push = require('../utils/push');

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
    "default-src 'self'", "script-src 'self' " + (engine.unlockScriptCspHash() || "'unsafe-inline'"), "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:", "img-src 'self' data: blob:", "connect-src 'self'",
    "frame-ancestors 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; '));
  res.set('X-Frame-Options', 'SAMEORIGIN');
  if (req.path === '/abc-engine') return res.redirect(308, engine.prefix);
  const startedAt = performance.now();
  const root = req.path === engine.prefix && req.method === 'GET';
  const cookies = cookiesFrom(req.get('Cookie'));
  const user = readEngineSession(cookies);
  if (!user) {
    if (root) return res.redirect(302, '/abc-engine.html');
    return res.status(401).json({ error: 'LOGIN_REQUIRED' });
  }
  // An external app may hand a normal page navigation to the mobile browser.
  // Only the document can open this way. Requests for data and actions stay same-origin.
  const externalNavigation = root && req.get('Sec-Fetch-Mode') === 'navigate' &&
    req.get('Sec-Fetch-Dest') === 'document';
  if ((req.get('Sec-Fetch-Site') === 'cross-site' && !externalNavigation) ||
      (req.get('Origin') && req.get('Origin') !== 'https://' + req.get('Host'))) {
    return res.sendStatus(403);
  }
  const config = engine.configuration();
  if (!config) return res.status(503).json({ error: 'ENGINE_UNAVAILABLE' });
  const target = engine.targetFor(config, req.originalUrl);
  if (!target) return res.sendStatus(400);
  if (!['GET', 'HEAD'].includes(req.method) &&
      !(target.pathname === '/_unlock' && req.method === 'POST') &&
      !(target.pathname === '/_diag' && req.method === 'POST') &&
      !(['/_family', '/_search'].includes(target.pathname) && req.method === 'POST') &&
      !(target.pathname === '/api/auth' && ['POST', 'DELETE'].includes(req.method))) {
    return res.sendStatus(405);
  }
  try {
    const { rows } = await db.query(
      `SELECT s.id AS service_id, s.schedule, s.price, us.custom_price, us.access_enabled, u.name AS user_name
         FROM users u
         JOIN refresh_tokens rt ON rt.user_id = u.id AND rt.token_hash = $3
         LEFT JOIN services s ON s.engine_id = 'abc-engine' AND s.type = 'automated' AND s.status = 'active'
         LEFT JOIN user_services us ON us.user_id = u.id AND us.service_id = s.id
        WHERE u.id = $1 AND u.status = 'active' AND u.login_enabled = TRUE
          AND u.token_version = $2
          AND rt.revoked = FALSE AND rt.expires_at > NOW()`,
      [user.id, user.tv, user.sid]
    );
    if (!rows.length) {
      if (root) return res.redirect(302, '/abc-engine.html');
      return res.status(401).json({ error: 'LOGIN_REQUIRED' });
    }
    if (rows.length !== 1 || rows[0].access_enabled !== true || !serviceAcceptsNewWork(rows[0])) {
      return res.status(403).json({ error: 'SERVICE_UNAVAILABLE' });
    }
    if (target.pathname === '/_family') {
      if (req.method !== 'POST') return res.sendStatus(405);
      const token = req.body?.token;
      if (typeof token !== 'string' || !engine.parseUnlockToken(token)) return res.sendStatus(400);
      if (req.body?.prepare === true) {
        // Legacy clients may send prepare requests. Never start a speculative lookup.
        return res.status(204).end();
      }
      const result = await require('./abcFamily')(config, token, res, user.sid);
      if (res.destroyed) return;
      if (result.ok && req.body.compact === true) {
        const { all_members, summary, reused } = result;
        const payload = { ok: true, all_members, summary, reused: Boolean(reused),
          serverMs: Math.round(performance.now() - startedAt) };
        res.vary('Accept-Encoding');
        if (req.acceptsEncodings('gzip', 'identity') === 'gzip') {
          const body = await gzip(JSON.stringify(payload), {level: 1});
          return res.type('application/json').set('Content-Encoding', 'gzip').send(body);
        }
        return res.json(payload);
      }
      return res.status(result.ok ? 200 : result.status).json(result);
    }
    if (target.pathname === '/_search') {
      if (req.method !== 'POST') return res.sendStatus(405);
      if (req.body?.connect === true) {
        connectOrigin(config.origin);
        return res.status(204).end();
      }
      const prepare = req.body?.prepare === true;
      const { shardId, name, guardian, mother, gender } = req.body || {};
      const textFields = [name, guardian, mother];
      if (typeof shardId !== 'string' || !/^[a-f0-9]{12}$/.test(shardId) ||
          textFields.some(value => value != null && (typeof value !== 'string' || value.length > 100)) ||
          (!prepare && !textFields.some(value => /\p{L}.*\p{L}/u.test(value || ''))) ||
          (gender && !['male', 'female'].includes(gender))) {
        return res.status(400).json({ error: 'SEARCH_INPUT_REQUIRED' });
      }
      // Older cached clients can still send speculative prepare requests.
      if (prepare) return res.json({ state: 'ready' });
      const result = await findRemote(config, [user.id, user.sid],
        { shardId, name, guardian, mother, gender }, req.body.progressive === true);
      const status = { ready: 200, partial: 202, preparing: 202, busy: 429, unavailable: 503 }[result.state];
      if (Number.isFinite(result.took_ms)) res.set('Server-Timing', 'search;dur=' + result.took_ms);
      res.vary('Accept-Encoding');
      if (result.results?.length && req.acceptsEncodings('gzip', 'identity') === 'gzip') {
        const body = await gzip(JSON.stringify(result), {level: 1});
        res.status(status).type('application/json').set('Content-Encoding', 'gzip').send(body);
      } else {
        res.status(status).json(result);
      }
      return;
    }
    if (target.pathname === '/_unlock') {
      const price = rows[0].custom_price != null ? Number(rows[0].custom_price) : Number(rows[0].price) || 0;
      if (req.method === 'GET') return res.json({ price });
      if (req.method !== 'POST') return res.sendStatus(405);
      if (!Number.isFinite(req.body?.expectedPrice) || req.body.expectedPrice < 0) {
        return res.status(400).json({ error: 'PRICE_CONFIRMATION_REQUIRED', message: 'মূল্য দেখে আবার নিশ্চিত করুন। টাকা কাটেনি।' });
      }
      if (req.body.expectedPrice !== price) {
        return res.status(409).json({ error: 'PRICE_CHANGED', price, message: 'দাম বদলেছে। নতুন মূল্য দেখে আবার নিশ্চিত করুন। টাকা কাটেনি।' });
      }
      let record;
      try { record = await engine.fetchUnlockRecord(config, req.body?.token); }
      catch { return res.status(502).json({ error: 'ENGINE_CONNECTION_FAILED', message: 'তথ্য আনা যায়নি — আবার চেষ্টা করুন। টাকা কাটেনি।' }); }
      if (!record || !record.number) {
        return res.status(404).json({ error: 'RECORD_NOT_FOUND', message: 'রেকর্ডটি পাওয়া যায়নি। টাকা কাটেনি।' });
      }
      if (!(price > 0)) return res.json({ ...record, recordKey: undefined, price: 0, charged: false });
      const ref = 'abc-unlock-' + user.id + '-' + record.recordKey.slice(0, 32);
      let charged = false;
      try {
        await db.withTransaction(async (client) => {
          const dup = await client.query(
            'SELECT 1 FROM transactions WHERE user_id = $1 AND trxid IN ($2, $3) AND status = \'approved\' LIMIT 1',
            [user.id, ref, ref + ':svc']);
          if (dup.rows.length) return; // already unlocked: free re-view
          try {
            await serviceCredits.payForService(client, { userId: user.id, serviceId: rows[0].service_id, amount: price, ref });
            charged = true;
          } catch (e) {
            if (/DUPLICATE_TRANSACTION/.test(e.message)) return;
            throw e;
          }
        });
      } catch (e) {
        if (/INSUFFICIENT_BALANCE/.test(e.message)) {
          return res.status(402).json({ error: 'INSUFFICIENT_BALANCE', price,
            message: 'পর্যাপ্ত ব্যালেন্স নেই। আনলক করতে ৳' + price + ' প্রয়োজন।' });
        }
        return res.status(500).json({ error: 'CHARGE_FAILED', message: 'চার্জ যাচাইয়ে সমস্যা হয়েছে — আবার চেষ্টা করুন।' });
      }
      const { recordKey, ...safe } = record;
      console.log('[abc-unlock] outcome=ok status=200 charged=' + charged + ' price=' + price);
      res.json({ ...safe, price, charged });
      if (charged) {
        push.notifyAdmins(db, 'ABC Engine আনলক সফল',
          'নতুন রেকর্ড আনলক হয়েছে। সেবা ফি ৳' + price.toLocaleString('bn-BD') + '।', '/admin.html').catch(() => {});
        notifySuccess({
          serviceLabel: 'ABC Engine',
          fee: price,
          userName: rows[0].user_name,
          transactionHistory: true,
        }).catch(() => {});
      }
      return;
    }
    if (target.pathname === '/_diag') {
      const d = req.body || {};
      const n = v => Math.max(0, Math.min(9999, Number(v) || 0));
      const stage = ['confirm', 'response', 'error'].includes(d.stage) ? d.stage : 'inject';
      console.log('[abc-unlock-diag] stage=' + stage + ' status=' + n(d.status) +
        ' family=' + n(d.family) + ' injected=' + n(d.injected) + ' rows=' + n(d.rows));
      return res.sendStatus(204);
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
