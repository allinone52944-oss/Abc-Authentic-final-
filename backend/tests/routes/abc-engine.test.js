'use strict';

jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../lib/telegramNotify', () => ({ notifySuccess: jest.fn().mockResolvedValue(true) }));
jest.mock('../../utils/push', () => ({ notifyAdmins: jest.fn().mockResolvedValue({ ok: true, sent: 1 }) }));
const { createHmac, randomBytes } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const db = require('../../db');
const { signAccess } = require('../../auth');
const searchFs = require('node:fs');
const searchDir = searchFs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'abc-index-test-'));
const originalSearchDir = process.env.ABC_ENGINE_SEARCH_DIR;
process.env.ABC_ENGINE_SEARCH_DIR = searchDir;
const handler = require('../../lib/abcEngineSso');
afterAll(() => {
  if (originalSearchDir === undefined) delete process.env.ABC_ENGINE_SEARCH_DIR;
  else process.env.ABC_ENGINE_SEARCH_DIR = originalSearchDir;
  searchFs.rmSync(searchDir, { recursive: true, force: true });
});
const { notifySuccess } = require('../../lib/telegramNotify');
const { notifyAdmins } = require('../../utils/push');

const { setEngineSession } = require('../../lib/abcEngineSession');
const app = express();
app.use(express.json());
app.all(/^\/abc-engine(?:\/|$)/, handler);
const host = 'https://abc-bd.pages.dev';
const originalFetch = global.fetch;
const previous = { ...process.env };
const secret = randomBytes(32).toString('hex');
const account = 'test-account';
let proof;
const get = (path = '', cookie = proof) => request(app).get('/abc-engine/' + path).set('Cookie', cookie);
function accepted() {
  return new Response('{"authenticated":true}', {
    headers: { 'Set-Cookie': 'bdv_sess=opaque==; Path=/; Max-Age=600; Domain=pages.dev; Secure; SameSite=None' },
  });
}

beforeEach(() => {
  db.__reset();
  notifySuccess.mockClear();
  notifyAdmins.mockClear();
  process.env.ABC_ENGINE_SSO_SECRET = secret;
  process.env.ABC_ENGINE_UPSTREAM = host;
  global.fetch = jest.fn();
  const res = { cookie: (name, value) => { proof = name + '=' + value; } };
  setEngineSession(res, { access_token: signAccess({ id: account, tv: 3 }), refresh_token: 'refresh-fixture' });
  db.query.mockResolvedValue({ rows: [{ access_enabled: true, schedule: {} }] });
});

afterEach(() => {
  global.fetch = originalFetch;
  process.env = { ...previous };
  jest.restoreAllMocks();
});

test('only the bootstrap can be reached without a logged-in account', async () => {
  await request(app).get('/abc-engine').expect(308).expect('Location', '/abc-engine/');
  await request(app).get('/abc-engine/').expect(302).expect('Location', '/abc-engine.html');
  for (const path of ['api/auth', 'assets/app.js', 'data/index.json', 'config.js']) {
    await get(path, 'bdv_sess=upstream').expect(401);
  }
  await get('data/file', proof + 'tampered').expect(401);
  expect(db.query).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('server exchanges a 120-second HMAC, scopes the cookie and hides the upstream', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.now());
  const exp = Math.floor(Date.now() / 1000) + 120;
  const sig = createHmac('sha256', secret).update('sso.v1.' + exp).digest('hex');
  fetch.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(new Response(
    '<head><title>Old title</title></head><body><script src="' + host + '/assets/main.js"></script></body>',
    { headers: { 'Content-Type': 'text/html', 'Link': host, 'Set-Cookie': 'other=unsafe' } }
  ));
  const res = await get().set('Authorization', 'Bearer never-forward').expect(200);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('rt.revoked = FALSE'),
    [account, 3, expect.stringMatching(/^[a-f0-9]{64}$/)]);
  expect(fetch).toHaveBeenCalledTimes(2);
  const [endpoint, login] = fetch.mock.calls[0];
  expect(endpoint).toBe(host + '/api/auth');
  expect(login.method).toBe('POST');
  expect(JSON.parse(login.body)).toEqual({ sso: exp + '.' + sig });
  expect(fetch.mock.calls[1][1].dispatcher).toBe(require('../../lib/abcTransport'));
  expect(fetch.mock.calls[1][0].href).toBe(host + '/');
  expect(fetch.mock.calls[1][1].headers.Cookie).toBe('bdv_sess=opaque==');
  expect(res.headers['cache-control']).toContain('no-store');
  expect(res.headers['set-cookie']).toHaveLength(1);
  expect(res.headers['set-cookie'][0]).toMatch(/^bdv_sess=opaque==;.*Path=\/abc-engine\/;.*HttpOnly; Secure; SameSite=Lax/);
  expect(res.headers['set-cookie'][0]).not.toContain('Domain');
  expect(res.text).toContain('<title>ABC Engine</title>');
  expect(res.text).toContain('/js/abc-session-guard.js');
  expect(res.text).toContain('<a href="/dashboard.html"><span aria-hidden="true">←</span> ড্যাশবোর্ডে ফিরুন</a>');
  expect(res.text).toContain('/abc-engine/assets/main.js');
  for (const value of [host, secret, sig, 'never-forward']) {
    expect(JSON.stringify(res.headers) + res.text).not.toContain(value);
  }
});

