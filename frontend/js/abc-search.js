(() => {
  'use strict';
  const url = '/abc-engine/_search';
  let timer;
  // React renders the area select after the manifest loads.
  document.addEventListener('change', event => {
    const select = event.target;
    if (select.tagName !== 'SELECT') return;
    const shardId = select.value;
    if (!Array.from(select.options).some(option => /^[a-f0-9]{12}$/.test(option.value))) return;
    clearTimeout(timer);
    if (!/^[a-f0-9]{12}$/.test(shardId)) return;
    timer = setTimeout(() => {
      if (!select.isConnected || select.value !== shardId) return;
      fetch(url, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shardId, prepare: true }),
      }).catch(() => {}); // Normal search can still start a build.
    }, 700);
  }, true);

  window.abcSearchFetch = async (_path, init) => {
    clearTimeout(timer);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    init.signal?.addEventListener('abort', cancel, { once: true });
    if (init.signal?.aborted) cancel();
    const timeout = setTimeout(cancel, 20000);
    try {
      const response = await fetch(url, { ...init, cache: 'no-store', signal: controller.signal });
      if (response.status === 401) {
        location.replace('/abc-engine.html');
        throw new Error('সেশন শেষ হয়েছে। আবার প্রবেশ করুন।');
      }
      if (response.status === 403) throw new Error('এই সেবার অনুমতি নেই।');
      if (response.status === 429) return { status: 429, json: async () => ({}) };
      const data = await response.json();
      return { status: response.status, ok: response.ok, json: async () => data };
    } catch (error) {
      if (controller.signal.aborted && !init.signal?.aborted) {
        throw new Error('সার্ভারের উত্তর পেতে দেরি হচ্ছে। আবার খুঁজুন।');
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      init.signal?.removeEventListener('abort', cancel);
    }
  };
})();
