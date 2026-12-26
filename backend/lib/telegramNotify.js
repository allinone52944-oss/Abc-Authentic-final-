'use strict';

// Channel notifications. Only masked customer data and abbreviated order
// references leave the site. Configuration is read from TELEGRAM_BOT_TOKEN,
// TELEGRAM_CHAT_ID and TELEGRAM_ANIMATED_STICKER_ID at send time.
const SEND_TIMEOUT_MS = 5000;
const SITE = 'https://abc-authentic.store';
const actions = {
  services: { text: '✦ সকল সেবা দেখুন ↗', url: SITE + '/services.html', style: 'success' },
  orders: { text: 'অর্ডার দেখুন ↗', url: SITE + '/orders.html', style: 'success' },
  history: { text: 'সেবার ইতিহাস দেখুন ↗', url: SITE + '/history.html', style: 'success' },
  transactions: { text: 'লেনদেনের ইতিহাস দেখুন ↗', url: SITE + '/wallet.html#walletHistory', style: 'success' },
};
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

function formatReference(orderId) {
  const raw = String(orderId ?? '').trim();
  if (!raw) return '';
  const reference = raw.length > 8 ? raw.slice(0, 8) + '…' : raw;
  return `<code>#${escapeHtml(reference)}</code>`;
}

function noticeRow(icon, title, value) {
  return `${icon} <b>${title}</b> · ${value}`;
}

function timeRow() {
  return noticeRow('🕒', 'সময়', `<i>${dhakaTime()} · ঢাকা</i>`);
}

function formatNotice(headline, summary, fields = []) {
  return [
    '<b>ALL IN ONE</b>\n' + headline,
    '<blockquote>' + summary.filter(Boolean).join('\n') + '</blockquote>',
    [...fields.filter(Boolean), timeRow()].join('\n'),
  ].join('\n\n');
}

function customerDetails(params, referenceLabel) {
  const customer = noticeRow('👤', 'গ্রাহক', `<b>${maskName(params.userName)}</b> · ${maskPhone(params.userPhone)}`);
  const reference = formatReference(params.orderId);
  return [customer, reference && noticeRow('🧾', referenceLabel, reference)];
}

function formatMembershipWelcome(memberId) {
  return formatNotice('✅ <b>সদস্যপদ যাচাই সম্পন্ন</b>', [
    noticeRow('👤', 'স্বাগতম', `<a href="tg://user?id=${memberId}">নতুন সদস্য</a>`),
    'সেবার আপডেট এই চ্যানেলেই পাবেন।',
  ]);
}

function noticePayload(text, action = actions.services) {
  return {
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[action]] },
  };
}

function serviceMessage(headline, params, referenceLabel, amountTitle = 'ফি') {
  const amount = formatAmount(params.fee);
  return formatNotice(headline, [
    noticeRow('📌', 'সেবা', label(params.serviceLabel, 'ডিজিটাল সেবা')),
    amount && noticeRow('💳', amountTitle, amount),
  ], customerDetails(params, referenceLabel));
}

async function postTelegram(method, body, fetchImpl) {
  const tok = token();
  const chatId = destinationId();
  if (!tok || !chatId) {
    console.warn('[telegram-notify] skipped', method, 'missing configuration');
    return false;
  }
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${tok}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, ...body }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res?.ok) {
      console.warn('[telegram-notify] rejected', method, Number(res?.status) || 0);
      return false;
    }
    if (method === 'sendMessage') console.info('[telegram-notify] accepted', method);
    return true;
  } catch (error) {
    // Provider errors can contain the request URL. Log only the outcome.
    const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? 'timeout' : 'network-error';
    console.warn('[telegram-notify] failed', method, reason);
    return false;
  }
}

async function sendNotice(text, fetchImpl, action, withSticker = true) {
  const sent = await postTelegram('sendMessage', noticePayload(text, action), fetchImpl);
  const fileId = sent && withSticker && stickerId();
  if (fileId) await postTelegram('sendSticker', { sticker: fileId, disable_notification: true }, fetchImpl);
  return sent;
}

function notifyOrder(params = {}, fetchImpl = globalThis.fetch) {
  return sendNotice(serviceMessage('🛍️ <b>নতুন অর্ডার গ্রহণ করা হয়েছে</b>', params, 'অর্ডার'), fetchImpl, actions.orders);
}

function notifyVerify(params = {}, fetchImpl = globalThis.fetch) {
  const amount = formatAmount(params.fee);
  const text = formatNotice('🛡️ <b>যাচাই সফল</b>', [
    noticeRow('📌', 'সেবা', label(params.type, 'যাচাই')),
    amount && noticeRow('💳', 'ফি', amount),
  ], customerDetails(params, 'রেফারেন্স'));
  return sendNotice(text, fetchImpl, actions.history);
}

function notifyManualCharge(params = {}, fetchImpl = globalThis.fetch) {
  return sendNotice(
    serviceMessage('📝 <b>হাতে পূরণ করা সনদের চার্জ সম্পন্ন</b>', params, 'রেফারেন্স'),
    fetchImpl, actions.history
  );
}

function notifySuccess(params = {}, fetchImpl = globalThis.fetch) {
  const service = label(params.serviceLabel, 'ডিজিটাল সেবা');
  const fileStatus = params.fileReady === true ? 'ফাইল ডাউনলোডের জন্য প্রস্তুত' : '';
  const reference = formatReference(params.orderId);
  const amount = formatAmount(params.fee);
  const details = [
    noticeRow('👤', 'গ্রাহক', maskName(params.userName)),
    reference && noticeRow('🧾', 'রেফারেন্স', reference),
    amount && noticeRow('💳', 'ফি', amount),
  ].filter(Boolean).join('\n');
  const result = [
    `📄 <b>${service}</b>`,
    '✅ <b>অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে।</b>',
    fileStatus,
  ].filter(Boolean).join('\n');

  return sendNotice([
    '✦ <b>ALL IN ONE</b> · স্বয়ংক্রিয় সেবা',
    result,
    `<blockquote>${details}</blockquote>\n${timeRow()}`,
  ].join('\n\n'), fetchImpl, params.transactionHistory ? actions.transactions : actions.history);
}

function notifyPaidFailure(params = {}, fetchImpl = globalThis.fetch) {
  return sendNotice(serviceMessage('⚠️ <b>চার্জ হয়েছে, রিপোর্ট পাওয়া যায়নি</b>', params, 'রেফারেন্স', 'কাটা হয়েছে'), fetchImpl, actions.history, false);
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
  notifyVerify,
  notifyManualCharge,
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
