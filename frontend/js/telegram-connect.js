'use strict';

const telegramWaitKey = 'abc_telegram_channel_pending';
let telegramWaitUntil = 0;
try { telegramWaitUntil = Number(sessionStorage.getItem(telegramWaitKey)) || 0; } catch (_) {}

const telegramControls = Array.from(document.querySelectorAll('[data-telegram-connect]'), button => ({
  button,
  status: button.closest('[data-telegram-connection]').querySelector('[data-telegram-status]'),
}));
let checkingTelegramMembership = false;
let telegramCheckTimer;

async function checkTelegramMembership(remaining = 5) {
  if (document.hidden || checkingTelegramMembership || telegramWaitUntil <= Date.now()) return;
  checkingTelegramMembership = true;
  clearTimeout(telegramCheckTimer);
  try {
    const response = await ABC.api('/telegram/status', { timeout: 5000, retryNetwork: false });
    if (response.ok && (await response.json()).joined === true) {
      telegramWaitUntil = 0;
      try { sessionStorage.removeItem(telegramWaitKey); } catch (_) {}
      for (const {button, status} of telegramControls) {
        status.textContent = '✓ চ্যানেলের সদস্যপদ যাচাই হয়েছে।';
        button.textContent = 'Telegram চ্যানেল খুলুন ↗';
      }
      if (!telegramControls.some(({status}) => status.getClientRects().length)) {
        ABC.showPageMsg?.('Telegram চ্যানেলের সদস্যপদ যাচাই হয়েছে।', 'ok');
      }
      return;
    }
  } catch (_) { /* Wait for Telegram or check again when the page is shown. */ }
  finally { checkingTelegramMembership = false; }

  if (remaining > 1) {
    telegramCheckTimer = setTimeout(() => checkTelegramMembership(remaining - 1), 2500);
  } else {
    for (const {status} of telegramControls) {
      status.textContent = 'চ্যানেলে যোগ দিলে সদস্যপদ যাচাই হবে।';
    }
  }
}

window.addEventListener('pageshow', () => checkTelegramMembership());
document.addEventListener('visibilitychange', () => checkTelegramMembership());

for (const {button, status} of telegramControls) {
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = 'Telegram খোলা হচ্ছে…';
    try {
      const response = await ABC.api('/telegram/link', { method: 'POST', retryNetwork: false });
      if (!response.ok) throw new Error();
      const { url: link, joined } = await response.json();
      const url = new URL(link);
      if (url.origin !== 'https://t.me' || url.search || url.hash || !/^\/\+[A-Za-z0-9_-]{12,128}$/.test(url.pathname)) throw new Error();
      if (joined !== true) {
        telegramWaitUntil = Date.now() + 15 * 60 * 1000;
        try { sessionStorage.setItem(telegramWaitKey, String(telegramWaitUntil)); } catch (_) {}
      }
      window.location.assign(url.href);
    } catch (_) {
      status.textContent = 'Telegram খোলা যায়নি। আবার চেষ্টা করুন।';
    } finally {
      button.disabled = false;
    }
  });
}
