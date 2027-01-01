'use strict';

const { createHmac, createHash, timingSafeEqual } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGzip } = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const { redactShardStream } = require('../../backend/lib/abcEngineShardStream');
const path = require('node:path');

const shardPath = /^\/data\/shards\/[a-f0-9]{12}\.json\.gz$/;

function unlockToken(secret, shard, index, row) {
  const sig = createHmac('sha256', secret)
    .update(['unlock.v1', shard, index, row[0], row[6], row[1]].join('\n')).digest('hex');
  return 'v1.' + shard + '.' + index + '.' + sig;
}
function parseUnlockToken(token) {
  const m = String(token || '').match(/^v1\.([a-f0-9]{12})\.(\d{1,7})\.([a-f0-9]{64})$/);
  return m ? { shard: m[1], index: Number(m[2]), sig: m[3] } : null;
}
// Only the server can sign a record request. Recheck the row before billing.
async function fetchUnlockRecord(config, token) {
  if (typeof token !== 'string') return null;
  const parsed = parseUnlockToken(token);
  if (!parsed) return null;
  let record;
  try {
    record = await signedPage(config, { operation: 'record', shardId: parsed.shard,
      index: parsed.index, token }, 0, AbortSignal.timeout(15000));
  } catch (error) {
    if ([403, 404].includes(error.status)) return null;
    throw error;
  }
  const { row, div, dist, upz } = record;
  if (!Array.isArray(row) || row.length !== 14 ||
      row.some(field => field !== null && typeof field === 'object')) return null;
  const expect = unlockToken(config.secret, parsed.shard, parsed.index, row);
  const a = Buffer.from(expect), b = Buffer.from(String(token));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const details = {
    name: String(row[1] ?? ''), guardian: String(row[2] ?? ''),
    guardianLabel: row[3] ? 'স্বামী' : 'পিতা', mother: String(row[4] ?? ''),
    gender: row[5] ? 'মহিলা' : 'পুরুষ', age: row[7] || null,
    occupation: String(row[8] ?? ''), address: String(row[9] ?? ''),
    areaCode: String(row[10] ?? ''), area: String(row[11] ?? ''),
    ward: String(row[12] ?? ''), serial: String(row[13] ?? ''),
    division: String(div ?? ''), district: String(dist ?? ''), upazila: String(upz ?? ''),
  };
  return { number: String(row[0] ?? ''), dob: String(row[6] ?? ''), details,
    recordKey: createHmac('sha256', config.secret).update('unlock-key\n' + row[0] + '\n' + row[6]).digest('hex') };
}

const prefix = '/abc-engine/';
const cookie = 'bdv_sess';
const cookieOptions = { path: prefix, secure: true, httpOnly: true, sameSite: 'lax' };

function configuration() {
  const raw = process.env.ABC_ENGINE_UPSTREAM;
  const secret = process.env.ABC_ENGINE_SSO_SECRET;
  if (!raw || !secret?.trim()) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        url.pathname !== '/' || url.search || url.hash || url.hostname !== 'abc-bd.pages.dev') return null;
    return { origin: url.origin, secret };
  } catch { return null; }
}

