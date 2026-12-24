'use strict';
/* Synthetic BDRIS verification-page variants for parseFormPage.
   Run: node --test engines/birth-final/tests/captcha-parse.test.js */
process.env.ABC_JWT_SECRET = 'test-captcha-parse-secret';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// Stub heavy deps absent in a bare clone; parse logic is pure.
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'express') {
    const app = () => {};
    app.use = app.get = app.post = app.listen = () => {};
    const fn = () => app;
    fn.static = () => (req, res, next) => next && next();
    return fn;
  }
  if (request === 'puppeteer') return { default: {} };
  if (request === 'body-parser') return { json: () => (req, res, next) => next && next() };
  if (request === '@google/generative-ai') return { GoogleGenerativeAI: class {} };
  if (request === 'qrcode') return {};
  if (request.endsWith('/engine') || request === './engine') return {};
  if (request === './store') return {};
  if (request.includes('pdf-work')) return { runPdfJob: () => {}, sendPdfBusy: () => {}, pdfKey: () => '', getRecentPdf: () => null, rememberPdf: () => {}, renderTokenScope: () => '' };
  return origLoad.call(this, request, ...rest);
};
const { parseFormPage, verifyPageDiag } = require('../server');
Module._load = origLoad;

const TOK = '<input name="__RequestVerificationToken" type="hidden" value="tok1" />';
const DET = '<input name="CaptchaDeText" type="hidden" value="det1" />';
const IMG = '<img src="/DefaultCaptcha/Generate?t=abc" />';

describe('parseFormPage variants', () => {
  it('classic page', () => {
    assert.deepStrictEqual(parseFormPage(TOK + DET + IMG),
      { token: 'tok1', captchaDeText: 'det1', imgUrl: '/DefaultCaptcha/Generate?t=abc' });
  });
  it('value before name, single quotes, uppercase tags', () => {
    const html = "<INPUT VALUE='tok2' NAME='__RequestVerificationToken' TYPE='hidden'>" +
      "<input value=\"det2\" name=\"CaptchaDeText\">" +
      "<IMG SRC='/DefaultCaptcha/Generate?t=xyz'>";
    const r = parseFormPage(html);
    assert.strictEqual(r.token, 'tok2');
    assert.strictEqual(r.captchaDeText, 'det2');
    assert.strictEqual(r.imgUrl, '/DefaultCaptcha/Generate?t=xyz');
  });
  it('entity-encoded ampersand and absolute img url', () => {
    const html = TOK + DET +
      '<img src="https://everify.bdris.gov.bd/DefaultCaptcha/Generate?t=a&amp;b=c" />';
    assert.strictEqual(parseFormPage(html).imgUrl, '/DefaultCaptcha/Generate?t=a&b=c');
  });
  it('relative img without leading slash, data-src, extra query', () => {
    const html = TOK + DET + '<img data-src="DefaultCaptcha/Generate?t=q&r=1" />';
    assert.strictEqual(parseFormPage(html).imgUrl, '/DefaultCaptcha/Generate?t=q&r=1');
  });
  it('img url only inside inline script string', () => {
    const html = TOK + DET + '<script>var u="\\/DefaultCaptcha\\/Generate?t=s1";</script>';
    assert.strictEqual(parseFormPage(html).imgUrl, '/DefaultCaptcha/Generate?t=s1');
  });
  it('missing image names the real reason in one Bengali line', () => {
    assert.throws(() => parseFormPage(TOK + DET), /ক্যাপচা ছবি পাওয়া যায়নি/);
  });
  it('missing token and det named together', () => {
    assert.throws(() => parseFormPage(IMG), /যাচাই টোকেন, ক্যাপচা ঘর পাওয়া যায়নি/);
  });
});

it('verifyPageDiag: scrubbed markers, cookie names only', () => {
  const d = verifyPageDiag('<title>Just a moment...</title><form></form>',
    { chain: ['302 everify.bdris.gov.bd/', '200 everify.bdris.gov.bd/UBRNVerification'], status: 200, final: 'everify.bdris.gov.bd/UBRNVerification', ctype: 'text/html' },
    { ASPNET_SessionId: 'SECRETVALUE' });
  assert.strictEqual(d.hasToken, false);
  assert.strictEqual(d.hasForm, true);
  assert.strictEqual(d.blockHint, true);
  assert.deepStrictEqual(d.cookies, ['ASPNET_SessionId']);
  assert.ok(!JSON.stringify(d).includes('SECRETVALUE'));
});
