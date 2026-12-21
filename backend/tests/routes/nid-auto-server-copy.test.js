'use strict';

jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../lib/serviceCredits', () => ({
  availableFor: jest.fn(),
  payForService: jest.fn(),
}));
jest.mock('../../lib/bdxNidClient', () => ({ lookupBdxNid: jest.fn() }));
jest.mock('../../lib/autoNidReportPdf', () => ({ buildAutoNidReportPdf: jest.fn() }));

const express = require('express');
const request = require('supertest');
const PDFDocument = require('pdfkit');
const { requireAuth, signAccess } = require('../../auth');
const db = require('../../db');
const { availableFor, payForService } = require('../../lib/serviceCredits');
const { lookupBdxNid } = require('../../lib/bdxNidClient');
const { buildAutoNidReportPdf } = require('../../lib/autoNidReportPdf');
const { decryptReport, encryptReport, fingerprint, storageKey } = require('../../lib/autoNidReportStore');
const router = require('../../routes/nid-auto-server-copy');
const userRouter = require('../../routes/user');

const app = express();
app.use(express.json());
app.use('/api/nid-auto-server-copy', requireAuth, router);
app.use('/api', userRouter);

const userId = '771c6759-0ccc-4dc8-927e-0dd6ca9d10f7';
const orderId = '7551f674-9a69-4ed7-935b-e8ca7794e4f6';
const idempotencyKey = '911dc623-2361-4100-b24e-e845e9d5f1dc';
const storageSecret = '2e'.repeat(32);
const apiKey = 'mock-provider-token';
const route = '/api/nid-auto-server-copy';
let pdf;
const syntheticRecord = { nameBn: 'নমুনা', nationalId: '0000000000', dateOfBirth: '2000-02-29' };
const lookup = { type: 'backup', nid: syntheticRecord.nationalId, dob: syntheticRecord.dateOfBirth, authorized: true, price: 45, idempotencyKey };
const premiumLookup = { type: 'premium', price: 85, acceptPremiumChargeOnLookup: true };
const products = [
  ['backup', 'nid-auto-server-copy', 45, 'Server Copy (SV Backup)'],
  ['premium', 'nid-auto-server-copy-premium', 85, 'SV Copy Premium'],
  ['half', 'nid-auto-server-copy-half', 35, 'Half Server Copy'],
];

function serviceFixture() {
  return products.map(([type, engineId, price]) => ({
    id: 'service-' + type,
    engine_id: engineId,
    type: 'automated',
    status: 'active',
    schedule: {},
    price: String(price),
    access_enabled: type === 'backup' ? true : null,
  }));
}

function readOrderInsert([, [user, service, data, price, key, documents, status]]) {
  return { user, service, status, data: JSON.parse(data), price, key, documents: JSON.parse(documents) };
}