test('branding keeps the application bundle executable', async () => {
  fetch.mockResolvedValueOnce(new Response('const render = ({voter:x}) => ({voter:x,label:"Voter"});', {
    headers: { 'Content-Type': 'application/javascript' },
  }));
  const res = await get('assets/main.js', proof + '; bdv_sess=example').expect(200);
  expect(() => new (require('node:vm').Script)(res.text)).not.toThrow();
  expect(res.text).toContain('label:"ABC Engine"');
  expect(res.text).toContain('{voter:x}');
});

test('only the scoped session is sent with data requests, including byte ranges', async () => {
  fetch.mockResolvedValueOnce(new Response(Buffer.from([1, 2]), {
    status: 206, headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 1-2/4' },
  }));
  const res = await get('assets/chunk.bin?part=2', proof + '; bdv_sess=example; unrelated=private')
    .set('Range', 'bytes=1-2').set('Authorization', 'Bearer private').expect(206);
  expect(res.body).toEqual(Buffer.from([1, 2]));
  expect(res.headers['content-range']).toBe('bytes 1-2/4');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [target, options] = fetch.mock.calls[0];
  expect(target.href).toBe(host + '/assets/chunk.bin?part=2');
  expect(options.headers).toEqual({ Cookie: 'bdv_sess=example', Range: 'bytes=1-2', Accept: '*/*' });
});

test('does not grant access to closed, disabled, revoked or ambiguous services', async () => {
  for (const rows of [[{ access_enabled: false }], [{}, {}], [{ access_enabled: true, schedule: { open: '08:00', close: '20:00', days: [-1] } }]]) {
    db.query.mockResolvedValueOnce({ rows });
    await get('data/test').expect(403);
  }
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('us.access_enabled'), expect.any(Array));
  await get().set('Sec-Fetch-Site', 'cross-site').expect(403);
  expect(fetch).not.toHaveBeenCalled();
});

test('accepts an authorized top-level app navigation without accepting cross-site data requests', async () => {
  const navigation = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  fetch.mockResolvedValueOnce(new Response('<html><head></head><body>ABC</body></html>', {
    headers: { 'Content-Type': 'text/html' },
  }));
  await get('', proof + '; bdv_sess=example').set(navigation).expect(200);
  await get('_unlock').set(navigation).expect(403);
  await get('data/manifest.json').set(navigation).expect(403);
  db.query.mockResolvedValueOnce({ rows: [{ access_enabled: false }] });
  await get().set(navigation).expect(403);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('a stale refresh-token binding goes through normal site re-authentication', async () => {
  db.query.mockResolvedValue({ rows: [] });
  await get().expect(302).expect('Location', '/abc-engine.html');
  await get('_access').expect(401);
  expect(fetch).not.toHaveBeenCalled();
});

test('rejects missing secrets, unsafe upstream settings and forged launch parameters', async () => {
  await get('?sso=injected').expect(400);
  await get('assets/%2F%2Fexample.com').expect(400);
  process.env.ABC_ENGINE_UPSTREAM = 'https://example.org/';
  await get().expect(503);
  process.env.ABC_ENGINE_UPSTREAM = host;
  delete process.env.ABC_ENGINE_SSO_SECRET;
  await get().expect(503);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([200, 401])('renews an expired session server-side without exposing the exchange response (%i)', async status => {
  fetch.mockResolvedValueOnce(Response.json({ authenticated: false }, { status })).mockResolvedValueOnce(accepted());
  const res = await get('api/auth', proof + '; bdv_sess=expired').expect(200);
  expect(res.body.authenticated).toBe(true);
  expect(res.headers['set-cookie'][0]).toContain('bdv_sess=opaque==');
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('keeps redirects local and discards private provider failures', async () => {
  const cookies = proof + '; bdv_sess=example';
  fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: host + '/assets/main.js' } }));
  await get('a', cookies).expect(302).expect('Location', '/abc-engine/assets/main.js');
  fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'https://example.org' } }));
  await get('b', cookies).expect(502);
  fetch.mockRejectedValueOnce(new Error(host + secret));
  await get().expect(502, { error: 'ENGINE_CONNECTION_FAILED' });
});

