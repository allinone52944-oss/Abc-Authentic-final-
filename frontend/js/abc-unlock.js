(() => {
  'use strict';
  const origFetch = window.fetch.bind(window);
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
    const token = card.getAttribute('data-abc-record');
    const name = card.getAttribute('data-abc-name');
    if (!token || !name || btn.disabled) return;
    btn.disabled = true;
    let price;
    try {
      const quote = await origFetch('/abc-engine/_unlock', { cache: 'no-store' });
      if (!quote.ok) throw new Error('Quote unavailable');
      price = (await quote.json()).price;
      if (!Number.isFinite(price) || price < 0) throw new Error('Invalid price');
    } catch {
      modal('<p class="abc-unlock-msg" role="alert">চার্জ জানা যায়নি। আবার চেষ্টা করুন।</p><button class="abc-unlock-btn ghost" data-x="close">ঠিক আছে</button>');
      return;
    } finally {
      btn.disabled = false;
    }
    if (!card.isConnected) return;
    const o = modal(
      '<div class="abc-unlock-lock" aria-hidden="true">🔒</div>' +
      '<h3>নম্বর ও জন্মতারিখ আনলক</h3>' +
      '<p class="abc-unlock-msg">' + esc(name) + '</p>' +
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
            body: JSON.stringify({ token, expectedPrice: price }),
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
  function reveal(card, record) {
    const number = card.querySelector('[data-abc-number]');
    const dob = card.querySelector('[data-abc-dob]');
    number.textContent = record.number;
    dob.textContent = record.dob || '—';
    card.querySelector('[data-abc-lock-status]').textContent = 'আনলক হয়েছে';
    number.classList.add('abc-reveal');
    dob.classList.add('abc-reveal');
    card.classList.add('abc-unlocked');
  }

  function diagStage(stage, status) {
    origFetch('/abc-engine/_diag', { method: 'POST', cache: 'no-store', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage, status: Number(status) || 0 }),
    }).catch(() => {});
  }

  // A click only acts on the explicit record handle on the same lock panel.
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-abc-unlock]');
    const card = button?.closest('[data-abc-record]');
    if (!card || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    unlock(card, button);
  }, true);
})();