function mockQueries({ services = serviceFixture(), balance = 100, acquired = true, reportIsRecent = true } = {}) {
  const orders = new Map();
  let reportOrder;
  let settlementOrders, settlementReportOrder;
  db.__routeQuery([
    ["ROLLBACK TO SAVEPOINT auto_nid_settlement", () => {
      orders.clear();
      for (const [key, order] of settlementOrders) orders.set(key, order);
      reportOrder = settlementReportOrder && orders.get(settlementReportOrder);
      return { rows: [] };
    }],
    ["SAVEPOINT auto_nid_settlement", () => {
      settlementOrders = new Map([...orders].map(([key, order]) => [key, { ...order }]));
      settlementReportOrder = reportOrder && reportOrder.user + ':' + reportOrder.idempotency_key;
      return { rows: [] };
    }],
    ['pg_try_advisory_xact_lock', { rows: [{ acquired }] }],
    ['LEFT JOIN auto_nid_reports', (_, [user, key]) => {
      const row = orders.get(user + ':' + key);
      return { rows: row ? [row] : [] };
    }],
    ["GREATEST(o.created_at, o.updated_at) >= NOW() - INTERVAL '24 hours'", (_, [user, hash, reportScope]) => ({
      rows: reportIsRecent ? [...orders.values()].filter(row =>
        row.user === user && (row.request_hash === hash || row.report_scope === reportScope) && row.status === 'completed' && row.filename
      ) : [],
    })],
    ['AND COALESCE(o.data->>\'auto_nid_uncertain_subject\'', (_, [user, subject]) => ({
      rows: [...orders.values()].filter(row => row.user === user && row.uncertain_subject === subject && row.status === 'failed'),
    })],
    ['FROM services s', typeof services === 'function' ? services : { rows: services }],
    ['SELECT balance FROM users', { rows: [{ balance }] }],
    ['INSERT INTO orders', (sql, params) => {
      const order = readOrderInsert([sql, params]);
      reportOrder = {
        id: orderId,
        service_id: order.service,
        idempotency_key: order.key,
        status: order.status,
        price: order.price,
        paid_failure: order.data.auto_nid_paid_failure === true,
        pdf_failed: order.data.auto_nid_pdf_failed === true,
        charge_uncertain: Boolean(order.data.auto_nid_uncertain_subject),
        provider_debited: order.data.auto_nid_provider_debited === true,
        uncertain_subject: order.data.auto_nid_uncertain_subject || order.data.auto_nid_paid_subject,
        user: order.user,
        request_hash: order.data.auto_nid_request_hash || null,
        report_scope: order.data.auto_nid_report_scope,
        address_limited: order.data.auto_nid_address_limited === true,
        filename: null,
      };
      orders.set(order.user + ':' + order.key, reportOrder);
      return { rows: [{ id: orderId }] };
    }],
    ['INSERT INTO auto_nid_pending_reports', (_, [, encryptedRecord]) => {
      reportOrder.encrypted_record = encryptedRecord;
      return { rows: [] };
    }],
    ["UPDATE orders SET status = 'completed'", (_, [id, user, data, price]) => {
      reportOrder = [...orders.values()].find(row => row.user === user && row.id === id && row.status === 'failed');
      if (!reportOrder) return { rows: [] };
      Object.assign(reportOrder, {
        status: 'completed', price, pdf_failed: false, charge_uncertain: false, uncertain_subject: null,
        report_scope: JSON.parse(data).auto_nid_report_scope,
        address_limited: JSON.parse(data).auto_nid_address_limited === true,
      });
      return { rows: [{ id }] };
    }],
    ['INSERT INTO auto_nid_reports', (_, [, requestHash, filename]) => {
      reportOrder.request_hash = requestHash;
      reportOrder.filename = filename;
      return { rows: [] };
    }],
    ['DELETE FROM auto_nid_pending_reports', () => {
      delete reportOrder.encrypted_record;
      return { rows: [] };
    }],
  ], (sql) => { throw new Error('Unexpected SQL: ' + sql); });
}

function withUser(req, id = userId) {
  return req.set('Authorization', 'Bearer ' + signAccess({ id, role: 'user' }));
}

function postLookup(input = {}) {
  return withUser(request(app).post(route + '/lookup')).send({ ...lookup, ...input });
}

function inserts() {
  return db.__client.query.mock.calls.filter(([sql]) => sql.trimStart().startsWith('INSERT'));
}

const originalApiKey = process.env.BDX_NID_API_KEY;
const originalStorageKey = process.env.BDX_NID_STORAGE_KEY;
beforeAll(async () => {
  pdf = await new Promise((resolve, reject) => {
    const doc = new PDFDocument();
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.text('Synthetic verification report');
    doc.end();
  });
});

beforeEach(() => {
  process.env.BDX_NID_API_KEY = apiKey;
  process.env.BDX_NID_STORAGE_KEY = storageSecret;
  db.__reset();
  mockQueries();
  availableFor.mockReset().mockResolvedValue(0);
  payForService.mockReset().mockResolvedValue({});
  lookupBdxNid.mockReset().mockResolvedValue(syntheticRecord);
  buildAutoNidReportPdf.mockReset().mockResolvedValue(pdf);
});

afterEach(() => {
  if (originalApiKey === undefined) delete process.env.BDX_NID_API_KEY;
  else process.env.BDX_NID_API_KEY = originalApiKey;
  if (originalStorageKey === undefined) delete process.env.BDX_NID_STORAGE_KEY;
  else process.env.BDX_NID_STORAGE_KEY = originalStorageKey;
});

test('all three products quote separately without exposing internal service IDs', async () => {
  const result = await withUser(request(app).get(route + '/options'))
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  expect(result.body).toEqual({
    balance: 100,
    options: products.map(([type, , price, label]) => ({ type, label, price, available: true })),
  });
  expect(lookupBdxNid).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
});

