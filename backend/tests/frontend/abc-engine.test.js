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
  window.matchMedia = () => ({ matches: true });
  expect(nav.destination(service)).toBe('/abc-engine.html');
  expect(nav.launchAttributes(service)).toBe('');
  service.open = false;
  expect(nav.destination(service)).toBe('/service-detail.html?id=example');
  expect(nav.launchAttributes(service)).toBe('');
});

async function launch(loggedIn, refreshed, access = [401, 204]) {
  const refreshAccess = jest.fn().mockResolvedValue(refreshed);
  const location = { replace: jest.fn() };
  const retry = { addEventListener: jest.fn() };
  const message = {};
  vm.runInNewContext(script('abc-engine'), {
    location, ABC: { refreshAccess }, localStorage: { getItem: () => loggedIn ? 'session' : null },
    AbortController, setTimeout, clearTimeout, fetch: async () => ({ status: access.shift() }),
    document: { getElementById: id => id === 'launchRetry' ? retry : message },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { refreshAccess, location, retry, message };
}

test('existing users refresh using site auth, then load only the local route', async () => {
  const page = await launch(true, true);
  expect(page.refreshAccess).toHaveBeenCalledTimes(1);
  expect(page.location.replace).toHaveBeenCalledWith('/abc-engine/');
  expect(script('abc-engine')).not.toMatch(/https?:|sso|ABC_ENGINE_/i);
});

test('mobile launcher uses a valid session directly and explains disabled access', async () => {
  const open = await launch(true, false, [204]);
  expect(open.refreshAccess).not.toHaveBeenCalled();
  expect(open.location.replace).toHaveBeenCalledWith('/abc-engine/');
  const closed = await launch(true, false, [403]);
  expect(closed.refreshAccess).not.toHaveBeenCalled();
  expect(closed.location.replace).not.toHaveBeenCalled();
  expect(closed.message.textContent).toContain('অনুমতি নেই');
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

test('engine polls for access when a mobile browser cannot use an event stream', async () => {
  const documentElement = { style: {}, replaceChildren: jest.fn() };
  const location = { replace: jest.fn() };
  const pending = [];
  const fetch = jest.fn().mockResolvedValueOnce({ status: 204 }).mockResolvedValueOnce({ status: 403 });
  vm.runInNewContext(script('abc-session-guard'), {
    window: { addEventListener() {} }, document: { documentElement, addEventListener() {} },
    EventSource: class { constructor() { throw Error('Stream unavailable'); } },
    localStorage: { getItem: () => 'signed-in' }, AbortController, location, fetch,
    setTimeout: (fn, delay) => { if (delay === 3000) pending.push(fn); }, clearTimeout: jest.fn(),
  });
  await new Promise(resolve => setImmediate(resolve));
  expect(documentElement.style.visibility).toBe('');
  await pending[0]();
  expect(documentElement.style.visibility).toBe('hidden');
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
  const copy = {
    addEventListener: (event, fn) => { handlers.copy = fn; },
    getAttribute: jest.fn(), setAttribute: jest.fn(), removeAttribute: jest.fn(), lastElementChild: {},
  };
  const panel = {
    classList: { toggle: jest.fn(), add: jest.fn(), remove: jest.fn() },
    focus: jest.fn(),
    querySelector: selector => selector === '.abc-copy-all' ? copy : {},
  };
  const overlay = {
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    showModal: jest.fn(), querySelectorAll: () => [],
    querySelector: selector => selector.includes('go') ? confirm : panel,
  };
  const document = {
    addEventListener: (event, fn) => { handlers.delegate = fn; },
    querySelector: () => null, createElement: () => overlay, body: { appendChild() {} },
  };
  const fetch = jest.fn(async (path, options) => {
    const data = options?.method === 'POST' ? { number: 'DEMO-0002', dob: '2001-02-02', details: { name: '<Fixture>', address: 'Fixture Road' } } : { price: 60 };
    return { ok: true, json: async () => data };
  });
  const writeText = jest.fn();
  vm.runInNewContext(script('abc-unlock'), {
    window: { fetch, matchMedia: () => ({ matches: true }) },
    document, AbortSignal, navigator: { clipboard: { writeText } },
  });
  await handlers.delegate({ target: { closest: () => null } });
  expect(fetch).not.toHaveBeenCalled();
  const element = { closest: selector => selector === '[data-abc-unlock]' ? { closest: () => selected } : null };
  await handlers.delegate({ target: element, preventDefault() {}, stopPropagation() {} });
  expect(panel.innerHTML).toContain('৳60 নিশ্চিত করুন');
  expect(fetch.mock.calls.some(([, opts]) => opts.method === 'POST')).toBe(false);
  await handlers.confirm({ currentTarget: confirm });
  const post = fetch.mock.calls.find(([path, opts]) => path.endsWith('_unlock') && opts.method === 'POST');
  expect(JSON.parse(post[1].body)).toEqual({ token: 'fixture-two', expectedPrice: 60 });
  expect(selected.fields['[data-abc-number]'].textContent).toBe('DEMO-0002');
  expect(first.fields['[data-abc-number]'].textContent).toBe('••••');
  expect(panel.innerHTML).toContain('&lt;Fixture&gt;');
  expect(panel.innerHTML.match(/class="abc-unlock-btn abc-copy-all"/g)).toHaveLength(1);
  await handlers.copy();
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('ঠিকানা — Fixture Road'));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('নম্বর — DEMO-0002'));
});

test('premium motion design ships with reduced-motion guard', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../../frontend/css/abc-engine.css'), 'utf8');
  for (const k of ['abc-card-in', 'abc-reveal', 'abc-glow', 'abc-pop-out', 'abc-unlock-orbit', 'abc-copy-pass']) {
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
  expect(src).toContain('AbortSignal.timeout');
});
test('search adapter prepares only the last selected area and handles expired sessions', async () => {
  jest.useFakeTimers();
  try {
    let change;
    const window = {};
    const location = { replace: jest.fn() };
    const fetch = jest.fn().mockResolvedValue({ status: 401 });
    vm.runInNewContext(script('abc-search'), {
      document: { addEventListener: (_, handler) => { change = handler; } },
      window, fetch, location, setTimeout, clearTimeout, AbortController,
    });
    const target = { tagName: 'SELECT', isConnected: true, value: 'aaaabbbbcccc',
      options: [{ value: 'aaaabbbbcccc' }, { value: 'aaaabbbbdddd' }] };
    change({ target });
    target.value = 'aaaabbbbdddd';
    change({ target });
    jest.advanceTimersByTime(750);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ shardId: target.value, prepare: true });
    await expect(window.abcSearchFetch('./_search', {})).rejects.toThrow('সেশন');
    expect(location.replace).toHaveBeenCalledWith('/abc-engine.html');
    const engine = require('../../../engines/abc-engine');
    const transformed = engine.brandText('fetch("./_search",{method:"POST"})',
      { origin: 'https://abc-bd.pages.dev', secret: 'fixture-secret-xyz' }, false, true);
    expect(transformed).toContain('window.abcSearchFetch');
  } finally { jest.useRealTimers(); }
});
