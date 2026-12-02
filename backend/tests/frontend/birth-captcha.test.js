'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const page = fs.readFileSync(path.join(__dirname, '../../../frontend/birth-final.html'), 'utf8');

function startCaptchaRequest() {
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) {
      nodes.set(id, { value: '', focus: jest.fn(), hasAttribute: () => false });
    }
    return nodes.get(id);
  };
  let resolve;
  const api = jest.fn(() => new Promise(done => { resolve = done; }));
  const S = { sessionId: 'fixture', captchaPending: false, autoSolving: false };
  const context = {
    S, API: '/bdris-engine', ABC: { api }, document: { getElementById },
    captchaDialog: { open: true }, busy: jest.fn(), showErr: jest.fn(), showOk: jest.fn(),
    clearConsumedCaptcha: jest.fn(),
  };
  vm.runInNewContext(
    page.slice(page.indexOf('function syncVerificationControls()'), page.indexOf('function captchaBusy(')) +
      page.slice(page.indexOf('async function autoSolve()'), page.indexOf('async function step2()')),
    context
  );
  const pending = context.autoSolve();
  return { ...context, api, getElementById, pending, resolve };
}

test('an unavailable automatic answer leaves manual entry usable and shows a Bengali message', async () => {
  const request = startCaptchaRequest();
  expect(request.getElementById('capAns').disabled).toBe(false);
  expect(request.getElementById('b2').disabled).toBe(false);
  expect(request.api).toHaveBeenCalledWith('/bdris-engine/api/solve-captcha', expect.objectContaining({ retryNetwork: false }));
  request.resolve({ ok: false, json: async () => ({ error: 'NETWORK_ERROR' }) });
  await request.pending;
  expect(request.showErr).toHaveBeenCalledWith('স্বয়ংক্রিয় উত্তর পাওয়া যায়নি। ছবির উত্তর নিজে লিখে যাচাই করুন।');
  expect(request.S.sessionId).toBe('fixture');
  expect(request.getElementById('bAuto').disabled).toBe(false);
});

test('a late answer leaves manual input and a replacement captcha alone', async () => {
  const typed = startCaptchaRequest();
  typed.getElementById('capAns').value = 'manual';
  typed.resolve({ ok: true, json: async () => ({ success: true, answer: 'late' }) });
  await typed.pending;
  expect(typed.getElementById('capAns').value).toBe('manual');
  expect(typed.showOk).not.toHaveBeenCalled();

  const replaced = startCaptchaRequest();
  replaced.S.sessionId = 'replacement';
  replaced.resolve({ ok: false, json: async () => ({ code: 'CAPTCHA_EXPIRED' }) });
  await replaced.pending;
  expect(replaced.clearConsumedCaptcha).not.toHaveBeenCalled();
  expect(replaced.showErr).not.toHaveBeenCalled();
});
