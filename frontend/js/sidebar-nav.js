/* Sidebar presentation + keyboard access. Keeps original onclick handlers; logout reuses the existing endpoint. */
(function () {
  'use strict';
  var MAIN = ['ড্যাশবোর্ড','সকল সেবা','অর্ডার','ইতিহাস','ওয়ালেট','প্রোফাইল','এডমিন কন্ট্রোল'];
  function label(n) { return (n.textContent || '').trim(); }

  const modes = [
    { key: 'auto', title: 'স্বয়ংক্রিয় সেবা', detail: 'নিজেই সেবা নিন' },
    { key: 'manual', title: 'অর্ডার সেবা', detail: 'টিম কাজটি করে দেবে' },
  ];
  const bySerial = (a, b) => (a.serial ?? Infinity) - (b.serial ?? Infinity);

  function serviceItem(service, selected) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.className = 'service-sidebar-link';
    link.href = window.ServiceNavigation.destination(service);
    if (service.engine_id === 'abc-engine' && service.open === true) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    const name = document.createElement('span');
    name.textContent = service.name_bn || service.name;
    link.append(name);
    if (service.open === false) {
      const status = document.createElement('span');
      status.className = 'service-sidebar-closed';
      status.textContent = 'বন্ধ';
      link.append(status);
    } else if (typeof service.price === 'number' && Number.isFinite(service.price)) {
      const price = document.createElement('span');
      price.className = 'service-sidebar-price';
      const amount = service.price.toLocaleString('bn-BD');
      price.textContent = (service.passportGroup || service.engine_id === 'nid-auto-server-copy') ? 'ধরনভেদে ফি'
        : (service.manual_birth_group ? 'শুরু ৳' : '৳') + amount;
      link.append(price);
    }
    if (service.id === selected || service.passportServiceIds?.includes(selected)) link.setAttribute('aria-current', 'page');
    item.append(link);
    return item;
  }

  // Separate disclosures let users keep any number of categories open.
  function rememberDisclosure(details, id) {
    const key = 'abc.sidebar.collapsed.v1.' + id;
    let collapsed = false;
    try { collapsed = window.localStorage.getItem(key) === '1'; } catch {}
    details.open = !collapsed;
    details.addEventListener('toggle', () => {
      if (details.open === !collapsed) return;
      collapsed = !details.open;
      try {
        if (collapsed) window.localStorage.setItem(key, '1');
        else window.localStorage.removeItem(key);
      } catch {}
    });
  }

  function renderCategories(list, services, selected) {
    const groups = new Map();
    for (const service of services) {
      const key = service.category_id || 'uncategorized';
      if (!groups.has(key)) groups.set(key, {
        name: service.category_name_bn || service.category_name || 'অন্যান্য সেবা',
        serial: service.category_serial ?? Infinity,
        services: [],
      });
      groups.get(key).services.push(service);
    }
    list.replaceChildren();
    list.classList.add('service-sidebar-groups');
    for (const [category, group] of [...groups].sort((a, b) => a[1].serial - b[1].serial)) {
      const item = document.createElement('li');
      const details = document.createElement('details');
      details.className = 'service-disclosure service-sidebar-category';
      rememberDisclosure(details, 'category.' + category);
      const summary = document.createElement('summary');
      summary.textContent = group.name;
      const children = document.createElement('ul');
      for (const service of group.services.sort(bySerial)) {
        children.append(serviceItem(service, selected));
      }
      details.append(summary, children);
      item.append(details);
      list.append(item);
    }
  }

  function buildModes(root) {
    root.classList.add('service-sidebar-modes');
    const panels = modes.map(mode => {
      const details = document.createElement('details');
      details.className = 'service-disclosure service-sidebar-mode';
      details.dataset.mode = mode.key;
      rememberDisclosure(details, 'mode.' + mode.key);
      const summary = document.createElement('summary');
      const copy = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = mode.title;
      const detail = document.createElement('small');
      detail.textContent = mode.detail;
      copy.append(title, detail);
      const count = document.createElement('span');
      count.className = 'service-sidebar-count';
      count.hidden = true;
      summary.append(copy, count);
      const list = document.createElement('ul');
      list.className = 'service-sidebar-groups';
      list.setAttribute('aria-label', mode.title);
      details.append(summary, list);
      root.append(details);
      return { ...mode, details, list, count };
    });

    // One same-tab handoff of menu fields only, while the live catalog loads.
    const key = 'abc.sidebar.transfer.v1';
    root.addEventListener('click', e => {
      const a = e.target.closest('a');
      const mobile = !!root.closest('#mobileServiceMenu') && root.clientWidth > 0;
      const nav = mobile ? root : root.closest('.sidebar nav');
      if (!nav?.clientWidth || !a || a.target || a.origin !== location.origin ||
          e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      try {
        const fields = 'id type engine_id open serial category_id category_serial category_name_bn category_name name name_bn price manual_birth_group'.split(' ');
        const rows = panels.catalog.map(row => Object.fromEntries(fields.map(k => [k, row[k]])));
        sessionStorage.setItem(key, JSON.stringify({ rows, to: a.href, time: Date.now(),
          mobile, top: nav.scrollTop, y: a.getBoundingClientRect().top }));
      } catch {}
    });
    try {
      const saved = JSON.parse(sessionStorage.getItem(key));
      sessionStorage.removeItem(key);
      if (saved && saved.to === location.href && Date.now() - saved.time < 15000 &&
          root.closest('.sidebar nav') && !!saved.mobile === matchMedia('(max-width: 1023px)').matches) {
        if (saved.mobile) panels.mobileTop = saved.top;
        fillModes(panels, saved.rows, saved);
      }
    } catch {}
    return panels;
  }

  function fillModes(panels, services, saved) {
    const nav = panels[0].details.closest?.('.sidebar nav');
    const menu = panels[0].details.parentElement;
    const mobile = menu?.closest('#mobileServiceMenu') && menu.clientWidth;
    const mobileTop = panels.mobileTop ?? (mobile ? menu.scrollTop : 0);
    const top = saved?.top ?? nav?.scrollTop;
    panels.catalog = services;
    const query = new URLSearchParams(location.search);
    const selected = query.get('service') || (location.pathname === '/service-detail.html' ? query.get('id') : null);
    const grouped = window.ServiceNavigation.groupPassport(services);
    for (const panel of panels) {
      const items = grouped.filter(service => window.ServiceNavigation.isManual(service) === (panel.key === 'manual'));
      panel.count.textContent = items.length.toLocaleString('bn-BD');
      panel.count.hidden = false;
      if (panel.key === 'auto') renderCategories(panel.list, items, selected);
      else panel.list.replaceChildren(...items.sort(bySerial).map(service => serviceItem(service, selected)));
      if (!items.length) {
        const empty = document.createElement('li');
        empty.className = 'service-sidebar-message';
        empty.textContent = 'এখন কোনো সেবা নেই।';
        panel.list.append(empty);
        continue;
      }
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.className = 'service-sidebar-all';
      link.href = window.ServiceNavigation.catalogHref(panel.key);
      link.textContent = 'সব ' + panel.title + ' →';
      if (location.pathname === '/services.html' && query.get('type') === panel.key &&
          !query.has('category') && !query.has('q')) link.setAttribute('aria-current', 'page');
      item.append(link);
      panel.list.append(item);
    }
    if (mobile) {
      menu.scrollTop = mobileTop;
      delete panels.mobileTop;
    } else if (!saved?.mobile && nav?.clientWidth) {
      nav.scrollTop = top;
      if (saved) {
        const active = [...nav.querySelectorAll('a')].find(a => a.href === saved.to);
        if (active) nav.scrollTop += active.getBoundingClientRect().top - saved.y;
      }
    }
  }

  window.ServiceSidebar = { buildModes, fillModes };

  function mobileMenu(root, panels, load) {
    const tab = [...document.querySelectorAll('.m-tabbar .m-tab')].find(n => label(n) === 'সেবা');
    if (!tab) return;
    const narrow = matchMedia('(max-width: 1023px)');
    const slot = document.createComment('service menu');
    root.before(slot);
    const dock = document.createElement('nav');
    dock.id = 'mobileServiceMenu';
    dock.className = 'service-dock';
    dock.setAttribute('aria-label', 'সেবা মেনু');
    dock.hidden = true;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'গুটিয়ে রাখুন ×';
    const directory = document.createElement('a');
    directory.href = '/services.html';
    directory.textContent = 'সকল সেবা';
    dock.append(directory, close);
    document.body.append(dock);
    const work = document.querySelector('body > .desktop');
    let lastTop = panels.mobileTop ?? 0;
    function show(open) {
      if (!dock.hidden) lastTop = root.scrollTop;
      const pageTop = open ? window.scrollY : work?.scrollTop;
      dock.hidden = !open;
      document.body.classList.toggle('has-service-dock', open);
      tab.setAttribute('aria-expanded', String(open));
      if (!open) {
        slot.after(root);
        if (work) window.scrollTo({ top: pageTop, behavior: 'instant' });
        return;
      }
      if (work) {
        window.scrollTo({ top: 0, behavior: 'instant' });
        work.scrollTop = pageTop;
      }
      dock.append(root);
      panels.mobileTop = lastTop;
      root.scrollTop = lastTop;
      if (panels.catalog) delete panels.mobileTop;
      load();
    }
    tab.setAttribute('aria-controls', dock.id);
    tab.addEventListener('click', e => {
      if (!narrow.matches || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      show(dock.hidden);
    }, true);
    close.onclick = () => { show(false); tab.focus({ preventScroll: true }); };
    document.addEventListener('keydown', e => {
      if (!dock.hidden && e.key === 'Escape') close.click();
    });
    // Do not move focus away from a field when the keyboard opens.
    document.addEventListener('focusin', e => {
      if (!dock.hidden && !dock.contains(e.target) &&
          e.target.matches('input, textarea, select, [contenteditable="true"]')) show(false);
    });
    narrow.addEventListener('change', () => { if (!narrow.matches) show(false); });
    if (panels.mobileTop != null && narrow.matches) show(true);
    else tab.setAttribute('aria-expanded', 'false');
  }

  function mountCategories(bar) {
    if (!window.ABC || !window.ServiceNavigation || bar.querySelector('#serviceMenu')) return;
    const entry = [...bar.querySelectorAll('.side-link')].find(node => label(node) === 'সকল সেবা');
    if (!entry) return;
    const root = document.createElement('div');
    (entry.closest('details.service-disclosure') || entry).replaceWith(root);
    const panels = buildModes(root);
    // The dashboard already requests its catalog after authentication.
    if (document.body.classList.contains('flagship-dashboard')) {
      mobileMenu(root, panels, () => {});
      window.ServiceSidebar.setCatalog = services => fillModes(panels, services);
      if (window.dashboardSidebarCatalog) window.ServiceSidebar.setCatalog(window.dashboardSidebarCatalog);
      return;
    }
    const desktop = matchMedia('(min-width: 1024px)');
    let loaded = false;
    let loading = false;

    async function load() {
      if (loaded || loading) return;
      loading = true;
      const statuses = panels.map(({ list }) => {
        const status = document.createElement('li');
        status.className = 'service-sidebar-message';
        status.textContent = 'সেবার তালিকা লোড হচ্ছে…';
        status.setAttribute('role', 'status');
        if (!panels.catalog) list.replaceChildren(status);
        return status;
      });
      try {
        const response = await ABC.api('/services');
        if (response.status === 401) {
          panels.forEach(({list}, i) => list.replaceChildren(statuses[i]));
          for (const status of statuses) {
            const login = document.createElement('a');
            login.textContent = 'আবার লগইন করুন';
            login.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
            status.replaceChildren(login);
          }
          return;
        }
        if (!response.ok) throw new Error();
        const { services } = await response.json();
        if (!Array.isArray(services) || services.some(service => !service?.id)) throw new Error();
        fillModes(panels, services);
        loaded = true;
      } catch (_) {
        panels.forEach(({list}, i) => list.replaceChildren(statuses[i]));
        for (const status of statuses) {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.textContent = 'আবার চেষ্টা করুন';
          retry.addEventListener('click', load);
          status.replaceChildren(retry);
        }
      } finally {
        loading = false;
      }
    }
    function loadVisibleMenu() {
      if (desktop.matches && panels.some(panel => panel.details.open)) load();
    }
    for (const panel of panels) panel.details.addEventListener('toggle', loadVisibleMenu);
    mobileMenu(root, panels, load);
    desktop.addEventListener('change', loadVisibleMenu);
    loadVisibleMenu();
  }

  function mount() {
    var bar = document.querySelector('.sidebar');
    if (!bar) return;
    document.querySelectorAll('.sidebar .side-link, .m-tabbar .m-tab').forEach(node => {
      if (label(node) === 'অর্ডার') node.remove();
    });
    if (location.pathname === '/order-create.html' || location.pathname === '/order-status.html') {
      const tab = [...document.querySelectorAll('.m-tabbar .m-tab')].find(node => label(node) === 'সেবা');
      tab?.classList.add('on');
      tab?.setAttribute('aria-current', 'page');
    }
    mountCategories(bar);
    bar.querySelectorAll('.side-link').forEach(function (n) {
      var name = label(n);
      if (n.classList.contains('on')) n.setAttribute('aria-current', 'page');
      if (MAIN.indexOf(name) === -1) n.classList.add('side-sub');
      if (!n.getAttribute('onclick')) return;
      n.tabIndex = 0; n.setAttribute('role', 'link');
      n.addEventListener('keydown', function (e) {
        if (e.target === n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); n.click(); }
      });
    });
    if (!document.getElementById('logoutBtn') && !bar.querySelector('.side-logout') && window.ABC) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'side-logout'; b.textContent = '⏻ লগআউট';
      b.onclick = async function () {
        try { await ABC.api('/auth/logout', { method: 'POST', body: { refresh_token: localStorage.getItem('abc_refresh_token') } }); } catch (e) {}
        ABC.clearTokens(); location.href = '/login.html';
      };
      bar.appendChild(b);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
