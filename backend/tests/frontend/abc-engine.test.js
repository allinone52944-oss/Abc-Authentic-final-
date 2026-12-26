const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const script = file => fs.readFileSync(path.join(__dirname, '../../../frontend/js', file + '.js'), 'utf8');

test('ABC Engine uses the local new-tab launcher only for open services', () => {
  const window = {};
  vm.runInNewContext(script('service-navigation'), {
    window, URLSearchParams, document: { readyState: 'loading', addEventListener() {} },
  });
  const nav = window.ServiceNavigation;
  const service = { id: 'example', type: 'automated', engine_id: 'abc-engine', open: true };
  expect(nav.destination(service)).toBe('/abc-engine/');
  expect(nav.launchAttributes(service)).toContain('rel="noopener noreferrer"');
  expect(nav.launchAttributes({ ...service, engine_id: 'auto-tin' })).toBe('');
  service.open = false;
  expect(nav.destination(service)).toBe('/service-detail.html?id=example');
  expect(nav.launchAttributes(service)).toBe('');
});

async function launch(loggedIn, refreshed) {
  const refreshAccess = jest.fn().mockResolvedValue(refreshed);
  const location = { replace: jest.fn() };
  const retry = { addEventListener: jest.fn() };
  const message = {};
  vm.runInNewContext(script('abc-engine'), {
    location, ABC: { refreshAccess }, localStorage: { getItem: () => loggedIn ? 'session' : null },
    document: { getElementById: id => id === 'launchRetry' ? retry : message },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { refreshAccess, location, retry };
}

test('existing users refresh using site auth, then load only the local route', async () => {
  const page = await launch(true, true);
  expect(page.refreshAccess).toHaveBeenCalledTimes(1);
  expect(page.location.replace).toHaveBeenCalledWith('/abc-engine/');
  expect(script('abc-engine')).not.toMatch(/https?:|sso|ABC_ENGINE_/i);
});

test('anonymous users go to login and transient errors offer a retry', async () => {
  const page = await launch(false, false);
  expect(page.location.replace).toHaveBeenCalledWith('/login.html?next=%2Fabc-engine%2F');
  expect(page.refreshAccess).not.toHaveBeenCalled();
  expect((await launch(true, false)).retry.hidden).toBe(false);
});

test('engine guard hides content until authorized and clears it on service revocation', () => {
  const listeners = {};
  const documentElement = { style: {}, replaceChildren: jest.fn() };
  const location = { replace: jest.fn() };
  class EventSource {
    addEventListener(type, callback) { listeners[type] = callback; }
    close() {}
  }
  vm.runInNewContext(script('abc-session-guard'), {
    window: { addEventListener() {} }, document: { documentElement, addEventListener() {} },
    EventSource, location, localStorage: { getItem: () => 'signed-in' },
    setTimeout: jest.fn(), clearTimeout: jest.fn(),
  });
  expect(documentElement.style.visibility).toBe('hidden');
  listeners.allowed();
  expect(documentElement.style.visibility).toBe('');
  listeners.revoked();
  expect(documentElement.style.visibility).toBe('hidden');
  expect(documentElement.replaceChildren).toHaveBeenCalled();
  expect(location.replace).toHaveBeenCalledWith('/dashboard.html');
});

test('unlock uses the clicked panel token and updates only that panel', async () => {
  const handlers = {};
  const makeField = () => ({ textContent: '••••', classList: { add: jest.fn() } });
  const makeCard = token => {
    const fields = {
      '[data-abc-number]': makeField(),
      '[data-abc-dob]': makeField(),
      '[data-abc-lock-status]': makeField(),
    };
    return {
      fields, isConnected: true, classList: { add: jest.fn() },
      getAttribute: key => ({ 'data-abc-record': token, 'data-abc-name': 'Same fixture name' })[key],
      querySelector: key => fields[key],
    };
  };
  const first = makeCard('fixture-one');
  const selected = makeCard('fixture-two');
  const confirm = { addEventListener: (event, fn) => { handlers.confirm = fn; } };
  const cancel = { addEventListener() {} };
  const overlay = {
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    classList: { contains: () => false, add() {} },
    querySelector: sel => sel.includes('go') ? confirm : sel.includes('cancel') ? cancel : { focus() {} },
  };
  const document = {
    addEventListener: (event, fn) => { handlers.delegate = fn; },
    querySelector: () => null, createElement: () => overlay, body: { appendChild() {} },
  };
  const fetch = jest.fn(async (path, options) => {
    const data = options?.method === 'POST' ? { number: 'DEMO-0002', dob: '2001-02-02' } : { price: 60 };
    return { ok: true, json: async () => data };
  });
  vm.runInNewContext(script('abc-unlock'), { window: { fetch }, document, setTimeout() {}, clearTimeout() {}, AbortController });
  await handlers.delegate({ target: { closest: () => null } });
  expect(fetch).not.toHaveBeenCalled();
  const element = { closest: () => ({ closest: () => selected }) };
  handlers.delegate({ target: element, preventDefault() {}, stopPropagation() {} });
  await new Promise(resolve => setImmediate(resolve));
  expect(overlay.innerHTML).toContain('৳60 নিশ্চিত করুন');
  await handlers.confirm({ currentTarget: confirm });
  const post = fetch.mock.calls.find(([path, opts]) => path.endsWith('_unlock') && opts.method === 'POST');
  expect(JSON.parse(post[1].body)).toEqual({ token: 'fixture-two', expectedPrice: 60 });
  expect(selected.fields['[data-abc-number]'].textContent).toBe('DEMO-0002');
  expect(first.fields['[data-abc-number]'].textContent).toBe('••••');
});

test('premium motion design ships with reduced-motion guard', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../../frontend/css/abc-engine.css'), 'utf8');
  for (const k of ['abc-card-in', 'abc-reveal', 'abc-glow', 'abc-pop-out']) {
    expect(css).toContain('@keyframes ' + k);
  }
  expect(css).toMatch(/prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.abc-card-in[^}]*animation:\s*none/);
  expect(css).toMatch(/\.abc-record-lock\s*\{[^}]*animation:\s*abc-card-in/);
  expect(script('abc-unlock')).toContain('abc-closing');
});

test('unlock script is inlined into proxied HTML with matching CSP hash', () => {
  const engine = require('../../../engines/abc-engine');
  const html = engine.brandText('<html><head><title>x</title></head><body>y</body></html>',
    { origin: 'https://abc-bd.pages.dev', secret: 'fixture-secret-xyz' }, true, false);
  expect(html).toContain('abc-unlock-inline');
  expect(html).toContain('[data-abc-unlock]');
  expect(html).not.toContain('/js/abc-unlock.js');
  const body = html.match(/<script>(\/\*abc-unlock-inline\*\/[\s\S]*?)<\/script>/)[1];
  const hash = "'sha256-" + require('node:crypto').createHash('sha256').update(body).digest('base64') + "'";
  expect(engine.unlockScriptCspHash()).toBe(hash);
  // The scoped handler and diagnostic request ship inline.
  expect(body).toContain('/abc-engine/_diag');
  expect(script('abc-unlock')).not.toContain('onclick="');
});

test('confirm click is not swallowed by the capture unlock interceptor', () => {
  const src = script('abc-unlock');
  expect(src).toContain("closest?.('[data-abc-unlock]')");
  expect(src).not.toContain('rowForCard');
  expect(src).toContain('diagStage');
  expect(src).toContain('role="alert"');
  expect(src).toContain('AbortController');
});