test('access checks never proxy or start paid work and reject a revoked grant', async () => {
  await get('_access', '').expect(401);
  await get('_access').expect(204);
  db.query.mockResolvedValueOnce({ rows: [{ access_enabled: false }] });
  await get('_access').set('Accept', 'text/event-stream').expect(403);
  expect(fetch).not.toHaveBeenCalled();
});

test('revocation reaches both open streams, scoped to the correct account and service', async () => {
  const { revokeAccess } = require('../../lib/abcEngineAccess');
  db.query.mockResolvedValue({ rows: [{ access_enabled: true, schedule: {}, service_id: 'test-service' }] });
  const server = app.listen(0, '127.0.0.1');
  const http = require('node:http');
  const sockets = [];
  try {
    await require('node:events').once(server, 'listening');
    const open = () => new Promise((resolve, reject) => {
      const req = http.get({
        host: '127.0.0.1', port: server.address().port, path: '/abc-engine/_access',
        headers: { Cookie: proof, Accept: 'text/event-stream' },
      }, res => {
        let data = '';
        res.on('data', chunk => {
          data += chunk;
          if (data.includes('event: allowed')) resolve({ res, data: () => data });
        });
        res.on('end', () => reject(new Error('unexpected early close')));
      });
      sockets.push(req);
      req.on('error', reject);
    });
    const tabs = await Promise.all([open(), open()]);
    const closed = tabs.map(tab => require('node:events').once(tab.res, 'end'));
    revokeAccess('another-account', 'test-service');
    revokeAccess(account, 'different-service');
    revokeAccess(account, 'test-service');
    await Promise.all(closed);
    for (const tab of tabs) {
      expect(tab.res.headers['content-type']).toContain('text/event-stream');
      expect(tab.data()).toContain('event: revoked');
      expect(tab.data()).not.toContain(account);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    sockets.forEach(req => req.destroy());
    server.close();
  }
});


test('shards are redacted before they reach the client, including on a range request', async () => {
  const payload = { div: 'demo', secret: 'fixture-hidden', r: [
    ['demo-number', 'Name', 'Parent', 0, 'Parent', 0, '2000-01-01', 26, 'Work', 'Address', '', '', '', '', 'extra-secret'],
  ] };
  const gzip = require('node:zlib').gzipSync(JSON.stringify(payload));
  fetch.mockResolvedValueOnce(new Response(gzip, { headers: { 'Content-Type': 'application/gzip' } }));
  const result = await get('data/shards/abcdef123456.json.gz', proof + '; bdv_sess=example')
    .set('Range', 'bytes=0-20').expect(200);
  expect(result.body.r[0]).toHaveLength(15);
  expect(result.body.r[0][14]).toMatch(/^v1\.abcdef123456\.0\.[a-f0-9]{64}$/);
  expect(result.body.r[0][0]).toBe('');
  expect(result.body.r[0][6]).toBe('');
  expect(result.body.r[0][1]).toBe('Name');
  expect(result.text).not.toMatch(/demo-number|2000-01-01|extra-secret|fixture-hidden/);
  expect(result.headers['cache-control']).toContain('no-store');
  expect(fetch.mock.calls[0][1].headers.Range).toBeUndefined();
  await get('data/unrecognized.json', proof + '; bdv_sess=example').expect(404);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('malformed shard does not fall back to passing through the payload', async () => {
  fetch.mockResolvedValueOnce(new Response('confidential-fixture-data'));
  const result = await get('data/shards/abcdef123456.json.gz', proof + '; bdv_sess=example').expect(502);
  expect(result.text).not.toContain('confidential-fixture-data');
});


describe('paid unlock', () => {
  const row = ['demo-number', 'Name', 'Parent', 0, 'Parent', 0, '2000-01-01', 26, 'Work', 'Address', '', '', '', ''];
  function shardResponse() {
    const gzip = require('node:zlib').gzipSync(JSON.stringify({ div: 'd', dist: 'd', upz: 'u', r: [row] }));
    return new Response(gzip, { headers: { 'Content-Type': 'application/gzip' } });
  }
  async function token() {
    fetch.mockResolvedValueOnce(shardResponse());
    const r = await get('data/shards/abcdef123456.json.gz', proof + '; bdv_sess=example').expect(200);
    return r.body.r[0][14];
  }
  function money(balance, dupRows = []) {
    db.query.mockResolvedValue({ rows: [{ access_enabled: true, schedule: {}, service_id: 'svc', price: 60, custom_price: null, user_name: 'Fixture customer' }] });
    db.__client.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM transactions')) return { rows: dupRows };
      if (sql.includes('FROM users')) return { rows: [{ balance }] };
      if (sql.includes('service_credits')) return { rows: [] };
      if (sql.includes('wallet_apply')) return { rows: [{ new_balance: balance - 60 }] };
      return { rows: [] };
    });
  }
  const unlock = (t, expectedPrice = 60) => request(app).post('/abc-engine/_unlock')
    .set('Cookie', proof + '; bdv_sess=example').send({ token: t, expectedPrice });

  test('charges price once and reveals; re-view free', async () => {
    money(500);
    const t = await token();
    fetch.mockResolvedValueOnce(Response.json({row, div: 'd', dist: 'd', upz: 'u'}));
    const first = await unlock(t).expect(200);
    const [url, init] = fetch.mock.calls.at(-1);
    expect(url).toMatch(/\/api\/search$/);
    expect(JSON.parse(init.body)).toMatchObject({ operation: 'record', token: t, index: 0 });
    expect(init.headers['X-ABC-Signature']).toHaveLength(64);
    expect(first.body).toMatchObject({
      number: 'demo-number', dob: '2000-01-01', price: 60, charged: true,
      details: { name: 'Name', guardian: 'Parent', address: 'Address', occupation: 'Work', upazila: 'u' },
    });
    expect(first.body.recordKey).toBeUndefined();
    expect(notifySuccess).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifySuccess).toHaveBeenCalledWith({
      serviceLabel: 'ABC Engine', fee: 60, userName: 'Fixture customer', transactionHistory: true,
    });
    const walletCalls = db.__client.query.mock.calls.filter(c => String(c[0]).includes('wallet_apply'));
    expect(walletCalls).toHaveLength(1);
    expect(walletCalls[0][1][1]).toBe(-60);
    money(440, [{ '?column?': 1 }]);
    fetch.mockResolvedValueOnce(Response.json({row, div: 'd', dist: 'd', upz: 'u'}));
    const again = await unlock(t).expect(200);
    expect(again.body.charged).toBe(false);
    expect(notifySuccess).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(db.__client.query.mock.calls.filter(c => String(c[0]).includes('wallet_apply'))).toHaveLength(1);
  });

  test('does not notify for a zero-price unlock', async () => {
    db.query.mockResolvedValue({ rows: [{ access_enabled: true, schedule: {}, service_id: 'svc', price: 60, custom_price: 0 }] });
    const t = await token();
    fetch.mockResolvedValueOnce(Response.json({row, div: 'd', dist: 'd', upz: 'u'}));
    const response = await unlock(t, 0).expect(200);
    expect(response.body.charged).toBe(false);
    expect(notifySuccess).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(db.withTransaction).not.toHaveBeenCalled();
  });

  test('rejects a missing or stale quote before looking up data or charging', async () => {
    money(500);
    await unlock('fixture', null).expect(400);
    const changed = await unlock('fixture', 59).expect(409);
    expect(changed.body).toMatchObject({ error: 'PRICE_CHANGED', price: 60 });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.withTransaction).not.toHaveBeenCalled();
  });

  test('insufficient balance: 402, no reveal, no charge', async () => {
    money(10);
    const t = await token();
    fetch.mockResolvedValueOnce(Response.json({row, div: 'd', dist: 'd', upz: 'u'}));
    const res = await unlock(t).expect(402);
    expect(res.body.number).toBeUndefined();
    expect(res.body.details).toBeUndefined();
    expect(notifySuccess).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(db.__client.query.mock.calls.filter(c => String(c[0]).includes('wallet_apply'))).toHaveLength(0);
  });

  test('tampered token: 404, no charge', async () => {
    money(500);
    const t = await token();
    fetch.mockResolvedValueOnce(Response.json({row, div: 'd', dist: 'd', upz: 'u'}));
    await unlock(t.slice(0, -1) + (t.endsWith('0') ? '1' : '0')).expect(404);
    expect(db.withTransaction).not.toHaveBeenCalled();
  });
});

