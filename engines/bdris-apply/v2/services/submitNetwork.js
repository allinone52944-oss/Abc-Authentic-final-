'use strict';
/**
 * SUBMIT-NETWORK-CONFIRM (2026-12-22): the final submit's own
 * network tap. Live case that forced it: OTP send 200, one submit
 * click, clickOk:true, then 53s of DOM silence and
 * SUBMIT_OUTCOME_UNKNOWN — while no SMS ever arrived, i.e. the
 * application had NOT submitted. The DOM alone could not say
 * whether the click sent nothing, the code check was refused, the
 * application POST was still travelling, or the server answered
 * with an error page the probe did not recognise. This tap watches
 * exactly the two requests the site's verified flow makes
 * (v2/http/DESIGN.md): POST /api/otp/verify, then the form's own
 * multipart POST /br/application, whose response HTML carries the
 * success phrase, the labelled number and the print link.
 *
 * Privacy, by construction: request URLs are reduced to PATHNAME
 * the moment they are seen (the verify query carries the code and
 * the phone), request bodies are never read, the verify response
 * contributes ONLY its isVerified boolean, and the POST response
 * contributes only: success phrase present?, print link present?,
 * the labelled application number (kept in memory for the receipt;
 * summaries carry its last 4 only) and — on an error page — the
 * site's own first error sentence, digit-scrubbed. Nothing here
 * ever holds a code, a phone, a name, a BRN or a form field.
 */

const VERIFY_PATH = '/api/otp/verify';
const POST_PATH = '/br/application';
const PRINT_PATH = '/admin/br/application/print';
const SUCCESS_PHRASE = 'আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে';

const bnDigits = (s) => String(s || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));

