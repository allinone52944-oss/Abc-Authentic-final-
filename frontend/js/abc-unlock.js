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
    o.innerHTML = '<div class="abc-unlock-card" role="dialog" aria-modal="true">' + html + '</div>';
    document.body.appendChild(o);
    o.addEventListener('click', e => {
      if (e.target === o || e.target.closest?.('[data-x="close"]')) closeModal(o);
    });
    return o;
  }
  function closeModal(o) {
    if (!o || o.classList.contains?.('abc-closing')) return;
    o.classList.add('abc-closing');
    setTimeout(() => o.remove(), 190);
  }
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function unlock(card, btn) {
    const row = rowForCard(card);
    if (!row) { modal('<p class="abc-unlock-msg">রেকর্ডটি মেলানো যায়নি — আবার search করে চেষ্টা করুন।</p><button class="abc-unlock-btn ghost" data-x="close">ঠিক আছে</button>'); return; }
    let price = null;
    try { price = (await (await origFetch('/abc-engine/_unlock', { cache: 'no-store' })).json()).price; } catch (_) {}
    const o = modal(
      '<div class="abc-unlock-lock" aria-hidden="true">🔒</div>' +
      '<h3>নম্বর ও জন্মতারিখ আনলক</h3>' +
      '<p class="abc-unlock-msg">' + esc(row[1]) + '</p>' +
      (price > 0 ? '<p class="abc-unlock-price">সেবা চার্জ: ৳' + esc(price) + '<span>একবার কাটবে — একই রেকর্ড আবার দেখতে টাকা লাগবে না</span></p>' : '') +
      '<div class="abc-unlock-actions"><button class="abc-unlock-btn ghost" data-x="cancel">বাতিল</button>' +
      '<button class="abc-unlock-btn" data-x="go">আনলক করুন</button></div>');
    o.querySelector('[data-x="cancel"]').addEventListener('click', () => closeModal(o));
    o.querySelector('[data-x="go"]').addEventListener('click', async ev => {
      const go = ev.currentTarget;
      go.disabled = true; go.textContent = 'আনলক হচ্ছে…';
      diagStage('confirm', 0);
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 20000);
        let r;
        try {
          r = await origFetch('/abc-engine/_unlock', {
            method: 'POST', cache: 'no-store', signal: ctl.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: row[14] }),
          });
        } finally { clearTimeout(timer); }
        diagStage('response', r.status);
        const d = await r.json().catch(() => null);
        if (!r.ok || !d?.number) throw new Error(d?.message || 'আনলক হয়নি — আবার চেষ্টা করুন।');
        closeModal(o);
        reveal(card, d);
        btn.textContent = '✓ আনলক হয়েছে';
        btn.disabled = true;
      } catch (e) {
        diagStage('error', 0);
        const msg = e.name === 'AbortError' ? 'সময় বেশি লাগছে — আবার চেষ্টা করুন। টাকা কাটলে একই রেকর্ড আবার free দেখা যাবে।' : e.message;
        o.querySelector('.abc-unlock-card').innerHTML =
          '<p class="abc-unlock-msg" role="alert">⚠ ' + esc(msg) + '</p>' +
          '<button class="abc-unlock-btn ghost" data-x="close">ঠিক আছে</button>';
        o.querySelector('[data-x="close"]').addEventListener('click', () => closeModal(o));
      }
    });
  }
  // Top masked box is the ID number, bottom is date of birth —
  // but never trust position alone: an extra masked leaf or a
  // reordered box shifted values into the wrong field live (DOB in
  // the number box, date box left masked). Classify each masked
  // leaf by its own label/icon: নম্বর/# → number, জন্মতারিখ/📅 → DOB.
  function fieldKind(el, card) {
    let node = el;
    for (let i = 0; i < 6 && node; i++) {
      const t = norm(node.textContent);
      const dob = /জন্মতারিখ|জন্ম তারিখ|📅|🗓|date of birth/i.test(t);
      const num = /নম্বর|🆔/i.test(t) || /(^|\s)#/.test(t);
      if (dob !== num) return dob ? 'dob' : 'number';
      if (node === card) break;
      node = node.parentElement;
    }
    return '';
  }
  function reveal(card, d) {
    // Upstream masks redacted fields as •••, ***, or a bare — dash.
    const masked = [...card.querySelectorAll('*')].filter(el =>
      el.children.length === 0 &&
      (/[•*]{3,}/.test(el.textContent) || /^\s*[—–-]{1,3}\s*$/.test(el.textContent) ||
       /(নম্বর|জন্মতারিখ)\s*[:：]?\s*[•*—–-]{1,}/.test(el.textContent)));
    const dob = String(d.dob || '').replace(/^(\d{4})-(\d{2})-(\d{2}).*/, '$3/$2/$1');
    const put = (el, v) => { if (el && v) el.textContent = el.textContent.replace(/[•*—–-]{1,}.*$/, '').trim() ? el.textContent.replace(/[•*—–-]{1,}.*$/, v) : v; };
    let numberEl = masked.find(el => fieldKind(el, card) === 'number') || null;
    let dobEl = masked.find(el => el !== numberEl && fieldKind(el, card) === 'dob') || null;
    // Unlabelled boxes only as fallback, in top→bottom order
    // (number above, DOB below), never reusing an assigned box.
    const rest = masked.filter(el => el !== numberEl && el !== dobEl && !fieldKind(el, card));
    if (!numberEl) numberEl = rest.shift() || null;
    if (!dobEl) dobEl = rest.shift() || null;
    put(numberEl, d.number);
    put(dobEl, dob);
    [numberEl, dobEl].forEach(el => el?.classList.add('abc-reveal'));
    card.classList.add('abc-unlocked');
  }
  // The upstream app only renders its own আনলক button when the row
  // still carries a number; redacted rows get masked fields and just
  // the family button. So we inject our own unlock button per card.
  // Card = nearest ancestor that looks like a result card; if the
  // mask label shape differs upstream, fall back to a few levels up
  // from the family button — injection must never silently skip.
  function cardOf(el) {
    // Only the clicked card: an ancestor holding another card's
    // family button is the grid, not a card — revealing/marking
    // there touched the neighbouring card live.
    let node = el, fallback = null;
    for (let i = 0; i < 8 && node.parentElement; i++) {
      node = node.parentElement;
      const families = [...node.querySelectorAll('button, a')]
        .filter(b => /পরিবার/.test(b.textContent)).length;
      if (families > 1) break;
      if (families === 1 && !fallback) fallback = node;
      if (families <= 1 && /[•*]{3,}|—/.test(node.textContent) && node.textContent.length < 2000) return node;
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
      if ([...card.querySelectorAll('button, a')].some(b => /আনলক|unlock/i.test(b.textContent))) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'abc-unlock-injected';
      btn.textContent = '🔓 আনলক';
      btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); unlock(card, btn); });
      fam.parentElement.insertBefore(btn, fam);
      injected++;
      if (!card.classList.contains?.('abc-card-in')) {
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
    const card = cardOf(btn);
    e.preventDefault(); e.stopPropagation();
    unlock(card, btn);
  }, true);
})();