test('streams a shard larger than the previous limit and discards private fields', async () => {
  const { Readable, Writable } = require('node:stream');
  const { pipeline } = require('node:stream/promises');
  const { createGzip } = require('node:zlib');
  const { redactShardStream } = require('../../lib/abcEngineShardStream');
  const count = 250000;
  const row = JSON.stringify(['hidden-id', 'নমুনা', '', 0, '', 0, 'hidden-date', null,
    '', 'ক'.repeat(100), '', '', '', '']);
  async function* input() {
    yield '{"r":[';
    for (let index = 0; index < count; index++) {
      yield (index ? ',' : '') + row;
    }
    yield '],"div":"নমুনা","hidden":"private-metadata"}';
  }
  const compressed = Readable.from(input()).pipe(createGzip({ level: 1 }));
  let rows = 0;
  let bytes = 0;
  await pipeline(redactShardStream(compressed, (value, index) => {
    if (index !== rows++) throw new Error('Unexpected row index');
    return [value[1]];
  }), new Writable({
    write(chunk, encoding, done) {
      const output = chunk.toString('utf8');
      if (/hidden-id|hidden-date|private-metadata/.test(output)) {
        return done(new Error('Unexpected private data'));
      }
      bytes += chunk.length;
      done();
    },
  }));
  expect(Buffer.byteLength(row) * count).toBeGreaterThan(64 * 1024 * 1024);
  expect(rows).toBe(count);
  expect(bytes).toBeGreaterThan(0);
}, 45000);

