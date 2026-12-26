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

test('unlock button is injected into redacted cards that only have the family button', () => {
  // Fixture matching the live upstream card after redaction: masked
  // number/DOB as bare dashes, পরিবার দেখুন button, no আনলক button.
  class El {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.parentElement = null; this._text = ''; this.className = ''; this.listeners = {}; this.classList = { add: c => { this.className += ' ' + c; } }; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
    set textContent(v) { this._text = v; this.children = []; }
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
    insertBefore(c, ref) { c.parentElement = this; this.children.splice(this.children.indexOf(ref), 0, c); return c; }
    addEventListener(t, fn) { this.listeners[t] = fn; }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); }
    closest() { return null; }
    all(out = []) { for (const c of this.children) { out.push(c); c.all(out); } return out; }
    querySelectorAll(sel) {
      const tags = sel.split(',').map(s => s.trim().toUpperCase());
      return this.all().filter(el => tags.includes(el.tagName) || tags.includes('*'));
    }
    querySelector(sel) {
      if (sel.startsWith('.')) return this.all().find(el => el.className.split(' ').includes(sel.slice(1))) || null;
      return this.querySelectorAll(sel)[0] || null;
    }
  }
  const el = (tag, text, parent) => { const e = new El(tag); e._text = text || ''; if (parent) parent.appendChild(e); return e; };
  const body = new El('body');
  const card = el('div', '', body);
  el('h3', 'পংকজ দাশ', card);
  el('div', 'নম্বর: —', card);
  el('div', 'জন্মতারিখ: —', card);
  const actions = el('div', '', card);
  el('button', 'পরিবার দেখুন', actions);
  const document = {
    body,
    createElement: t => new El(t),
    querySelectorAll: s => body.querySelectorAll(s),
    querySelector: s => body.querySelector(s),
    addEventListener() {},
  };
  let intervalCb;
  vm.runInNewContext(script('abc-unlock'), {
    window: { fetch: async () => ({ clone: () => ({ json: async () => ({}) }) }) },
    document,
    MutationObserver: class { observe() {} },
    setInterval: cb => { intervalCb = cb; },
    setTimeout,
  });
  const injected = card.querySelector('.abc-unlock-injected');
  expect(injected).not.toBeNull();
  expect(injected.textContent).toMatch(/আনলক/);
  expect(actions.children[0]).toBe(injected); // before the family button
  intervalCb(); // re-scan must not duplicate
  expect(card.all().filter(e => e.className.includes('abc-unlock-injected'))).toHaveLength(1);
});

test('premium motion design ships with reduced-motion guard', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../../frontend/css/abc-engine.css'), 'utf8');
  for (const k of ['abc-card-in', 'abc-reveal', 'abc-glow', 'abc-pop-out']) {
    expect(css).toContain('@keyframes ' + k);
  }
  expect(css).toMatch(/prefers-reduced-motion:reduce\)\{[^}]*\.abc-card-in[^}]*animation:none/);
  expect(script('abc-unlock')).toContain('abc-card-in');
  expect(script('abc-unlock')).toContain('abc-closing');
});

test('unlock script is inlined into proxied HTML with matching CSP hash', () => {
  const engine = require('../../../engines/abc-engine');
  const html = engine.brandText('<html><head><title>x</title></head><body>y</body></html>',
    { origin: 'https://abc-bd.pages.dev', secret: 'fixture-secret-xyz' }, true, false);
  expect(html).toContain('abc-unlock-inline');
  expect(html).toContain('abc-unlock-injected');
  expect(html).not.toContain('/js/abc-unlock.js');
  const body = html.match(/<script>(\/\*abc-unlock-inline\*\/[\s\S]*?)<\/script>/)[1];
  const hash = "'sha256-" + require('node:crypto').createHash('sha256').update(body).digest('base64') + "'";
  expect(engine.unlockScriptCspHash()).toBe(hash);
  // Diag beacon + unconditional family-button injection ship inline.
  expect(body).toContain('/abc-engine/_diag');
  expect(script('abc-unlock')).not.toContain('onclick="');
});

test('confirm click is not swallowed by the capture unlock interceptor', () => {
  const src = script('abc-unlock');
  // Root cause of dead confirm: capture handler matched আনলক করুন too.
  expect(src).toContain("btn.closest('.abc-unlock-overlay')");
  expect(src).toContain('diagStage');
  expect(src).toContain('role="alert"');
  expect(src).toContain('AbortController');
});

test('reveal maps voter number top and DOB bottom by label, only clicked card', () => {
  const src = script('abc-unlock');
  const grab = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  const code = 'const norm=v=>String(v??"").replace(/\\s+/g," ").trim();' +
    grab('  function fieldKind', '  // The upstream app only renders') +
    grab('  function cardOf', '  let diagSent') +
    ';({ reveal, cardOf })';
  const { reveal, cardOf } = vm.runInNewContext(code, {});
  class El {
    constructor(tag, text) { this.tagName = tag.toUpperCase(); this.children = []; this.parentElement = null; this._text = text || ''; this.className = ''; this.classList = { add: c => { this.className += ' ' + c; } }; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
    set textContent(v) { this._text = v; this.children = []; }
    append(c) { c.parentElement = this; this.children.push(c); return c; }
    all(out = []) { for (const c of this.children) { out.push(c); c.all(out); } return out; }
    querySelectorAll(sel) { const t = sel.split(',').map(s => s.trim().toUpperCase()); return this.all().filter(e => t.includes(e.tagName) || t.includes('*')); }
  }
  const grid = new El('div');
  const mkCard = () => {
    const card = grid.append(new El('div'));
    card.append(new El('span', '—')); // extra masked leaf that shifted positions live
    const top = card.append(new El('div')); top.append(new El('span', 'নম্বর')); const num = top.append(new El('span', '—'));
    const bot = card.append(new El('div')); bot.append(new El('span', '📅 জন্মতারিখ')); const dob = bot.append(new El('span', '—'));
    const fam = card.append(new El('button', 'পরিবার দেখুন'));
    return { card, num, dob, fam };
  };
  const a = mkCard(), b = mkCard();
  expect(cardOf(a.fam)).toBe(a.card); // never the grid holding both cards
  reveal(a.card, { number: '1234567890', dob: '1971-04-06' });
  expect(a.num.textContent).toBe('1234567890'); // top = voter number
  expect(a.dob.textContent).toBe('06/04/1971'); // bottom = DOB
  expect(a.card.className).toContain('abc-unlocked');
  expect(b.num.textContent).toBe('—');
  expect(b.dob.textContent).toBe('—');
  expect(b.card.className).not.toContain('abc-unlocked');
  // Repeat (free re-view): already-revealed number stays, DOB not duplicated into it.
  reveal(a.card, { number: '1234567890', dob: '1971-04-06' });
  expect(a.num.textContent).toBe('1234567890');
  expect(a.dob.textContent).toBe('06/04/1971');
});
