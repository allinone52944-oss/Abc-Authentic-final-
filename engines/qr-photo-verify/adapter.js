// ============================================================
// QR Photo Verification engine adapter — NID Secure Gateway
// (my-api.top). One call does everything server-side at the
// gateway: QR decode + record lookup + face match.
//
//   POST https://my-api.top/api/v1/nid-secure-gateway
//   Header: X-API-Key: <key from Admin → Settings (qr_verify)>
//   Form (multipart): photo_file + qr_file
//
// LIVE-VERIFIED response shapes (2026-10-21, production):
//   success: { success: true, message: "Verification completed
//              successfully", charged: 30, remaining_balance: N }
//            — NO identity/score is returned; the gateway is a
//              pure match / no-match oracle.
//   failure: { success: false, charged: 0, remaining_balance: N,
//              message: "Record not found" | "Verification
//              request failed" | "Insufficient balance." }
//   The gateway charges ONLY on success (৳30); failures cost 0.
//   Each NID QR is effectively one-time (the NID server issues
//   a fresh QR every time) — a consumed QR fails uncharged.
//
// verify() never throws: transport/config problems come back
// as { ok: false, error } so the route can answer cleanly and
// never charge the customer for a gateway-side failure.
// ============================================================

const DEFAULT_GATEWAY_URL = 'https://my-api.top/api/v1/nid-secure-gateway';
const GATEWAY_TIMEOUT_MS = 120000;

/** Gateway যাচাই সফল বলেছে কিনা (duplicate-"success"-key আকারসহ) */
function isVerified(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.success === true) return true;
  if (Array.isArray(body.success)) return true; // docs-এর duplicate-key আকার
  return false;
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * @param {object} args
 * @param {string} args.apiKey  gateway API key (settings/env)
 * @param {{buffer: Buffer, name: string, mime: string}} args.photo
 * @param {{buffer: Buffer, name: string, mime: string}} args.qr
 * @param {string} [args.url]   override (tests)
 * @returns {Promise<{ok:true, verified:boolean, message:string,
 *   charged:(number|null), remainingBalance:(number|null), body:object}
 *   | {ok:false, error:string}>}
 */
async function verify({ apiKey, photo, qr, url, bdx = false }) {
  if (bdx) {
    const target = new URL('https://api.bd-x.com/api-portal/api/nid-secure-gateway.php');
    target.searchParams.set('key', apiKey);
    url = target.href;
  }
  const endpoint = url || process.env.QR_GATEWAY_URL || DEFAULT_GATEWAY_URL;
  if (!apiKey) return { ok: false, error: 'GATEWAY_NOT_CONFIGURED' };
  if (!photo || !photo.buffer || !qr || !qr.buffer) {
    return { ok: false, error: 'MISSING_FILES' };
  }

  const form = new FormData();
  form.append('photo_file',
    new Blob([photo.buffer], { type: photo.mime || 'image/jpeg' }),
    photo.name || 'photo.jpg');
  form.append('qr_file',
    new Blob([qr.buffer], { type: qr.mime || 'image/png' }),
    qr.name || 'qr.png');

  let res;
  let text;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: bdx ? {} : { 'X-API-Key': apiKey },
      body: form,
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    return {
      ok: false,
      error: res ? 'GATEWAY_RESPONSE_INTERRUPTED' : 'GATEWAY_UNREACHABLE',
      upstreamStatus: res?.status,
    };
  }

  // BD-X sometimes prepends PHP diagnostics to a valid JSON object.
  // Strip only the observed complete warning lines, never search HTML for JSON.
  if (bdx) {
    text = text.replace(/^\uFEFF/, '').trimStart();
    const warning = /^<br\s*\/?>\s*<b>Warning<\/b>:\s*is_readable\(\): open_basedir restriction in effect\. File\([^<>{}\r\n]{1,4096}\) is not within the allowed path\(s\): [^<>{}\r\n]{1,4096} in <b>[^<>{}\r\n]{1,4096}<\/b> on line <b>\d+<\/b><br\s*\/?>\s*/i;
    for (let n = 0; n < 4 && text.startsWith('<'); n++) {
      const match = warning.exec(text);
      if (!match) break;
      text = text.slice(match[0].length);
    }
  }
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON */ }

  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'GATEWAY_BAD_RESPONSE (HTTP ' + res.status + ')', upstreamStatus: res.status };
  }
  if (bdx) {
    // Never persist proxy payloads, URLs, or arbitrary upstream error text.
    if (res.ok && body.success === true && body.result?.success === true &&
        body.http_status === 200) {
      return { ok:true, verified:true, charged:body.charged === true ? 15 : body.charged === false ? 0 : null,
        remainingBalance:null, message:'Verification completed successfully' };
    }
    const reason = String(body.message || '').trim();
    const upstream = Number(body.http_status);
    if ((upstream >= 500 && upstream <= 599) || /service temporarily unavailable/i.test(reason)) {
      return {ok:false,error:'BDX_UNAVAILABLE',upstreamStatus:upstream >= 500 ? upstream : 503};
    }
    if (body.success === false && !body.charged && [200,400,422].includes(res.status) &&
        /^(verification request failed|record not found|face mismatch)\.?$/i.test(reason)) {
      return {ok:true, verified:false, charged:0, message:reason};
    }
    return {ok:false, error:'BDX_UNAVAILABLE', upstreamStatus:res.status};
  }
  const verified = isVerified(body);
  const message = String(body.message || body.error || '').slice(0, 300);
  const unavailable = !verified && /service temporarily unavailable/i.test(message);
  if (!res.ok || unavailable) {
    return { ...((verified || body.success === true || Number(body.charged) > 0) ? {chargeUncertain:true} : {}), ok: false, error: message || ('HTTP ' + res.status), upstreamStatus: res.status };
  }
  return {
    ok: true,
    verified,
    message: message || (verified ? 'Verification completed successfully' : 'Verification failed'),
    charged: numOrNull(body.charged),
    remainingBalance: numOrNull(body.remaining_balance),
    body,
  };
}

module.exports = { verify, isVerified, DEFAULT_GATEWAY_URL };
