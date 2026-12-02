(function () {
  'use strict';
  const workspace = '/api/passport/workspace';
  const formLoadTimeoutMs = 15000;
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
    for (const [key, tab] of tabs) tab.panel.hidden = key !== mode;
    if (tabs.has(mode)) {
      tabs.get(mode).resize?.();
      return;
    }

    const panel = document.createElement('section');
    const message = document.createElement('p');
    message.className = 'passport-form-status';
    message.setAttribute('role', 'status');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'passport-form-retry';
    retry.textContent = 'আবার চেষ্টা করুন';
    const frame = document.createElement('iframe');
    frame.title = mode === 'mrp' ? 'MRP পাসপোর্ট ফর্ম' : 'ই-পাসপোর্ট ফর্ম';
    const tab = { panel };
    tabs.set(mode, tab);
    const source = workspace + '/form?' + query;
    let observer;
    let loadTimer;

    function showLoadProblem(text) {
      message.textContent = text;
      retry.hidden = false;
    }

    function load() {
      message.hidden = false;
      message.textContent = 'ফর্ম লোড হচ্ছে…';
      retry.hidden = true;
      frame.hidden = true;
      frame.src = source;
      clearTimeout(loadTimer);
      loadTimer = setTimeout(() => {
        showLoadProblem('ফর্ম লোড হতে বেশি সময় লাগছে।');
      }, formLoadTimeoutMs);
    }

    frame.addEventListener('load', () => {
      clearTimeout(loadTimer);
      observer?.disconnect();
      tab.resize = null;
      const content = frame.contentDocument?.querySelector('.desktop > .main');
      if (!content) {
        showLoadProblem('ফর্ম লোড হয়নি।');
        return;
      }
      message.hidden = true;
      retry.hidden = true;
      frame.hidden = false;
      tab.resize = () => {
        if (!panel.hidden) frame.style.height = Math.ceil(content.getBoundingClientRect().bottom) + 'px';
      };
      observer = new ResizeObserver(tab.resize);
      observer.observe(content);
      tab.resize();
    });

    retry.addEventListener('click', load);
    load();
    panel.append(message, retry, frame);
    forms.append(panel);
  }

  for (const button of modes) {
    button.addEventListener('click', () => open(button.dataset.mode));
    if (button.dataset.mode === initialMode) open(initialMode);
  }
})();
