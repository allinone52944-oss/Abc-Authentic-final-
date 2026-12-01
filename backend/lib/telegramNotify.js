'use strict';

// Channel notifications. Only masked customer data and abbreviated order
// references leave the site. Configuration is read from TELEGRAM_BOT_TOKEN,
// TELEGRAM_CHAT_ID and TELEGRAM_ANIMATED_STICKER_ID at send time.
const SEND_TIMEOUT_MS = 5000;
const SERVICES_URL = 'https://abc-authentic.store/services.html';
const currency = new Intl.NumberFormat('bn-BD', { maximumFractionDigits: 2 });

function token() {
  return (process.env.TELEGRAM_BOT_TOKEN || '').trim() || null;
}

function destinationId() {
  return process.env.TELEGRAM_CHAT_ID?.trim() || null;
}

function stickerId() {
  return (process.env.TELEGRAM_ANIMATED_STICKER_ID || '').trim() || null;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// First 2 characters only, then '***' (e.g. জাগাতপ্রিয়া → জা***).
// Array.from keeps multi-byte characters intact.
function maskName(name) {
  const n = String(name || '').trim();
  if (!n) return '***';
  return escapeHtml(Array.from(n).slice(0, 2).join('')) + '***';
}

// First 2 + last 2 characters, middle masked (01712345678 → 01XXXXXXX78).
function maskPhone(phone) {
  const p = String(phone || '').trim();
  if (p.length <= 2) return '***';
  if (p.length <= 4) return escapeHtml(p.slice(0, 2)) + 'X'.repeat(Math.max(0, p.length - 2));
  return escapeHtml(p.slice(0, 2)) + 'X'.repeat(p.length - 4) + escapeHtml(p.slice(-2));
}

// '28 Nov 2026, 07:00 PM' in Asia/Dhaka.
function dhakaTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(date);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}`;
}

function label(value, fallback) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return escapeHtml(text.slice(0, 140) || fallback);
}

function formatAmount(amount) {
  const value = Number(amount);
  return amount != null && Number.isFinite(value) && value >= 0
    ? `<b>৳${currency.format(value)}</b>` : '';
}

function methodLabel(method) {
  const m = String(method || '').trim().toLowerCase();
  if (['bkash_payment', 'bkash_personal', 'bkash'].includes(m)) return 'bKash';
  if (m === 'nagad') return 'Nagad';
  if (m === 'rocket') return 'Rocket';
  return label(method, '—');
}

function orderReference(orderId) {
  const raw = String(orderId ?? '').trim();
  if (!raw) return '';
  const reference = raw.length > 8 ? raw.slice(0, 8) + '…' : raw;
  return `<code>#${escapeHtml(reference)}</code>`;
}

function noticeRow(icon, title, value) {
  return `${icon} <b>${title}</b> · ${value}`;
}

function formatNotice(headline, fields) {
  const time = noticeRow('🕒', 'সময়', `<i>${dhakaTime()} · ঢাকা</i>`);
  const details = [...fields.filter(Boolean), time].join('\n');
  return [headline, details, '✦ <i>All In One ডিজিটাল সেবা</i>'].join('\n\n');
}

function buildMessage(headline, params, fields) {
  const customer = noticeRow('👤', 'গ্রাহক', `<b>${maskName(params.userName)}</b> · ${maskPhone(params.userPhone)}`);
  const reference = orderReference(params.orderId);
  return formatNotice(headline, [customer, ...fields, reference && noticeRow('🧾', 'অর্ডার', reference)]);
}

function formatMembershipWelcome(memberId) {
  return formatNotice('✅ <b>সদস্যপদ যাচাই সম্পন্ন</b>', [
    noticeRow('👤', 'স্বাগতম', `<a href="tg://user?id=${memberId}">নতুন সদস্য</a>`),
    'রিচার্জ ও কাজের আপডেট এই চ্যানেলেই পাবেন।',
  ]);
}

function noticePayload(text) {
  return {
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [[{
        text: '✦ সকল সেবা দেখুন ↗',
        url: SERVICES_URL,
        style: 'success',
      }]],
    },
  };
}

function serviceMessage(headline, params, status, amountTitle = 'ফি') {
  const amount = formatAmount(params.fee);
  return buildMessage(headline, params, [
    noticeRow('📌', 'সেবা', label(params.serviceLabel, 'ডিজিটাল সেবা')),
    status,
    amount && noticeRow('💳', amountTitle, amount),
  ]);
}