test('an ambiguous provider timeout records a zero-cost attempt and blocks a fresh key or tier', async () => {
  lookupBdxNid.mockRejectedValueOnce(Object.assign(new Error('Provider timed out'), {
    code: 'provider_unavailable', reason: 'timeout',
  }));
  const first = await postLookup(premiumLookup).expect(424);
  expect(first.body).toEqual({ error: 'PROVIDER_RESPONSE_UNCONFIRMED', orderId });
  const blocked = { error: 'PROVIDER_CHARGE_UNCERTAIN', orderId };
  const retry = await postLookup(premiumLookup).expect(409);
  expect(retry.body).toEqual(blocked);
  const changedTier = await postLookup({ idempotencyKey: '911dc623-2361-4100-b24e-e845e9d5f1dd' }).expect(409);
  expect(changedTier.body).toEqual(blocked);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toHaveLength(1);
  expect(readOrderInsert(inserts()[0])).toMatchObject({ price: 0, status: 'failed', documents: [] });
});

test.each(products)('%s retries PDF rendering from encrypted data and settles once', async (type, _, price) => {
  const record = { ...syntheticRecord, portrait: Buffer.from('mock-portrait') };
  lookupBdxNid.mockResolvedValueOnce(record);
  buildAutoNidReportPdf.mockRejectedValueOnce(new Error('PDF renderer failed'))
    .mockResolvedValueOnce(pdf.subarray(0, pdf.length - 30));
  const input = { type, price, acceptPremiumChargeOnLookup: type === 'premium' };
  const failure = { error: 'PDF_GENERATION_FAILED', orderId, retryFromSavedData: true };
  await postLookup(input).expect(424, failure);
  expect(payForService).not.toHaveBeenCalled();
  const [failedOrder, source] = inserts();
  expect(readOrderInsert(failedOrder)).toMatchObject({ status: 'failed', price: 0, documents: [] });
  expect(source[1][1].includes(Buffer.from(record.nameBn))).toBe(false);
  const retryKey = '911dc623-2361-4100-b24e-e845e9d5f1dd';
  const recovered = await postLookup({ ...input, idempotencyKey: retryKey }).expect(200);
  expect(recovered.body.downloadUrl).toContain(orderId);
  await postLookup(input).expect(200, recovered.body);
  await postLookup({ ...input, idempotencyKey: retryKey }).expect(200, recovered.body);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(buildAutoNidReportPdf).toHaveBeenCalledTimes(3);
  expect(buildAutoNidReportPdf).toHaveBeenLastCalledWith(expect.objectContaining({ record }));
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledWith(db.__client, expect.objectContaining({
    amount: price, ref: 'order-nid-auto-server-copy:' + idempotencyKey + '-' + userId,
  }));
});