// Labelled number only, same rule as StepHandler.labelledAckNumber:
// a bare digit run can be a BRN or a phone, never a receipt.
function labelledNumber(text) {
  const m = String(text || '').match(/(?:আবেদন(?:পত্র)?\s*(?:নম্বর|নং\.?)|Application\s*(?:No\.?|Number))\s*[:：#-]?[\s<>]*([\d০-৯]{4,20})/i);
  return m ? bnDigits(m[1]) : '';
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;?/gi, ' ')
    .replace(/&amp;?/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// One clean site sentence: whitespace collapsed, long digit runs
// (codes, phones, BRNs, numbers) masked, capped. Short diagnostic
// numbers (40/41, ৫ বার, 180) survive.
function cleanSentence(s, cap = 220) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/[\d০-৯][\d০-৯\s-]{5,}[\d০-৯]/g, '•••')
    .replace(/\b\d{6,}\b/g, '•••')
    .trim()
    .slice(0, cap);
}

/**
 * The site's own error wording from a POST response page, or ''.
 * Only error-shaped containers are read (alert-danger, text-danger,
 * invalid-feedback, label.error, error toast) — never the whole
 * form, so seated personal data can never ride into a reason or a
 * log. A bare framework error page (no form at all) contributes its
 * first heading/sentence instead.
 */
function postErrorSentence(html) {
  const src = String(html || '');
  if (!src) return '';
  const re = /<(div|span|p|li|label|small)[^>]*class="[^"]*(?:alert-danger|alert-error|text-danger|invalid-feedback|jq-icon-error|error-message|has-error|validation|error-summary|toast-error)[^"]*"[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  const found = [];
  while ((m = re.exec(src)) && found.length < 3) {
    const t = cleanSentence(stripTags(m[2]));
    // A lone asterisk / empty shell is a field marker, not a reason.
    if (t && /[A-Za-zঀ-৿]/.test(t) && t.length >= 4 && !found.includes(t)) found.push(t);
  }
  if (found.length) return found[0];
  const labelErr = src.match(/<label[^>]*class="[^"]*\berror\b[^"]*"[^>]*>([\s\S]*?)<\/label>/i);
  if (labelErr) {
    const t = cleanSentence(stripTags(labelErr[1]));
    if (t && t.length >= 4) return t;
  }
  // AJAX/JSON answer: only the site's own message/error string.
  if (/^\s*[{[]/.test(src)) {
    try {
      const j = JSON.parse(src);
      const cand = [j && j.message, j && j.error,
        j && j.errors && Object.values(j.errors).flat()[0],
        j && j.data && j.data.message].find((v) => typeof v === 'string' && v.trim());
      if (cand) return cleanSentence(cand);
    } catch { /* not JSON after all */ }
  }
  if (!/<form[\s>]/i.test(src)) {
    const h = src.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i) || src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const t = cleanSentence(stripTags(h ? h[1] : src), 160);
    if (t && /[A-Za-zঀ-৿]/.test(t)) return t;
  }
  return '';
}

/**
 * Which errors a bridge may recover, and which must stop.
 * Recoverable = the SITE/session/seating failed, the true data did
 * not: expired session/CSRF, a field/document/declaration that did
 * not seat, formatting-only validation. Substantive = the site
 * judged the filing itself (duplicate record, real data/document
 * rejection, wrong/expired code, the five-use cap) — those are
 * never forced, altered around, or re-filed unchanged.
 * Returns 'session' | 'reseat' | 'cap' | 'duplicate' |
 * 'substantive' | 'transient' | 'unknown'.
 */
function classifySubmitError(text, status) {
  const t = String(text || '');
  if (/৫\s*বার|5\s*বার|five|maximum.*(otp|limit|attempt)|otp.*limit|সীমা.*(শেষ|অতিক্রম)|too many/i.test(t)) return 'cap';
  if (/duplicate|ডুপ্লিকেট|ইতিমধ্যে.*(নিবন্ধ|আবেদন|রেকর্ড)|আগেই.*নিবন্ধ|already\s*(registered|exists|applied)/i.test(t)
    || (/একাধিক/.test(t) && /রেকর্ড/.test(t))
    || /multiple[^.]*\brecords?\b/i.test(t)) return 'duplicate';
  if (status === 403 || status === 419
    || /csrf|session.*(expired|invalid|timeout)|সেশন.*(শেষ|মেয়াদ)|forbidden|invalid\s*token|token.*expired/i.test(t)) return 'session';
  if (status >= 500) return 'transient';
  if (/প্রয়োজনীয় ফাইল|ফাইল আপলোড|কাগজ.*(নেই|আপলোড)|attachment|document.*(missing|required|upload)|ঘোষণা|declaration|আবশ্যক|পূরণ করুন|খালি|required|is required|must not be (empty|blank)|নির্বাচন করুন|select|ফরম্যাট|format|অক্ষর|ডিজিট|digits|length|সঠিক ফরম্যাটে/i.test(t)) return 'reseat';
  if (/সঠিক নয়|ভুল|মেয়াদ.*শেষ|expired|invalid|not\s*found|পাওয়া যায়নি|মিলছে না|does not match|rejected|গ্রহণযোগ্য নয়|বয়স|তারিখ.*(ভুল|সঠিক নয়)/i.test(t)) return 'substantive';
  return 'unknown';
}

function kindOf(method, pathname) {
  if (String(method || '').toUpperCase() !== 'POST') return null;
  if (pathname === VERIFY_PATH || pathname.endsWith(VERIFY_PATH)) return 'verify';
  if (pathname === POST_PATH || pathname.endsWith(POST_PATH)) return 'post';
  return null;
}
function pathnameOf(url) {
  try { return new URL(String(url || '')).pathname; } catch { return ''; }
}

/**
 * Attach the tap. Returns a live state object; with no page.on the
 * tap is honestly `attached:false` and the caller keeps its old
 * DOM-only behaviour (a tap that never existed proves nothing).
 * `now` is injectable so synthetic tests can travel minutes.
 */
function tapSubmitNetwork(firstPage, opts = {}) {
  let page = firstPage;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const state = {
    attached: !!(page && typeof page.on === 'function'),
    verify: { requests: 0, pending: 0, status: null, isVerified: null, failed: false, durationMs: null, startedAt: null, answeredAt: null, reading: false },
    post: { requests: 0, pending: 0, status: null, failed: false, durationMs: null, startedAt: null, answeredAt: null,
      successPhrase: false, printLink: false, ackNum: '', errorText: '', bodyRead: false,
      reading: false, bodyBytes: null, hasForm: null, locationPath: null, finalStatus: null, finalPath: null },
    // A verify the site once accepted stays accepted, even if a
    // later careful re-click is refused because the code is spent.
    verifyEverOk: false,
    postEverRejected: false,
    attempts: 1,
  };
  const inflight = new Map(); // request object -> {kind, at}

  const onRequest = (req) => {
    try {
      const kind = kindOf(req.method && req.method(), pathnameOf(req.url && req.url()));
      if (!kind) return;
      const s = state[kind];
      s.requests++; s.pending++; s.startedAt = now(); s.failed = false;
      if (kind === 'post') { s.successPhrase = false; s.printLink = false; s.ackNum = ''; s.errorText = ''; s.bodyRead = false; s.status = null; }
      inflight.set(req, { kind, at: s.startedAt });
    } catch { /* a tap never breaks the filing */ }
  };
  const settle = (req, kindHint) => {
    const rec = req ? inflight.get(req) : null;
    if (rec) inflight.delete(req);
    const kind = (rec && rec.kind) || kindHint;
    if (!kind) return null;
    const s = state[kind];
    s.pending = Math.max(0, s.pending - 1);
    s.answeredAt = now();
    s.durationMs = rec ? Math.max(0, s.answeredAt - rec.at)
      : (s.startedAt ? Math.max(0, s.answeredAt - s.startedAt) : null);
    return kind;
  };
  const applyPostBody = (s, body) => {
    if (!body) return;
    s.bodyRead = true; s.bodyBytes = body.length; s.hasForm = /<form[\s>]/i.test(body);
    s.successPhrase = s.successPhrase || body.includes(SUCCESS_PHRASE);
    s.printLink = s.printLink || body.includes(PRINT_PATH);
    if (!s.ackNum) s.ackNum = (s.successPhrase || s.printLink) ? labelledNumber(stripTags(body)) || labelledNumber(body) : '';
    if (!s.successPhrase && !s.errorText) s.errorText = postErrorSentence(body);
  };
  const onResponse = async (res) => {
    try {
      const req = typeof res.request === 'function' ? res.request() : null;
      const hint = kindOf(req && req.method && req.method(), pathnameOf(res.url && res.url()));
      // REDIRECT-FINAL (2026-12-22): a form POST commonly answers
      // 302 with an empty body and the REAL answer (success page or
      // the form again with its errors) is the document GET that
      // follows. The tap watched only the POST, so that shape read
      // as "answered, nothing recognisable" and settled to unknown
      // in ~31s live. After a POST, the next document response is
      // this filing's final page and is read the same scrubbed way.
      if (!hint && state.post.requests > 0 && req
          && String((req.method && req.method()) || '').toUpperCase() === 'GET'
          && (!req.resourceType || req.resourceType() === 'document')) {
        const s = state.post;
        s.finalStatus = typeof res.status === 'function' ? res.status() : null;
        s.finalPath = pathnameOf(res.url && res.url()) || null;
        s.reading = true;
        try { applyPostBody(s, typeof res.text === 'function' ? await res.text() : ''); }
        catch { /* DOM probe still stands */ } finally { s.reading = false; }
        return;
      }
      const kind = settle(req, hint);
      if (!kind) return;
      const s = state[kind];
      s.status = typeof res.status === 'function' ? res.status() : null;
      if (kind === 'post') {
        try {
          const h = (typeof res.headers === 'function' && res.headers()) || {};
          if (h.location) s.locationPath = pathnameOf(new URL(h.location, 'https://bdris.gov.bd').href) || null;
        } catch { /* no headers on a test double */ }
      }
      // pending dropped at settle(); body still travelling must not
      // read as an answered-but-empty response.
      s.reading = true;
      let body = '';
      try { body = typeof res.text === 'function' ? await res.text() : ''; } catch { body = ''; }
      finally { s.reading = false; }
      if (kind === 'verify') {
        s.isVerified = null;
        try {
          const j = JSON.parse(body);
          const v = j && (j.isVerified !== undefined ? j.isVerified : (j.data && j.data.isVerified));
          if (typeof v === 'boolean') s.isVerified = v;
        } catch { /* non-JSON: status alone stands */ }
        if (s.isVerified === true) state.verifyEverOk = true;
        return;
      }
      applyPostBody(s, body);
      if (!s.successPhrase && s.status && s.status < 500) state.postEverRejected = true;
    } catch { /* a tap never breaks the filing */ }
  };
  const onFailed = (req) => {
    try {
      const hint = kindOf(req.method && req.method(), pathnameOf(req.url && req.url()));
      const kind = settle(req, hint);
      if (kind) state[kind].failed = true;
    } catch { /* a tap never breaks the filing */ }
  };

  if (state.attached) {
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfailed', onFailed);
  }

  // A fresh-session replay swaps the page under the filing; the
  // tap (and everything it already proved) moves with it.
  state.reattach = (next) => {
    if (!next || next === page || typeof next.on !== 'function') return false;
    state.detach();
    page = next; state.attached = true;
    page.on('request', onRequest); page.on('response', onResponse); page.on('requestfailed', onFailed);
    return true;
  };
  state.detach = () => {
    if (!state.attached || typeof page.off !== 'function') return;
    try { page.off('request', onRequest); page.off('response', onResponse); page.off('requestfailed', onFailed); } catch { /* gone */ }
  };
  // A replay bridge starts a NEW attempt on a rebuilt page: the
  // refused attempt's stage must not mask the new click's network.
  // What was ever proven (code accepted, POST refused) is kept.
  state.newAttempt = () => {
    state.attempts++;
    state.verify = { requests: 0, pending: 0, status: null, isVerified: null, failed: false, durationMs: null, startedAt: null, answeredAt: null, reading: false };
    state.post = { requests: 0, pending: 0, status: null, failed: false, durationMs: null, startedAt: null, answeredAt: null,
      successPhrase: false, printLink: false, ackNum: '', errorText: '', bodyRead: false,
      reading: false, bodyBytes: null, hasForm: null, locationPath: null, finalStatus: null, finalPath: null };
    inflight.clear();
  };
  state.nothingSent = () => state.verify.requests === 0 && state.post.requests === 0;
  state.postSent = () => state.post.requests > 0;
  state.inFlight = () => state.verify.pending > 0 || state.post.pending > 0;
  // The one stage name the journal and the outcome logic share.
  state.stage = () => {
    const v = state.verify; const p = state.post;
    if (p.pending > 0 || p.reading) return 'post_in_flight';
    if (p.requests > 0) return p.failed ? 'post_failed' : 'post_response';
    if (v.pending > 0 || v.reading) return 'verify_in_flight';
    if (v.requests === 0) return 'no_verify_request';
    if (v.failed) return 'verify_failed';
    if (v.isVerified === true) return 'verify_ok_no_post';
    if (v.isVerified === false || (v.status && (v.status < 200 || v.status >= 300))) return 'verify_rejected';
    // Answered 2xx with no readable boolean: the site's page decides
    // next (it posts, or it does not) — treated like verify-ok grace,
    // never as a rejection we invented.
    return 'verify_ok_no_post';
  };
  // Journal-safe: stages, counts, statuses, timings, booleans, the
  // number's last 4, and the already digit-scrubbed site sentence.
  state.summary = () => ({
    stage: state.stage(), attempts: state.attempts,
    verify: { requests: state.verify.requests, pending: state.verify.pending, status: state.verify.status,
      isVerified: state.verify.isVerified, failed: state.verify.failed || undefined, durationMs: state.verify.durationMs },
    post: { requests: state.post.requests, pending: state.post.pending, status: state.post.status,
      failed: state.post.failed || undefined, durationMs: state.post.durationMs,
      successPhrase: state.post.successPhrase || undefined, printLink: state.post.printLink || undefined,
      ackTail: state.post.ackNum ? state.post.ackNum.slice(-4) : undefined,
      error: state.post.errorText || undefined,
      bodyBytes: state.post.bodyBytes, hasForm: state.post.hasForm,
      locationPath: state.post.locationPath || undefined,
      finalStatus: state.post.finalStatus, finalPath: state.post.finalPath || undefined },
  });
  return state;
}

module.exports = {
  tapSubmitNetwork, classifySubmitError, postErrorSentence, cleanSentence,
  labelledNumber, stripTags, SUCCESS_PHRASE, PRINT_PATH, VERIFY_PATH, POST_PATH,
};
