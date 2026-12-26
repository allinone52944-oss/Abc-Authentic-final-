(() => {
  'use strict';
  const endpoint = '/abc-engine/_access';
  let stream, deadline, retry;
  let leaving = false;

  function hide() {
    document.documentElement.style.visibility = 'hidden';
  }
  function stop() {
    clearTimeout(deadline);
    clearTimeout(retry);
    stream?.close();
    stream = null;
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
    // Revoking this service does not end the user's main site session.
    exit('/dashboard.html');
  }
  function watch() {
    stop();
    if (leaving) return;
    if (!localStorage.getItem('abc_refresh_token')) return logout();
    const source = stream = new EventSource(endpoint);
    function reconnect() {
      if (stream !== source) return;
      hide();
      stop();
      retry = setTimeout(watch, 3000);
    }
    deadline = setTimeout(reconnect, 32000);
    source.addEventListener('allowed', () => {
      if (stream === source) document.documentElement.style.visibility = '';
    });
    source.addEventListener('revoked', denied);
    source.addEventListener('renew', () => {
      if (stream === source) watch();
    });
    // EventSource does not expose HTTP status. Check separately on rejection.
    source.onerror = async () => {
      if (stream !== source) return;
      source.close();
      hide();
      try {
        const result = await fetch(endpoint, {
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (stream !== source) return;
        if (result.status === 403) return denied();
        if (result.status === 401) return exit('/abc-engine.html');
      } catch { /* remain hidden until the server confirms permission */ }
      reconnect();
    };
  }

  window.addEventListener('storage', event => {
    if (event.key === 'abc_refresh_token' && event.newValue === null) logout();
  });
  window.addEventListener('pagehide', () => { hide(); stop(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  window.addEventListener('offline', () => { hide(); stop(); });
  window.addEventListener('online', watch);
  function resume() {
    if (!localStorage.getItem('abc_refresh_token')) return logout();
    if (!stream || stream.readyState !== EventSource.OPEN) {
      hide();
      watch();
    }
  }
  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resume();
  });
  hide();
  watch();
})();
