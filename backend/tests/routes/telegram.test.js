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

test('a signed-in user gets a short-lived channel invite and only its hash is stored', async () => {
  await request(app()).post('/api/telegram/link').expect(401);
  db.__routeQuery([
    ['SELECT u.id, l.verified_chat_id', { rows: [{ id: 'site-user' }] }],
    ['INSERT INTO telegram_account_links', { rows: [row] }],
  ]);
  global.fetch.mockResolvedValueOnce(telegramResult({ invite_link: invite }));
  const response = await request(app()).post('/api/telegram/link')
    .set('Authorization', 'Bearer ' + signAccess({ id: 'site-user', role: 'user' })).expect(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body.url).toBe(invite);
  expect(db.__client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO telegram_account_links'), [
    'site-user', inviteHash, expect.any(Number),
  ]);
  expect(db.__client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO telegram_join_invites'), [
    'site-user', inviteHash, group, expect.any(Number),
  ]);
  expect(global.fetch.mock.calls[0][0]).toMatch(/\/createChatInviteLink$/);
  expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toMatchObject({ chat_id: group, member_limit: 1 });
});

test('invalid webhook secrets cannot bind accounts or contact Telegram', async () => {
  await webhook(joinUpdate(), 'f'.repeat(64)).expect(403);
  expect(db.query).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('an actual channel join verifies and posts the welcome once', async () => {
  db.__routeQuery([['WITH matched', { rows: [{ id: row.user_id }] }]]);
  global.fetch.mockResolvedValueOnce(telegramResult({ message_id: 1 }));
  await webhook(joinUpdate()).expect(200);
  const sql = db.__client.query.mock.calls.find(([query]) => query.includes('WITH matched'));
  expect(sql[0]).toContain('verified_chat_id IS DISTINCT FROM $4');
  expect(sql[1]).toEqual([inviteHash, 1795910400, user.id, group]);
  expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toMatchObject({
    chat_id: group, text: expect.stringContaining('সদস্যপদ যাচাই সম্পন্ন'),
  });
  const welcome = JSON.parse(global.fetch.mock.calls[0][1].body);
  expect(welcome.text).toContain('সেবার আপডেট এই চ্যানেলেই পাবেন।');
  expect(welcome.reply_markup.inline_keyboard).toEqual([[{
    text: '✦ সকল সেবা দেখুন ↗',
    url: 'https://abc-authentic.store/services.html',
    style: 'success',
  }]]);
  expect(welcome.text).toContain('<a href="tg://user?id=123456">নতুন সদস্য</a>');
  db.__reset();
  db.__routeQuery([['WITH matched', { rows: [] }]]);
  await webhook(joinUpdate()).expect(200);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('the webhook ignores other groups and rolls back when Telegram rejects the welcome', async () => {
  await webhook(joinUpdate(-100000000001)).expect(200);
  expect(db.query).not.toHaveBeenCalled();
  db.__routeQuery([['WITH matched', { rows: [{ id: row.user_id }] }]]);
  global.fetch.mockResolvedValueOnce({ ok: false });
  await webhook(joinUpdate()).expect(503);
});

function linkRequest() {
  return request(app()).post('/api/telegram/link')
    .set('Authorization', 'Bearer ' + signAccess({ id: 'site-user', role: 'user' }));
}

test('a previously verified user gets the current channel link from Telegram', async () => {
  db.__routeQuery([['SELECT u.id, l.verified_chat_id', { rows: [{ id:'site-user', verified_chat_id:group }] }]]);
  global.fetch.mockResolvedValueOnce(telegramResult({ type:'channel', invite_link:invite }));
  await linkRequest().expect(200,{ url:invite, joined:true });
  expect(global.fetch.mock.calls[0][0]).toMatch(/\/getChat$/);
  expect(db.__client.query).not.toHaveBeenCalled();
});

test('a previous Telegram identity is checked against the active channel', async () => {
  db.__routeQuery([['SELECT u.id, l.verified_chat_id', { rows: [{ id:'site-user', telegram_member_id:'123456', verified_chat_id:'old-chat' }] }]]);
  global.fetch.mockResolvedValueOnce(telegramResult({status:'member'}))
    .mockResolvedValueOnce(telegramResult({type:'channel'}))
    .mockResolvedValueOnce(telegramResult({invite_link:invite}));
  await linkRequest().expect(200,{url:invite,joined:true});
  expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({chat_id:group,user_id:123456});
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SET verified_chat_id'), ['site-user',group]);
});

test('two issued invites are kept separately for the active channel', async () => {
  db.__routeQuery([['SELECT u.id, l.verified_chat_id', { rows: [{id:'site-user'}] }]]);
  const nextInvite='https://t.me/+differentInviteToken';
  global.fetch.mockResolvedValueOnce(telegramResult({invite_link:invite}))
    .mockResolvedValueOnce(telegramResult({invite_link:nextInvite}));
  await linkRequest().expect(200,{url:invite,joined:false});
  await linkRequest().expect(200,{url:nextInvite,joined:false});
  const inserts=db.__client.query.mock.calls.filter(([sql])=>sql.includes('INSERT INTO telegram_join_invites'));
  expect(inserts.map(([,args])=>args[1])).toEqual([inviteHash,crypto.createHash('sha256').update(nextInvite).digest('hex')]);
});

test('membership status is private and scoped to the active channel', async () => {
  await request(app()).get('/api/telegram/status').expect(401);
  db.__routeQuery([['SELECT 1 FROM telegram_account_links', {rows:[{}]}]]);
  const response = await request(app()).get('/api/telegram/status')
    .set('Authorization', 'Bearer ' + signAccess({id:'site-user',role:'user'}))
    .expect(200,{joined:true});
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('verified_chat_id = $2'), ['site-user',group]);
});

const privateStart = { chat: { id: user.id, type: 'private' }, from: user, text: '/start' };
test.each(['/start', '/start@abc_authentic_bot', '/start abc_123'])('private welcome %s', async text => {
  global.fetch.mockResolvedValueOnce(telegramResult({ message_id: 1 }));
  await webhook({ message: { ...privateStart, text } }).expect(200);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  const [url, options] = global.fetch.mock.calls[0];
  expect(url).toMatch(/sendMessage$/);
  expect(JSON.parse(options.body)).toEqual({
    chat_id: user.id, text: expect.stringContaining('স্বাগতম'),
    reply_markup: { inline_keyboard: [[{ text: 'সাইটে ফিরুন', url: 'https://abc-authentic.store/dashboard.html' }]] },
  });
});
test.each(['group','supergroup','channel'])('ignore /start in %s', async type => {
  await webhook({ message: { ...privateStart, chat: { type, id: -123 } } }).expect(200);
  expect(global.fetch).not.toHaveBeenCalled();
});
test('ignore unrelated messages and spoofed private destinations', async () => {
  await webhook({ message: { ...privateStart, text: '/starting' } }).expect(200);
  await webhook({ message: { ...privateStart, from: { id: 12 } } }).expect(200);
  await webhook({ message: privateStart }, 'bad').expect(403);
  expect(global.fetch).not.toHaveBeenCalled();
});
test('retry failed private delivery', async () => {
  global.fetch.mockResolvedValueOnce({ ok: false });
  await webhook({ message: privateStart }).expect(503);
});
