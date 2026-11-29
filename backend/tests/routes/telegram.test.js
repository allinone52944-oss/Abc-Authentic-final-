'use strict';

jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());
const express = require('express');
const request = require('supertest');
const crypto = require('node:crypto');
const db = require('../../db');
const { signAccess } = require('../../auth');
const { router, webhookSecret } = require('../../routes/telegram');

const mockToken = 'test-bot-token';
const invite = 'https://t.me/+exampleInviteToken';
const inviteHash = crypto.createHash('sha256').update(invite).digest('hex');
const group = '-100123456789';
const user = { id: 123456, is_bot: false };
const previousEnv = { ...process.env };
const previousFetch = global.fetch;
const row = { user_id: 'site-user', verified_at: null };
const telegramResult = result => ({ ok: true, json: async () => ({ ok: true, result }) });

function app() {
  const app = express();
  app.use(express.json());
  app.use('/api/telegram', router);
  return app;
}
function webhook(update, secret = webhookSecret()) {
  return request(app()).post('/api/telegram/webhook').set('X-Telegram-Bot-Api-Secret-Token', secret).send(update);
}
function joinUpdate(chat = Number(group)) {
  return { chat_member: { chat: { id: chat }, date: 1795910400,
    invite_link: { invite_link: invite }, old_chat_member: { status: 'left', user },
    new_chat_member: { status: 'member', user } } };
}

beforeEach(() => {
  process.env.TELEGRAM_BOT_TOKEN = mockToken;
  process.env.TELEGRAM_CHAT_ID = group;
  db.__reset();
  global.fetch = jest.fn();
});
afterEach(() => {
  process.env = { ...previousEnv };
  global.fetch = previousFetch;
});

test('a signed-in user gets a short-lived direct group link and only its hash is stored', async () => {
  await request(app()).post('/api/telegram/link').expect(401);
  db.__routeQuery([
    ['SELECT telegram_verified_at', { rows: [{ telegram_verified_at: null }] }],
    ['INSERT INTO telegram_account_links', { rows: [row] }],
  ]);
  global.fetch.mockResolvedValueOnce(telegramResult({ invite_link: invite }));
  const response = await request(app()).post('/api/telegram/link')
    .set('Authorization', 'Bearer ' + signAccess({ id: 'site-user', role: 'user' })).expect(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body.url).toBe(invite);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO telegram_account_links'), [
    'site-user', inviteHash, expect.any(Number),
  ]);
  expect(global.fetch.mock.calls[0][0]).toMatch(/\/createChatInviteLink$/);
  expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toMatchObject({ chat_id: group, member_limit: 1 });
});

test('invalid webhook secrets cannot bind accounts or contact Telegram', async () => {
  await webhook(joinUpdate(), 'f'.repeat(64)).expect(403);
  expect(db.query).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('an actual group join verifies and mentions the member once, without a Start message', async () => {
  db.__routeQuery([['WITH verified', { rows: [{ id: row.user_id }] }]]);
  global.fetch.mockResolvedValueOnce(telegramResult({ message_id: 1 }));
  await webhook(joinUpdate()).expect(200);
  const sql = db.__client.query.mock.calls.find(([query]) => query.includes('WITH verified'));
  expect(sql[0]).toContain('verified_at IS NULL');
  expect(sql[1]).toEqual([inviteHash, 1795910400, user.id]);
  expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toMatchObject({
    chat_id: group, text: expect.stringContaining('সদস্যপদ যাচাই সম্পন্ন'),
  });
  db.__reset();
  db.__routeQuery([['WITH verified', { rows: [] }]]);
  await webhook(joinUpdate()).expect(200);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('the webhook ignores other groups and rolls back when Telegram rejects the welcome', async () => {
  await webhook(joinUpdate(-100000000001)).expect(200);
  expect(db.query).not.toHaveBeenCalled();
  db.__routeQuery([['WITH verified', { rows: [{ id: row.user_id }] }]]);
  global.fetch.mockResolvedValueOnce({ ok: false });
  await webhook(joinUpdate()).expect(503);
});
