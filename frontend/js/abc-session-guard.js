(() => {
  'use strict';
  function exit() {
    document.documentElement.replaceChildren();
    sessionStorage.removeItem('abc_access_token');
    location.replace('/login.html');
  }
  window.addEventListener('storage', event => {
    if (event.key === 'abc_refresh_token' && event.newValue === null) exit();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  window.addEventListener('pagehide', () => {
    document.documentElement.style.visibility = 'hidden';
  });
  function check() {
    if (!localStorage.getItem('abc_refresh_token')) exit();
  }
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) check();
  });
  check();
})();
