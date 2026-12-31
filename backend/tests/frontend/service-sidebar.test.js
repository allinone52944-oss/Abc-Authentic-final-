const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '../../../frontend', file), 'utf8');

function element(tagName) {
  return {
    tagName,
    dataset: {},
    addEventListener(type, listener) { this[type] = listener; },
    children: [],
    attributes: {},
    classList: { add() {} },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

test('auto services use categories and manual links open their forms directly', () => {
  const context = {
    URLSearchParams,
    location: { pathname: '/order-create.html', search: '?service=manual&category=nid' },
    window: {},
    document: { readyState: 'loading', addEventListener() {}, createElement: element },
  };
  for (const file of ['js/service-navigation.js', 'js/sidebar-nav.js']) {
    vm.runInNewContext(read(file), context);
  }
  const menu = element('div');
  const nid = { category_id: 'nid', category_name_bn: 'NID সেবা', category_serial: 1, open: true };
  const panels = context.window.ServiceSidebar.buildModes(menu);
  context.window.ServiceSidebar.fillModes(panels, [
    { ...nid, id: 'manual', type: 'manual', name_bn: 'সংশোধন সহায়তা', serial: 2, price: 100 },
    { id: 'tin', category_id: 'tax', name_bn: 'টিআইএন যাচাই', category_name_bn: 'কর সেবা', category_serial: 2, engine_id: 'auto-tin', open: false },
    { ...nid, id: 'auto', engine_id: 'nid-auto-server-copy', name_bn: 'অটো সার্ভার কপি', serial: 1 },
    { ...nid, id: 'birth', type: 'manual', name_bn: 'জন্ম নিবন্ধন', serial: 1, price: 200, manual_birth_group: true },
  ]);

  const [auto, manual] = panels;
  expect(auto.details.open).toBe(true);
  expect(manual.details.open).toBe(true);
  const [selectedCategory, otherCategory] = auto.list.children.map(item => item.children[0]);
  expect(selectedCategory).toMatchObject({ tagName: 'details', open: true });
  expect(otherCategory.open).toBe(true);
  expect(selectedCategory.name).toBeUndefined();
  expect(selectedCategory.children[0]).toMatchObject({ tagName: 'summary', textContent: 'NID সেবা' });
  const links = selectedCategory.children[1].children.map(item => item.children[0]);
  expect(links.map(link => link.href)).toEqual([
    '/nid-auto-server-copy.html?service=auto&flow=directory&category=nid',
  ]);
  const manualLinks = manual.list.children.map(item => item.children[0]);
  expect(manualLinks.map(link => link.href)).toEqual([
    '/order-create.html?service=birth&flow=directory&category=nid',
    '/order-create.html?service=manual&flow=directory&category=nid',
    '/services.html?type=manual',
  ]);
  expect(manualLinks[1].attributes['aria-current']).toBe('page');
  expect(manualLinks[0].children[1].textContent).toBe('শুরু ৳২০০');
  const [closedService] = otherCategory.children[1].children[0].children;
  expect(closedService.href).toBe('/service-detail.html?id=tin');
  expect(closedService.children.map(child => child.textContent)).toEqual(['টিআইএন যাচাই', 'বন্ধ']);
});

test('collapsing one category survives navigation independently of its siblings', () => {
  const saved = new Map();
  const context = {
    URLSearchParams, location: { pathname: '/dashboard.html', search: '' },
    window: { localStorage: { getItem: k => saved.get(k), setItem: (k,v) => saved.set(k,v), removeItem: k => saved.delete(k) } },
    document: { readyState: 'loading', addEventListener() {}, createElement: element },
  };
  for (const file of ['js/service-navigation.js', 'js/sidebar-nav.js']) vm.runInNewContext(read(file), context);
  function visit() {
    const sidebar = context.window.ServiceSidebar;
    const panels = sidebar.buildModes(element('div'));
    sidebar.fillModes(panels, ['a','b'].map(id => ({ id, category_id: id, engine_id: 'auto-tin', open: true })));
    return panels[0].list.children.slice(0,2).map(li => li.children[0]);
  }
  const [a,b] = visit();
  a.open = false;
  a.toggle();
  expect(b.open).toBe(true);
  const [again, other] = visit();
  expect([again.open, other.open]).toEqual([false,true]);
  again.open = true;
  again.toggle();
  expect(visit().every(item => item.open)).toBe(true);
});

test.each([false, true])('service handoff keeps scroll and excludes extra fields (mobile %s)', mobile => {
  const nav = { clientWidth: 230, scrollTop: 306, querySelectorAll: () => [] };
  const create = tag => ({ ...element(tag), closest: () => nav });
  const location = { origin: 'https://example.org', pathname: '/', search: '' };
  const storage = new Map();
  const context = {
    URLSearchParams, location, window: {}, matchMedia: () => ({ matches: mobile }),
    sessionStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
    document: { readyState: 'loading', addEventListener() {}, createElement: create },
  };
  for (const file of ['js/service-navigation.js', 'js/sidebar-nav.js']) vm.runInNewContext(read(file), context);
  const menu = context.window.ServiceSidebar;
  const root = create('div');
  const rows = [{ id: 'demo', name: 'Example', extra: 'not-for-storage' }];
  menu.fillModes(menu.buildModes(root), rows);
  const link = { origin: location.origin, href: location.origin + '/service-detail.html?id=demo', getBoundingClientRect: () => ({ top: 81 }) };
  if (mobile) Object.assign(root, { clientWidth: 350, scrollTop: 306 });
  root.click({ target: { closest: () => link } });
  expect([...storage.values()][0]).not.toContain('not-for-storage');
  location.href = link.href;
  nav.scrollTop = 0;
  const panels = menu.buildModes(create('div'));
  const port = mobile ? { clientWidth: 350, scrollTop: 0, closest: () => true } : nav;
  if (mobile) panels[0].details.parentElement = port;
  expect(mobile ? panels.mobileTop : nav.scrollTop).toBe(306);
  expect(storage.size).toBe(0);
  menu.fillModes(panels, rows);
  expect(port.scrollTop).toBe(306);
});

test('mobile menu yields to form focus and restores the same scroll offset', () => {
  const tab = { ...element('a'), textContent: 'সেবা' };
  const body = { ...element('body'), classList: { toggle() {} } };
  const work = { scrollTop: 0 };
  const slot = { after() {} };
  const doc = {
    body, querySelector: () => work, readyState: 'loading', querySelectorAll: () => [tab],
    createComment: () => slot, createElement: tag => ({ ...element(tag), contains: () => false }),
    addEventListener(type, fn) { this[type] = fn; },
  };
  const ctx = { document: doc, window: { scrollY: 91, scrollTo({ top }) { this.scrollY = top; } }, matchMedia: () => ({ matches: true, addEventListener() {} }) };
  vm.runInNewContext(read('js/sidebar-nav.js').replace('  function mobileMenu(', '  window.testMenu = mobileMenu; function mobileMenu('), ctx);
  const root = { before() {}, scrollTop: 0 };
  ctx.window.testMenu(root, { catalog: [] }, () => {});
  const dock = body.children[0];
  const tap = () => tab.click({ preventDefault() {}, stopImmediatePropagation() {} });
  tap();
  expect(dock.hidden).toBe(false);
  expect(dock.children[0].href).toBe('/services.html');
  expect(work.scrollTop).toBe(91);
  expect(ctx.window.scrollY).toBe(0);
  work.scrollTop = 137;
  root.scrollTop = 145;
  doc.focusin({ target: { matches: () => true } });
  expect(dock.hidden).toBe(true);
  expect(ctx.window.scrollY).toBe(137);
  expect(tab.attributes['aria-expanded']).toBe('false');
  root.scrollTop = 0;
  tap();
  expect(root.scrollTop).toBe(145);
});
