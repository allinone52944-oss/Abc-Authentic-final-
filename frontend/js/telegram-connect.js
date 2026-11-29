'use strict';

document.querySelectorAll('[data-telegram-connect]').forEach(button => {
  const status = button.closest('[data-telegram-connection]').querySelector('[data-telegram-status]');
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = 'Telegram খোলা হচ্ছে…';
    try {
      const response = await ABC.api('/telegram/link', { method: 'POST', retryNetwork: false });
      if (!response.ok) throw new Error();
      const { url: link } = await response.json();
      const url = new URL(link);
      if (url.origin !== 'https://t.me' || url.search || url.hash || !/^\/\+[A-Za-z0-9_-]{12,128}$/.test(url.pathname)) throw new Error();
      window.location.assign(url.href);
    } catch (_) {
      status.textContent = 'Telegram খোলা যায়নি। আবার চেষ্টা করুন।';
    } finally {
      button.disabled = false;
    }
  });
});
