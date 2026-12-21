'use strict';
jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
jest.mock('../../lib/serviceCredits', () => ({ availableFor: jest.fn(), payForService: jest.fn() }));
const express = require('express');
const request = require('supertest');
const db = require('../../db');
const { availableFor, payForService } = require('../../lib/serviceCredits');
const router = require('../../routes/cell-location');

const app = express();
app.use(express.json(), (req, _res, next) => { req.user = { id: 'synthetic-user' }; next(); }, router);
const input = { mnc: '02', lac: '123', cid: '456', radio: 'gsm', price: 20, idempotencyKey: '911dc623-2361-4100-b24e-e845e9d5f1dc' };
let order;
const originalKey = process.env.BDX_CELL_API_KEY;
beforeEach(() => {
  order = null;
  process.env.BDX_CELL_API_KEY = 'mock-key';
  db.__reset();
  availableFor.mockReset().mockResolvedValue(0);
  payForService.mockReset().mockResolvedValue({});
  db.__routeQuery([
    ['pg_try_advisory', { rows: [{ acquired: true }] }],
    ['SELECT id, service_id, idempotency_key', () => ({ rows: order ? [order] : [] })],
    ['FROM services s', (_, [, engine]) => ({ rows: [{ id: engine === 'cid-location' ? 'cid-service' : 'service', type: 'automated', status: 'active', price: engine === 'cid-location' ? 35 : 20 }] })],
    ['SELECT balance', { rows: [{ balance: 100 }] }],
    ['INSERT INTO orders', (_, args) => {
      order = { id: 'order', service_id: args[1], status: args[2], data: JSON.parse(args[3]), idempotency_key: args[5] };
      return { rows: [{ id: order.id }] };
    }],
    ['UPDATE orders SET status', () => { order.status = 'completed'; return { rows: [] }; }],
  ]);
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    http_status: 200, charged: true, amount: 10,
    response: { coords_valid: true, lat: 23.5, lon: 90.5, accuracy: 350, address: 'Synthetic tower', maps_url: 'https://untrusted.example/' },
  })));
});
afterEach(() => {
  jest.restoreAllMocks();
  if (originalKey === undefined) delete process.env.BDX_CELL_API_KEY;
  else process.env.BDX_CELL_API_KEY = originalKey;
});

test('returns a tower result and replays without another provider call or charge', async () => {
  const first = await request(app).post('/lookup').send(input).expect(200);
  expect(first.body.result).toMatchObject({ operator: 'Robi', latitude: 23.5, longitude: 90.5, accuracy: 350, address: 'Synthetic tower' });
  expect(first.body.result).not.toHaveProperty('maps_url');
  await request(app).post('/lookup').send(input).expect(200, first.body);
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('invalid input and stale price never call the provider', async () => {
  await request(app).post('/lookup').send({ ...input, cid: 'mobile-number' }).expect(400);
  await request(app).post('/lookup').send({ ...input, price: 10 }).expect(409);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
});

test('invalid coordinates and confirmed no charge leave the wallet untouched', async () => {
  globalThis.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
    http_status: 200, charged: false, amount: 0, response: { coords_valid: false, lat: 0, lon: 0 },
  })));
  await request(app).post('/lookup').send(input).expect(422);
  expect(payForService).not.toHaveBeenCalled();
});

test('CID uses its own admin quote and parses a documented report without inventing accuracy', async () => {
  const options = await request(app).get('/options').expect(200);
  expect(options.body.options).toEqual([
    { type: 'cell', label: 'Cell Location', price: 20 },
    { type: 'cid', label: 'CID Location Search', price: 35 },
  ]);
  const cidInput = { ...input, type: 'cid', price: 35 };
  globalThis.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
    http_status: 200, charged: true, amount: 10,
    response: { report: 'Search By CID REPORT\nAddress: Sample Area\nPremise: Sample | Postcode: 1234\nAccuracy-Safe Area: Sample Region\nAddress Level: Premise/Building\nMap: https://maps.google.com/?q=23.5,90.5\nCID Status: Success · Best Available' },
  })));
  const result = await request(app).post('/lookup').send(cidInput).expect(200);
  expect(result.body.result).toMatchObject({ type: 'cid', latitude: 23.5, longitude: 90.5, address: 'Sample Area', area: 'Sample Region', addressLevel: 'Premise/Building', accuracy: null });
  expect(globalThis.fetch.mock.calls[0][0].pathname).toBe('/api-portal/api/cid-location.php');
  expect(payForService).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ serviceId: 'cid-service', amount: 35 }));
  await request(app).post('/lookup').send(cidInput).expect(200, result.body);
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  expect(payForService).toHaveBeenCalledTimes(1);
});

test('CID rejects a price belonging to Cell Location before any upstream call', async () => {
  await request(app).post('/lookup').send({ ...input, type: 'cid' }).expect(409);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(payForService).not.toHaveBeenCalled();
});
