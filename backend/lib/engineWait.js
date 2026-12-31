'use strict';
const http = require('node:http');
const { randomBytes, createHash } = require('node:crypto');
const { pipeline } = require('node:stream');

const engine = /^\/api\/(?:bdris-engine|death-engine|nid-engine|qr-verify|land|land-khatian|passport|epassport|land-mouza-map|nid-server-copy|nid-auto-server-copy|auto-tin|nid-server-report|nid-smart-card|bdris-apply|bdris-original-dl)(?:\/|$)/;
const hop = new Set(['connection','upgrade','proxy-connection','keep-alive','transfer-encoding',
  'expect','te','trailer','proxy-authorization','proxy-authenticate','x-engine-wait','x-engine-ticket']);
function clean(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !hop.has(k)));
}

// A single local request runs the existing authenticated route. Keep its response
// paused until a waiter is attached, so large downloads never accumulate in RAM.
module.exports = function engineWait({ authorize, abcSession, interval = 40000, lifetime = 600000 }) {
  const pending = new Map();
  return function wait(req, res, next) {
    const abc = req.path.startsWith('/abc-engine/');
    const poll = req.path === (abc ? '/abc-engine/_wait' : '/api/_wait');
    if (!poll && (req.headers['x-engine-wait'] !== '1' ||
        !(abc || engine.test(req.path)) || req.path.includes('/socket.io') ||
        !['POST','PUT','PATCH','GET','DELETE'].includes(req.method))) return next();
    if (req.headers['sec-fetch-site'] === 'cross-site' || !req.originalUrl.startsWith('/')) {
      return res.sendStatus(403);
    }
    const proof = abc ? abcSession(req) : req.headers.authorization;
    if (!proof) return poll ? res.sendStatus(410) : next();
    const owner = createHash('sha256').update((abc ? 'abc:' : 'api:') + proof).digest('hex');
    if (poll) {
      res.set('Cache-Control','private, no-store');
      const job = pending.get(req.headers['x-engine-ticket']);
      if (req.method !== 'GET' || !job || job.owner !== owner) return res.sendStatus(410);
      if (job.waiter) return res.sendStatus(409);
      return job.attach(res);
    }
    if (abc) return start();
    return authorize(req, res, start);

    function start() {
      if (pending.size >= 256 || [...pending.values()].filter(j => j.owner === owner).length >= 12) {
        return res.status(429).json({error:'ENGINE_BUSY'});
      }
      // During a rolling deploy nginx sends outstanding tickets back to their owner.
      const id = (process.env.ABC_SLOT || '') + randomBytes(24).toString('hex');
      const job = {owner, attach, waiter:null};
      pending.set(id, job);
      let timer, result, failed = false;
      const headers = clean(req.headers);
      headers['accept-encoding'] = 'identity';
      const upstream = http.request({ host:'127.0.0.1', port:req.socket.localPort,
        method:req.method, path:req.originalUrl, headers, agent:false }, response => {
        result = response;
        result.on('error', fail);
        deliver();
      });
      const expiry = setTimeout(() => {
        upstream.destroy();
        result?.destroy();
        failed = true;
        deliver();
        clear();
      }, lifetime);
      function clear() {
        clearTimeout(timer);
        clearTimeout(expiry);
        pending.delete(id);
      }
      function fail() {
        if (!pending.has(id)) return;
        failed = true;
        deliver();
      }
      function attach(out) {
        job.waiter = out;
        out.once('close', () => {
          if (job.waiter === out) {
            clearTimeout(timer);
            job.waiter = null;
          }
        });
        timer = setTimeout(() => {
          job.waiter = null;
          out.status(202).set({'Cache-Control':'private, no-store','X-Engine-Ticket':id}).end();
        }, interval);
        deliver();
      }
      function deliver() {
        const out = job.waiter;
        if (!out || (!failed && !result)) return;
        clear();
        if (failed) return out.status(502).json({error:'ENGINE_CONNECTION_LOST'});
        out.statusCode = result.statusCode;
        for (const [name, value] of Object.entries(clean(result.headers))) out.setHeader(name,value);
        out.setHeader('Cache-Control','private, no-store');
        pipeline(result, out, () => {});
      }
      upstream.on('error', fail);
      req.once('aborted', () => upstream.destroy());
      attach(res);
      req.pipe(upstream);
    }
  };
};
