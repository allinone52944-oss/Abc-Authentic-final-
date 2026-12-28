'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const db = require('../db');
const { requireAuth } = require('../auth');
const { destinationId, formatMembershipWelcome, noticePayload } = require('../lib/telegramNotify');

const router = express.Router();
const INVITE_FORMAT = /^https:\/\/t\.me\/\+[A-Za-z0-9_-]{12,128}$/;
const botToken = () => process.env.TELEGRAM_BOT_TOKEN?.trim();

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
  const chatId = destinationId();
  if (!chatId || String(event?.chat?.id) !== chatId || !isMember(event.new_chat_member) ||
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
        `WITH matched AS (
           SELECT user_id FROM telegram_join_invites
            WHERE invite_hash = $1 AND chat_id = $4 AND expires_at >= to_timestamp($2)
           UNION
           SELECT user_id FROM telegram_account_links
            WHERE invite_hash = $1 AND verified_at IS NULL AND expires_at >= to_timestamp($2)
         ), verified AS (
           UPDATE telegram_account_links
              SET verified_at = NOW(), telegram_member_id = $3, verified_chat_id = $4
            WHERE user_id IN (SELECT user_id FROM matched)
              AND verified_chat_id IS DISTINCT FROM $4
            RETURNING user_id, verified_at
         )
         UPDATE users u SET telegram_joined = TRUE, telegram_verified_at = v.verified_at
           FROM verified v WHERE u.id = v.user_id
           RETURNING u.id`,
        [hashInvite(invite), event.date, user.id, chatId],
      );
      if (!rows.length) return;

      const sent = await telegramRequest('sendMessage', {
        chat_id: chatId,
        ...noticePayload(formatMembershipWelcome(user.id)),
      });
      if (!sent) throw new Error('TELEGRAM_WELCOME_UNAVAILABLE');
    });
  } catch (error) {
    if (error.code !== '23505') throw error;
  }
}

router.get('/status', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const { rows } = await db.query(
      'SELECT 1 FROM telegram_account_links WHERE user_id = $1 AND verified_chat_id = $2',
      [req.user.id, destinationId()],
    );
    return res.json({ joined: rows.length > 0 });
  } catch (_) {
    return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
  }
});

router.post('/link', requireAuth, rateLimit({ windowMs: 60_000, limit: 12, keyGenerator: req => req.user.id }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!botToken() || !destinationId()) return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
  try {
    const chatId = destinationId();
    const { rows: [user] } = await db.query(
      `SELECT u.id, l.verified_chat_id, l.telegram_member_id
         FROM users u LEFT JOIN telegram_account_links l ON l.user_id = u.id WHERE u.id = $1`,
      [req.user.id],
    );
    if (!user) return res.sendStatus(404);
    let joined = user.verified_chat_id === chatId;
    const memberId = Number(user.telegram_member_id);
    if (!joined && Number.isSafeInteger(memberId) && memberId > 0) {
      const member = await telegramRequest('getChatMember', { chat_id: chatId, user_id: memberId });
      if (isMember(member)) {
        await db.query(
          'UPDATE telegram_account_links SET verified_chat_id = $2 WHERE user_id = $1',
          [req.user.id, chatId],
        );
        joined = true;
      }
    }
    if (joined) {
      const chat = await telegramRequest('getChat', { chat_id: chatId });
      if (INVITE_FORMAT.test(chat?.invite_link || '')) return res.json({ url: chat.invite_link, joined: true });
    }

    const expireAt = Math.floor(Date.now() / 1000) + 900;
    const invite = await telegramRequest('createChatInviteLink', {
      chat_id: chatId, expire_date: expireAt, member_limit: 1,
    });
    if (!INVITE_FORMAT.test(invite?.invite_link || '')) {
      return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
    }
    if (!joined) {
      const hash = hashInvite(invite.invite_link);
      await db.withTransaction(async client => {
        await client.query(
          `INSERT INTO telegram_account_links (user_id, invite_hash, expires_at)
           VALUES ($1, $2, to_timestamp($3)) ON CONFLICT (user_id) DO NOTHING`,
          [req.user.id, hash, expireAt],
        );
        await client.query(
          'INSERT INTO telegram_join_invites (user_id, invite_hash, chat_id, expires_at) VALUES ($1, $2, $3, to_timestamp($4))',
          [req.user.id, hash, chatId, expireAt],
        );
        await client.query("DELETE FROM telegram_join_invites WHERE expires_at < now() - interval '1 day'");
      });
    }
    return res.json({ url: invite.invite_link, joined });
  } catch (_) {
    return res.status(503).json({ error: 'TELEGRAM_UNAVAILABLE' });
  }
});

router.post('/webhook', async (req, res) => {
  if (!validSecret(req.get('X-Telegram-Bot-Api-Secret-Token'))) return res.sendStatus(403);
  try {
    const message = req.body?.message;
    if (message) {
      const chatId = message.chat?.id;
      if (message.chat?.type !== 'private' || !Number.isSafeInteger(chatId) ||
          chatId <= 0 || message.from?.id !== chatId || message.from.is_bot ||
          !/^\/start(?:@abc_authentic_bot)?(?:\s+[a-zA-Z0-9_-]{1,64})?$/i.test(message.text?.trim() || '')) {
        return res.sendStatus(200);
      }
      const sent = await telegramRequest('sendMessage', {
        chat_id: chatId,
        text: '👋 All In One-এ স্বাগতম!\n\nসেবা নিতে বা আগের কাজ দেখতে নিচের বাটনে চাপুন।',
        reply_markup: { inline_keyboard: [[{
          text: 'সাইটে ফিরুন',
          url: 'https://abc-authentic.store/dashboard.html',
        }]] },
      });
      return res.sendStatus(sent ? 200 : 503);
    }
    await handleJoin(req.body?.chat_member);
    return res.sendStatus(200);
  } catch (_) {
    return res.sendStatus(503);
  }
});

module.exports = { router, webhookSecret, telegramRequest };
