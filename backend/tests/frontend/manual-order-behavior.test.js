const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/order-create.html'), 'utf8');
const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>')).replace(/\ninit\(\);/, '\n');
function setup({ jsonFields = false, fail = false, engine = null, fallback = false, docs = [], sample = null, count } = {}) {
  const fields = [{ name: 'applicant_name', label: 'আবেদনকারীর নাম', required: true }];
  const elements = new Map();
  const element = () => ({ style: {}, value: '', textContent: '', innerHTML: '', disabled: false, dataset: {}, addEventListener() {}, scrollIntoView() {}, focus() {}, classList: { add() {}, remove() {}, toggle() {} } });
  const input = element(); input.dataset.field = 'applicant_name'; input.closest = () => ({ textContent: 'আবেদনকারীর নাম *' });
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const store = { getItem: () => null, setItem() {}, removeItem() {} };
  const context = vm.createContext({ console: { error() {}, warn() {} }, URLSearchParams, ABCPromo: {mount() {}}, location: { search: '?service=test' }, sessionStorage: store, localStorage: store, crypto: { randomUUID: () => 'test-id' },
    document: { getElementById: get, querySelector: selector => selector === '.card' ? element() : null, querySelectorAll: selector => selector === '[data-field]' ? [input] : [] },
    ABC: { api: async url => { if (fail && url.startsWith('/services/')) throw new Error('offline'); return { ok: true, json: async () => url === '/auth/me' ? { user: { id: 'test-user', name: 'Test Applicant', balance: 500 } } : url.startsWith('/services/') ? { service: { engine_id: engine, price: 100, fields_required: fallback ? [] : (jsonFields ? JSON.stringify(fields) : fields), documents_required: docs, manual_sample: sample, manual_doc_count: count } } : { service_credits: [] } }; } }
  });
  context.window = context;
  vm.runInContext(script, context);
  return { context, input, get };
}
test('applicant profile fills an empty own-name field', async () => {
  const { context, input } = setup(); await vm.runInContext('init()', context); expect(input.value).toBe('Test Applicant');
});

test('sign-copy template and original labels map to distinct birthplace and voter address fields', () => {
  const sign = require('../../../frontend/js/manual-sign-order');
  const populated = sign.addressFields.reduce((sample, field) =>
    sample.replace(field.label + 'ঃ ', field.label + 'ঃ ' + (field.nid ? '০০০০০০০০০০' : 'নমুনা')),
  sign.addressSample);
  expect(Object.keys(sign.parseAddressSample(populated).values)).toHaveLength(sign.addressFields.length);
  expect(sign.parseAddressSample('জন্মস্থান কোন জেলায়ঃ জন্ম জেলা\nজেলাঃ ভোটার জেলা\nমাতাঃ নমুনা\nগ্রামের নামঃ গ্রাম').values).toEqual({
    sign_birth_district:'জন্ম জেলা', sign_voter_district:'ভোটার জেলা',
    sign_mother_name:'নমুনা', sign_voter_village:'গ্রাম',
  });
  expect(sign.parseAddressSample('জেলাঃ প্রথম\nজেলাঃ দ্বিতীয়\nপিতার এনআইডি নম্বরঃ 123')).toEqual({
    values:{}, invalid:['sign_voter_district', 'sign_father_nid'],
  });
});

