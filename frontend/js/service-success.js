/* Visual acknowledgement only. The calling page owns the result and its actions. */
(function () {
  'use strict';
  const seenOrders = new Set();
  const storedOrdersKey = 'celebrated_orders';
  let dialog, dismissTimer, resultTarget;

  function storedOrders() {
    try {
      const ids = JSON.parse(localStorage.getItem(storedOrdersKey) || '[]');
      return Array.isArray(ids) ? ids : [];
    } catch (_) { return []; }
  }

  function mount() {
    const node = document.createElement('dialog');
    if (typeof node.showModal !== 'function') return null;
    node.className = 'aio-service-success';
    node.setAttribute('aria-labelledby', 'aioSuccessTitle');
    node.setAttribute('aria-describedby', 'aioSuccessMessage');
    node.innerHTML =
      '<div class="aio-success-confetti" aria-hidden="true">' +
        Array.from({ length:14 }, (_, i) =>
          '<i style="--piece:' + i + ';--drift:' + (i % 2 ? 1 : -1) + '"></i>').join('') +
      '</div>' +
      '<button type="button" class="aio-success-close" aria-label="বন্ধ করুন" autofocus>×</button>' +
      '<div class="aio-success-mark" aria-hidden="true">✓</div>' +
      '<h2 id="aioSuccessTitle">অভিনন্দন!</h2>' +
      '<p id="aioSuccessMessage"></p>' +
      '<button type="button" class="aio-success-action">ফলাফল দেখুন</button>';
    node.querySelector('.aio-success-close').addEventListener('click', () => node.close());
    node.querySelector('.aio-success-action').addEventListener('click', () => {
      const target = resultTarget;
      node.close();
      if (!target?.isConnected || !target.getClientRects().length) return;
      if (!target.matches('a,button,input,select,textarea,[tabindex]')) target.tabIndex = -1;
      target.focus({ preventScroll:true });
      target.scrollIntoView({ block:'nearest' });
    });
    node.addEventListener('click', event => {
      if (event.target !== node || event.detail === 0) return;
      const box = node.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right ||
          event.clientY < box.top || event.clientY > box.bottom) node.close();
    });
    node.addEventListener('close', () => {
      if (node.open) return;
      clearTimeout(dismissTimer);
      resultTarget = null;
    });
    document.body.append(node);
    return node;
  }

  function show(target, { message = 'আপনার কাজ সফলভাবে সম্পন্ন হয়েছে।', action = 'ফলাফল দেখুন' } = {}) {
    let next;
    try {
      if (!document.body) return false;
      dialog ||= mount();
      if (!dialog || dialog.open) return false;
      resultTarget = target || null;
      dialog.querySelector('#aioSuccessMessage').textContent = message;
      next = dialog.querySelector('.aio-success-action');
      next.textContent = action;
      next.hidden = !resultTarget;
      dialog.showModal();
    } catch (_) {
      // A dialog failure must not interrupt the service's successful result.
      return false;
    }
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(() => {
      if (dialog.open && document.activeElement !== next) dialog.close();
    }, 5000);
    return true;
  }

  function showOrder(order, target, hasFile) {
    if (!order?.id || !['completed', 'delivered'].includes(order.status)) return false;
    const id = String(order.id);
    const previous = storedOrders();
    if (seenOrders.has(id) || previous.includes(id)) return false;
    if (!show(target, {
      message:'আপনার অর্ডার সফলভাবে সম্পন্ন হয়েছে।',
      action:hasFile ? 'ফাইল দেখুন' : 'অর্ডার দেখুন',
    })) return false;
    seenOrders.add(id);
    try { localStorage.setItem(storedOrdersKey, JSON.stringify([...previous, id].slice(-50))); } catch (_) {}
    return true;
  }

  window.ServiceSuccess = { show, showOrder };
})();
