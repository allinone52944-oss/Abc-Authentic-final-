/**
 * Audit #5: birth engine refuses renders without a gate-minted token.
 *
 * Direct localhost hits on :3000 used to render a certificate from
 * any body, free. Now /api/preview and /generate-pdf require the
 * short-lived render token the backend charge gate mints for an
 * allowed render; without it (or with a forged/wrong-engine token)
 * the engine answers 402 CHARGE_REQUIRED and renders nothing.
 *
 * Run: node --test engines/birth-final/tests/render-token.test.js
 * (needs engines/birth-final/node_modules; Chrome is stubbed for PDF tests.)
 */
'use strict';

process.env.ABC_JWT_SECRET = 'test-render-secret';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const puppeteer = require('puppeteer').default;
const { runPdfJob } = require('../../shared/pdf-work');
const { forwardEngineRequest } = require('../../shared/forward-engine-request');

const { app } = require('../server');
const { mintRenderToken, RENDER_TOKEN_HEADER } = require('../../shared/render-token');

// Audit item 1 (2026-11-07): the engine now also requires the shared
// secret header (set by the backend proxy). These render-token tests
// include it so they exercise the render-token check, not the secret gate;
// the secret gate itself is tested in engine-secret.test.js.
const ENGINE_SECRET_HEADER = 'x-engine-secret';
const ENGINE_SECRET = 'test-render-secret';

let base;
let server;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const payload = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sample-payload.json'), 'utf8'));

async function postPreview(headers) {
  return fetch(base + '/api/preview', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json', [ENGINE_SECRET_HEADER]: ENGINE_SECRET }, headers || {}),
    body: JSON.stringify(payload),
  });
}

describe('birth render token gate (audit #5)', () => {
  it('preview without a token -> 402 CHARGE_REQUIRED, no html', async () => {
    const r = await postPreview();
    assert.strictEqual(r.status, 402);
    const b = await r.json();
    assert.strictEqual(b.error, 'CHARGE_REQUIRED');
    assert.ok(!b.html);
  });

  it('preview with a forged token -> 402', async () => {
    const r = await postPreview({ [RENDER_TOKEN_HEADER]: 'v1.birth.aaaa.bbbb.9999999999999.deadbeef' });
    assert.strictEqual(r.status, 402);
  });

  it('preview with a gate-minted token -> 200 with certificate html', async () => {
    const tok = mintRenderToken('birth', 'u1', 'att-1');
    const r = await postPreview({ [RENDER_TOKEN_HEADER]: tok });
    assert.strictEqual(r.status, 200);
    const b = await r.json();
    assert.strictEqual(b.success, true);
    assert.ok(typeof b.html === 'string' && b.html.length > 100);
  });

  it('a death token does not open the birth engine', async () => {
    const tok = mintRenderToken('death', 'u1', 'att-1');
    const r = await postPreview({ [RENDER_TOKEN_HEADER]: tok });
    assert.strictEqual(r.status, 402);
  });

  it('generate-pdf without a token -> 402 (no browser launched)', async () => {
    const r = await fetch(base + '/generate-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [ENGINE_SECRET_HEADER]: ENGINE_SECRET },
      body: JSON.stringify(payload),
    });
    assert.strictEqual(r.status, 402);
    const b = await r.json();
    assert.strictEqual(b.error, 'CHARGE_REQUIRED');
  });

  it('serializes different renders and reuses only the exact paid output', async (t) => {
    let contexts = 0;
    let closed = 0;
    let peakContexts = 0;
    const bytes = new Uint8Array(Buffer.from('%PDF-1.7\n'));
    const browser = {
      connected: true,
      async createBrowserContext() {
        contexts++;
        peakContexts = Math.max(peakContexts, contexts - closed);
        return {
          async newPage() {
            return {
              async setContent() {},
              async waitForFunction() {},
              async evaluate() {},
              async pdf() { return bytes; }
            };
          },
          async close() { closed++; }
        };
      }
    };
    const originalShell = process.env.BIRTH_PDF_CHROME_SHELL;
    process.env.BIRTH_PDF_CHROME_SHELL = '/test/headless-shell';
    const launch = t.mock.method(puppeteer, 'launch', async options => {
      if (options.headless === 'shell') throw new Error('Shell unavailable');
      return browser;
    });
    t.after(() => {
      browser.connected = false;
      if (originalShell === undefined) delete process.env.BIRTH_PDF_CHROME_SHELL;
      else process.env.BIRTH_PDF_CHROME_SHELL = originalShell;
    });
    const render = (nameEn, userId = 'u1') => fetch(base + '/generate-pdf', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [ENGINE_SECRET_HEADER]: ENGINE_SECRET,
        [RENDER_TOKEN_HEADER]: mintRenderToken('birth', userId, 'att-1')
      },
      body: JSON.stringify({ nameEn })
    });
    const first = await render('First');
    const cached = await render('First');
    assert.match(cached.headers.get('server-timing'), /^cache;dur=/);
    await cached.arrayBuffer();
    const responses = [first, ...await Promise.all([render('Second'), render('First', 'u2')])];
    for (const response of responses) {
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get('content-type'), 'application/pdf');
      assert.match(response.headers.get('server-timing'), /chrome;dur=.*pdf;dur=/);
      assert.deepStrictEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    }
    assert.strictEqual(launch.mock.callCount(), 2);
    assert.strictEqual(launch.mock.calls[0].arguments[0].headless, 'shell');
    assert.strictEqual(launch.mock.calls[1].arguments[0].headless, true);
    assert.strictEqual(contexts, 3);
    assert.strictEqual(closed, 3);
    assert.strictEqual(peakContexts, 1);
  });

  it('bounds waiting jobs and removes a disconnected request', async () => {
    let finish;
    const first = runPdfJob(null, () => new Promise(resolve => { finish = resolve; }));
    const disconnected = new EventEmitter();
    const discarded = assert.rejects(
      runPdfJob(disconnected, () => assert.fail('a disconnected job must not render')),
      { code: 'PDF_BUSY' }
    );
    const next = runPdfJob(null, async () => 'next');
    await assert.rejects(runPdfJob(null, () => assert.fail('the queue is full')), { code: 'PDF_BUSY' });
    disconnected.emit('close');
    await discarded;
    finish();
    await first;
    assert.strictEqual(await next, 'next');
  });

  it('keeps the shared slot until an engine PDF proxy finishes', async (t) => {
    let upstreamStarted;
    const started = new Promise(resolve => { upstreamStarted = resolve; });
    let finishUpstream;
    const upstream = http.createServer((req, res) => {
      req.resume();
      finishUpstream = () => res.end('PDF response');
      upstreamStarted();
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const gateway = http.createServer((req, res) => {
      forwardEngineRequest({
        hostname: '127.0.0.1', port: upstream.address().port,
        path: req.url, method: req.method
      }, null, res, '/generate-pdf');
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    t.after(() => { gateway.close(); upstream.close(); });

    const pdf = fetch('http://127.0.0.1:' + gateway.address().port + '/generate-pdf/', { method: 'POST' });
    await started;
    let nextRan = false;
    const next = runPdfJob(null, async () => { nextRan = true; });
    assert.strictEqual(nextRan, false);
    finishUpstream();
    assert.strictEqual(await (await pdf).text(), 'PDF response');
    await next;
    assert.strictEqual(nextRan, true);
  });
});
