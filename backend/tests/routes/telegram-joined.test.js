jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
const express = require('express');
const request = require('supertest');
const db = require('../../db');
const auth = require('../../auth');
const router = require('../../routes/user');

function app() { const a = express(); a.use(express.json()); a.use('/api', router); return a; }
function authed(method, path) {
  return request(app())[method]('/api' + path)
    .set('Authorization', 'Bearer ' + auth.signAccess({ id: 'u1', role: 'user' }));
}

beforeEach(() => {
  db.__reset();
});

describe('GET /api/user/telegram-joined', () => {
  test('returns joined:false when the flag is false', async () => {
    db.__routeQuery([['FROM users WHERE id', { rows: [{ telegram_verified_at: null }] }]]);
    const r = await authed('get', '/user/telegram-joined').expect(200);
    expect(r.body).toEqual({ joined: false });
  });

  test('returns joined:true when the flag is true', async () => {
    db.__routeQuery([['FROM users WHERE id', { rows: [{ telegram_verified_at: "2026-11-29T00:00:00Z" }] }]]);
    const r = await authed('get', '/user/telegram-joined').expect(200);
    expect(r.body).toEqual({ joined: true });
  });

  test('returns 404 when the user row is missing', async () => {
    db.__routeQuery([['FROM users WHERE id', { rows: [] }]]);
    await authed('get', '/user/telegram-joined').expect(404);
  });

  test('is scoped to the authenticated user id', async () => {
    db.__routeQuery([['FROM users WHERE id', { rows: [{ telegram_verified_at: null }] }]]);
    await authed('get', '/user/telegram-joined').expect(200);
    const call = db.query.mock.calls.find(([sql]) => sql.includes('FROM users WHERE id'));
    expect(call).toBeDefined();
    expect(call[1]).toEqual(['u1']);
  });

  test('requires auth', async () => {
    await request(app()).get('/api/user/telegram-joined').expect(401);
  });
});

describe('POST /api/user/telegram-joined', () => {
  test('clicking an old invite endpoint cannot set verified status', async () => {
    await authed('post', '/user/telegram-joined').expect(410);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('requires auth', async () => {
    await request(app()).post('/api/user/telegram-joined').expect(401);
  });
});
