/**
 * Audit item 2 (2026-11-07): verify no longer writes last-result.html.
 *
 * Every verify used to write the full BDRIS result page to
 * last-result.html on disk; it was deleted on success but left on failure
 * (personal data on disk), and the single shared filename raced between
 * concurrent verifies. The result page now lives only in the request's
 * memory and is dropped when the handler returns; a parse failure still
 * returns the same debug excerpt (cell texts only) in the response.
 *
 * Mock-only: the BDRIS fetch is mocked (fake form page, fake GIF captcha,
 * fake result page), so no live BDRIS call and no charge — the charge
 * gate lives in the backend, not the engine, and these tests call the
 * engine directly. The local engine is reached via the real fetch
 * (127.0.0.1 passthrough). All values below are synthetic test fixtures,
 * not real personal data.
 *
 * Run: node --test engines/birth-final/tests/verify-diagnostic.test.js
 */
'use strict';

process.env.ABC_JWT_SECRET = 'test-diagnostic-secret';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ENGINE_SECRET_HEADER = 'x-engine-secret';
const ENGINE_SECRET = 'test-diagnostic-secret';
const LAST_RESULT = path.join(__dirname, '..', 'last-result.html');

// --- Mock BDRIS (everify.bdris.gov.bd) ------------------------------------
const realFetch = global.fetch;
// Minimal 1x1 transparent GIF (bytes start with 'GIF89a').
const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const FORM_PAGE = '<html><body><form>' +
  '<input name="__RequestVerificationToken" type="hidden" value="tok-test" />' +
  '<input name="CaptchaDeText" type="hidden" value="det-test" />' +
  '<img src="/DefaultCaptcha/Generate?t=abc123" />' +
  '</form></body></html>';
// Synthetic fixtures only — not real data.
const RESULT_SUCCESS = '<html><body><table>' +
  '<tr><td>Birth Registration Number</td><td>11111111111111111</td></tr>' +
  '<tr><td>Registered Person Name</td><td>TEST PERSON</td></tr>' +
  '</table></body></html>';
const RESULT_PARSE_FAIL = '<html><body><p>Some page with no recognizable record table.</p></body></html>';
const RESULT_UPSTREAM_ERROR = '<html><head><title>Error</title></head><body>' +
  '<h1>Error.</h1><h2>An error occurred while processing your request.</h2></body></html>';

let mockResultHtml = RESULT_SUCCESS;
let mockResultStatus = 200;
let mockConnectionFailure = '';
let upstreamAttempts = 0;

function mockResp({ text, buf, contentType, status = 200 }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-type' ? (contentType || 'text/html') : null),
      getSetCookie: () => [],
    },
    text: async () => (text !== undefined ? text : ''),
    arrayBuffer: async () => (buf || Buffer.alloc(0)),
  };
}

global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return realFetch(u, opts); // this test's own calls to the local engine
  if (u === mockConnectionFailure) {
    upstreamAttempts++;
    throw new TypeError('fetch failed');
  }
  if (u === 'https://everify.bdris.gov.bd/') return mockResp({ text: FORM_PAGE });
  if (u.startsWith('https://everify.bdris.gov.bd/DefaultCaptcha/Generate')) return mockResp({ buf: GIF_1X1, contentType: 'image/gif' });
  if (u === 'https://everify.bdris.gov.bd/UBRNVerification/Search' && opts && opts.method === 'POST') return mockResp({ text: mockResultHtml, status: mockResultStatus });
  throw new Error('Unexpected fetch in test: ' + u);
};

const { app, toTemplateFields } = require('../server');

let base;
let server;

before(async () => {
  // Clean baseline: no leftover diagnostic file from an earlier run.
  try { fs.unlinkSync(LAST_RESULT); } catch (_) {}
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  global.fetch = realFetch;
});

async function newSession() {
  const r = await fetch(base + '/api/captcha', { headers: { [ENGINE_SECRET_HEADER]: ENGINE_SECRET } });
  assert.strictEqual(r.status, 200);
  const b = await r.json();
  assert.strictEqual(b.success, true);
  assert.ok(b.sessionId);
  return b.sessionId;
}

async function doVerify(sessionId) {
  return fetch(base + '/api/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [ENGINE_SECRET_HEADER]: ENGINE_SECRET },
    body: JSON.stringify({ sessionId, brn: '11111111111111111', dob: '2000-01-01', captcha: '1234' }),
  });
}