test('search requires login and explicit service access and does not call payment', async () => {
  const data = { shardId: 'abcdef123456', name: 'নমুনা' };
  const search = cookie => request(app).post('/abc-engine/_search').set('Cookie', cookie || '').send(data);
  await search().expect(401);
  db.query.mockResolvedValueOnce({ rows: [{ access_enabled: false, schedule: {} }] });
  await search(proof).expect(403);
  expect(fetch).not.toHaveBeenCalled();
  expect(db.withTransaction).not.toHaveBeenCalled();
});

test('search uses a signed server-only POST, follows blocks and never sends raw fields', async () => {
  const shardId = 'abcdef123456';
  const hit = index => ({ index, token: 'v1.' + shardId + '.' + index + '.' + 'a'.repeat(64),
    fields: ['নমুনা', 'করিম', 0, 'সালমা', 1, 30, 'test', 'address', 'ward', 'region', '1'],
    number: 'private-number', dob: 'private-date' });
  const page = (next, results, fallback = []) => new Response(JSON.stringify({ blocks: 3, next, results, fallback }));
  fetch.mockResolvedValueOnce(page(1, [], [hit(1)])).mockResolvedValueOnce(page(2, [hit(2)]))
    .mockResolvedValueOnce(page(null, [hit(3)]));
  const res = await request(app).post('/abc-engine/_search').set('Cookie', proof)
    .send({ shardId, name: 'নমুনা', gender: 'female' }).expect(200);
  expect(res.headers['content-encoding']).toBe('gzip');
  expect(res.headers['cache-control']).toContain('no-store');
  expect(res.body.results.map(r => r.rowIndex)).toEqual([2, 3, 1]);
  expect(res.body.results[0]).toMatchObject({ name: 'নমুনা', gender: 'female', father: 'করিম' });
  expect(res.text).not.toContain('private-');
  expect(res.text).not.toContain(secret);
  expect(fetch).toHaveBeenCalledTimes(3); // no background family request
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe(host + '/api/search');
    const stamp = init.headers['X-ABC-Time'];
    expect(init.headers['X-ABC-Signature']).toBe(createHmac('sha256', secret)
      .update(['abc-search.v1', stamp, init.body].join('\n')).digest('hex'));
    expect(init.headers.Cookie).toBeUndefined();
  }
  expect(searchFs.readdirSync(searchDir)).toEqual([]);
  expect(db.withTransaction).not.toHaveBeenCalled();
});