test('pasting into the sign-copy sample fills the form immediately and preserves existing values', async () => {
  const { context, get } = setup();
  context.ManualSignOrder = require('../../../frontend/js/manual-sign-order');
  const writeText = jest.fn(async () => {});
  context.navigator = { clipboard:{ writeText } };
  const events = {};
  for (const id of ['signInboxText','signInboxCopy','signInboxApply']) {
    get(id).addEventListener = (event, handler) => { events[id + ':' + event] = handler; };
  }
  get('sign_applicant_name').value = 'আগের নাম';
  vm.runInContext('bindSignAddressInbox()', context);
  await events['signInboxCopy:click']();
  expect(writeText).toHaveBeenCalledWith(context.ManualSignOrder.addressSample);
  const preventDefault = jest.fn();
  events['signInboxText:paste']({
    clipboardData:{ getData:() => 'নামঃ নতুন নাম\nজেলাঃ নমুনা জেলা' }, preventDefault,
  });
  expect(preventDefault).toHaveBeenCalledTimes(1);
  expect(get('sign_applicant_name').value).toBe('আগের নাম');
  expect(get('sign_voter_district').value).toBe('নমুনা জেলা');
  expect(get('signInboxStatus').textContent).toContain('ঘরে তথ্য বসেছে');
});

test.each([false, true])('submitted order opens tracking directly (upload failure: %s)', async (uploadFails) => {
  const {context} = setup();
  const api = context.ABC.api;
  context.ABC.api = async (url, options) => {
    if (url !== '/orders') return api(url);
    expect(options.body.idempotency_key).toBeTruthy();
    return {ok: true, json: async () => ({order: {id: 'test-order'}})};
  };
  await vm.runInContext('init()', context);
  if (uploadFails) {
    context.FormData = class { append() {} };
    context.fetch = async () => ({ok: false});
    vm.runInContext("selectedFiles = [{name:'example.pdf', size:100}]", context);
  }
  vm.runInContext('showReview()', context);
  await vm.runInContext('submit()', context);
  expect(context.location.href).toBe('/order-status.html?id=test-order' + (uploadFails ? '&doc_warning=1' : ''));
});

test('network retry preserves the review and uses the same order key', async () => {
  const {context, get} = setup();
  const api = context.ABC.api;
  const keys = [];
  context.ABC.api = async (url, options) => {
    if (url !== '/orders') return api(url);
    keys.push(options.body.idempotency_key);
    if (keys.length === 1) throw new Error('offline');
    return {ok: true, json: async () => ({order: {id: 'test-order'}})};
  };
  await vm.runInContext('init()', context);
  vm.runInContext('showReview()', context);
  await vm.runInContext('submit()', context);
  expect(get('reviewBox').style.display).toBe('block');
  expect(get('reviewConfirmBtn').disabled).toBe(false);
  await vm.runInContext('submit()', context);
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(context.location.href).toBe('/order-status.html?id=test-order');
});
test('JSON-encoded admin fields can be reviewed with fee 100 and remaining wallet 400', async () => {
  const { context, input, get } = setup({ jsonFields: true }); await vm.runInContext('init()', context); input.value = 'Applicant';
  expect(() => vm.runInContext('showReview()', context)).not.toThrow(); expect(get('reviewBox').style.display).toBe('block');
  expect(vm.runInContext('feeSplit(100).fromBalance', context)).toBe(100); expect(get('reviewConfirmBtn').disabled).toBe(false);
});
test('failed service load leaves review disabled', async () => {
  const { context, get } = setup({ fail: true }); await vm.runInContext('init()', context); expect(get('submitBtn').disabled).toBe(true);
});

test('a form that was already open shows the office closure after the server rejects checkout', async () => {
  const { context, input, get } = setup();
  const api = context.ABC.api;
  context.ABC.api = async url => url === '/orders'
    ? { ok: false, status: 403, json: async () => ({ error: 'SERVICE_CLOSED' }) }
    : api(url);
  await vm.runInContext('init()', context);
  vm.runInContext("svc.type = 'manual'; showReview()", context);
  await vm.runInContext('submit()', context);
  expect(get('closedServiceTitle').textContent).toBe('এখন অফিস বন্ধ');
  expect(get('closedServiceNotice').hidden).toBe(false);
  expect(get('manualOrderForm').hidden).toBe(true);
  expect(input.value).toBe('Test Applicant');
});
test('saved draft wins over applicant profile', async () => {
  const { context, input } = setup(); context.ABC.Drafts = { get: () => ({ applicant_name: 'Saved applicant' }) }; await vm.runInContext('init()', context); expect(input.value).toBe('Saved applicant');
});
test('different signed-in accounts never restore the same service draft', async () => {
  const seen = [];
  for (const id of ['user-a', 'user-b']) {
    const { context } = setup(); const api = context.ABC.api;
    context.ABC.api = async url => { const response = await api(url); if (url === '/auth/me') return { ok: true, json: async () => ({ user: { id, name: 'Applicant', balance: 500 } }) }; return response; };
    context.ABC.Drafts = { get: key => { seen.push(key); return null; } }; await vm.runInContext('init()', context);
  }
  expect(seen).toEqual(['order_user-a_test', 'order_user-b_test']);
});

