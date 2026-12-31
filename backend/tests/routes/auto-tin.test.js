'use strict';

jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../lib/serviceCredits', () => ({
  availableFor: jest.fn(),
  payForService: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const db = require('../../db');
const { availableFor, payForService } = require('../../lib/serviceCredits');
const { decryptReport, storageKey } = require('../../lib/autoNidReportStore');
const { lookupBdxTin } = require('../../lib/bdxTinClient');
const { requireAuth, signAccess } = require('../../auth');

const app = express();
app.use(express.json());
app.use('/auto-tin', requireAuth, require('../../routes/auto-tin'));

const id = '7551f674-9a69-4ed7-935b-e8ca7794e4f6';
const userId = '771c6759-0ccc-4dc8-927e-0dd6ca9d10f7';
const serviceId = '911dc623-2361-4100-b24e-e845e9d5f1dc';
const lookup = { tin: '000000000000', idempotencyKey: id, price: 42, authorized: true };
const originalFetch = global.fetch;
const originalKey = process.env.BDX_TIN_API_KEY;
const originalStorageKey = process.env.BDX_NID_STORAGE_KEY;
let service;
let balance;
let savedOrder;
let savedPdf;

const auth = req => req.set('Authorization', 'Bearer ' + signAccess({ id: userId, role: 'user' }));
const submit = overrides => auth(request(app).post('/auto-tin/lookup')).send({ ...lookup, ...overrides });
const reply = (response, httpStatus = 200, charged = true) => new Response(JSON.stringify({
  http_status: httpStatus, charged, amount: charged ? 28 : 0, from_cache: !charged,
  response,
}));

beforeEach(() => {
  process.env.BDX_TIN_API_KEY = 'test-only-key';
  process.env.BDX_NID_STORAGE_KEY = '2e'.repeat(32);
  service = { id: serviceId, type: 'automated', status: 'active', schedule: {}, price: '42' };
  balance = 80;
  savedOrder = savedPdf = undefined;
  availableFor.mockReset().mockResolvedValue(0);
  payForService.mockReset().mockResolvedValue({});
  global.fetch = jest.fn().mockImplementation(async () => reply({
    requestId: 'mock-request',
    data: { TIN: lookup.tin, nameEn: 'Example Taxpayer', presentAddress: 'Sample address' },
  }));
  db.__reset();
  db.__routeQuery([
    ['pg_try_advisory_xact_lock', { rows: [{ acquired: true }] }],
    ['SELECT id, data, status, price FROM orders', () => ({ rows: savedOrder ? [savedOrder] : [] })],
    ['SELECT balance FROM users', () => ({ rows: [{ balance }] })],
    ['FROM services s', () => ({ rows: [service] })],
    ['INSERT INTO orders', (_, [, , status, data, price]) => {
      savedOrder = { id, status, data: JSON.parse(data), price };
      return { rows: [savedOrder] };
    }],
    ['INSERT INTO auto_nid_reports', (_, [, , , encrypted]) => {
      savedPdf = encrypted;
      return { rows: [] };
    }],
  ], sql => { throw new Error('Unexpected SQL: ' + sql); });
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.BDX_TIN_API_KEY;
  else process.env.BDX_TIN_API_KEY = originalKey;
  if (originalStorageKey === undefined) delete process.env.BDX_NID_STORAGE_KEY;
  else process.env.BDX_NID_STORAGE_KEY = originalStorageKey;
});

test('quotes the configured price and produces one encrypted PDF and debit on a replay', async () => {
  await auth(request(app).get('/auto-tin/options')).expect(200, { price: 42 });
  expect(global.fetch).not.toHaveBeenCalled();
  const first = await submit({ tin: '০০০০০০০০০০০০' }).expect('Cache-Control', 'private, no-store').expect(200);
  service.status = 'disabled';
  await submit().expect(200, first.body);
  expect(first.body.downloadUrl).toBe(`/api/orders/${id}/documents/tin-certificate.pdf`);
  expect(first.body.tin).toBe(lookup.tin);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  const [[url, options]] = global.fetch.mock.calls;
  expect(url.origin + url.pathname).toBe('https://api.bd-x.com/api-portal/api/tin2.php');
  expect(Object.fromEntries(url.searchParams)).toEqual({ key: 'test-only-key', q: lookup.tin });
  expect(options.redirect).toBe('error');
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(payForService.mock.calls[0][1]).toMatchObject({ amount: 42, serviceId, userId });
  expect(JSON.stringify(savedOrder)).not.toContain(lookup.tin);
  expect(decryptReport(storageKey(), id, savedPdf).subarray(0, 5).toString()).toBe('%PDF-');
  await submit({ tin: '111111111111' }).expect(409, { error: 'IDEMPOTENCY_CONFLICT' });
});