test('Premium renders and downloads a real PDF from its saved record after both layouts fail', async () => {
  const { buildAutoNidReportPdf: renderRealPdf } = jest.requireActual('../../lib/autoNidReportPdf');
  lookupBdxNid.mockResolvedValueOnce({ ...syntheticRecord, nameEn: 'Synthetic Recovery Sample' });
  buildAutoNidReportPdf.mockRejectedValueOnce(new Error('Primary renderer failed'))
    .mockRejectedValueOnce(new Error('Fallback renderer failed'))
    .mockImplementationOnce(renderRealPdf);

  await postLookup(premiumLookup).expect(424, {
    error: 'PDF_GENERATION_FAILED', orderId, retryFromSavedData: true,
  });
  expect(payForService).not.toHaveBeenCalled();
  lookupBdxNid.mockImplementation(() => { throw new Error('Unexpected second provider call'); });

  const recovered = await postLookup(premiumLookup).expect(200);
  const [, [, , filename, encryptedPdf]] = inserts().find(([sql]) => sql.includes('INSERT INTO auto_nid_reports'));
  db.__routeQuery([
    ['SELECT status, documents FROM orders', { rows: [{
      status: 'completed', documents: [{ filename, uploaded_by: 'admin', storage: 'auto-nid-report' }],
    }] }],
    ['SELECT r.encrypted_pdf', { rows: [{ encrypted_pdf: encryptedPdf }] }],
  ]);
  const download = await withUser(request(app).get(recovered.body.downloadUrl))
    .expect(200).expect('Content-Type', 'application/pdf');
  expect(download.body).toEqual(decryptReport(storageKey(), orderId, encryptedPdf));
  const document = await require('pdf-lib').PDFDocument.load(download.body);
  expect(document.getPageCount()).toBeGreaterThan(0);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('a wallet write failure preserves the verified source and retries without a provider call', async () => {
  payForService.mockRejectedValueOnce(new Error('Wallet write failed'));
  await postLookup(premiumLookup).expect(424, {
    error: 'PDF_GENERATION_FAILED', orderId, retryFromSavedData: true,
  });
  expect(db.__client.query).toHaveBeenCalledWith('ROLLBACK TO SAVEPOINT auto_nid_settlement');
  const downloaded = await postLookup(premiumLookup).expect(200);
  await postLookup(premiumLookup).expect(200, downloaded.body);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(2);
});

test('an explicitly uncharged failure can be retried without waiting', async () => {
  lookupBdxNid.mockRejectedValueOnce({
    code: 'provider_unavailable', reason: 'provider_rejected', providerCharged: false,
  });
  await postLookup().expect(424, { error: 'PROVIDER_NOT_CHARGED' });
  expect(inserts()).toHaveLength(0);
  expect(payForService).not.toHaveBeenCalled();
  await postLookup().expect(200);
  expect(lookupBdxNid).toHaveBeenCalledTimes(2);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('a confirmed empty result can be retried immediately without a wallet charge', async () => {
  lookupBdxNid.mockRejectedValueOnce({
    code: 'record_not_found', reason: 'provider_no_record', confirmedEmptyResult: true,
  });
  await postLookup().expect(422, { error: 'RECORD_NOT_FOUND' });
  expect(inserts()).toHaveLength(0);
  expect(payForService).not.toHaveBeenCalled();
  await postLookup().expect(200);
  expect(lookupBdxNid).toHaveBeenCalledTimes(2);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test.each(products)('%s recovers a broken PDF from the same record and charges once', async (type, _, price, label) => {
  buildAutoNidReportPdf.mockResolvedValueOnce(pdf.subarray(0, pdf.length - 30));
  const input = { type, price, acceptPremiumChargeOnLookup: type === 'premium' };
  const result = await postLookup(input).expect(200);
  await postLookup(input).expect(200, result.body);
  expect(result.body.downloadUrl).toBeTruthy();
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(buildAutoNidReportPdf).toHaveBeenCalledTimes(2);
  expect(buildAutoNidReportPdf).toHaveBeenNthCalledWith(2, { type, label, record: syntheticRecord, useBasicLayout: true });
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledWith(db.__client, expect.objectContaining({ amount: price }));
  expect(decryptReport(storageKey(), orderId, inserts()[1][1][3])).toEqual(pdf);
});

test.each(products)('%s generates one private report and pays only its quoted price', async (type, _, price, label) => {
  const record = type === 'premium' ? {
    ...syntheticRecord,
    presentAddress: 'Current Sample Address',
    permanentAddress: 'Permanent Sample Address',
  } : syntheticRecord;
  lookupBdxNid.mockResolvedValueOnce(record);
  const consent = type === 'premium' ? { acceptPremiumChargeOnLookup: true } : {};
  const result = await postLookup({ type, price, ...consent, nid: '০০০০০০০০০০', dob: '২০০০-০২-২৯' })
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  const filename = 'nid-' + type + '-report.pdf';
  expect(result.body).toEqual({ orderId, downloadUrl: '/api/orders/' + orderId + '/documents/' + filename });
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(lookupBdxNid).toHaveBeenCalledWith({ type, nid: lookup.nid, dob: lookup.dob, apiKey });
  expect(buildAutoNidReportPdf).toHaveBeenCalledWith({ type, label, record });
  const [orderInsert, [, reportParams]] = inserts();
  expect(readOrderInsert(orderInsert)).toMatchObject({
    user: userId, service: 'service-' + type, status: 'completed',
    data: { auto_nid_type: type }, price, key: 'nid-auto-server-copy:' + idempotencyKey,
  });
  expect(reportParams.slice(0, 3)).toEqual([orderId, expect.stringMatching(/^[a-f0-9]{64}$/), filename]);
  expect(reportParams[3]).not.toEqual(pdf);
  expect(decryptReport(storageKey(), orderId, reportParams[3])).toEqual(pdf);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledWith(db.__client, {
    userId, serviceId: 'service-' + type, amount: price,
    ref: 'order-nid-auto-server-copy:' + idempotencyKey + '-' + userId,
  });
  const saved = readOrderInsert(orderInsert);
  db.__routeQuery([
    ['SELECT status, documents FROM orders', (_, params) => {
      expect(params).toEqual([orderId, userId]);
      return { rows: [{ status: saved.status, documents: saved.documents }] };
    }],
    ['SELECT r.encrypted_pdf', (_, params) => {
      expect(params).toEqual([orderId, userId, filename]);
      return { rows: [{ encrypted_pdf: reportParams[3] }] };
    }],
  ]);
  const downloaded = await withUser(request(app).get(result.body.downloadUrl))
    .expect('Content-Type', 'application/pdf')
    .expect(200);
  expect(downloaded.body).toEqual(pdf);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('unconfigured and unauthorized accounts cannot start paid lookups', async () => {
  const services = serviceFixture();
  services[0].access_enabled = null;
  mockQueries({ services });
  const { body } = await withUser(request(app).get(route + '/options')).expect(200);
  expect(body.options.map(({ available, price }) => [available, price])).toEqual(Array(3).fill([false, null]));
  await postLookup(premiumLookup).expect(403, { error: 'SERVICE_UNAVAILABLE' });

  mockQueries();
  delete process.env.BDX_NID_API_KEY;
  await postLookup().expect(403, { error: 'SERVICE_UNAVAILABLE' });
  delete process.env.BDX_NID_STORAGE_KEY;
  await postLookup().expect(403, { error: 'SERVICE_UNAVAILABLE' });
  expect(lookupBdxNid).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toEqual([]);
});

test('requires authentication, authorization acknowledgement and a real calendar date', async () => {
  await request(app).post(route + '/lookup').send(lookup).expect(401);
  await postLookup({ authorized: false }).expect(400, { error: 'INVALID_INPUT' });
  await postLookup({ dob: '2001-02-29' }).expect(400, { error: 'INVALID_INPUT' });
  await postLookup({ type: ['backup'] }).expect(400, { error: 'INVALID_INPUT' });
  expect(db.withTransaction).not.toHaveBeenCalled();
  expect(lookupBdxNid).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
});

test('blocks initial stale price, insufficient balance, and a simultaneous purchase before provider access', async () => {
  await postLookup({ price: 44 }).expect(409, { error: 'PRICE_CHANGED' });
  mockQueries({ balance: 44 });
  await postLookup().expect(402, { error: 'INSUFFICIENT_BALANCE' });
  mockQueries({ acquired: false });
  await postLookup().expect(409, { error: 'LOOKUP_BUSY' });
  expect(lookupBdxNid).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toEqual([]);
});

test.each([
  ['backup', 45, 'price', '50', 409, 'PRICE_CHANGED'],
  ['half', 35, 'price', '40', 409, 'PRICE_CHANGED'],
  ['backup', 45, 'access_enabled', false, 403, 'SERVICE_UNAVAILABLE'],
  ['half', 35, 'access_enabled', false, 403, 'SERVICE_UNAVAILABLE'],
])('%s preserves data for recovery when configuration changes during lookup (%s, %s)',
async (type, price, field, changedValue, status, error) => {
  const services = serviceFixture();
  const service = services.find(row => row.id === 'service-' + type);
  const originalValue = service[field];
  mockQueries({ services: () => ({ rows: services }) });
  lookupBdxNid.mockImplementationOnce(async () => {
    service[field] = changedValue;
    return syntheticRecord;
  });
  await postLookup({ type, price }).expect(status, { error, orderId, retryFromSavedData: true });
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts().some(([sql]) => sql.includes('auto_nid_pending_reports'))).toBe(true);
  if (field === 'access_enabled') {
    await postLookup({ type, price }).expect(403, { error: 'SERVICE_UNAVAILABLE' });
    expect(payForService).not.toHaveBeenCalled();
    service[field] = originalValue;
  }
  const acceptedPrice = Number(service.price);
  const retry = { type, idempotencyKey: '46e2a478-a353-4aea-87c1-a81b946bb0f0', price: acceptedPrice };
  const result = await postLookup(retry).expect(200);
  expect(result.body.downloadUrl).toContain('nid-' + type + '-report.pdf');
  await postLookup(retry).expect(200, result.body);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ amount: acceptedPrice }));
});

test.each([
  ['record_not_found', 422, 'RECORD_NOT_FOUND'],
  ['provider_unavailable', 424, 'PROVIDER_UNAVAILABLE'],
])('provider outcome %s never creates an order or charges the user', async (code, status, error) => {
  lookupBdxNid.mockRejectedValueOnce(Object.assign(new Error('Mock details must remain private'), { code }));
  await postLookup().expect(status, { error });
  expect(buildAutoNidReportPdf).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toEqual([]);
});

test('a new Premium lookup requires consent to its terms, and a completed request remains replayable', async () => {
  const oldRequest = { type: 'premium', price: 85 };
  await postLookup(oldRequest).expect(409, { error: 'PREMIUM_TERMS_CHANGED' });
  expect(lookupBdxNid).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toEqual([]);

  const first = await postLookup(premiumLookup).expect(200);
  await postLookup(oldRequest).expect(200, first.body);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('a matching Premium record with missing addresses still produces a paid private PDF', async () => {
  const record = { ...syntheticRecord, presentAddress: 'Sample Present Address', permanentAddress: '' };
  lookupBdxNid.mockResolvedValueOnce(record);
  const first = await postLookup(premiumLookup).expect(200, {
    orderId, downloadUrl: '/api/orders/' + orderId + '/documents/nid-premium-report.pdf', addressLimited: true,
  });
  await postLookup(premiumLookup).expect(200, first.body);
  expect(buildAutoNidReportPdf).toHaveBeenCalledTimes(1);
  expect(buildAutoNidReportPdf).toHaveBeenCalledWith({ type: 'premium', label: 'SV Copy Premium', record });
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledWith(db.__client, expect.objectContaining({ amount: 85 }));
});

test('Premium locks quoted service and covered funds before calling the provider, then settles the reviewed rate', async () => {
  const services = serviceFixture();
  mockQueries({ services: () => ({ rows: services }), balance: 55 });
  availableFor.mockResolvedValueOnce(30);
  lookupBdxNid.mockImplementationOnce(async () => {
    const providerCall = lookupBdxNid.mock.invocationCallOrder[0];
    const queryCalls = db.__client.query.mock.calls;
    expect(queryCalls.find(([sql]) => sql.includes('FOR SHARE OF s'))[1])
      .toEqual([userId, ['nid-auto-server-copy', 'nid-auto-server-copy-premium']]);
    for (const lock of [/FROM services[\s\S]+FOR SHARE OF s/, /SELECT balance FROM users[\s\S]+FOR UPDATE/]) {
      const index = queryCalls.findIndex(([sql]) => lock.test(sql));
      expect(index).toBeGreaterThanOrEqual(0);
      expect(db.__client.query.mock.invocationCallOrder[index]).toBeLessThan(providerCall);
    }
    expect(availableFor).toHaveBeenCalledWith(db.__client, userId, 'service-premium', { lock: true });
    expect(availableFor.mock.invocationCallOrder[0]).toBeLessThan(providerCall);
    services[1].price = '99';
    return syntheticRecord;
  });

  await postLookup(premiumLookup).expect(200);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledWith(db.__client, expect.objectContaining({ amount: 85 }));
  expect(readOrderInsert(inserts()[0]).price).toBe(85);
});

test.each([
  ['record_not_found', 422, 'RECORD_NOT_FOUND'],
  ['provider_unavailable', 424, 'PROVIDER_UNAVAILABLE'],
])('unconfirmed Premium provider outcome %s cannot charge or create an order', async (code, status, error) => {
  lookupBdxNid.mockRejectedValueOnce(Object.assign(new Error('Mock failure'), { code }));
  await postLookup(premiumLookup).expect(status, { error });
  expect(buildAutoNidReportPdf).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toEqual([]);
});

test.each(products)('%s does not charge when provider debits without returning verified data', async (type, _, price) => {
  lookupBdxNid.mockRejectedValueOnce(Object.assign(new Error('Mock provider error'), {
    code: 'provider_unavailable', providerCharged: true,
  }));
  const input = { type, price, acceptPremiumChargeOnLookup: type === 'premium' };
  await postLookup(input).expect(424, { error: 'PROVIDER_DEBITED_NO_REPORT', orderId });
  await postLookup(input).expect(409, { error: 'PROVIDER_DEBITED_NO_REPORT', orderId });
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(buildAutoNidReportPdf).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
  expect(inserts()).toHaveLength(1);
  expect(readOrderInsert(inserts()[0])).toMatchObject({ status: 'failed', price: 0, documents: [] });
});

test('same lookup replays after closure, while a different request with the same key conflicts', async () => {
  const first = await postLookup().expect(200);
  delete process.env.BDX_NID_API_KEY;
  await postLookup().expect(200, first.body);
  await postLookup({ dob: '2000-02-28' }).expect(409, { error: 'IDEMPOTENCY_CONFLICT' });
  expect(inserts()).toHaveLength(2);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(buildAutoNidReportPdf).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test.each(products)('%s recovers a recently paid report after a reload changes the request key', async (type, _, price) => {
  const input = { type, price, acceptPremiumChargeOnLookup: type === 'premium' };
  const first = await postLookup(input).expect(200);
  await postLookup({ ...input, idempotencyKey: '911dc623-2361-4100-b24e-e845e9d5f1dd' }).expect(200, first.body);
  expect(inserts()).toHaveLength(2);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(buildAutoNidReportPdf).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('a price change does not trigger a second provider call within the report reuse window', async () => {
  const first = await postLookup().expect(200);
  await postLookup({ price: 50, idempotencyKey: '911dc623-2361-4100-b24e-e845e9d5f1dd' })
    .expect(200, first.body);
  expect(lookupBdxNid).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('an older matching report does not replace a new request', async () => {
  mockQueries({ reportIsRecent: false });
  await postLookup().expect(200);
  await postLookup({ idempotencyKey: '911dc623-2361-4100-b24e-e845e9d5f1dd' }).expect(200);
  expect(lookupBdxNid).toHaveBeenCalledTimes(2);
  expect(payForService).toHaveBeenCalledTimes(2);
});

test.each([
  ['nid-backup-report.pdf', null, 'nid-backup-report.pdf'],
  ['tin-certificate.pdf', null, 'tin-certificate.pdf'],
  ['tin-certificate.pdf', '123456789012', 'Tin_Certificate_123456789012.pdf'],
])('private report %s uses the expected download name and requires ownership', async (filename, tin, downloadName) => {
  const hash = 'sample-fingerprint';
  const orderData = tin ? {
    auto_tin_request_hash: hash,
    auto_tin_encrypted_number: encryptReport(storageKey(), 'tin-number:' + hash, Buffer.from(tin)).toString('base64'),
  } : {};
  const download = '/api/orders/' + orderId + '/documents/' + filename;
  const completedOrder = {
    status: 'completed',
    documents: [{ filename, uploaded_by: 'admin', storage: 'auto-nid-report' }],
  };
  db.__routeQuery([
    ['SELECT status, documents FROM orders', (_, params) => ({
      rows: params[0] === orderId && params[1] === userId ? [completedOrder] : [],
    })],
    ['SELECT r.encrypted_pdf', (_, params) => {
      expect(params).toEqual([orderId, userId, filename]);
      return { rows: [{ encrypted_pdf: encryptReport(storageKey(), orderId, pdf), order_data: orderData }] };
    }],
  ]);

  await request(app).get(download).expect(401);
  await withUser(request(app).get(download), '8c1b2d3f-cbc7-4b86-867c-f5ddc5341814')
    .expect(404, { error: 'ORDER_NOT_FOUND' });
  await withUser(request(app).get(download.replace(filename, 'unlisted.pdf')))
    .expect(404, { error: 'DOCUMENT_NOT_FOUND' });
  const response = await withUser(request(app).get(download))
    .expect('Cache-Control', 'private, no-store')
    .expect('Content-Type', 'application/pdf')
    .expect('Content-Disposition', 'attachment; filename="' + downloadName + '"')
    .expect(200);
  expect(response.body).toEqual(pdf);
  expect(payForService).not.toHaveBeenCalled();
});

test('the customer catalog shows one approved entry and direct order checkout cannot charge engine SKUs', async () => {
  const services = serviceFixture();
  db.__routeQuery([
    ['FROM services s', { rows: services }],
    ['SELECT * FROM services WHERE id', (_, params) => ({
      rows: services.filter(({ id }) => id === params[0]),
    })],
  ]);
  const catalog = await withUser(request(app).get('/api/services')).expect(200);
  expect(catalog.body.services.map(service => service.id)).toEqual(['service-backup']);
  services[0].access_enabled = null;
  await withUser(request(app).get('/api/services')).expect(200, { services: [] });
  for (const { id } of services) {
    await withUser(request(app).post('/api/orders')).send({ service_id: id })
      .expect(400, { error: 'USE_ENGINE' });
  }
  expect(payForService).not.toHaveBeenCalled();
});
