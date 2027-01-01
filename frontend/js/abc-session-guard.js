(() => {
  'use strict';
  const endpoint = '/abc-engine/_access';
  let stream, timer, pending;
  let leaving = false;

  function hide() {
    document.documentElement.style.visibility = 'hidden';
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    stream?.close();
    stream = null;
    pending?.abort();
    pending = null;
  }

  function exit(url) {
    if (leaving) return;
    leaving = true;
    hide();
    stop();
    document.documentElement.replaceChildren();
    location.replace(url);
  }

  function logout() {
    sessionStorage.removeItem('abc_access_token');
    exit('/login.html');
  }

  function denied() {
    exit('/dashboard.html');
  }

  async function poll() {
    stop();
    if (leaving) return;
    if (!localStorage.getItem('abc_refresh_token')) return logout();
    const controller = pending = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const result = await fetch(endpoint, {
        cache: 'no-store', redirect: 'error', signal: controller.signal,
      });
      if (pending !== controller) return;
      if (result.status === 403) return denied();
      if (result.status === 401) return exit('/abc-engine.html');
      if (result.status === 204) document.documentElement.style.visibility = '';
      else hide();
    } catch {
      if (pending === controller) hide();
    } finally {
      clearTimeout(timeout);
      if (pending === controller) {
        pending = null;
        timer = setTimeout(poll, 3000);
      }
    }
  }

  function watch() {
    stop();
    if (leaving) return;
    if (!localStorage.getItem('abc_refresh_token')) return logout();
    let source;
    try {
      source = stream = new EventSource(endpoint);
    } catch {
      // Older mobile browsers and in-app browsers can block streaming.
      poll();
      return;
    }
    timer = setTimeout(poll, 4500);
    source.addEventListener('allowed', () => {
      if (stream !== source) return;
      clearTimeout(timer);
      document.documentElement.style.visibility = '';
      timer = setTimeout(poll, 32000);
    });
    source.addEventListener('revoked', () => {
      if (stream === source) denied();
    });
    source.addEventListener('renew', () => {
      if (stream === source) watch();
    });
    source.onerror = () => {
      if (stream !== source) return;
      hide();
      poll();
    };
  }

  window.addEventListener('storage', event => {
    if (event.key === 'abc_refresh_token' && event.newValue === null) logout();
  });
  window.addEventListener('pagehide', () => { hide(); stop(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted) watch();
  });
  window.addEventListener('offline', () => { hide(); stop(); });
  window.addEventListener('online', watch);
  function resume() {
    if (leaving) return;
    if (!localStorage.getItem('abc_refresh_token')) return logout();
    if (!stream && !pending) {
      hide();
      if (timer) poll();
      else watch();
    }
  }

  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resume();
  });
  // Keep private content hidden until authorization, but show progress on slow links.
  if (document.createElement) {
    const style = document.createElement('style');
    style.textContent = 'html[style*="visibility: hidden"]::before{content:"ABC Engine · সংযোগ যাচাই হচ্ছে…";visibility:visible;position:fixed;inset:0;display:grid;place-items:center;background:#f9faf6;color:#104d40;font:600 16px system-ui;z-index:2147483647}';
    document.head.append(style);
  }
  hide();
  watch();
})();