test('rejects unauthenticated, unapproved, stale and unfunded requests before the provider call', async () => {
  await request(app).post('/auto-tin/lookup').send(lookup).expect(401);
  await submit({ authorized: false }).expect(400);
  await submit({ tin: '00000000000' }).expect(400);
  await submit({ tin: '0000000000000' }).expect(400);
  await submit({ price: 41 }).expect(409, { error: 'PRICE_CHANGED' });
  balance = 0;
  await submit().expect(402);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
});

test('uses the same query parameter for a 10-digit NID and builds the report for the returned TIN', async () => {
  const nid = '2222222222';
  const returnedTin = '333333333333';
  const providerResponse = {
    requestId: 'mock-nid', data: { TIN: Number(returnedTin), NID: Number(nid), nameEn: 'Sample Taxpayer' },
  };
  const mockFetch = async () => reply(providerResponse);
  await expect(lookupBdxTin({ tin: nid, apiKey: 'test-only-key' }, mockFetch)).resolves.toMatchObject({
    record: { tin: returnedTin }, charged: true,
  });
  global.fetch.mockResolvedValueOnce(reply(providerResponse));
  const first = await submit({ tin: '২২২২২২২২২২' }).expect(200);
  await submit({ tin: nid }).expect(200, first.body);
  expect(first.body.tin).toBe(returnedTin);
  expect(JSON.stringify(savedOrder)).not.toContain(returnedTin);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(global.fetch.mock.calls[0][0].searchParams.get('q')).toBe(nid);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(savedOrder)).not.toContain(nid);
  expect(decryptReport(storageKey(), id, savedPdf).subarray(0, 5).toString()).toBe('%PDF-');
});

test('replays older orders with their existing PDF link', async () => {
  const first = await submit().expect(200);
  delete savedOrder.data.auto_tin_encrypted_number;
  await submit().expect(200, { orderId: id, downloadUrl: first.body.downloadUrl });
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('rejects a different NID or a malformed TIN in the provider result', async () => {
  const nid = '2222222222';
  global.fetch
    .mockResolvedValueOnce(reply({ data: { TIN: '333333333333', nationalId: '4444444444', name: 'Sample' } }, 200, false))
    .mockResolvedValueOnce(reply({ data: { TIN: nid, name: 'Sample' } }, 200, false));
  await submit({ tin: nid }).expect(502, { error: 'PROVIDER_UNAVAILABLE' });
  await submit({ tin: nid }).expect(502, { error: 'PROVIDER_UNAVAILABLE' });
  expect(payForService).not.toHaveBeenCalled();
  expect(savedPdf).toBeUndefined();
});

test.each([
  () => new Response(JSON.stringify({ error: 'Payment Required' }), { status: 402 }),
  () => reply({}, 402, false),
])('an upstream payment refusal returns a specific error without a wallet debit', async (failure) => {
  global.fetch.mockResolvedValueOnce(failure());
  await submit({ tin: '2222222222' }).expect(503, { error: 'PROVIDER_PAYMENT_REQUIRED' });
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(payForService).not.toHaveBeenCalled();
  expect(savedOrder).toBeUndefined();
});

test('a provider timeout makes one request and never debits the wallet', async () => {
  global.fetch.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
  await submit({ tin: '2222222222' }).expect(504, { error: 'PROVIDER_TIMEOUT' });
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(payForService).not.toHaveBeenCalled();
  expect(savedOrder).toBeUndefined();
});

test('a free miss and a mismatched result do not deliver a report or charge', async () => {
  global.fetch.mockResolvedValueOnce(reply({}, 404, false));
  global.fetch.mockResolvedValueOnce(reply({ TIN: '111111111111', name: 'Other record' }, 200, false));
  await submit().expect(422, { error: 'RECORD_NOT_FOUND' });
  await submit().expect(502, { error: 'PROVIDER_UNAVAILABLE' });
  expect(payForService).not.toHaveBeenCalled();
  expect(savedOrder).toBeUndefined();
});

test('a confirmed paid miss is charged once and replays the same outcome', async () => {
  global.fetch.mockResolvedValueOnce(reply({}, 404));
  const first = await submit().expect(422, { error: 'CHARGED_NO_REPORT', chargedAmount: 42, orderId: id });
  await submit().expect(422, first.body);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(savedPdf).toBeUndefined();
});

test('unrecognized provider JSON is distinguished from downtime without billing or exposing data', async () => {
  global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ unexpected: 'fixture' })));
  await submit().expect(502, { error: 'PROVIDER_FORMAT_CHANGED' });
  expect(payForService).not.toHaveBeenCalled();
  expect(savedOrder).toBeUndefined();
  expect(savedPdf).toBeUndefined();
});

