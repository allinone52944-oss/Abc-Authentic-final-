'use strict';

// Only public, provider-published status. No key, user data or verification request.
function parsePrimary(html, now) {
  const row = html.match(/<h2>NID Secure Gateway<\/h2>([\s\S]{0,900}?)<\/article>/i)?.[1] || '';
  const stamp = row.match(/Checked (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/);
  const checked = stamp && Date.parse(stamp[1]+'T'+stamp[2]+'Z');
  if (!checked || checked > now+60000 || now-checked > 600000) return null;
  if (/>Gateway reachable<\/span>/i.test(row)) return {up:true,checked};
  if (/>(Connection unavailable|Disabled)<\/span>/i.test(row)) return {up:false,checked};
  return null;
}

async function readStatus() {
  if (process.env.QR_GATEWAY_URL && process.env.QR_GATEWAY_URL !== 'https://my-api.top/api/v1/nid-secure-gateway') return null;
  const r = await fetch('https://my-api.top/status',{signal:AbortSignal.timeout(2000),redirect:'error'});
  return r.ok ? parsePrimary(await r.text(), Date.now()) : null;
}

function createMonitor(probe=readStatus, clock=Date.now) {
  const states = {primary:{},bdx:{}};
  let pending, next=0;
  function observe(key,result) {
    const state=states[key];
    if (result.ok) {
      // A generic verification failure is not a reliable recovery signal.
      if (result.verified || /^(face mismatch|record not found)\.?$/i.test(result.message || '')) {
        states[key]={success:clock()};
      }
      return;
    }
    if (result.upstreamStatus >= 500 || [401,403,429].includes(result.upstreamStatus) ||
        /^(GATEWAY_UNREACHABLE|GATEWAY_RESPONSE_INTERRUPTED)$|service temporarily unavailable/i.test(result.error || '')) {
      state.failed=clock();
      state.until=state.failed+120000;
    }
  }
  function status(key) {
    const s=states[key];
    if (s.until>clock()) return 'down';
    if (s.failed || s.reportDown) return 'retry';
    return 'ready';
  }
  async function refresh() {
    if (pending) return pending;
    if (clock()<next) return;
    next=clock()+45000;
    pending=Promise.resolve().then(probe).then(report=>{
      const s=states.primary;
      if (!report || report.checked <= (s.success || 0)) return;
      if (!report.up) {
        s.reportDown=true;
        s.until=Math.max(s.until||0,clock()+90000);
      } else if (s.reportDown) {
        delete s.reportDown;
        s.until=s.failed ? s.failed+120000 : 0;
      }
    }).catch(()=>{}).finally(()=>{pending=null;});
    return pending;
  }
  return {observe,status,refresh};
}
module.exports={...createMonitor(),createMonitor,parsePrimary};
