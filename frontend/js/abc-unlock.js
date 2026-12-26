(() => {
  'use strict';
  // Premium locker/unlock: shard rows arrive redacted with an opaque
  // token at index 14. Number/DOB only come from the paid server
  // unlock endpoint — nothing protected exists in the browser before.
  const rows = [];
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const res = await origFetch(...args);
    try {
      const url = String(args[0]?.url || args[0] || '');
      if (/\/data\/shards\/[^/?#]+\.json(\.gz)?/.test(url)) {
        const data = await res.clone().json();
        if (Array.isArray(data.r)) rows.push(...data.r.filter(r => r && r[14]));
      }
    } catch (_) { /* capture is best-effort */ }
    return res;
  };
  const norm = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  function rowForCard(card) {
    const text = norm(card.textContent);
    let best = null, bestScore = 0;
    for (const r of rows) {
      let score = 0;
      for (const i of [1, 2, 4, 9]) {
        const v = norm(r[i]);
        if (v && text.includes(v)) score += i === 1 ? 3 : 2;
      }
      if (score > bestScore) { bestScore = score; best = r; }
    }
    return bestScore >= 3 ? best : null;
  }
  function modal(html) {
    document.querySelector('.abc-unlock-overlay')?.remove();
    const o = document.createElement('div');
    o.className = 'abc-unlock-overlay';
    const previousFocus = document.activeElement;
    o.innerHTML = '<div class="abc-unlock-card" role="dialog" aria-modal="true" aria-label="তথ্য আনলক" tabindex="-1">' + html + '</div>';
    document.body.appendChild(o);
    o.querySelector('.abc-unlock-card').focus({ preventScroll: true });
    o.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeModal(o);
    });
    o.addEventListener('abc-close', () => {
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    });
    o.addEventListener('click', e => {
      if (e.target === o || e.target.closest?.('[data-x="close"]')) closeModal(o);
    });
    return o;
  }
  function closeModal(o) {
    if (!o || o.classList.contains?.('abc-closing') || o.getAttribute('aria-busy') === 'true') return;
    o.classList.add('abc-closing');
    const finish = () => {
      o.remove();
      o.dispatchEvent(new Event('abc-close'));
    };
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) finish();
    else setTimeout(finish, 190);
  }
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function unlock(card, btn) {
    const row = rowForCard(card);
    if (!row) { modal('<p class="abc-unlock-msg">রেকর্ডটি মেলানো যায়নি — আবার search করে চেষ্টা করুন।</p><button class="abc-unlock-btn ghost" data-x="close">ঠিক আছে</button>'); return; }
    let price;
    try {
      const quote = await origFetch('/abc-engine/_unlock', { cache: 'no-store' });
      if (!quote.ok) throw new Error('Quote unavailable');
      price = (await quote.json()).price;
      if (!Number.isFinite(price) || price < 0) throw new Error('Invalid price');
    } catch {
      modal('<p class="abc-unlock-msg" role="alert">চার্জ জানা যায়নি। আবার চেষ্টা করুন।</p><button class="abc-unlock-btn ghost" data-x="close">ঠিক আছে</button>');
      return;
    }
    const o = modal(
      '<div class="abc-unlock-lock" aria-hidden="true">🔒</div>' +
      '<h3>নম্বর ও জন্মতারিখ আনলক</h3>' +
      '<p class="abc-unlock-msg">' + esc(row[1]) + '</p>' +
      (price > 0 ? '<p class="abc-unlock-price">সেবা চার্জ: ৳' + esc(price) + '<span>একবার কাটবে — একই রেকর্ড আবার দেখতে টাকা লাগবে না</span></p>' : '') +
      '<div class="abc-unlock-actions"><button class="abc-unlock-btn ghost" data-x="cancel">বাতিল</button>' +
      '<button class="abc-unlock-btn" data-x="go">' + (price > 0 ? '৳' + esc(price) + ' নিশ্চিত করুন' : 'আনলক করুন') + '</button></div>');
    o.querySelector('[data-x="cancel"]').addEventListener('click', () => closeModal(o));
    o.querySelector('[data-x="go"]').addEventListener('click', async ev => {
      const go = ev.currentTarget;
      go.disabled = true;
      go.textContent = 'আনলক হচ্ছে…';
      o.setAttribute('aria-busy', 'true');
      o.querySelector('[data-x="cancel"]').disabled = true;
      diagStage('confirm', 0);
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 20000);
        let r;
        try {
          r = await origFetch('/abc-engine/_unlock', {
            method: 'POST', cache: 'no-store', signal: ctl.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: row[14], expectedPrice: price }),
          });
        } finally { clearTimeout(timer); }
        diagStage('response', r.status);
        const d = await r.json().catch(() => null);
        if (!r.ok || !d?.number) throw new Error(d?.message || 'আনলক হয়নি — আবার চেষ্টা করুন।');
        o.removeAttribute('aria-busy');
        closeModal(o);
        reveal(card, d);
        btn.textContent = '✓ আনলক হয়েছে';
        btn.disabled = true;
      } catch (e) {
        o.removeAttribute('aria-busy');
        diagStage('error', 0);
        const msg = e.name === 'AbortError' ? 'সময় বেশি লাগছে — আবার চেষ্টা করুন। টাকা কাটলে একই রেকর্ড আবার free দেখা যাবে।' : e.message;
        o.querySelector('.abc-unlock-card').innerHTML =
          '<p class="abc-unlock-msg" role="alert">⚠ ' + esc(msg) + '</p>' +
          '<button class="abc-unlock-btn ghost" data-x="close">ঠিক আছে</button>';
        o.querySelector('[data-x="close"]').addEventListener('click', () => closeModal(o));
      }
    });
  }
  function reveal(card, d) {
    // Upstream masks redacted fields as •••, ***, or a bare — dash.
    const masked = [...card.querySelectorAll('*')].filter(el =>
      el.children.length === 0 &&
      (/[•*]{3,}/.test(el.textContent) || /^\s*[—–-]{1,3}\s*$/.test(el.textContent) ||
       /(নম্বর|জন্মতারিখ)\s*[:：]?\s*[•*—–-]{1,}/.test(el.textContent)));
    const dob = String(d.dob || '').replace(/^(\d{4})-(\d{2})-(\d{2}).*/, '$3/$2/$1');
    const put = (el, v) => { if (el && v) el.textContent = el.textContent.replace(/[•*—–-]{1,}.*$/, '').trim() ? el.textContent.replace(/[•*—–-]{1,}.*$/, v) : v; };
    put(masked[0], d.number);
    put(masked[1], dob);
    masked.slice(0, 2).forEach(el => el.classList.add('abc-reveal'));
    card.classList.add('abc-unlocked');
  }
  // The upstream app only renders its own আনলক button when the row
  // still carries a number; redacted rows get masked fields and just
  // the family button. So we inject our own unlock button per card.
  // Card = nearest ancestor that looks like a result card; if the
  // mask label shape differs upstream, fall back to a few levels up
  // from the family button — injection must never silently skip.
  function cardOf(el) {
    let node = el, fallback = null;
    for (let i = 0; i < 8 && node.parentElement; i++) {
      node = node.parentElement;
      if (i === 2) fallback = node;
      if (/[•*]{3,}|—/.test(node.textContent) && node.textContent.length < 2000) return node;
    }
    return fallback || el.parentElement;
  }
  let diagSent = '';
  function diag(family, injected) {
    const key = family + '/' + injected + '/' + rows.length;
    if (key === diagSent) return;
    diagSent = key;
    try {
      origFetch('/abc-engine/_diag', { method: 'POST', cache: 'no-store', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ family, injected, rows: rows.length }) }).catch(() => {});
    } catch (_) {}
  }
  function diagStage(stage, status) {
    try {
      origFetch('/abc-engine/_diag', { method: 'POST', cache: 'no-store', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage, status: Number(status) || 0, rows: rows.length }) }).catch(() => {});
    } catch (_) {}
  }
  function inject() {
    let family = 0, injected = 0;
    for (const fam of document.querySelectorAll('button, a')) {
      if (!/পরিবার/.test(fam.textContent)) continue;
      family++;
      const card = cardOf(fam);
      if (!card || card.querySelector('.abc-unlock-injected')) continue;
      const existing = [...card.querySelectorAll('button, a')].find(b => /আনলক|unlock/i.test(b.textContent));
      if (existing) {
        existing.classList.add('abc-unlock-trigger');
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'abc-unlock-injected abc-unlock-trigger';
      btn.textContent = '🔓 আনলক';
      btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); unlock(card, btn); });
      fam.parentElement.insertBefore(btn, fam);
      injected++;
      if (!card.matches?.('article') && !card.classList.contains?.('abc-card-in')) {
        card.style?.setProperty?.('--abc-i', String(inject.count++ % 8));
        card.classList.add('abc-card-in');
      }
    }
    if (family) diag(family, document.querySelectorAll('.abc-unlock-injected').length);
  }
  inject.count = 0;
  let queued = false;
  const schedule = () => { if (!queued) { queued = true; setTimeout(() => { queued = false; inject(); }, 150); } };
  if (document.body) new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  else document.addEventListener('DOMContentLoaded', () => { inject(); new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); });
  setInterval(inject, 2000);
  inject();
  document.addEventListener('click', e => {
    const btn = e.target.closest('button, a');
    if (!btn || !/আনলক|unlock/i.test(btn.textContent)) return;
    // Never intercept our own modal buttons: the confirm button text
    // also contains আনলক, and capturing it here swallowed the click
    // before its handler ran (modal reopened, nothing happened).
    if (btn.closest('.abc-unlock-overlay') || btn.dataset?.x) return;
    if (btn.disabled) return;
    let card = btn;
    for (let i = 0; i < 8 && card.parentElement; i++) {
      card = card.parentElement;
      if (/[•*]{3,}/.test(card.textContent) && card.textContent.length < 2000) break;
    }
    e.preventDefault(); e.stopPropagation();
    unlock(card, btn);
  }, true);
})();
