(() => {
  'use strict';
  if (window.__engineWait || !window.fetch) return;
  window.__engineWait = true;
  const send = window.fetch.bind(window);
  const engine = /^\/api\/(?:bdris-engine|death-engine|nid-engine|qr-verify|land|land-khatian|passport|epassport|land-mouza-map|nid-server-copy|nid-auto-server-copy|auto-tin|nid-server-report|nid-smart-card|bdris-apply|bdris-original-dl)(?:\/|$)/;
  window.fetch = async function engineFetch(input, init = {}) {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : input, location.href);
    const abc = url.pathname.startsWith('/abc-engine/');
    if (url.origin !== location.origin || (!abc && !engine.test(url.pathname)) ||
        url.pathname.includes('/socket.io') || init.keepalive || init.mode === 'no-cors') {
      return send(input, init);
    }
    const headers = new Headers(init.headers || request?.headers);
    const auth = headers.get('authorization');
    if (!abc && !auth) return send(input, init);
    headers.set('X-Engine-Wait', '1');
    let response = await send(input, {...init, headers});
    while (response.status === 202 && response.headers.has('X-Engine-Ticket')) {
      const ticket = response.headers.get('X-Engine-Ticket');
      const follow = new Headers({'X-Engine-Ticket':ticket});
      if (auth) follow.set('Authorization',auth);
      const signal = init.signal || request?.signal;
      try {
        response = await send(abc ? '/abc-engine/_wait' : '/api/_wait', {
          method:'GET', headers:follow, signal, cache:'no-store', redirect:'error',
          credentials:init.credentials || request?.credentials || 'same-origin'
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        // Do not let a polling network failure replay the original operation.
        return new Response(JSON.stringify({error:'ENGINE_RESULT_UNKNOWN'}), {
          status:502, headers:{'Content-Type':'application/json'}
        });
      }
    }
    return response;
  };
})();
