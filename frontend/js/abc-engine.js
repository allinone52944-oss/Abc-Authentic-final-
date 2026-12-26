(() => {
  'use strict';
  const status = document.getElementById('launchStatus');
  const retry = document.getElementById('launchRetry');

  // Existing tabs may predate the engine's scoped cookie. Use the normal
  // site token rotation once, never an upstream credential in this page.
  async function launch() {
    if (retry.disabled) return;
    retry.disabled = true;
    retry.hidden = true;
    status.textContent = 'ABC Engine খুলছে…';
    try {
      if (!localStorage.getItem('abc_refresh_token')) {
        location.replace('/login.html?next=' + encodeURIComponent('/abc-engine/'));
        return;
      }
      if (await ABC.refreshAccess()) {
        location.replace('/abc-engine/');
        return;
      }
      if (!localStorage.getItem('abc_refresh_token')) {
        location.replace('/login.html?next=' + encodeURIComponent('/abc-engine/'));
        return;
      }
    } catch { /* allow a retry on connection failure */ }
    status.textContent = 'ABC Engine খোলা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।';
    retry.disabled = false;
    retry.hidden = false;
  }
  retry.addEventListener('click', launch);
  launch();
})();
