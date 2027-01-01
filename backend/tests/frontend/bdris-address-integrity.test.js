const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/bdris-apply.html'), 'utf8');
function fn(name) { const i = html.indexOf('function ' + name + '('); return html.slice(i, html.indexOf('\n}\n', i) + 3); }
function sel(opts, value) {
  const options = opts.map(([v, t]) => ({ value: v, text: t }));
  const n = { tagName: 'SELECT', options, value: value || '' };
  Object.defineProperty(n, 'selectedOptions', { get: () => options.filter(o => o.value === n.value) });
  return n;
}
test('changing district removes the old ward ID', async () => {
  const nodes = { g_dist: sel([['', '--'], ['d2', 'গাজীপুর']], 'd2'), g_ward: sel([['', '--']]) };
  const c = { $: id => nodes[id], GEO_LEVELS: [{ k: 'district', ui: 'g_dist' }, { k: 'ward', ui: 'g_ward' }],
    S: { d: {} }, addressRestoreRuns: new WeakMap(), setGeoState() {}, getGeoState: () => 'loaded', note() {}, noteOff() {}, geoLoad: async () => {}, geoMirror: async () => {} };
  c.levelOf = (k, Ls) => Ls.find(L => L.k === k);
  vm.createContext(c); vm.runInContext('async ' + fn('geoChanged'), c);
  const data = { district: 'ঢাকা', districtId: 'd1', ward: 'ওয়ার্ড - ১', wardId: 'w-old' };
  await c.geoChanged('district', c.GEO_LEVELS, data);
  expect(data.districtId).toBe('d2');
  expect(data.wardId).toBeUndefined();
  expect(data.ward).toBe('');
});
test('an ambiguous partial name is not guessed', () => {
  const n = sel([['', '--'], ['dncc', 'ঢাকা উত্তর সিটি কর্পোরেশন'], ['dscc', 'ঢাকা দক্ষিণ সিটি কর্পোরেশন']]);
  const c = { $: () => n }; vm.createContext(c); vm.runInContext(fn('exactGeoMatchIndex') + fn('setSelByText'), c);
  expect(c.setSelByText('x', 'ঢাকা')).toBe(false);
  expect(n.value).toBe('');
});
test('an exact name still selects its option', () => {
  const n = sel([['', '--'], ['dncc', 'ঢাকা উত্তর সিটি কর্পোরেশন'], ['dscc', 'ঢাকা দক্ষিণ সিটি কর্পোরেশন']]);
  const c = { $: () => n }; vm.createContext(c); vm.runInContext(fn('exactGeoMatchIndex') + fn('setSelByText'), c);
  expect(c.setSelByText('x', 'ঢাকা দক্ষিণ সিটি কর্পোরেশন')).toBe(true);
  expect(n.value).toBe('dscc');
});
test('birthplace ward is required even while its list has not loaded', () => {
  expect(html).toContain("if (!s1.ward) bad.push('ওয়ার্ড');");
  expect(html).not.toContain("wd.options.length > 1 && !wd.value");
});

test.each([
  ['ঢাকা দক্ষিণ সিটি কর্পোরেশন', 'অঞ্চল - ৭', 'ওয়ার্ড - 71'],
  ['কক্সবাজার সদর', 'পিএমখালী', 'ওয়ার্ড - 4'],
])('the preview carries %s through both same-address choices', (cityCorpUpazila, paurasavaUnion, ward) => {
  const c = {
    S: { d: { s1: { cityCorpUpazila, paurasavaUnion, ward }, s2b: { permCopy: true, presCopy: true } } },
    esc: String, normalizeRelation: () => '', isOtherRelation: () => false,
  };
  vm.createContext(c);
  vm.runInContext('function pvJoin(a) { return a.filter(Boolean).join(" › "); }\n' + fn('pvAddrTxt') + fn('pvSheetHtml'), c);
  const sections = c.pvSheetHtml(false).split('<div class="pvcol">');
  for (const label of ['৩। জন্মস্থান', '৪। স্থায়ী ঠিকানা', '৫। বর্তমান ঠিকানা']) {
    expect(sections.find(section => section.includes(label))).toContain(`${cityCorpUpazila} › ${paurasavaUnion} › ${ward}`);
  }
});

test('the address book waits for the ward list and ignores a save response after leaving', () => {
  let pending = true;
  const nodes = {
    abSave: {}, ab_name: { value: 'Test address' },
    ab_ward: { getAttribute: () => pending ? 'true' : null },
  };
  const c = {
    S: {}, $: id => nodes[id], setView() {}, renderStepper() {}, hideFail() {}, showBody() {}, setBtns() {},
    addrBookGeoHtml: () => '', loadGeoData: () => new Promise(() => {}), addrBookWire: jest.fn(),
    loadAddrList: jest.fn(), addrBookSaveRecord: a => a, readAddrFields: () => ({}), note: jest.fn(),
    setTimeout: () => 1, clearTimeout() {}, socket: { emit: jest.fn() },
  };
  vm.createContext(c);
  vm.runInContext(fn('renderAddrBook'), c);
  c.renderAddrBook();
  nodes.abSave.onclick();
  expect(c.socket.emit).not.toHaveBeenCalled();
  pending = false;
  nodes.abSave.onclick();
  expect(c.socket.emit).toHaveBeenCalledTimes(1);
  delete nodes.abSave;
  delete nodes.ab_name;
  c.socket.emit.mock.calls[0][2]({ ok: true });
  expect(c.addrBookWire).not.toHaveBeenCalled();
  expect(c.loadAddrList).toHaveBeenCalledTimes(1);
});

test.each(['g_ward', 'sp_ward', 'rp_ward'])('late ward response cannot replace the latest address options (%s)', async (id) => {
  const loads = [];
  const field = { value: '', querySelector: () => null };
  const level = { k: 'ward', ui: id };
  const visible = jest.fn();
  const data = { paurasavaUnion: 'First' };
  const context = {
    $: key => key === id ? field : null, levelOf: () => level, GEO_LOADS: new WeakMap(),
    setGeoState() {}, loadGeoData: async () => {}, staticGeoOpts: () => [],
    fetchAddrOpts: (_level, parents) => new Promise(resolve => loads.push({ zone: parents.zone, resolve })),
    fillSelOpts: visible, hideBanner() {},
  };
  vm.createContext(context);
  vm.runInContext('async ' + fn('geoLoad'), context);
  const first = context.geoLoad('ward', [level], data);
  await new Promise(setImmediate);
  data.paurasavaUnion = 'Second';
  const second = context.geoLoad('ward', [level], data);
  await new Promise(setImmediate);
  expect(loads.map(load => load.zone)).toEqual(['First', 'Second']);
  const latest = [{ id: '2', name: 'Latest ward' }];
  loads[1].resolve({ options: latest });
  await second;
  loads[0].resolve({ options: [{ id: '1', name: 'Old ward' }] });
  await first;
  expect(visible).toHaveBeenCalledTimes(1);
  expect(visible).toHaveBeenCalledWith(id, latest, '');
});