test('engine checkout redirects to service entry instead of a manual order', async () => { const {context,get}=setup({engine:'qr-photo-verify'}); await vm.runInContext('init()',context); expect(context.location.href).toBe('/service-detail.html?id=test'); expect(get('submitBtn').disabled).toBe(true); });

test('B1#4/B2#9 — fallback placeholder never asks for a mobile number', async () => {
  const { context, get } = setup({ fallback: true });
  await vm.runInContext('init()', context);
  const html = get('fieldsContainer').innerHTML;
  expect(html).toContain('manualDetailsInput');
  expect(html).not.toContain('মোবাইল');
  expect(html).toContain('এখানে আপনার প্রয়োজনীয় তথ্য লিখে পূরণ করুন');
});

test('B1#4/B2#9 — fallback with a sample still never asks for a mobile number', async () => {
  const { context, get } = setup({ fallback: true, sample: 'নাম:\nNID নম্বর:\nজন্ম তারিখ:' });
  await vm.runInContext('init()', context);
  const html = get('fieldsContainer').innerHTML;
  expect(html).toContain('নমুনা ফরম্যাট (শুধু দেখার জন্য)');
  expect(html).not.toContain('মোবাইল');
});

test('B1#4/B2#9 — optional doc renders (ঐচ্ছিক) without *, required keeps *', async () => {
  const { context, get } = setup({ fallback: true, docs: ['জাতীয় পরিচয়পত্র', { name: 'পাসপোর্ট কপি', required: false }] });
  await vm.runInContext('init()', context);
  const html = get('namedDocs').innerHTML;
  expect(html).toContain('জাতীয় পরিচয়পত্র');
  expect(html).toContain('পাসপোর্ট কপি');
  expect(html).toContain('(ঐচ্ছিক)');
  expect(html).toContain('data-doctype="পাসপোর্ট কপি"');
  expect(html).not.toContain('[object Object]');
  // The required doc carries the red *; the optional one must not get one.
  const reqIdx = html.indexOf('জাতীয় পরিচয়পত্র');
  expect(html.slice(reqIdx, reqIdx + 120)).toContain('color:#ef4444;">*</span>');
  const optIdx = html.indexOf('পাসপোর্ট কপি');
  expect(html.slice(optIdx, optIdx + 120)).not.toContain('color:#ef4444;">*</span>');
});

test('zero documents hides the uploader and review file section even with old named requirements', async () => {
  const { context, get } = setup({ count: 0, docs: ['previous-file'] });
  await vm.runInContext('init()', context);
  expect(get('orderDocumentsSection').hidden).toBe(true);
  vm.runInContext("selectedFiles = [{name:'old-selection.pdf', size:100}]; showReview()", context);
  expect(vm.runInContext('collectOrder().orderDocs.length', context)).toBe(0);
  expect(get('reviewBody').innerHTML).not.toContain('ফাইল (');
});

test('a named optional document does not block a review', async () => {
  const { context, get } = setup({ count: 1, docs: [{ name: 'extra', required: false }] });
  await vm.runInContext('init()', context);
  vm.runInContext('showReview()', context);
  expect(get('reviewBox').style.display).toBe('block');
});
