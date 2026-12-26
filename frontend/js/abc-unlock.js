(() => {
  'use strict';
  const request = window.fetch.bind(window);
  const path = '/abc-engine/_unlock';
  const revealed = new WeakMap();
  const lock = '<span class="abc-lock-glyph" aria-hidden="true"></span>';
  const closeButton = '<button type="button" class="abc-unlock-close" data-x="close" aria-label="বন্ধ করুন">×</button>';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let opening = false;

  function modal(trigger, html) {
    const overlay = document.createElement('dialog');
    overlay.className = 'abc-unlock-overlay';
    overlay.setAttribute('aria-labelledby', 'abc-unlock-title');
    overlay.innerHTML = '<div class="abc-unlock-card" tabindex="-1"></div>';
    document.body.appendChild(overlay);
    setContent(overlay, html);
    overlay.addEventListener('cancel', event => {
      event.preventDefault();
      closeModal(overlay);
    });
    overlay.addEventListener('click', event => {
      if (event.target === overlay || event.target.closest?.('[data-x="close"]')) closeModal(overlay);
    });
    overlay.addEventListener('close', () => {
      overlay.remove();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    });
    overlay.showModal();
    overlay.querySelector('.abc-unlock-card').focus({ preventScroll: true });
    return overlay;
  }

  function setContent(overlay, html, wide = false) {
    const panel = overlay.querySelector('.abc-unlock-card');
    panel.classList.toggle('abc-unlock-wide', wide);
    panel.innerHTML = closeButton + html;
    panel.scrollTop = 0;
  }

  function closeModal(overlay) {
    if (overlay.classList.contains('abc-closing') || overlay.getAttribute('aria-busy') === 'true') return;
    overlay.classList.add('abc-closing');
    if (reducedMotion()) overlay.close();
    else setTimeout(() => overlay.close(), 190);
  }

  function heading(title, detail = '', open = false) {
    return '<header class="abc-unlock-heading' + (open ? ' abc-lock-open' : '') + '">' +
      '<div class="abc-unlock-lock" aria-hidden="true">' + lock + '</div><div>' +
      '<h3 id="abc-unlock-title">' + title + '</h3>' +
      (detail ? '<p class="abc-unlock-msg">' + esc(detail) + '</p>' : '') + '</div></header>';
  }

  function launch(button) {
    if (reducedMotion()) return Promise.resolve();
    button.classList.add('abc-launching');
    return new Promise(resolve => setTimeout(() => {
      button.classList.remove('abc-launching');
      resolve();
    }, 350));
  }

  async function chargeQuote() {
    const quote = await request(path, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
    if (!quote.ok) throw new Error('Quote unavailable');
    const { price } = await quote.json();
    if (!Number.isFinite(price) || price < 0) throw new Error('Invalid price');
    return price;
  }

  async function unlock(card, button) {
    const token = card.getAttribute('data-abc-record');
    const name = card.getAttribute('data-abc-name');
    if (!token || !name) return;
    const saved = revealed.get(card);
    if (saved?.token === token) {
      await launch(button);
      if (card.isConnected) showRecord(modal(button, ''), saved.record, name);
      return;
    }
    let price;
    try {
      [price] = await Promise.all([chargeQuote(), launch(button)]);
    } catch {
      if (card.isConnected) modal(button, heading('আনলক করা যায়নি') +
        '<p class="abc-unlock-msg" role="alert">চার্জ জানা যায়নি। আবার চেষ্টা করুন।</p>');
      return;
    }
    if (!card.isConnected || card.getAttribute('data-abc-record') !== token) return;
    const overlay = modal(button, heading('নম্বর ও জন্মতারিখ আনলক', name) +
      (price > 0 ? '<p class="abc-unlock-price">সেবার মূল্য <strong>৳' + esc(price) +
        '</strong><span>একই রেকর্ড আবার দেখতে চার্জ লাগবে না।</span></p>' : '') +
      '<div class="abc-unlock-actions"><button type="button" class="abc-unlock-btn ghost" data-x="close">বাতিল</button>' +
      '<button type="button" class="abc-unlock-btn" data-x="go">' +
      (price > 0 ? '৳' + esc(price) + ' নিশ্চিত করুন' : 'আনলক করুন') + '</button></div>');
    overlay.querySelector('[data-x="go"]').addEventListener('click', async event => {
      const confirm = event.currentTarget;
      if (confirm.disabled) return;
      confirm.disabled = true;
      confirm.textContent = 'আনলক হচ্ছে…';
      overlay.setAttribute('aria-busy', 'true');
      overlay.querySelectorAll('[data-x="close"]').forEach(control => { control.disabled = true; });
      diagStage('confirm', 0);
      try {
        const response = await request(path, {
          method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, expectedPrice: price }),
        });
        diagStage('response', response.status);
        const record = await response.json().catch(() => null);
        if (!response.ok || !record?.number) throw new Error(record?.message || 'আনলক হয়নি। আবার চেষ্টা করুন।');
        if (card.isConnected && card.getAttribute('data-abc-record') === token) {
          revealed.set(card, { token, record });
          reveal(card, record);
          button.textContent = 'পুরো রেকর্ড';
        }
        showRecord(overlay, record, name);
      } catch (error) {
        diagStage('error', 0);
        const message = error.name === 'TimeoutError' ? 'সময় বেশি লাগছে। আবার চেষ্টা করুন। আগে চার্জ হয়ে থাকলে একই রেকর্ড আবার দেখা যাবে।' : error.message;
        setContent(overlay, heading('আনলক করা যায়নি') + '<p class="abc-unlock-msg" role="alert">' + esc(message) + '</p>');
        overlay.querySelector('.abc-unlock-card').focus({ preventScroll: true });
      } finally {
        overlay.removeAttribute('aria-busy');
      }
    });
  }

  function showRecord(overlay, record, name) {
    const details = record.details || {};
    const fields = [
      ['নাম', details.name || name], [details.guardianLabel === 'স্বামী' ? 'স্বামী' : 'পিতা', details.guardian],
      ['মাতা', details.mother], ['লিঙ্গ', details.gender], ['পেশা', details.occupation],
      ['ক্রমিক নম্বর', details.serial], ['নম্বর', record.number], ['জন্মতারিখ', record.dob],
      ['বয়স', details.age], ['এলাকা', details.area], ['এলাকা কোড', details.areaCode], ['ইউনিয়ন / ওয়ার্ড', details.ward],
      ['উপজেলা / ওয়ার্ড', details.upazila], ['জেলা', details.district], ['বিভাগ', details.division],
      ['ঠিকানা', details.address],
    ].filter(([, value]) => value != null && String(value).trim());
    const rows = fields.map(([label, value]) =>
      '<div class="abc-detail"><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>').join('');
    setContent(overlay, heading('পুরো রেকর্ড আনলক হয়েছে', details.name || name, true) +
      '<dl class="abc-detail-grid">' + rows + '</dl>' +
      '<textarea class="abc-copy-fallback" readonly hidden aria-label="কপি করার জন্য নির্বাচিত রেকর্ড"></textarea>' +
      '<footer class="abc-unlock-footer"><button type="button" class="abc-unlock-btn abc-copy-all">' +
      '<span class="abc-copy-icon" aria-hidden="true"></span><span>সব তথ্য কপি করুন</span></button>' +
      '<p class="abc-copy-status" role="status"></p></footer>', true);
    const panel = overlay.querySelector('.abc-unlock-card');
    panel.focus({ preventScroll: true });
    const copy = panel.querySelector('.abc-copy-all');
    const fallback = panel.querySelector('.abc-copy-fallback');
    const status = panel.querySelector('.abc-copy-status');
    const text = fields.map(([label, value]) => label + ' — ' + value).join('\n');
    copy.addEventListener('click', async () => {
      if (copy.getAttribute('aria-busy') === 'true') return;
      copy.setAttribute('aria-busy', 'true');
      panel.classList.remove('abc-copied');
      fallback.hidden = true;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        fallback.value = text;
        fallback.hidden = false;
        fallback.focus();
        fallback.select();
        copy.lastElementChild.textContent = 'আবার কপি করুন';
        status.textContent = 'লেখা নির্বাচন করা আছে। আপনার ডিভাইসের কপি অপশন ব্যবহার করুন।';
        return;
      } finally {
        copy.removeAttribute('aria-busy');
      }
      panel.classList.add('abc-copied');
      copy.lastElementChild.textContent = 'সব তথ্য কপি হয়েছে';
      status.textContent = 'পুরো রেকর্ড ক্লিপবোর্ডে আছে।';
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

  async function guide(button) {
    await launch(button);
    const result = document.querySelector('[data-abc-record] [data-abc-unlock]');
    const search = document.querySelector('input[placeholder="নাম (বাংলা/ইংরেজি)"]');
    const target = result || search;
    const overlay = modal(button, heading('রেকর্ড বেছে আনলক করুন',
      result ? 'কাঙ্ক্ষিত রেকর্ডের পাশে আনলক চাপুন।' : 'অনুসন্ধান থেকে রেকর্ডটি খুঁজে তার পাশে আনলক চাপুন।') +
      (target ? '<div class="abc-unlock-actions"><button type="button" class="abc-unlock-btn" data-x="jump">' +
        (result ? 'রেকর্ডগুলো দেখুন' : 'অনুসন্ধানে যান') + '</button></div>' : ''));
    overlay.querySelector('[data-x="jump"]')?.addEventListener('click', () => {
      overlay.addEventListener('close', () => {
        if (target.isConnected) target.focus();
      }, { once: true });
      closeModal(overlay);
    });
  }

  function diagStage(stage, status) {
    request('/abc-engine/_diag', { method: 'POST', cache: 'no-store', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage, status: Number(status) || 0 }),
    }).catch(() => {});
  }

  document.addEventListener('click', async event => {
    const shortcut = event.target.closest?.('[data-abc-unlock-guide]');
    const button = shortcut || event.target.closest?.('[data-abc-unlock]');
    const card = button?.closest('[data-abc-record]');
    if (!shortcut && (!card || button.disabled)) return;
    event.preventDefault();
    event.stopPropagation();
    if (opening || document.querySelector('.abc-unlock-overlay')) return;
    opening = true;
    try {
      if (shortcut) await guide(button);
      else await unlock(card, button);
    } finally {
      opening = false;
    }
  }, true);
})();
