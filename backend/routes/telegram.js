'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const db = require('../db');
const { requireAuth } = require('../auth');
const { DEFAULT_CHAT_ID } = require('../lib/telegramNotify');

const router = express.Router();
const GROUP_INVITE = 'https://t.me/+vT8HVTCZ2zFmNjRl';
const INVITE_FORMAT = /^https:\/\/t\.me\/\+[A-Za-z0-9_-]{12,128}$/;
const botToken = () => process.env.TELEGRAM_BOT_TOKEN?.trim();
const groupId = () => process.env.TELEGRAM_CHAT_ID?.trim() || DEFAULT_CHAT_ID;

function webhookSecret(token = botToken()) {
  return token && crypto.createHmac('sha256', token).update('abc-telegram-membership-webhook-v1').digest('hex');
}

function validSecret(received) {
  const expected = webhookSecret();
  return expected && typeof received === 'string' && /^[a-f0-9]{64}$/.test(received) &&
    crypto.timingSafeEqual(Buffer.from(received, 'ascii'), Buffer.from(expected, 'ascii'));
}

function hashInvite(url) {
  return crypto.createHash('sha256').update(url).digest('hex');
}

async function telegramRequest(method, body, token = botToken()) {
  if (!token) return null;
  try {
    const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const reply = await response.json();
    return reply.ok === true ? reply.result : null;
  } catch (_) {
    return null;
  }
}

function isMember(member) {
  return ['creator', 'administrator', 'member'].includes(member?.status) ||
    (member?.status === 'restricted' && member.is_member === true);
}

async function handleJoin(event) {
  if (String(event?.chat?.id) !== groupId() || !isMember(event.new_chat_member) ||
      isMember(event.old_chat_member)) return;
  const user = event.new_chat_member.user;
  const invite = event.invite_link?.invite_link;
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || user.is_bot === true ||
      !INVITE_FORMAT.test(invite || '') || !Number.isSafeInteger(event.date) || event.date <= 0) return;

  // A verified invite and its welcome message are processed once. If
  // Telegram rejects the send, roll back the claim so its delivery can retry.
  try {
    await db.withTransaction(async client => {
      const { rows } = await client.query(
        `WITH verified AS (
           UPDATE telegram_account_links
              SET verified_at = NOW(), telegram_member_id = $3
            WHERE invite_hash = $1 AND verified_at IS NULL AND expires_at >= to_timestamp($2)
            RETURNING user_id, verified_at
         )
         UPDATE users u SET telegram_joined = TRUE, telegram_verified_at = v.verified_at
           FROM verified v WHERE u.id = v.user_id
           RETURNING u.id`,
        [hashInvite(invite), event.date, user.id],
      );
      if (!rows.length) return;

      const sent = await telegramRequest('sendMessage', {
        chat_id: groupId(),
        parse_mode: 'HTML',
        text: '✅ <b>সদস্যপদ যাচাই সম্পন্ন</b>\nAll In One গ্রুপে স্বাগতম, <a href="tg://user?id=' +
          user.id + '">নতুন সদস্য</a>।',
      });
      if (!sent) throw new Error('TELEGRAM_WELCOME_UNAVAILABLE');
    });
  } catch (error) {
    if (error.code !== '23505') throw error;
  }
}

router.post('/link', requireAuth, rateLimit({ windowMs: 60_000, limit: 12, keyGenerator: req => req.user.id }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!botToken()) return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
  try {
    const { rows: [user] } = await db.query(
      'SELECT telegram_verified_at FROM users WHERE id = $1', [req.user.id],
    );
    if (!user) return res.sendStatus(404);
    if (user.telegram_verified_at) return res.json({ url: GROUP_INVITE });

    const expireAt = Math.floor(Date.now() / 1000) + 900;
    const invite = await telegramRequest('createChatInviteLink', {
      chat_id: groupId(), expire_date: expireAt, member_limit: 1,
    });
    if (!INVITE_FORMAT.test(invite?.invite_link || '')) {
      return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
    }
    const { rows } = await db.query(
      `INSERT INTO telegram_account_links (user_id, invite_hash, expires_at)
       VALUES ($1, $2, to_timestamp($3))
       ON CONFLICT (user_id) DO UPDATE
         SET invite_hash = EXCLUDED.invite_hash, expires_at = EXCLUDED.expires_at
       WHERE telegram_account_links.verified_at IS NULL
       RETURNING user_id`,
      [req.user.id, hashInvite(invite.invite_link), expireAt],
    );
    return res.json({ url: rows.length ? invite.invite_link : GROUP_INVITE });
  } catch (_) {
    return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
  }
});

router.post('/webhook', async (req, res) => {
  if (!validSecret(req.get('X-Telegram-Bot-Api-Secret-Token'))) return res.sendStatus(403);
  try {
    await handleJoin(req.body?.chat_member);
    return res.sendStatus(200);
  } catch (_) {
    return res.sendStatus(503);
  }
});

module.exports = { router, webhookSecret, telegramRequest };
