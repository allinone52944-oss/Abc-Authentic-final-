// Admin order detail must show the service's OWN field labels (the
// বাংলা labels the customer saw on the order form), falling back to
// the generic ORDER_LABELS_BN dictionary only for unknown keys.
const fs = require('fs'), path = require('path');
const vm = require('node:vm');
const adminJs = fs.readFileSync(path.join(__dirname, '../../../frontend/js/admin.js'), 'utf8');
const adminRoutes = fs.readFileSync(path.join(__dirname, '../../../backend/routes/admin.js'), 'utf8');

const start = adminJs.indexOf('const ORDER_LABELS_BN =');
const context = {};
vm.runInNewContext(adminJs.slice(start, adminJs.indexOf('TABS.orders =', start)), context);
const labelsFor = order => context.submittedOrderFields(order).map(field => field.label);

test('detail endpoint returns the service form schema for label resolution', () => {
  expect(adminRoutes).toContain('s.fields_required AS service_fields');
});

test('service-defined labels are preferred over the generic dictionary', () => {
  expect(labelsFor({ data: { name: 'Demo' }, service_fields: [{ name: 'name', label: 'আবেদনকারীর নাম' }] }))
    .toEqual(['আবেদনকারীর নাম']);
});

test('service field labels map names to their বাংলা labels', () => {
  const o = { service_fields: JSON.stringify([
    { name: 'applicantName', label: 'আবেদনকারীর নাম' },
    { name: 'land_office', label: 'ভূমি অফিস' },
  ]), data: { applicantName: 'Demo', land_office: 'Office' } };
  expect(labelsFor(o)).toEqual(['আবেদনকারীর নাম', 'ভূমি অফিস']);
});

test('a field without a label falls back to its own name', () => {
  expect(labelsFor({ service_fields: [{ name: 'tracking_no' }], data: { tracking_no: 'TEST' } }))
    .toEqual(['tracking_no']);
});

test('broken or missing schema never breaks the detail view', () => {
  for (const service_fields of ['{not json', undefined, 'null']) {
    expect(labelsFor({ service_fields, data: { name: 'Demo' } })).toEqual(['নাম']);
  }
});

test('view() fills service_fields from the single-order fetch when the list row lacks it', () => {
  const viewStart = adminJs.indexOf('async view(id)');
  const viewEnd = adminJs.indexOf('openQuickComplete', viewStart);
  const body = adminJs.slice(viewStart, viewEnd === -1 ? undefined : viewEnd);
  expect(body).toContain("o.service_fields === undefined");
  expect(body).toContain("o = { ...o, ...fd.order }");
});
