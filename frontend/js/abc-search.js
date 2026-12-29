(() => {
  'use strict';
  const url = '/abc-engine/_search';
  let submitted, firstScheduled, generation = 0;
  if (typeof document !== 'undefined') {
    // Establish transport only. No search terms or area leave the form.
    let nextConnect = 0;
    function connect(event) {
      if (!event.isTrusted || !event.target.matches?.('input[type=text],input:not([type]),input[type=search]') ||
          performance.now() < nextConnect) return;
      nextConnect = performance.now() + 3000;
      fetch(url, {method:'POST', credentials:'same-origin', cache:'no-store', priority:'low',
        headers:{'Content-Type':'application/json'}, body:'{"connect":true}' }).catch(()=>{});
    }
    document.addEventListener('focusin', connect);
    document.addEventListener('input', connect);
    document.addEventListener('submit', event => {
      submitted = event.timeStamp;
      generation++;
      firstScheduled = false;
      document.getElementById("abc-full-result")?.remove();
      document.getElementById('abc-first-result')?.remove();
    }, true);
  }

  function measureResult(start, id, full, headers, parsed, serverMs) {
    // Allow React to commit, then give the browser a frame to paint the cards.
    function check() {
      if (id !== generation || document.hidden || performance.now() - start > 60000) return;
      const card = document.querySelector('article.glass');
      if (!card || (full && card.parentElement.querySelectorAll('article.glass').length !== 30)) return requestAnimationFrame(check);
      requestAnimationFrame(() => {
        if (id !== generation || !card.isConnected || document.hidden) return;
        const elapsed = Math.round(performance.now() - start);
        const badge = document.createElement('span');
        badge.id = full ? 'abc-full-result' : 'abc-first-result';
        badge.textContent = (full ? '৩০টি ফল ' : 'প্রথম ফল ') + elapsed + ' ms';
        if (full) {
          const wait = Math.round(headers - start);
          const read = Math.round(parsed - start) - wait;
          badge.textContent += ' (হেডার ' + wait + ' + ডেটা ' + read + ' + ভিউ ' + (elapsed - wait - read) + ')';
          if (Number.isFinite(serverMs)) badge.textContent += ' · সার্ভার ' + Math.round(serverMs) + ' ms';
          badge.style.whiteSpace = 'normal';
        }
        card.parentElement.previousElementSibling?.append(badge);
      });
    }
    requestAnimationFrame(check);
  }

  window.abcSearchFetch = async (_path, init) => {
    const id = generation;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    init.signal?.addEventListener('abort', cancel, { once: true });
    if (init.signal?.aborted) cancel();
    const timeout = setTimeout(cancel, 20000);
    try {
      const response = await fetch(url, { ...init, priority: 'high', cache: 'no-store', signal: controller.signal });
      if (response.status === 401) {
        location.replace('/abc-engine.html');
        throw new Error('সেশন শেষ হয়েছে। আবার প্রবেশ করুন।');
      }
      if (response.status === 403) throw new Error('এই সেবার অনুমতি নেই।');
      if (response.status === 429) return { status: 429, json: async () => ({}) };
      const headers = submitted == null ? null : performance.now();
      const data = await response.json();
      if (id === generation && submitted != null && data?.results?.length) {
        const full = response.ok && response.status !== 202 && data.results.length === 30;
        if (full || !firstScheduled) measureResult(submitted, id, full, headers, performance.now(), data.took_ms);
        firstScheduled = true;
        if (full) submitted = null;
      }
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