function sessionCookie(response) {
  for (const line of response.headers.getSetCookie()) {
    const match = line.match(/^bdv_sess=([^;]*)/);
    if (!match) continue;
    const age = line.match(/;\s*max-age=(-?\d+)/i);
    const expires = line.match(/;\s*expires=([^;]+)/i);
    let lifetime;
    if (age) lifetime = Number(age[1]) * 1000;
    else if (expires) lifetime = Date.parse(expires[1]) - Date.now();
    if (!match[1] || lifetime <= 0) return { value: '' };
    if (!/^[\x21-\x7e]{1,4096}$/.test(match[1]) || /[;,\\"]/.test(match[1])) throw new Error('Invalid cookie');
    const options = { ...cookieOptions, encode: String };
    if (Number.isFinite(lifetime)) options.maxAge = Math.min(lifetime, 86400000);
    return { value: match[1], options };
  }
  return null;
}

async function exchange(config, signal) {
  const exp = Math.floor(Date.now() / 1000) + 120;
  const sig = createHmac('sha256', config.secret).update('sso.v1.' + exp).digest('hex');
  const response = await fetch(config.origin + '/api/auth', {
    method: 'POST', redirect: 'manual', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: config.origin },
    body: JSON.stringify({ sso: exp + '.' + sig }),
  });
  const result = await response.json();
  const session = sessionCookie(response);
  if (!response.ok || result?.authenticated !== true || !session?.value) throw new Error('SSO failed');
  return session;
}

// Only relative requests under the configured origin. Never interpret a
// browser-supplied URL as an origin or pass a browser-provided SSO token.
function targetFor(config, requestPath) {
  const [path, query] = requestPath.split(/\?(.*)/s);
  if (!path.startsWith(prefix) || /\\|\/\/|%(?:2e|2f|5c|25|00)|\/\.{1,2}(?:\/|$)/i.test(path)) return null;
  const url = new URL(config.origin + path.slice(prefix.length - 1));
  url.search = query || '';
  if (url.origin !== config.origin || url.searchParams.has('sso')) return null;
  return url;
}

let unlockScriptCache = null;
function unlockScriptBody() {
  if (!unlockScriptCache) {
    unlockScriptCache = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'js', 'abc-unlock.js'), 'utf8');
  }
  return '/*abc-unlock-inline*/' + unlockScriptCache.replace(/<\/script/gi, '<\\/script');
}
function unlockScriptCspHash() {
  try {
    return "'sha256-" + createHash('sha256').update(unlockScriptBody()).digest('base64') + "'";
  } catch { return null; }
}
function unlockScriptTag() {
  // Inline the unlock script into the proxied HTML: an external
  // versioned file can stay stale in a service-worker/browser cache
  // while the HTML updates, which silently killed button injection.
  try {
    return '<script>' + unlockScriptBody() + '</script>';
  } catch {
    return '<script src="/js/abc-unlock.js?v=6"></script>';
  }
}
function brandText(text, config, isHtml, isScript) {
  const host = new URL(config.origin).hostname;
  let value = text.replaceAll(config.origin + '/', prefix).replaceAll(config.origin, prefix);
  if (isScript) value = value.replace(/\b[A-Z]+_ENGINE_CONFIG\b/g, 'ABC_ENGINE_CONFIG');
  // Scope the timeout and login recovery to the upstream search call.
  if (isScript) value = value.replaceAll('এই এলাকার দ্রুত অনুসন্ধান প্রস্তুত হচ্ছে…', 'মূল সার্ভারে অনুসন্ধান চলছে…').replace(/\bfetch\((["'])\.\/_search\1,/g,
    '(window.abcSearchFetch||fetch)("./_search",');
  if (isHtml) {
    value = value.replace(/<title[^>]*>[\s\S]*?<\/title>/i, '<title>ABC Engine</title>')
      .replace(/<head\b[^>]*>/i, (m) => m + '<script src="/js/engine-wait.js?v=20261231-retire2"></script><script src="/js/abc-session-guard.js?v=4"></script><script src="/js/abc-search.js?v=8"></script>' +
        unlockScriptTag() + '<link rel="stylesheet" href="/css/abc-engine.css?v=15">')
      .replace(/<body\b[^>]*>/i, '$&<nav class="abc-engine-return" aria-label="সাইট নেভিগেশন">' +
        '<a href="/dashboard.html"><span aria-hidden="true">←</span> ড্যাশবোর্ডে ফিরুন</a><span>নম্বর ও জন্মতারিখ গোপন রাখা হয়েছে</span>' +
        '<button class="abc-unlock-trigger abc-unlock-guide" type="button" data-abc-unlock-guide aria-haspopup="dialog">' +
        '<span class="abc-lock-tile" aria-hidden="true"><span class="abc-lock-glyph"></span></span>আনলক' +
        '<span class="abc-unlock-arrow" aria-hidden="true">›</span></button></nav>')
      .replace(/<base\b[^>]*>/gi, '')
      .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, '');
  }
  // Keep the app's identifier references intact; restyle its visible copy.
  if (isHtml || isScript) value = value.replace(/ভোটার তথ্য ইঞ্জিন(?:\s*\(Cloud R2\))?/g, 'ABC Engine')
    .replace(/ভোটার/g, 'নিবন্ধন');
  // A space in an unquoted property name breaks the entire bundle.
  if (isHtml) value = value.replace(/\bvoter\b/gi, 'ABC Engine');
  if (isScript) value = value.replace(/(["'])voter\1/gi, '$1ABC Engine$1');
  if (value.toLowerCase().includes(host) || value.includes(config.secret)) throw new Error('Unsafe upstream response');
  return value;
}

async function fetchSearchManifest(config, signal) {
  const sess = await exchange(config, signal);
  const response = await fetch(config.origin + '/data/manifest.json', {
    signal, redirect: 'error', headers: { Cookie: cookie + '=' + sess.value },
  });
  if (response.status !== 200) throw new Error('Area manifest unavailable');
  return response.json();
}

async function fetchSearchShard(config, id, signal) {
  const sess = await exchange(config, signal);
  const response = await fetch(config.origin + '/data/shards/' + id + '.json.gz', {
    signal, redirect: 'error', headers: { Cookie: cookie + '=' + sess.value },
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('Search source unavailable');
  }
  return response.body;
}

function previewFields(id, row, index, token) {
  if (!Array.isArray(row) || row.length < 14 ||
      row.slice(0, 14).some(field => field !== null && typeof field === 'object')) {
    throw new Error('Invalid shard row');
  }
  return {
    id: index + 1, rowIndex: index, shardId: id, record_id: id + ':' + index,
    unlockToken: token,
    name: String(row[1] ?? ''), father: String(row[2] ?? ''),
    father_label: row[3] ? 'স্বামী' : 'পিতা', mother: String(row[4] ?? ''),
    gender: row[5] ? 'female' : 'male', age: row[7] || null,
    occupation: String(row[8] ?? ''), address: String(row[9] ?? ''),
    area_name: String(row[11] ?? ''), union_ward: String(row[12] ?? ''), serial: String(row[13] ?? ''),
  };
}

function searchPreview(secret, id, row, index) {
  return previewFields(id, row, index, unlockToken(secret, id, index, row));
}

function decodePreview(query, { index, token, fields }) {
  const parsed = parseUnlockToken(token);
  if (!parsed || parsed.shard !== query.shardId || parsed.index !== index ||
      !Array.isArray(fields) || fields.length !== 11) throw new Error('Invalid preview');
  const [name, father, spouse, mother, sex, age, occupation, address, area, ward, serial] = fields;
  return previewFields(query.shardId, ['', name, father, spouse, mother, sex, '', age,
    occupation, address, '', area, ward, serial], index, token);
}

async function signedPage(config, query, cursor, signal) {
  const body = JSON.stringify({ ...query, cursor });
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', config.secret)
    .update(['abc-search.v1', time, body].join('\n')).digest('hex');
  const response = await fetch(config.origin + '/api/search', {
    dispatcher: require('../../backend/lib/abcTransport'),
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-ABC-Time': time, 'X-ABC-Signature': signature },
    body,
  });
  if (!response.ok) {
    let limited = false;
    if (response.status === 503 && response.headers.get('content-type')?.includes('text/html')) {
      const html = await response.text();
      limited = /Worker exceeded resource limits|\b1102\b/i.test(html);
    } else await response.body?.cancel();
    throw Object.assign(new Error('Search origin returned ' + response.status), { status: response.status, limited });
  }
  return response.json();
}

async function remoteSearch(config, query, cursor, signal) {
  const page = await signedPage(config, query, cursor, signal);
  if (query.indexed && page.partial) {
    if (!Array.isArray(page.partial) || page.partial.length>=30) throw new Error('Invalid partial page');
    return {needsStream:true,canContinue:page.canContinue === true,indexPlan:page.indexPlan,partial:page.partial.map(item=>decodePreview(query,item))};
  }
  if (query.indexed && page.indexPlan) return {indexPlan:page.indexPlan};
  if (query.smallPage && page.needsStream === true) return {needsStream:true};
  const { results, fallback, blocks, next } = page;
  if (!Number.isInteger(blocks) || blocks <= cursor || blocks > 512 ||
      (next !== null && next !== cursor + 1) ||
      !Array.isArray(results) || !Array.isArray(fallback) || results.length + fallback.length > 30) {
    throw new Error('Invalid search page');
  }
  const decode = item => decodePreview(query, item);
  return { results: results.map(decode), fallback: fallback.map(decode), blocks, next };
}

async function proxy(req, res, config, session, target) {
  const shard = shardPath.test(target.pathname);
  if (target.pathname.startsWith('/data/') && !shard && target.pathname !== '/data/manifest.json') {
    return res.sendStatus(404);
  }
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(shard ? 240000 : 45000)]);
  const headers = { Accept: req.get('Accept') || '*/*' };
  if (!shard && req.get('Range')) headers.Range = req.get('Range');
  const auth = target.pathname === '/api/auth';
  const init = { method: req.method, redirect: 'manual', signal, headers };
  if (req.method === 'POST') {
    if (!req.is('application/json')) return res.sendStatus(415);
    const renewed = await exchange(config, signal);
    setSession(res, renewed);
    return res.json({ authenticated: true, configured: true });
  }
  if (!['GET', 'HEAD'].includes(req.method)) headers.Origin = config.origin;

  let issued;
  if (!session && req.method !== 'DELETE') {
    issued = await exchange(config, signal);
    session = issued.value;
  }
  if (session) headers.Cookie = cookie + '=' + session;
  // Reuse the authenticated document connection for the first signed search.
  if (req.method === 'GET' && target.pathname === '/' && target.origin === config.origin)
    init.dispatcher = require('../../backend/lib/abcTransport');
  const upstream = await fetch(target, init);
  let rotated = sessionCookie(upstream);
  if (auth && req.method === 'GET' && (upstream.ok || upstream.status === 401)) {
    const state = upstream.ok ? await upstream.json() : {};
    if (state.authenticated !== true) {
      if (issued) throw new Error('Session unavailable');
      rotated = await exchange(config, signal);
    }
    setSession(res, rotated || issued);
    return res.json({ authenticated: true, configured: true });
  }
  setSession(res, rotated || issued);
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    const location = upstream.headers.get('location');
    if (!location) return res.sendStatus(502);
    const next = new URL(location, target);
    if (next.origin !== config.origin || next.searchParams.has('sso') || next.href.includes(config.secret)) {
      return res.sendStatus(502);
    }
    const local = prefix + next.pathname.slice(1) + next.search;
    if (!targetFor(config, local) || local.includes(target.hostname)) return res.sendStatus(502);
    return res.redirect(upstream.status, local);
  }
  if (!upstream.ok) {
    await upstream.body?.cancel();
    if (upstream.status === 401) res.clearCookie(cookie, cookieOptions);
    return res.status(upstream.status).json({ error: 'ENGINE_REQUEST_FAILED' });
  }
  if (shard) {
    if (req.method === 'HEAD') return res.status(200).type('json').end();
    if (upstream.status !== 200 || !upstream.body) throw new Error('Incomplete shard');
    const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'abc-shard-'));
    const file = path.join(temp, 'redacted.json.gz');
    const id = path.basename(target.pathname, '.json.gz');
    try {
      const redactRow = (row, index) => {
        if (!Array.isArray(row) || row.length < 14 ||
            row.slice(0, 14).some(field => field !== null && typeof field === 'object')) {
          throw new Error('Invalid shard row');
        }
        const safe = row.slice(0, 14);
        safe[14] = unlockToken(config.secret, id, index, row);
        safe[0] = '';
        safe[6] = '';
        return safe;
      };
      await pipeline(redactShardStream(upstream.body, redactRow), createGzip({ level: 1 }),
        fs.createWriteStream(file, { mode: 0o600 }), { signal });
      res.status(200).type('json').set('Content-Encoding', 'gzip');
      return await pipeline(fs.createReadStream(file), res, { signal });
    } finally {
      await fs.promises.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await fs.promises.rmdir(temp);
    }
  }
  const type = upstream.headers.get('content-type') || 'application/octet-stream';
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;.*)?$/i.test(type) || type.includes(target.hostname)) throw new Error('Invalid media type');
  res.status(upstream.status).set('Content-Type', type);
  if (req.method === 'HEAD' || !upstream.body) return res.end();
  if (/^(?:text\/|application\/(?:javascript|x-javascript|json|manifest\+json)|image\/svg\+xml)/i.test(type)) {
    const text = await upstream.text();
    const isHtml = /^text\/html/i.test(type);
    const out = brandText(text, config, isHtml, /javascript/i.test(type));
    if (isHtml) console.log('[abc-unlock] html served inline=' + out.includes('abc-unlock-inline') +
      ' head=' + /<head\b/i.test(text) + ' bytes=' + out.length);
    return res.send(out);
  }
  for (const name of ['content-range', 'accept-ranges']) {
    const header = upstream.headers.get(name);
    if (header && /^(bytes|bytes [0-9*\-/]+)$/.test(header)) res.set(name, header);
  }
  await pipeline(Readable.fromWeb(upstream.body), res);
}

function setSession(res, session) {
  if (!session) return;
  if (session.value) res.cookie(cookie, session.value, session.options);
  else res.clearCookie(cookie, cookieOptions);
}

module.exports = { signedPage, decodePreview, remoteSearch, configuration, targetFor, proxy, prefix, cookieOptions, unlockToken, parseUnlockToken, fetchUnlockRecord, fetchSearchManifest, fetchSearchShard, searchPreview, brandText, unlockScriptCspHash };
