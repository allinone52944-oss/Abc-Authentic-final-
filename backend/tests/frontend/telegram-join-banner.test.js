'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const frontend = path.join(__dirname, '../../../frontend');
const dashboard = fs.readFileSync(path.join(frontend, 'dashboard.html'), 'utf8');
const login = fs.readFileSync(path.join(frontend, 'login.html'), 'utf8');

function fixture({ joined = false, movedFromGroup = false, loggedIn = 'preview', overlay = false } = {}) {
  const preferences = new Map();
  const pending = new Map([['abc_telegram_invite_login', loggedIn]]);
  const controls = {};
  const dialog = {
    querySelector: selector => ({ addEventListener: (_, listener) => { controls[selector] = listener; } }),
    addEventListener: jest.fn(),
    showModal: jest.fn(),
    close: jest.fn(),
  };
  const context = {
    document: { getElementById: () => dialog, querySelector: () => overlay ? {} : null },
    localStorage: { getItem: key => preferences.get(key), setItem: (key, value) => preferences.set(key, value) },
    sessionStorage: {
      getItem: key => pending.get(key),
      setItem: (key, value) => pending.set(key, value),
      removeItem: key => pending.delete(key),
    },
    setTimeout: callback => callback(),
  };
  const start = dashboard.indexOf('function showTelegramInvite(');
  const end = dashboard.indexOf('let dashboardLoading', start);
  vm.runInNewContext(dashboard.slice(start, end), context);
  return { show: (id = 'preview') => context.showTelegramInvite({ id, telegram_verified_at: joined ? "2026-11-29T00:00:00Z" : null }, movedFromGroup), preferences, pending, dialog, controls };
}

test('successful customer login prepares the accessible dashboard popup', () => {
  expect(login).toContain("sessionStorage.setItem('abc_telegram_invite_login', String(d.user.id))");
  expect(dashboard).toContain('<dialog id="telegramInviteDialog" aria-labelledby="telegramInviteTitle"');
  expect(dashboard).toContain('@media (prefers-reduced-motion: reduce)');
  expect(dashboard).toContain('আর দেখাবেন না');
  expect(dashboard).not.toContain('data-telegram-invite-slot');
  expect(dashboard).toContain('if (!telegramInviteShown) BannerRender.showPopup');
});

test('the login marker is consumed once per dashboard entry', () => {
  const { show, dialog } = fixture();
  expect(show()).toBe(true);
  expect(show()).toBe(false);
  expect(dialog.showModal).toHaveBeenCalledTimes(1);
});

test('closing the popup keeps it eligible at the next login', () => {
  const { show, dialog, controls, pending, preferences } = fixture();
  show();
  controls['.dashboard-telegram-close']();
  expect(dialog.close).toHaveBeenCalledTimes(1);
  expect(preferences.size).toBe(0);
  pending.set('abc_telegram_invite_login', 'preview');
  expect(show()).toBe(true);
});

test('opt-out applies to the same account and leaves other accounts eligible', () => {
  const { show, controls, dialog, pending } = fixture();
  show();
  controls['.dashboard-telegram-dismiss']();
  pending.set('abc_telegram_invite_login', 'preview');
  expect(show()).toBe(false);
  pending.set('abc_telegram_invite_login', 'other');
  expect(show('other')).toBe(true);
  expect(dialog.showModal).toHaveBeenCalledTimes(2);
});

test('an old group member can see the channel invitation on an existing dashboard session', () => {
  const { show, preferences, pending, dialog, controls } = fixture({ joined: true, movedFromGroup: true });
  pending.delete('abc_telegram_invite_login');
  preferences.set('abc_telegram_invite_hidden:preview', '1');
  expect(show()).toBe(true);
  expect(show()).toBe(false);
  controls['.dashboard-telegram-dismiss']();
  pending.set('abc_telegram_invite_login', 'preview');
  expect(show()).toBe(false);
  expect(dialog.showModal).toHaveBeenCalledTimes(1);
});

test.each([{ joined: true }, { loggedIn: 'other' }, { overlay: true }])(
  'keeps the popup hidden when appropriate (%p)', settings => {
    const { show, dialog } = fixture(settings);
    expect(show()).toBe(false);
    expect(dialog.showModal).not.toHaveBeenCalled();
  }
);

test('the setup button requests a direct channel invite and rejects another origin', async () => {
  const connect = fs.readFileSync(path.join(frontend, 'js/telegram-connect.js'), 'utf8');
  let click;
  const status = { textContent: '' };
  const assign = jest.fn();
  const button = { disabled: false, closest: () => ({ querySelector: () => status }),
    addEventListener: (_, listener) => { click = listener; } };
  const api = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ url: 'https://t.me/+exampleInviteToken' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ url: 'https://example.test/+exampleInviteToken' }) });
  vm.runInNewContext(connect, {
    document: { querySelectorAll: () => [button], addEventListener() {} },
    ABC: { api }, URL, window: { location: { assign }, addEventListener() {} },
  });
  await click();
  await click();
  expect(api).toHaveBeenCalledWith('/telegram/link', { method: 'POST', retryNetwork: false });
  expect(assign).toHaveBeenCalledWith('https://t.me/+exampleInviteToken');
  expect(assign).toHaveBeenCalledTimes(1);
  expect(status.textContent).toContain('খোলা যায়নি');
  expect(button.disabled).toBe(false);
});

test('returning from Telegram reports membership only after the server confirms it', async () => {
  const connect = fs.readFileSync(path.join(frontend, 'js/telegram-connect.js'), 'utf8');
  const handlers = {};
  const pending = new Map([['abc_telegram_channel_pending', String(Date.now() + 60_000)]]);
  const status = { textContent:'', getClientRects: () => [{}] };
  const button = { closest: () => ({ querySelector: () => status }), addEventListener() {} };
  const api = jest.fn(async () => ({ ok:true, json:async () => ({joined:true}) }));
  vm.runInNewContext(connect, {
    document: { querySelectorAll: () => [button], addEventListener() {}, hidden:false },
    window: { addEventListener: (event, callback) => { handlers[event] = callback; } },
    sessionStorage: { getItem: key => pending.get(key), removeItem: key => pending.delete(key) },
    ABC: { api }, URL, clearTimeout, setTimeout,
  });
  expect(status.textContent).toBe('');
  await handlers.pageshow();
  expect(api).toHaveBeenCalledWith('/telegram/status', expect.any(Object));
  expect(status.textContent).toContain('সদস্যপদ যাচাই হয়েছে');
  expect(pending.size).toBe(0);
});
