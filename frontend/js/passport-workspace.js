(function () {
  'use strict';
  const workspace = '/api/passport/workspace';
  const initialUrl = new URL(location.href);
  if (!sessionStorage.getItem('abc_access_token') && !localStorage.getItem('abc_access_token')) {
    location.replace('/login.html?next=' + encodeURIComponent(initialUrl.pathname + initialUrl.search + initialUrl.hash));
    return;
  }

  const modes = document.querySelectorAll('[data-mode]');
  const forms = document.getElementById('passport-forms');
  const initialMode = initialUrl.searchParams.get('mode');
  const category = initialUrl.searchParams.get('category');
  if (category) document.getElementById('passport-catalog').href = '/services.html?' + new URLSearchParams({ type: 'auto', category });
  const tabs = new Map();

  function open(mode) {
    const query = mode === initialMode ? new URLSearchParams(initialUrl.search) : new URLSearchParams({ mode });
    if (category && !query.has('category')) query.set('category', category);
    const selectedUrl = workspace + '?' + query + (mode === initialMode ? initialUrl.hash : '');
    history.replaceState(history.state, '', selectedUrl);
    for (const button of modes) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    for (const [key, tab] of tabs) tab.frame.hidden = key !== mode;
    if (tabs.has(mode)) {
      tabs.get(mode).resize?.();
      return;
    }

    const frame = document.createElement('iframe');
    frame.title = mode === 'mrp' ? 'MRP পাসপোর্ট ফর্ম' : 'ই-পাসপোর্ট ফর্ম';
    const tab = { frame };
    tabs.set(mode, tab);
    let observer;
    frame.addEventListener('load', () => {
      observer?.disconnect();
      tab.resize = null;
      const content = frame.contentDocument?.querySelector('.desktop > .main');
      if (!content) return;
      tab.resize = () => {
        if (!frame.hidden) frame.style.height = Math.ceil(content.getBoundingClientRect().bottom) + 'px';
      };
      observer = new ResizeObserver(tab.resize);
      observer.observe(content);
      tab.resize();
    });
    frame.src = workspace + '/form?' + query;
    forms.append(frame);
  }

  for (const button of modes) {
    button.addEventListener('click', () => open(button.dataset.mode));
    if (button.dataset.mode === initialMode) open(initialMode);
  }
})();