async function postTelegram(method, body, fetchImpl) {
  const tok = token();
  const chatId = destinationId();
  if (!tok || !chatId) return false;
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${tok}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, ...body }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return Boolean(res && res.ok);
  } catch (_) {
    // Swallowed by design: Telegram must never fail an order,
    // recharge, or verification. Nothing sensitive is logged.
    return false;
  }
}

async function sendNotice(text, fetchImpl, withSticker = true) {
  const sent = await postTelegram('sendMessage', noticePayload(text), fetchImpl);
  const fileId = sent && withSticker && stickerId();
  if (fileId) await postTelegram('sendSticker', { sticker: fileId, disable_notification: true }, fetchImpl);
  return sent;
}

function notifyOrder(params = {}, fetchImpl = globalThis.fetch) {
  const status = noticeRow('📥', 'স্ট্যাটাস', 'অর্ডার গ্রহণ করা হয়েছে');
  return sendNotice(serviceMessage('🛍️ <b>নতুন অর্ডার</b>', params, status), fetchImpl);
}

function notifyRecharge(params = {}, fetchImpl = globalThis.fetch) {
  const amount = formatAmount(params.amount);
  const text = buildMessage('💳 <b>রিচার্জ সফল</b>', params, [
    amount && noticeRow('💰', 'ওয়ালেটে যোগ হয়েছে', amount),
    noticeRow('📲', 'পেমেন্ট', methodLabel(params.method)),
  ]);
  return sendNotice(text, fetchImpl);
}

function notifyVerify(params = {}, fetchImpl = globalThis.fetch) {
  const text = buildMessage('🛡️ <b>যাচাই সফল</b>', params, [
    noticeRow('📌', 'সেবা', label(params.type, 'যাচাই')),
  ]);
  return sendNotice(text, fetchImpl);
}

function notifySuccess(params = {}, fetchImpl = globalThis.fetch) {
  const service = label(params.serviceLabel, 'ডিজিটাল সেবা');
  const fileStatus = params.fileReady === true ? '\n✅ আপনার ফাইল ডাউনলোডের জন্য প্রস্তুত' : '';
  const reference = orderReference(params.orderId);
  const details = [
    reference && `🧾 ${reference}`,
    `👤 ${maskName(params.userName)}`,
    formatAmount(params.fee),
  ].filter(Boolean).join(' · ');

  return sendNotice([
    '✦ <b>ALL IN ONE</b> · ডেলিভারি আপডেট',
    '🎉 <b>অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে।</b>',
    `<blockquote>📄 <b>${service}</b>${fileStatus}</blockquote>`,
    details,
  ].join('\n\n'), fetchImpl);
}

function notifyPaidFailure(params = {}, fetchImpl = globalThis.fetch) {
  return sendNotice(serviceMessage('⚠️ <b>চার্জ হয়েছে, রিপোর্ট পাওয়া যায়নি</b>', params, '', 'কাটা হয়েছে'), fetchImpl, false);
}

// Some engines charge at Create and render later. Only the first generated
// PDF for an order should announce completion, including concurrent downloads.
async function notifyReportReady(db, { userId, orderId, engineId, serviceLabel }) {
  if (!token() || !destinationId() || !orderId) return false;
  try {
    const { rows: [order] } = await db.query(
      `UPDATE orders o
          SET data = o.data || '{"telegram_report_announced":true}'::jsonb
         FROM users u
        WHERE o.id = $1 AND o.user_id = $2 AND u.id = o.user_id
          AND o.status = 'completed' AND o.data->>'engine' = $3
          AND o.data->>'telegram_report_announced' IS DISTINCT FROM 'true'
        RETURNING u.name, u.phone, o.price`,
      [orderId, userId, engineId],
    );
    if (order) return notifySuccess({
      userName: order.name, userPhone: order.phone, serviceLabel, fee: order.price, orderId, fileReady: true,
    });
  } catch (_) {
    // Group notifications cannot fail a document download.
  }
  return false;
}

module.exports = {
  notifyOrder,
  notifyRecharge,
  notifyVerify,
  notifySuccess,
  notifyPaidFailure,
  notifyReportReady,
  maskName,
  maskPhone,
  dhakaTime,
  destinationId,
  formatMembershipWelcome,
  noticePayload,
};
