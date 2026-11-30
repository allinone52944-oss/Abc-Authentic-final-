const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '../../../frontend/dashboard.html'), 'utf8');
const start = html.indexOf('function serviceOrderHref(');
const end = html.indexOf('\nconst ENGINE_CARDS', start);
const source = html.slice(start, end);

test.each(['http', 'network'])('both dashboard order panels can retry after %s failure', async mode => {
  const desk = { innerHTML: 'loading' }, mob = { innerHTML: 'loading' };
  const retry = jest.fn(() => 'retry-action');
  const context = {
    ABC: { api: async () => { if (mode === 'network') throw new Error('offline'); return { ok: false }; } },
    document: { getElementById: id => id === 'recentOrdersDesk' ? desk : mob },
    retryBox: retry,
  };
  vm.runInNewContext(source, context);
  await context.loadRecentOrders();
  expect(desk.innerHTML).toBe('retry-action');
  expect(mob.innerHTML).toBe('retry-action');
  expect(retry.mock.calls).toEqual([['loadRecentOrders'], ['loadRecentOrders']]);
});

test('mobile tracking prioritizes a newly placed order over the latest delivery', async () => {
  const mobile = { innerHTML: '' };
  const context = {
    ABC: { api: async () => ({
      ok: true,
      json: async () => ({ orders: [{ id: 'delivered', status: 'delivered' }, { id: 'new-order', service_id: 'manual-service', status: 'new' }] }),
    }) },
    document: { getElementById: id => id === 'recentOrdersMob' ? mobile : null },
    escapeHtml: String, autoIcon: () => '', STBN: { new: 'নতুন' }, URLSearchParams,
  };
  vm.runInNewContext(source, context);
  await context.loadRecentOrders();
  expect(mobile.innerHTML).toContain('href="/order-create.html?service=manual-service&flow=directory&order=new-order#serviceOrders"');
  expect(mobile.innerHTML).toContain('নতুন');
  expect(mobile.innerHTML).toContain('/order-status.html?id=delivered');
  expect(mobile.innerHTML.indexOf('order=new-order')).toBeLessThan(mobile.innerHTML.indexOf('id=delivered'));
});

test('mobile finds older active work and only offers file viewing for available delivery files', async () => {
  const mobile = { innerHTML: '' };
  const routes = jest.fn(async url => ({
    ok: true, json: async () => url.includes('phase=active')
      ? { orders:[{ id:'older', status:'processing', service_name:'চলতি কাজ' }] }
      : { total:4, orders:[{ id:'ready', status:'completed', documents:[{ uploaded_by:'admin', filename:'test.pdf' }] }] },
  }));
  const ctx = {
    ABC:{ api:routes }, document:{ getElementById:id => id === 'recentOrdersMob' ? mobile : null },
    escapeHtml:String, STBN:{ processing:'প্রসেসিং', completed:'সম্পন্ন' }, matchMedia:() => ({ matches:true }), URLSearchParams,
  };
  vm.runInNewContext(source, ctx);
  await ctx.loadRecentOrders();
  expect(routes).toHaveBeenCalledWith('/orders?phase=active&limit=1');
  expect(mobile.innerHTML.indexOf('id=older')).toBeLessThan(mobile.innerHTML.indexOf('id=ready'));
  expect(mobile.innerHTML).toContain('id=ready&flow=directory');
  expect(mobile.innerHTML).toContain('ফাইল দেখুন');
});

test('both dashboard layouts share the same grouped categories and catalog links', () => {
  const targets = { mobileCategoriesAuto:{}, mobileCategoriesManual:{}, desktopCategoriesAuto:{}, desktopCategoriesManual:{} };
  const ctx = { document:{ getElementById:id => targets[id] }, escapeHtml:String, URLSearchParams };
  vm.runInNewContext(html.slice(html.indexOf('function renderDashboardCategories('), html.indexOf('async function loadServices()')), ctx);
  ctx.renderDashboardCategories([
    { type:'manual', category_id:'m', category_name_bn:'অর্ডারের বিভাগ' },
    { type:'manual', engine_id:'engine', category_id:'b', category_name_bn:'অটো দ্বিতীয়', category_serial:2 },
    { type:'automated', category_id:'a', category_name_bn:'অটো প্রথম', category_serial:1 },
    { type:'automated', category_id:'a', category_name_bn:'অটো প্রথম', category_serial:1 },
  ]);
  expect(targets.mobileCategoriesManual.innerHTML).toContain('type=manual&category=m');
  expect(targets.mobileCategoriesManual.innerHTML).not.toContain('অটো প্রথম');
  const auto = targets.mobileCategoriesAuto.innerHTML;
  expect(auto.indexOf('category=a')).toBeLessThan(auto.indexOf('category=b'));
  expect(auto.match(/category=a/g)).toHaveLength(1);
  expect(targets.desktopCategoriesAuto.innerHTML).toBe(auto);
  expect(targets.desktopCategoriesManual.innerHTML).toBe(targets.mobileCategoriesManual.innerHTML);
  ctx.renderDashboardCategories(null);
  expect(targets.mobileCategoriesAuto.innerHTML).toContain('আবার চেষ্টা করুন');
});