test('old clients cannot start index builds and incomplete searches fail closed', async () => {
  const shardId = 'abcdef123456';
  const send = body => request(app).post('/abc-engine/_search').set('Cookie', proof).send({shardId, ...body});
  await send({ prepare: true }).expect(200, {state:'ready'});
  expect(fetch).not.toHaveBeenCalled();
  await send({ name: '' }).expect(400);
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({blocks:2, next:1, results:[], fallback:[]})))
    .mockResolvedValueOnce(new Response('', {status:502}));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await send({ name:'নমুনা' }).expect(503, {state:'unavailable'});
  expect(warn).toHaveBeenCalled();
  expect(db.withTransaction).not.toHaveBeenCalled();
});
test('all-area worker rejects incomplete releases and refreshes on source changes', () => {
  const { plan } = require('../../lib/abcPreindex');
  const area = { id: '000000000001', voters: 10, raw_bytes: 500, gz_bytes: 40 };
  const release = { generated_at: 'one', total_shards: 1, total_voters: 10, shards: [area] };
  expect(plan(release, secret)[0].revision).not.toBe(plan({ ...release, generated_at: 'two' }, secret)[0].revision);
  expect(() => plan({ ...release, total_voters: 11 }, secret)).toThrow();
  expect(() => plan({ ...release, total_shards: 2, shards: [area, area] }, secret)).toThrow();
});

test('prebuilt indexes survive nine areas, row boundaries and failed replacements', async () => {
  const { buildIndex, findRecords, shardFile } = require('../../lib/abcEngineSearch');
  const { current } = require('../../lib/abcPreindex');
  const area = { id: 'bbbbbbbbbbbb', revision: 'test1', voters: 2050 };
  const preview = (_, rowIndex) => ({ rowIndex, name: rowIndex >= 2047 ? 'করিম' : 'হাসান',
    father: 'রহমান', mother: 'সালমা', gender: rowIndex % 2 ? 'female' : 'male' });
  const source = async () => new Response(JSON.stringify({ r: Array(area.voters).fill([]) })).body;
  await buildIndex(area.id, source, preview, secret, area);
  expect(await current(area)).toBe(true);
  for (let n = 0; n < 9; n++) {
    await buildIndex(String(n).padStart(12, '0'), async () => new Response('{"r":[[]]}').body, preview);
  }
  expect(searchFs.existsSync(shardFile(area.id))).toBe(true);
  await expect(buildIndex(area.id, source, preview, secret, { ...area, voters: 2051 })).rejects.toThrow();
  const result = await findRecords(area.id, { name: 'করিম', guardian: 'রহমান', mother: 'সালমা', gender: 'female' });
  expect(result.results.map(r => r.rowIndex)).toEqual([2047, 2049]);
  expect(await current(area)).toBe(true);
});

test('compact family response sends one copy and keeps the session gate', async () => {
  const token = 'v1.abcdef123456.42.' + 'a'.repeat(64);
  const send = cookie => request(app).post('/abc-engine/_family').set('Cookie', cookie)
    .send({ token, compact: true });
  await send('').expect(401);
  const engine = require('../../../engines/abc-engine');
  const page = jest.spyOn(engine,'signedPage').mockResolvedValue({
    members: [{ index:42, token, relation:'self', fields:['sample','parent',0,'mother',0,32,'','','','',''] }],
    summary:{total_members:1,male:1,female:0,area_total:1},
  });
  const first = await send(proof).expect(200);
  expect(first.body).toMatchObject({ ok:true, reused:false, all_members:[{relation:'self'}] });
  expect(first.headers['content-encoding']).toBe('gzip');
  expect(first.headers['cache-control']).toContain('no-store');
  expect(first.body.groups).toBeUndefined();
  expect(first.body.center).toBeUndefined();
  const again = await send(proof).expect(200);
  expect(again.body.reused).toBe(true);
  expect(page).toHaveBeenCalledTimes(1);
  expect(db.withTransaction).not.toHaveBeenCalled();
});

test('connection hints are authenticated, rate limited and never forward user input', async()=>{
  const hint=()=>request(app).post('/abc-engine/_search').set('Cookie',proof).send({connect:true,name:'example'});
  fetch.mockResolvedValueOnce(new Response(''));
  await hint().expect(204);
  await hint().expect(204);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toMatch(/\/config\.js$/);
  expect(fetch.mock.calls[0][1].body).toBeUndefined();
  expect(fetch.mock.calls[0][1].dispatcher).toBe(require('../../lib/abcTransport'));
});
