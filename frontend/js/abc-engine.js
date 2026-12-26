(() => {
  'use strict';
  const status = document.getElementById('launchStatus');
  const retry = document.getElementById('launchRetry');
  const entry = '/abc-engine/';
  const hasSession = () => Boolean(localStorage.getItem('abc_refresh_token'));
  const login = () => location.replace('/login.html?next=' + encodeURIComponent(entry));

  async function checkAccess() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    try {
      const response = await fetch(entry + '_access', {
        cache: 'no-store', redirect: 'error', signal: controller.signal,
      });
      return response.status;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function launch() {
    if (retry.disabled) return;
    retry.disabled = true;
    retry.hidden = true;
    status.textContent = 'ABC Engine খুলছে…';
    try {
      if (!hasSession()) return login();
      let code = await checkAccess();
      // Most users already have a session for this path. Rotate only after the
      // server says the scoped session is missing or stale, then check once again.
      if (code === 401 && await ABC.refreshAccess()) code = await checkAccess();
      if (!hasSession()) return login();
      if (code === 204) return location.replace(entry);
      if (code === 403) {
        status.textContent = 'ABC Engine ব্যবহারের অনুমতি নেই বা সেবাটি এখন বন্ধ। অ্যাডমিনের সঙ্গে যোগাযোগ করুন।';
      } else {
        status.textContent = 'ABC Engine খোলা যায়নি। আবার চেষ্টা করুন।';
      }
    } catch {
      status.textContent = 'ABC Engine-এর সঙ্গে সংযোগ হয়নি। আবার চেষ্টা করুন।';
    }
    retry.disabled = false;
    retry.hidden = false;
  }

  retry.addEventListener('click', launch);
  launch();
})();