test.each([
  ['০১৭০০-০০০০০০', '01700000000', 'mobile'],
  ['+880 1700000000', '01700000000', 'mobile'],
  ['ab-0000000', 'AB0000000', 'passport'],
  ['1000000000000', '1000000000000', 'nid'],
  ['10000000000000000', '10000000000000000', 'nid'],
])('TIN2 query %s is normalized and an encrypted PDF is delivered once', async (input, query, field) => {
  const doc = await require('pdf-lib').PDFDocument.create();
  doc.addPage();
  const bytes = Buffer.from(await doc.save());
  global.fetch.mockResolvedValueOnce(Response.json({ status: 'success',
    data: { [field]: query, tin: '111111111111', pdf_base64: bytes.toString('base64') } }));
  const first = await submit({tin:input}).expect(200);
  expect(first.body.tin).toBe('111111111111');
  await submit({tin:query}).expect(200,first.body);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(global.fetch.mock.calls[0][0].searchParams.get('q')).toBe(query);
  expect(payForService).toHaveBeenCalledTimes(1);
  expect(decryptReport(storageKey(),id,savedPdf)).toEqual(bytes);
  expect(JSON.stringify(savedOrder)).not.toContain(query);
});

test('direct PDF is preserved without inventing a TIN', async () => {
  const doc = await require('pdf-lib').PDFDocument.create();
  doc.addPage();
  const bytes = Buffer.from(await doc.save());
  global.fetch.mockResolvedValueOnce(new Response(bytes,{headers:{'Content-Type':'application/pdf'}}));
  const r = await submit({tin:'AB0000000'}).expect(200);
  expect(r.body.tin).toBeUndefined();
  expect(decryptReport(storageKey(),id,savedPdf)).toEqual(bytes);
});

test.each([
  ['TIN', lookup.tin],
  ['NID', '2222222222'],
  ['mobile', '+880 1700-000000'],
  ['passport', 'ab0000000'],
])('%s prefers the shared report layout over a bundled provider PDF', async (_mode, tin) => {
  const doc = await require('pdf-lib').PDFDocument.create();
  doc.addPage();
  const providerBytes = Buffer.from(await doc.save());
  global.fetch.mockResolvedValueOnce(Response.json({ status: 'success', data: {
    tin: lookup.tin, nameEn: 'Example Taxpayer', father_name: 'Example Father',
    mother_name: 'Example Mother', present_address: 'Example address',
    permanent_address: 'Example address, Bangladesh', tax_zone: '05, Chattogram',
    tax_circle: '108 (Salary)', status: 'Individual', issue_date: '2020-09-12',
    pdf_base64: providerBytes.toString('base64'),
  } }));
  await submit({ tin }).expect(200);
  const delivered = decryptReport(storageKey(), id, savedPdf);
  expect(delivered.equals(providerBytes)).toBe(false);
  expect(delivered.subarray(0, 5).toString()).toBe('%PDF-');
  expect(delivered.length).toBeGreaterThan(providerBytes.length);
  const report = await require('pdf-lib').PDFDocument.load(delivered);
  expect(report.getPageCount()).toBe(1);
  expect(report.getTitle()).toBe('TIN Certificate');
});

test('malformed, mismatched or URL-only replies never debit the wallet or trigger secondary requests', async () => {
  for (const payload of [{pdf:'JVBERi0xLjQ='},{pdf:'https://example.invalid/file.pdf'},
    {data:{mobile:'01700000001',tin:'111111111111',name:'Example'}},{status:'error',charged:true,amount:60}]) {
    global.fetch.mockResolvedValueOnce(Response.json(payload));
    await submit({tin:'01700000000'}).expect(502);
  }
  expect(global.fetch).toHaveBeenCalledTimes(4);
  expect(payForService).not.toHaveBeenCalled();
});

test.each(['x', '1234', '00000000000', 'AB&key=xyz', 'AB/123456', '০১২০০০০০০০০'])('reject invalid query %s', async tin => {
  await submit({tin}).expect(400);
  expect(global.fetch).not.toHaveBeenCalled();
});
