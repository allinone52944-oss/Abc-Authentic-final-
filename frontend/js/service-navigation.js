/* Customer catalog navigation and entry checks. Engine forms own execution. */
(function () {
  'use strict';
  const passportRoutes = Object.freeze({
    workspace: '/api/passport/workspace',
    form: '/api/passport/workspace/form',
  });
  const passportModes = Object.freeze({ mrp: 'passport', epassport: 'epassport' });
  const legacyPassportPages = Object.freeze({ passport: '/passport.html', epassport: '/epassport.html' });
  const enginePages = Object.freeze({
    'abc-engine': '/abc-engine/',
    'auto-tin': '/auto-tin.html',
    'bdris-apply': '/bdris-apply.html',
    'birth-verify': '/birth-verify.html',
    'birth-final': '/birth-final.html',
    'death-final': '/death-final.html',
    'epassport': passportRoutes.workspace + '?mode=epassport',
    'nid-replica': '/nid-replica.html',
    'nid-auto-server-copy': '/nid-auto-server-copy.html',
    'nid-server-report': '/nid-server-report.html',
    'nid-smart-card': '/nid-smart-card.html',
    'passport': passportRoutes.workspace + '?mode=mrp',
    'qr-photo-verify': '/qr-photo-verify.html',
  });

  function detailHref(service) {
    return '/service-detail.html?id=' + encodeURIComponent(service.id);
  }

  function isManual(service) {
    return service?.type === 'manual' && !String(service.engine_id || '').trim();
  }

  function catalogHref(type, category) {
    const params = new URLSearchParams();
    if (type) params.set('type', type);
    if (category) params.set('category', category);
    return '/services.html' + (params.size ? '?' + params : '');
  }

  function groupPassport(services) {
    const passport = services.filter(service => Object.hasOwn(legacyPassportPages, service.engine_id));
    if (passport.length === 0) return services;
    const first = passport[0];
    const grouped = {
      ...first,
      name: 'Passport Services',
      name_bn: 'পাসপোর্ট সেবা',
      icon: '🛂',
      open: passport.some(service => service.open === true),
      featured: passport.some(service => service.featured),
      passportGroup: true,
      passportSearch: passport.map(service => [service.name, service.name_bn].join(" ")).join(" "),
      passportServiceIds: passport.map(service => service.id),
    };
    return services.flatMap(service => service === first ? [grouped] : passport.includes(service) ? [] : [service]);
  }

  function useSameTab() {
    return window.matchMedia?.('(pointer: coarse), (max-width: 767px)').matches === true;
  }

  function destination(service) {
    if (service.passportGroup) {
      return passportRoutes.workspace + (service.category_id ? '?' + new URLSearchParams({ category: service.category_id }) : '');
    }
    if (service.engine_id === 'abc-engine' && service.open === true) return enginePages['abc-engine'];
    const context = new URLSearchParams({
      service: service.id, flow: 'directory', category: service.category_id || 'uncategorized',
    });
    if (isManual(service)) {
      return '/order-create.html?' + context;
    }
    if (service.open !== true) return detailHref(service);
    if (!Object.hasOwn(enginePages, service.engine_id)) return detailHref(service);
    const page = enginePages[service.engine_id];
    return page + (page.includes('?') ? '&' : '?') + context;
  }

  function launchAttributes(service) {
    return service.engine_id === 'abc-engine' && service.open === true && !useSameTab()
      ? ' target="_blank" rel="noopener noreferrer"' : '';
  }

  window.ServiceNavigation = { destination, isManual, catalogHref, mountHistory, groupPassport, launchAttributes };

  function enhance() {
    document.querySelectorAll('.svc-card[onclick],.cat-card[onclick],.svc2[onclick],.back-nav[onclick]').forEach(function (node) {
      if (node.dataset.keyboardReady) return;
      node.dataset.keyboardReady = 'true'; node.tabIndex = 0;
      node.setAttribute('role', 'link');
      node.addEventListener('keydown', function (event) {
        if (event.target !== node || event.key !== 'Enter') return;
        event.preventDefault(); node.click();
      });
    });
  }

  async function customerApi(path) {
    if (window.ABC?.api) return window.ABC.api(path, { timeout: 12000 });
    // BDRIS application has its own shared token and refresh coordinator.
    const fetchAuthorized = () => fetch('/api' + path, {
      headers: { Authorization: 'Bearer ' + window.getToken() },
      ...(typeof AbortSignal.timeout === 'function' ? {signal: AbortSignal.timeout(12000)} : {}),
    });
    if (window.bdrisSessionReady) {
      const state = await window.bdrisSessionReady;
      if (state !== 'ok') throw new Error('Session check unavailable');
    }
    const response = await fetchAuthorized();
    if (response.status !== 401) return response;
    const state = await window.refreshAccessToken();
    if (state === 'transient') throw new Error('Session check unavailable');
    return state === 'ok' ? fetchAuthorized() : response;
  }

  function mountHistory(workspace, id) {
    if (!workspace || !id || workspace.querySelector('.directory-work-history')) return;
    const panel = document.createElement('section');
    panel.className = 'directory-work-history';
    panel.id = 'serviceWorkHistory';
    panel.innerHTML = '<header><h2>এই সেবায় আমার কাজ</h2><button type="button" class="history-action">হালনাগাদ</button></header>' +
      '<p role="status"></p><table class="directory-history-table" role="table" aria-label="এই সেবায় আমার কাজ" hidden>' +
      '<thead role="rowgroup"><tr role="row"><th scope="col">কাজ</th><th scope="col">রেফারেন্স</th><th scope="col">তারিখ</th><th scope="col">ফাইল</th></tr></thead>' +
      '<tbody role="rowgroup"></tbody></table>';
    workspace.append(panel);
    const refresh = panel.querySelector('button');
    const message = panel.querySelector('p');
    const table = panel.querySelector('table');
    const list = table.querySelector('tbody');
    let fingerprint;
    let timer;
    let visibleCount = 6;
    let rows = [];
    const more = document.createElement('button');
    more.className = 'history-action';
    more.type = 'button';
    more.textContent = 'আরও দেখুন';
    more.hidden = true;
    panel.append(more);

    function render() {
      list.replaceChildren();
      table.hidden = rows.length === 0;
      for (const item of rows.slice(0, visibleCount)) {
        const row = document.createElement('tr');
        row.setAttribute('role', 'row');
        const [work, reference, date, files] = ['কাজ', 'রেফারেন্স', 'তারিখ', 'ফাইল'].map(label => {
          const cell = document.createElement('td');
          cell.setAttribute('role', 'cell');
          cell.dataset.label = label;
          row.append(cell);
          return cell;
        });
        const heading = document.createElement('strong');
        heading.textContent = item.subject_name || item.title;
        work.append(heading);
        const ref = document.createElement('span');
        ref.className = 'history-reference';
        ref.textContent = item.reference_tail ? '•••• ' + item.reference_tail : '#' + String(item.id).slice(0, 8);
        reference.append(ref);
        const time = new Date(item.created_at);
        date.textContent = Number.isFinite(time.getTime()) ? time.toLocaleString('bn-BD', {
          timeZone: 'Asia/Dhaka', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        }) : '—';
        const failure = item.tin_failure || item.premium_failure;
        if (failure || (item.status === 'failed' && item.subject_name)) {
          const detail = document.createElement('small');
          detail.className = 'history-row-note';
          detail.textContent = !failure ? 'যাচাই ব্যর্থ' : failure.refunded ? 'রিপোর্ট পাওয়া যায়নি। চার্জ ফেরত দেওয়া হয়েছে।'
            : 'রিপোর্ট পাওয়া যায়নি। চার্জ কাটা হয়েছে ৳' + Number(failure.chargedAmount).toLocaleString('bn-BD') + '।';
          work.append(detail);
        }
        const actions = document.createElement('div');
        actions.className = 'history-file-actions';
        const documents = (item.documents || []).filter(doc =>
          typeof doc?.url === 'string' && /^\/(?:api\/)?(?:orders|manual|engine-jobs|bdris-apply)\//.test(doc.url)
        );
        for (const [index, doc] of documents.entries()) {
          const path = doc.url.replace(/^\/api\//, '/');
          const filename = doc.originalname || doc.filename || 'delivery';
          const variant = /(?:^|[-_ .])v([12])(?:[-_ .]|$)/i.exec(filename);
          const download = document.createElement('button');
          download.className = 'history-action history-action--file';
          download.type = 'button';
          download.textContent = variant ? 'PDF V' + variant[1]
            : (/\.pdf$/i.test(filename) ? 'PDF' : 'ফাইল') +
              (documents.length > 1 ? ' ' + (index + 1).toLocaleString('bn-BD') : ' ডাউনলোড');
          download.title = filename;
          download.setAttribute('aria-label', 'ডাউনলোড করুন · ' + filename);
          download.addEventListener('click', async () => {
            download.disabled = true;
            message.textContent = '';
            try {
              const response = await customerApi(path);
              if (!response.ok || /(?:text\/html|application\/json)/i.test(response.headers.get('content-type') || '')) throw new Error();
              const href = URL.createObjectURL(await response.blob());
              const link = document.createElement('a');
              link.href = href;
              link.download = globalThis.ABC?.downloadFilename?.(response, filename) || filename;
              document.body.append(link);
              link.click();
              link.remove();
              setTimeout(() => URL.revokeObjectURL(href), 4000);
            } catch (_) {
              message.textContent = 'ফাইলটি নামানো যায়নি। আবার চেষ্টা করুন।';
            } finally {
              download.disabled = false;
            }
          });
          if (variant?.[1] === '1') actions.prepend(download);
          else actions.append(download);
        }
        if (actions.children.length) files.append(actions);
        else {
          files.dataset.empty = 'true';
          files.textContent = '—';
        }
        list.append(row);
      }
      more.hidden = visibleCount >= rows.length;
    }

    async function load() {
      if (refresh.disabled) return;
      refresh.disabled = true;
      if (!fingerprint) message.textContent = 'আগের কাজ লোড হচ্ছে…';
      try {
        const response = await customerApi('/history?' + new URLSearchParams({ service_id: id }));
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data.items)) throw new Error();
        const content = JSON.stringify(data.items);
        if (fingerprint !== content) {
          fingerprint = content;
          rows = data.items;
          render();
        }
        message.textContent = rows.length ? '' : 'এই সেবায় এখনো কোনো আগের কাজ নেই।';
      } catch (_) {
        message.textContent = 'আগের কাজ আনা যায়নি। আবার চেষ্টা করুন।';
      } finally {
        refresh.disabled = false;
      }
    }
    const results = '#result, #okBox, #errBox, .ok, .failbox, [data-engine-feedback]';
    new MutationObserver(changes => {
      if (!changes.some(change => {
        const target = change.target.nodeType === 1 ? change.target : change.target.parentElement;
        return target && !panel.contains(target) && (target.matches(results) || target.closest(results));
      })) return;
      clearTimeout(timer);
      timer = setTimeout(load, 1400);
    }).observe(workspace, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
    refresh.addEventListener('click', load);
    more.addEventListener('click', () => { visibleCount += 6; render(); });
    load();
  }

  function engineLink(label, href) {
    const link = document.createElement('a');
    link.textContent = label;
    link.href = href;
    return link;
  }

  function serviceNotes(service) {
    const notes = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = 'প্রয়োজনীয় তথ্য ও নিয়ম';
    notes.append(title);
    if (service.rules_text) {
      const rules = document.createElement('p');
      rules.textContent = service.rules_text;
      notes.append(rules);
    }
    if (Array.isArray(service.documents_required) && service.documents_required.length) {
      const list = document.createElement('ul');
      for (const doc of service.documents_required) {
        const name = typeof doc === 'string' ? doc : doc?.name;
        if (!name) continue;
        const item = document.createElement('li');
        item.textContent = name + (doc?.required === false ? ' (ঐচ্ছিক)' : '');
        list.append(item);
      }
      if (list.children.length) notes.append(list);
    }
    return notes.children.length > 1 ? notes : null;
  }

  function mountEngine() {
    const query = new URLSearchParams(location.search);
    const isPassportWorkspace = location.pathname === passportRoutes.form;
    const mode = query.get('mode');
    const id = query.get('service');
    // The launch endpoint checks catalog access directly, including bookmarked visits.
    if (location.pathname === enginePages['abc-engine']) return;
    if (isPassportWorkspace && !Object.hasOwn(passportModes, mode)) return;
    if (!isPassportWorkspace && (!id || query.get('flow') !== 'directory')) return;
    if (!isPassportWorkspace && !Object.values(enginePages).some(page => page.split('?')[0] === location.pathname) &&
        !Object.values(legacyPassportPages).includes(location.pathname)) return;
    const workspace = document.querySelector('.service-workspace .main, .page-bdris-apply .wrap > main');
    if (!workspace) return;
    const entrySlot = workspace.querySelector('[data-service-entry-slot]');
    const panel = document.createElement('section');
    panel.className = 'directory-service-entry';
    const links = document.createElement('nav');
    links.setAttribute('aria-label', 'সেবার লিংক');
    const back = engineLink('← সেবার তালিকা', catalogHref(null, query.get('category')));
    links.append(back);
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn-secondary';
    retry.textContent = 'আবার চেষ্টা করুন';
    retry.hidden = true;
    panel.append(links, status, retry);
    // Keep the application slot in place before revealing the form.
    workspace.prepend(panel);
    workspace.removeAttribute('data-entry-pending');
    workspace.classList.add('directory-service-paused');

    async function check() {
      retry.hidden = true;
      status.textContent = 'সেবা লোড হচ্ছে…';
      try {
        const response = await customerApi(id ? '/services/' + encodeURIComponent(id) : '/services');
        if (response.status === 401) {
          const page = isPassportWorkspace ? window.top : window;
          const { pathname, search, hash } = page.location;
          page.location.replace('/login.html?next=' + encodeURIComponent(pathname + search + hash));
          return;
        }
        if (response.status === 403 || response.status === 404) {
          status.textContent = 'এই সেবাটি এখন আপনার জন্য খোলা নেই।';
          return;
        }
        if (!response.ok) throw new Error('Service check unavailable');
        const payload = await response.json();
        const candidates = id ? [] : (payload.services || []).filter(item => item.engine_id === passportModes[mode]);
        const service = id ? payload.service : (candidates.find(item => item.open === true) || candidates[0]);
        if (service && (!id || service.id === id)) {
          back.href = catalogHref(null, query.get('category') || service.category_id || 'uncategorized');
        }
        if (!id && service && !service.open) {
          status.textContent = 'এই সেবাটি সাময়িক বন্ধ।';
          return;
        }
        const engine = service && Object.hasOwn(enginePages, service.engine_id) && enginePages[service.engine_id];
        const route = engine && new URL(engine, location.origin);
        const legacyPassportPath = service && legacyPassportPages[service.engine_id];
        const matchesRoute = route && (
          (route.pathname === (isPassportWorkspace ? passportRoutes.workspace : location.pathname) && route.searchParams.get('mode') === mode) ||
          (legacyPassportPath === location.pathname && !mode)
        );
        if (!matchesRoute || (id && service.id !== id) || service.open !== true) {
          status.textContent = 'এই সেবাটি এখন খোলা যাচ্ছে না। তালিকা থেকে আবার বেছে নিন।';
          return;
        }
        if (isPassportWorkspace && (!id || query.get('flow') !== 'directory')) {
          history.replaceState(history.state, '', passportRoutes.form + new URL(destination(service), location.origin).search + location.hash);
        }
        const details = engineLink(entrySlot ? 'নিয়ম ও ছাড়' : 'সেবার বিস্তারিত ও ছাড়', detailHref(service));
        if (isPassportWorkspace) details.target = '_top';
        links.append(details);
        const notes = entrySlot ? null : serviceNotes(service);
        if (notes) panel.append(notes);
        status.remove();
        retry.remove();
        if (entrySlot) entrySlot.replaceChildren(panel);
        workspace.classList.remove('directory-service-paused');
        // Birth registration already renders its own submitted applications
        // and uses its original Form-1 download flow from that list.
        if (service.engine_id !== 'bdris-apply') {
          mountHistory(workspace, service.id);
          links.append(engineLink('আমার কাজ ↓', '#serviceWorkHistory'));
        }
        // Open the existing form view. The native create action stays user-initiated.
        if (service.engine_id === 'passport' || service.engine_id === 'epassport') {
          document.getElementById('start-passport-button')?.click();
        }
      } catch (_) {
        status.textContent = 'সেবা লোড হয়নি। সংযোগ দেখে আবার চেষ্টা করুন।';
        retry.hidden = false;
      }
    }

    retry.addEventListener('click', async () => {
      if (window.bdrisSessionReady && await window.bdrisSessionReady !== 'ok') {
        location.reload();
        return;
      }
      check();
    });
    check();
  }

  function mount() {
    if (document.body.matches('.page-services, .flagship-dashboard')) {
      enhance();
      new MutationObserver(enhance).observe(document.body, { childList: true, subtree: true });
    }
    mountEngine();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
