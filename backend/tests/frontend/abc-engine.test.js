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