describe('birth verify diagnostic (audit item 2)', () => {
  beforeEach(() => {
    mockResultHtml = RESULT_SUCCESS;
    mockResultStatus = 200;
    mockConnectionFailure = '';
    upstreamAttempts = 0;
  });

  it('successful verify leaves no last-result.html on disk', async () => {
    mockResultHtml = RESULT_SUCCESS;
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
    const sessionId = await newSession();
    const r = await doVerify(sessionId);
    assert.strictEqual(r.status, 200);
    const b = await r.json();
    assert.strictEqual(b.success, true);
    assert.ok(b.data && b.data.nameEn);
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
  });

  it('carries bilingual result fields into the certificate template across table layouts', async () => {
    mockResultHtml = RESULT_SUCCESS.replace('</table>', [
      '<tr><th>মাতার নাম</th><td>পরীক্ষা মাতা</td><th>Mother’s Name</th><td>TEST MOTHER</td></tr>',
      '<tr><td>পরীক্ষা পিতা</td><th>Father&apos;s Name</th><td>TEST FATHER</td></tr>',
      '<tr><th>Mother’s Nationality</th><th>Father’s Nationality</th></tr>',
      '<tr><td>BANGLADESHI</td><td>BANGLADESHI</td></tr>',
      '<tr><th>Place of Birth</th><td>DHAKA</td></tr>',
      '<tr><th>স্থায়ী ঠিকানা</th><td>ঢাকা</td><th>Permanent Address</th><td>DHAKA</td></tr>',
      '</table>',
    ].join(''));
    const response = await doVerify(await newSession());
    const { success, data } = await response.json();
    assert.strictEqual(success, true);
    const fields = toTemplateFields(data);
    assert.strictEqual(fields.motherBn, 'পরীক্ষা মাতা');
    assert.strictEqual(fields.motherEn, 'Test Mother');
    assert.strictEqual(fields.fatherBn, 'পরীক্ষা পিতা');
    assert.strictEqual(fields.fatherEn, 'Test Father');
    assert.strictEqual(fields.motherNatEn, 'Bangladeshi');
    assert.strictEqual(fields.fatherNatEn, 'Bangladeshi');
    assert.strictEqual(fields.pobEn, 'Dhaka, Bangladesh');
    assert.ok(!fields.pobBn);
    assert.strictEqual(fields.permBn, 'ঢাকা');
    assert.strictEqual(fields.permEn, 'Dhaka');
  });

  it('failed verify (parse failure) leaves no last-result.html on disk', async () => {
    mockResultHtml = RESULT_PARSE_FAIL;
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
    const sessionId = await newSession();
    const r = await doVerify(sessionId);
    assert.strictEqual(r.status, 200);
    const b = await r.json();
    assert.strictEqual(b.success, false);
    assert.ok(b.error && b.error.includes('no file saved'));
    assert.ok(Array.isArray(b.debug));
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
  });

  for (const [text, code] of [
    ['Captcha is <strong>not valid</strong>', 'CAPTCHA_INVALID'],
    ['No record&nbsp;found', 'BDRIS_NO_RECORD'],
    ['Does not match', 'BDRIS_VERIFICATION_REJECTED'],
  ]) {
    it(`reports ${code} for a visible BDRIS rejection`, async () => {
      mockResultHtml = `<html><body><p>${text}</p></body></html>`;
      const sessionId = await newSession();
      const body = await (await doVerify(sessionId)).json();
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.code, code);
      assert.match(body.error, /[\u0980-\u09ff]/u);
      assert.strictEqual((await (await doVerify(sessionId)).json()).code, 'CAPTCHA_EXPIRED');
    });
  }

  it('ignores inactive validation strings on a valid result page', async () => {
    mockResultHtml = RESULT_SUCCESS.replace('</body>', '<input data-val="Does not match">' +
      '<script>const message = "Captcha is not valid";</script><!-- No record found --></body>');
    const body = await (await doVerify(await newSession())).json();
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.brn, '11111111111111111');
  });

  it('reports an upstream HTTP 500 instead of blaming captcha or result parsing', async () => {
    mockResultHtml = RESULT_UPSTREAM_ERROR;
    mockResultStatus = 500;
    const sessionId = await newSession();
    const r = await doVerify(sessionId);
    assert.strictEqual(r.status, 200);
    const b = await r.json();
    assert.strictEqual(b.success, false);
    assert.strictEqual(b.code, 'BDRIS_UPSTREAM_ERROR');
    assert.ok(b.error.includes('HTTP 500'));
    assert.ok(!b.error.includes('Could not read the result'));
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
  });

  it('detects the BDRIS generic error page even when it returns HTTP 200', async () => {
    mockResultHtml = RESULT_UPSTREAM_ERROR;
    const sessionId = await newSession();
    const r = await doVerify(sessionId);
    const b = await r.json();
    assert.strictEqual(b.success, false);
    assert.strictEqual(b.code, 'BDRIS_UPSTREAM_ERROR');
    assert.ok(!b.error.includes('Could not read the result'));
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
  });

  it('a connection failure loading the captcha is reported without further requests', async () => {
    mockConnectionFailure = 'https://everify.bdris.gov.bd/';
    const response = await fetch(base + '/api/captcha', { headers: { [ENGINE_SECRET_HEADER]: ENGINE_SECRET } });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.strictEqual(body.success, false);
    assert.strictEqual(body.code, 'BDRIS_CONNECTION_FAILED');
    assert.strictEqual(upstreamAttempts, 1);
  });

  it('a failed verify connection consumes the captcha and returns a distinct reason', async () => {
    const sessionId = await newSession();
    mockConnectionFailure = 'https://everify.bdris.gov.bd/UBRNVerification/Search';
    const response = await doVerify(sessionId);
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.success, false);
    assert.strictEqual(body.code, 'BDRIS_CONNECTION_FAILED');
    const retry = await doVerify(sessionId);
    assert.strictEqual(retry.status, 400);
    assert.strictEqual((await retry.json()).code, 'CAPTCHA_EXPIRED');
    assert.strictEqual(upstreamAttempts, 1);
  });

  it('concurrent verifies do not clobber each other and leave no file', async () => {
    mockResultHtml = RESULT_SUCCESS;
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
    const sessions = [];
    for (let i = 0; i < 4; i++) sessions.push(await newSession());
    const results = await Promise.all(sessions.map((id) => doVerify(id)));
    for (const r of results) {
      assert.strictEqual(r.status, 200);
      const b = await r.json();
      assert.strictEqual(b.success, true);
      assert.ok(b.data && b.data.nameEn);
    }
    assert.strictEqual(fs.existsSync(LAST_RESULT), false);
  });
});
