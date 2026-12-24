/**
 * StepHandler — Form step execution for BDRIS application
 *
 * Principles:
 * - Each step is an independent command
 * - Clear inputs, guaranteed outputs
 * - Progress events for UI feedback
 * - Idempotent where possible
 *
 * Migrated from v1 with clean architecture:
 * - No global state
 * - Explicit dependencies
 * - Testable in isolation
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { signApplication, signFilingFailure } = require('../../../../shared/bdrisApplicationProof');
const { scrubLogText, scrubLogReason } = require('../core/logScrub');
const { tapSubmitNetwork, classifySubmitError, cleanSentence } = require('./submitNetwork');
const { exactGeoMatchIndex } = require('../http/geoMatch');

// ═══════════════════════════════════════════════════════════════
// Charge receipt verification — copied faithfully from v1
// (engines/bdris-apply/server.js :: verifyChargeToken)
// backend /charge/* endpoint দেয় — v1.<userId>.<kind>.<ref>.<ts>.<mac>
// ═══════════════════════════════════════════════════════════════
const getJwtSecret = () => process.env.ABC_JWT_SECRET || process.env.JWT_SECRET || '';

function verifyChargeToken(tok, userId, kind, secretOverride) {
  try {
    const secret = secretOverride || getJwtSecret();
    if (!secret || !tok) return false;
    const p = String(tok).split('.');
    if (p.length !== 6 || p[0] !== 'v1') return false;
    const [, tUid, tKind, tRef, tTs, tMac] = p;
    if (tKind !== kind) return false;
    if (String(tUid) !== String(userId)) return false;
    const ts = parseInt(tTs, 10);
    if (!ts || Math.abs(Date.now() - ts) > 30 * 60 * 1000) return false; // 30 min window
    const mac = crypto.createHmac('sha256', secret).update(p.slice(0, 5).join('.')).digest('hex');
    if (mac.length !== tMac.length) return false;
    return crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(tMac));
  } catch { return false; }
}

// ── Single-use submit tokens (2026-10-26, A-to-Z audit) ──
// A charge token is v1.<uid>.<kind>.<ref>.<ts>.<mac> with a 30-minute
// window, but nothing stopped the SAME token submitting a SECOND,
// different application within that window (backend idempotency only
// prevents a second CHARGE, not a second submit). Consumption is
// therefore recorded ONLY at the clean success point (submitS4's
// ok:true/completed return, HTTP chain's ok:true return) — never on
// attempt — so an OTP retry after a failed submit keeps its token.
// Store is process-local (the engine is one subprocess): an engine
// restart clears it, which is a documented residual, not a silent
// bypass — the 30-minute window still bounds any replay.
// PDF tokens are deliberately NOT consumed: re-downloading one's own
// already-paid PDF (e.g. from History) is legitimate, and the pdf
// token's ref is ack-bound via the frontend shim (pdf-<ack>).
const _consumedSubmitTokens = new Map(); // payment identity -> { e: expiry epoch ms, o: 'success'|'failed'|'unknown' }
// AUDIT GROUP A #7 (2026-12-18): consumption is keyed by the PAYMENT
// (uid+kind+ref), never the token string. The backend re-issues a
// fresh token (new ts/mac, SAME ref) for an already-charged
// idempotency key, so the old string key let one payment submit a
// second application. The record outlives the 30-minute token window
// (30 days) for the same reason: a token re-issued after the first
// expired must still read consumed. Refund / carry-forward is NOT
// decided here — that is the owner's pending decision; this only
// stops a second submit on one payment.
function _consumedKey(tok) {
  const q = String(tok || '').split('.');
  return (q.length === 6 && q[0] === 'v1' && q[3]) ? q[1] + '|' + q[2] + '|' + q[3] : String(tok || '');
}
const _CONSUMED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function _consumedExpiry(v) { return typeof v === 'number' ? v : Number(v && v.e) || 0; }
function _pruneConsumedSubmitTokens(now) {
  for (const [t, v] of _consumedSubmitTokens) if (_consumedExpiry(v) <= now) _consumedSubmitTokens.delete(t);
  while (_consumedSubmitTokens.size > 5000) {
    _consumedSubmitTokens.delete(_consumedSubmitTokens.keys().next().value);
  }
}
// AUDIT #4 (2026-11-05): the store used to be process-local only —
// an engine restart cleared it, so the SAME token could submit a
// SECOND, different application within its 30-minute window (one
// payment, two filings). Consumption is now durable: when a store
// file is configured, every consume is written through to disk and
// the file is (re)loaded on miss, so a restart keeps the record.
// The engine has no DB access by design (no pg dependency, no
// DATABASE_URL reaches it), so the durable store is a JSON file
// next to OriginalFetcher's shared index — the engine's established
// persistence pattern — not a new database connection. The file is
// server-side only, never served. Writes are best-effort: a disk
// failure never blocks a submit (memory still holds the token);
// the failure mode then is exactly the old one, not worse.
let _consumedTokensFile = null;
function _setConsumedTokensFile(filePath) {
  _consumedTokensFile = filePath ? String(filePath) : null;
  if (_consumedTokensFile) _loadConsumedTokensFromFile();
}
function _loadConsumedTokensFromFile() {
  if (!_consumedTokensFile) return;
  try {
    const m = JSON.parse(fs.readFileSync(_consumedTokensFile, 'utf8'));
    if (m && typeof m === 'object') {
      const now = Date.now();
      for (const [t, val] of Object.entries(m)) {
        const e = _consumedExpiry(val);
        const k = _consumedKey(t); // legacy full-token keys migrate to payment identity
        if (k && Number.isFinite(e) && e > now && !_consumedSubmitTokens.has(k)) {
          // Legacy records carried expiry only: outcome unknown, to be
          // reconciled against the backend's application record.
          const o = (val && (val.o === 'success' || val.o === 'failed')) ? val.o : 'unknown';
          _consumedSubmitTokens.set(k, { e, o });
        }
      }
      _pruneConsumedSubmitTokens(now);
    }
  } catch { /* missing/corrupt file: start from memory only */ }
}
function _persistConsumedTokens() {
  if (!_consumedTokensFile) return;
  try {
    _pruneConsumedSubmitTokens(Date.now());
    const tmp = _consumedTokensFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(_consumedSubmitTokens)));
    fs.renameSync(tmp, _consumedTokensFile);
  } catch { /* disk failure must never block a submit */ }
}
// Test seam: clears ONLY the in-memory map, simulating an engine
// restart's memory loss. The file is untouched, so a token consumed
// before the "restart" must still read as consumed afterwards.
function _clearConsumedTokensMemory() {
  _consumedSubmitTokens.clear();
}
function isSubmitTokenConsumed(tok) {
  if (!tok) return false;
  _pruneConsumedSubmitTokens(Date.now());
  const k = _consumedKey(tok);
  if (_consumedSubmitTokens.has(k)) return true;
  if (_consumedTokensFile) {
    _loadConsumedTokensFromFile();
    return _consumedSubmitTokens.has(k);
  }
  return false;
}
// Returns false if the token was already consumed (caller must NOT
// treat that as a success-path failure — the gate already rejects
// consumed tokens before any attempt, so this only fires on a
// concurrent double-submit race, where the submission itself has
// already happened once).
// SPENT-TOKEN RECONCILE (2026-12-22): a consumed payment is not one
// dead end. 'failed' = proven definitive failure (refund may not
// have landed); 'success' = a real application exists; 'unknown' =
// legacy record, backend application record decides. The gate
// returns this shape so the page can reconcile and, when no
// application exists, re-issue on the next generation in the SAME
// press (refund first, then fresh charge — net one payment).
function submitTokenSpentOutcome(tok) {
  if (!isSubmitTokenConsumed(tok)) return null;
  const v = _consumedSubmitTokens.get(_consumedKey(tok));
  return (v && (v.o === 'success' || v.o === 'failed')) ? v.o : 'unknown';
}
function spentSubmitTokenResult(tok, userId) {
  const outcome = submitTokenSpentOutcome(tok);
  if (!outcome) return null;
  console.log('TOKEN-SPENT:', JSON.stringify({ outcome }));
  if (outcome === 'success') {
    return {
      ok: false, blocked: true, code: 'CHARGE_TOKEN_SPENT_SUCCESS', spentOutcome: outcome,
      message: 'এই আবেদনটি ইতিমধ্যে জমা হয়েছে।',
      failed: [{ field: 'পেমেন্ট', reason: 'এই আবেদনটি ইতিমধ্যে জমা হয়েছে।' }],
    };
  }
  const ref = chargeTokenRef(tok);
  const failureProof = ref ? signFilingFailure(userId, ref) : null;
  return {
    ok: false, blocked: true, code: 'CHARGE_TOKEN_SPENT', spentOutcome: outcome,
    filingFailed: !!failureProof, chargeRef: ref, failureProof,
    message: 'আগের পেমেন্টটি মিলিয়ে আবার জমা দেওয়া হচ্ছে।',
    failed: [{ field: 'পেমেন্ট', reason: 'আগের পেমেন্টটি মিলিয়ে আবার জমা দেওয়া হচ্ছে।' }],
  };
}
function consumeSubmitToken(tok, outcome = 'success') {
  const p = String(tok || '').split('.');
  const ts = parseInt(p[4], 10);
  if (!ts) return false;
  const now = Date.now();
  _pruneConsumedSubmitTokens(now);
  const k = _consumedKey(tok);
  if (_consumedSubmitTokens.has(k)) return false;
  _consumedSubmitTokens.set(k, { e: now + _CONSUMED_TTL_MS, o: outcome === 'failed' ? 'failed' : 'success' });
  _persistConsumedTokens();
  return true;
}

// FAILED-FILING REFUND (2026-12-18): mark a PROVEN-definitive failure.
// Callers invoke this ONLY where the filing certainly did not land:
// every pre-click exit (nothing was ever sent to BDRIS), an explicit
// FRESH BDRIS rejection after the click, or a confirmation warning
// that was never confirmed. Silence, a stale pre-click error, a
// timeout, an exception, OP_IN_FLIGHT and the payment gate itself
// never pass through here — their outcome is unknown or uncharged,
// so no proof exists and the backend cannot refund them. The payment
// is consumed with the proof: a refunded payment must never submit
// again, and the retry charges fresh under the next generation ref.
// The token must already have verified (the ref is read from it).
function chargeTokenRef(tok) {
  const q = String(tok || '').split('.');
  return (q.length === 6 && q[0] === 'v1' && q[2] === 'submit' && q[3]) ? q[3] : null;
}
function definitiveSubmitFailure(tok, userId, result) {
  const ref = chargeTokenRef(tok);
  if (!ref || isSubmitTokenConsumed(tok)) return result;
  const failureProof = signFilingFailure(userId, ref);
  if (!failureProof) return result; // no secret: never consume unrefundably
  consumeSubmitToken(tok, 'failed');
  return { ...result, filingFailed: true, chargeRef: ref, failureProof };
}

// ── RELATION/GENDER/ORDER EXACT (audit items 3+4, 2026-12-18) ──
// A chosen relation is a declaration about a real person: the bot
// seats EXACTLY that radio (OTHER/OTHERS are the same site enum
// spelled two ways) or stops honestly naming the site's real list.
// The old SELF -> FATHER -> vis[0] chain declared the father when
// the mother/grandfather was chosen for a pre-2013 minor (SELF was
// forced, was not visible, and FATHER was seated instead), and any
// unseen relation became whatever radio came first. Pre-2013 adults
// are unchanged in outcome: the own UI already offers them only
// নিজ/অন্যান্য, so নিজ is now seated because it was CHOSEN, never
// substituted. Gender/child order likewise: no invented male/1st,
// exact digit groups (১১ম is 11, never ১ম), paste spellings mapped.
const RELATION_VALUE = { 'পিতা': 'FATHER', 'মাতা': 'MOTHER', 'নিজ': 'SELF', 'পিতামহ': 'GRANDFATHER', 'পিতামহী': 'GRANDMOTHER', 'মাতামহ': 'MATERNALGRANDFATHER', 'মাতামহী': 'MATERNALGRANDMOTHER', 'অভিভাবক': 'GUARDIAN', 'অন্যান্য': 'OTHERS' };
const RELATION_BN = { OTHER: 'অন্যান্য', OTHERS: 'অন্যান্য', FATHER: 'পিতা', MOTHER: 'মাতা', SELF: 'নিজ', GRANDFATHER: 'পিতামহ', GRANDMOTHER: 'পিতামহী', MATERNALGRANDFATHER: 'মাতামহ', MATERNALGRANDMOTHER: 'মাতামহী', GUARDIAN: 'অভিভাবক' };
function relationSiteValue(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t) return '';
  return RELATION_VALUE[t] || t.toUpperCase().replace(/[\s_-]+/g, '');
}
function relationMatches(value, want) {
  return !!want && (value === want
    || (['OTHER', 'OTHERS'].includes(want) && ['OTHER', 'OTHERS'].includes(value)));
}
// Honest stop text: chosen relation, the site's REAL visible list
// (Bengali name where known, else the site's own label/value), and
// the correction path. Draft intact is a fact here — nothing was
// seated, uploaded or submitted on this path.
function relationStopReason(chosen, options) {
  const list = [...new Set((options || []).map((o) => {
    const v = String((o && o.value) || '').trim();
    return RELATION_BN[v] || String((o && o.label) || '').trim() || v;
  }).filter(Boolean))];
  const chosenBn = RELATION_BN[relationSiteValue(chosen)] || String(chosen || '').trim();
  if (!list.length) {
    return `BDRIS-এ নির্বাচিত আবেদনকারীর সম্পর্কটি (${chosenBn}) পাওয়া যায়নি — সাইটে সম্পর্কের তালিকাই দেখা যাচ্ছে না। অন্য কোনো সম্পর্ক বসানো হয়নি, খসড়া অক্ষত আছে। একটু পরে আবার চেষ্টা করুন; তালিকা এলে ডকুমেন্ট ধাপে সম্পর্ক মিলিয়ে নিন।`;
  }
  return `BDRIS-এ নির্বাচিত আবেদনকারীর সম্পর্কটি (${chosenBn}) পাওয়া যায়নি — সাইটে এখন আছে: ${list.join(', ')}। অন্য কোনো সম্পর্ক বসানো হয়নি, খসড়া অক্ষত আছে। ডকুমেন্ট ধাপে ফিরে এই তালিকার সঠিক সম্পর্কটি বেছে আবার চেষ্টা করুন।`;
}
// Canonical own-UI gender label, or '' when unrecognised (never a
// guess). Female is tested before male — "Female" contains "male".
function normalizeGender(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t) return '';
  if (/তৃতীয়|তৃতিয়|হিজড়া|হিজরা|third|transgender/i.test(t)) return 'তৃতীয় লিঙ্গ';
  if (/মহিলা|নারী|মেয়ে|কন্যা|female|woman|girl/i.test(t) || /^f$/i.test(t)) return 'মহিলা';
  if (/পুরুষ|ছেলে|পুত্র|male|\bman\b|boy/i.test(t) || /^m$/i.test(t)) return 'পুরুষ';
  return '';
}
// Child order as an exact number 1-11, or null. Digits decide when
// present, as ONE group (১১ম/11th = 11; the old substring find saw
// ১ম inside ১১ম, and \d{1,2} would read 111 as 11). Out-of-range
// digits are null, never clamped. Words only when no digits at all.
function thChildNumber(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t) return null;
  const m = bnToArab(t).match(/\d+/);
  if (m) { const n = parseInt(m[0], 10); return n >= 1 && n <= 11 ? n : null; }
  const WORDS = [['একাদশ', 11], ['দশম', 10], ['নবম', 9], ['অষ্টম', 8], ['সপ্তম', 7], ['ষষ্ঠ', 6], ['পঞ্চম', 5], ['চতুর্থ', 4], ['তৃতীয়', 3], ['তৃতিয়', 3], ['দ্বিতীয়', 2], ['দ্বিতিয়', 2], ['দিতীয়', 2], ['দিতিয়', 2], ['প্রথম', 1]];
  for (const [w, n] of WORDS) if (t.includes(w)) return n;
  const EN = ['eleventh', 'tenth', 'ninth', 'eighth', 'seventh', 'sixth', 'fifth', 'fourth', 'third', 'second', 'first'];
  const low = t.toLowerCase();
  for (let i = 0; i < EN.length; i++) if (new RegExp('\\b' + EN[i] + '\\b').test(low)) return 11 - i;
  return null;
}

// কততম সন্তান — v1 thChildSite (live-verified): frontend "৩য়" → সাইট
// অপশন "৩" (বাংলা সংখ্যা, 1–11)। Exact number only (above); an
// unrecognised value passes through untouched for old callers, but
// submitS1 gates on thChildNumber before anything is seated.
function thChildSite(v) {
  const n = thChildNumber(bnNorm(v));
  if (n) return String(n).replace(/[0-9]/g, d => '০১২৩৪৫৬৭৮৯'[+d]);
  return v;
}

// Application-number extraction for the SUBMIT success gate
// (2026-10-26, submit-debug): only a LABELLED number
// ("আবেদনপত্র নম্বর : ...") or a 17-digit number counts as success
// proof. The old generic 7–12-digit fallback could match any number
// on the page (a phone fragment, a year, a code) and falsely mark a
// failed submit as COMPLETED, so it is deliberately NOT here. The
// labelled form is the live-verified shape (2026-10-11: the number
// sits in the lower panel, not in the success banner).
function labelledAckNumber(bodyText) {
  const body = String(bodyText || '');
  // Labelled only, in every label shape the site uses: আবেদন
  // নম্বর / আবেদনপত্র নম্বর / আবেদন নং / Application No. /
  // Application Number. An unlabelled number is still never proof
  // (except the pre-existing bare 17-digit rule below).
  const m = body.match(/(?:আবেদন(?:পত্র)?\s*(?:নম্বর|নং\.?)|Application\s*(?:No\.?|Number))\s*[:：#-]?\s*([\d\u09E6-\u09EF]{4,20})/i);
  return m ? m[1] : '';
}
// SUBMIT-HONESTY (audit item 2): a DONE needs labelledAckNumber only —
// a bare 17-digit run in a banner can be a BRN, never an application
// number we may claim. extractAckNumber keeps its old bare rule for
// its other callers/tests; the submit gate below does not use it.
function extractAckNumber(bodyText) {
  const labelled = labelledAckNumber(bodyText);
  if (labelled) return labelled;
  const m = String(bodyText || '').match(/\b\d{17}\b/);
  return m ? m[0] : '';
}
const SUBMIT_UNKNOWN_BN = 'আবেদন জমা হয়ে থাকতে পারে, আবার নাও হতে পারে — আমরাই এই সেশনেই ফল খুঁজছি, পেজটি খোলা রাখুন; নম্বর পেলেই এখানে দেখাব। অন্ধভাবে আবার জমা দেবেন না (ডুপ্লিকেট আবেদন হতে পারে)। ফল না এলে তবেই “আবেদনের অবস্থা” দেখুন।';

// ═══════════════════════════════════════════════════════════════
// Pure helpers — copied faithfully from v1 (engines/bdris-apply/server.js)
// ═══════════════════════════════════════════════════════════════

function hasLetters(s) {
  return /[A-Za-z\u0980-\u09FF]/.test(String(s || ''));
}
function cleanName(s) {
  // নিয়ম (user, 2026-10-13): নামের পাশে যে চিহ্নই থাকুক — ডট, কোলন,
  // ব্যাকটিক, *, / — কোনোটাতেই আবেদন আটকাবে না। অক্ষর (বাংলা/ইংরেজি),
  // স্পেস, ব্যাকটিক আর ডট (cinno/dot — শেষ ধাপের জন্য হুবহু রাখা)
  // ছাড়া বাকি সব চিহ্ন বাদ; চিহ্ন-শুধু থাকলে ফাঁকা (১-নামের লজিকে
  // এগিয়ে যাবে, ভুয়া নাম বানানো নয়)। 2026-12-18: dot-ও নামের
  // অক্ষর — "Mst. Fatema", "Rahim`.", এক-নামে dot, সবই আটকাবে না।
  // AUDIT #16 hyphen: 'Abdul-Karim' used to become 'AbdulKarim' —
  // two words welded into a different name. The site's name rules
  // are Letters rules, so a hyphen cannot be typed or restored
  // without relaxing its validator, and no new relaxation is added
  // here. The draft/preview keep 'Abdul-Karim' exactly (frontend
  // hint says so); the site gets the honest spaced form.
  const t = String(s || '').replace(/[-\u2010-\u2015]/g, ' ').replace(/[^A-Za-z\u0980-\u09FF\u200C\u200D`. ]/g, '').replace(/\s+/g, ' ').trim();
  return hasLetters(t) ? t : '';
}
// 2026-10-11 (live-verified): BDRIS নামে ` (cinno) একদমই নেয় না — সাইটে টাইপ হয়
// চিহ্ন-ছাড়া রূপ (transitName)। Dot-ও একই পথে: যাচাই/ধাপ-পার হওয়ার
// সময় dot/backtick ছাড়া (verify BRN+DOB দিয়ে, নামের চিহ্ন gate নয়),
// শেষ নাম-ধাপে cleanName-এর হুবহু রূপ ফেরে (buildCinnos)।
function transitName(s) {
  return cleanName(s).replace(/[`\.]/g, '').replace(/\s+/g, ' ').trim();
}
function hasNameMarks(s) { return /[`\.]/.test(String(s || '')); }
// AUDIT #16 house/road read-back: _typeInto reported success
// whatever the site kept, so a maxlength truncation filed a cut
// address silently. Pure verdict: exact (whitespace/case aside) =
// null; empty, truncated or changed = the real Bengali reason,
// draft untouched, nothing shortened for the user.
function houseRoadReadBack(want, got, label) {
  const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  const w = norm(want); const g = norm(got);
  if (!w) return null;
  if (!g) return `${label} সরকারি সাইটের ঘরে বসেনি — খসড়ায় পুরো ঠিকানা অক্ষত আছে, আবার চেষ্টা করুন।`;
  if (w.toLowerCase() === g.toLowerCase()) return null;
  if (g.length < w.length && w.toLowerCase().startsWith(g.toLowerCase())) {
    return `${label} সরকারি সাইট ${g.length} অক্ষরে কেটে দিয়েছে (আপনার লেখা ${w.length} অক্ষর) — কাটা ঠিকানা জমা দেওয়া হয়নি। খসড়ায় পুরো ঠিকানা আছে; ওই ঘরটা ছোট করে আবার পাঠান।`;
  }
  return `${label} সরকারি সাইটে হুবহু বসেনি — খসড়ায় আপনার লেখা অক্ষত আছে, ঘরটা মিলিয়ে আবার পাঠান।`;
}
// ── GUARDIAN/OTHERS NAME (audit item 8, 2026-12-18) ──
// The own form already collects the other person (BRN + DOB +
// English name, the only fields the site block has — no Bangla
// name exists in code or on the site), and _fillOthersPerson
// types the mark-free transit form the site accepts (the exact
// typed name stays in the draft/preview). What was missing: the S4 probe
// autofix refilled an empty #applicantName with the SUBJECT's
// name even for a guardian/other filing — the wrong person.
// One field, one full name: a single-word name goes once, never
// split or doubled; marks-only has no letters and is no name.
function isOtherPersonRelation(v) {
  return ['GUARDIAN', 'OTHER', 'OTHERS'].includes(relationSiteValue(v));
}
function applicantNameTransit(data = {}) {
  if (isOtherPersonRelation(data.relation)) {
    return transitName((data.other || (data.s3 && data.s3.other) || {}).en);
  }
  const s1 = data.s1 || {};
  return [s1.firstNameEn, s1.lastNameEn].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
}
// ── DOC UPLOAD VALIDATION (audit item 10, 2026-12-18) ──
// BDRIS evidence in code is JPG/PNG only, both paths (this bot
// step and http/client.js UPLOAD_MIME_TYPES); nothing anywhere
// shows the site accepting a PDF, so a PDF is never uploaded
// blind. The old check trusted the claimed mime/name: any
// image/* (HEIC/WebP an old draft or another client carried)
// passed unreadable, and a missing docType silently became 40
// (type by default, not by the user's labelled slot). Now the
// BYTES decide: real JPEG/PNG signature, explicit 40/41, and
// the 2MB site limit — mime/extension are normalised to the
// bytes so a PNG named .jpg still uploads as what it is. A
// rejection names the file and the real reason in Bengali; no
// document is substituted, converted here, or re-typed.
const DOC_MAX_BYTES = 2 * 1024 * 1024;
function docMagicKind(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return 'png';
  const head = b.slice(0, 16).toString('latin1');
  if (head.startsWith('%PDF')) return 'pdf';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.slice(4, 8) === 'ftyp' && /heic|heix|hevc|hevx|mif1|mif2|msf1|heif/.test(head.slice(8, 16))) return 'heic';
  return '';
}
function validateDocUpload(d) {
  const name = String((d && d.name) || 'ফাইল');
  const docType = String((d && d.docType) ?? '');
  if (!['40', '41'].includes(docType)) {
    return { ok: false, reason: `${name} — কাগজের ধরন (৪০ বা ৪১) বাছা হয়নি; ধরন অনুমান করে আপলোড করা হয়নি, ডকুমেন্ট ধাপে ধরন বেছে আবার চেষ্টা করুন` };
  }
  let buf;
  try { buf = Buffer.from(String((d && d.base64) || ''), 'base64'); } catch { buf = Buffer.alloc(0); }
  if (!buf.length) return { ok: false, reason: `${name} — ছবির তথ্য নেই; ছবিটি আবার যোগ করুন` };
  if (buf.length > DOC_MAX_BYTES) {
    return { ok: false, reason: `${name} — ২ MB-এর বেশি; ডকুমেন্ট ধাপে ছবিটি আবার যোগ করুন (যোগ করার সময়ই পড়া-যায় এমন রেখে ছোট করা হবে)` };
  }
  const kind = docMagicKind(buf);
  if (kind === 'pdf') return { ok: false, reason: `${name} — মূল সাইট কাগজ হিসেবে PDF নেয় না, শুধু JPG/PNG ছবি নেয়; PDF-এর পাতার ছবি (স্ক্রিনশট/ফটো) যোগ করুন` };
  if (kind === 'heic' || kind === 'webp') return { ok: false, reason: `${name} — এই ছবির ধরন (${kind.toUpperCase()}) মূল সাইট পড়তে পারে না; ডকুমেন্ট ধাপে ছবিটি আবার যোগ করুন (যোগ করার সময় JPG করা হবে, না হলে ফোনের ক্যামেরা সেটিংসে JPG/Most Compatible করে আবার তুলুন)` };
  if (kind !== 'jpeg' && kind !== 'png') return { ok: false, reason: `${name} — আসল JPG/PNG ছবি নয়; কাগজের পরিষ্কার JPG/PNG ছবি আবার যোগ করুন` };
  const ext = kind === 'png' ? '.png' : '.jpg';
  const base = name.replace(/\.[A-Za-z0-9]{2,5}$/, '') || 'document';
  return { ok: true, doc: { ...d, docType, mimeType: kind === 'png' ? 'image/png' : 'image/jpeg', name: base + ext } };
}
function isoToBdFormat(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${d}/${m}/${y}`;
}
// applicant DOB (ISO) → 2013-এর আগে কিনা (2013 সাল নিজে unverified)
function isPre2013(iso) {
  if (!iso) return false;
  return String(iso).slice(0, 10) < '2013-01-01';
}
function isParentBrnExempt(iso) {
  return isPre2013(iso);
}
// বাংলা লেবেল normalization (live-verified 2026-10-10):
// পেজে "রাজবাড়ী" (ড় = U+09DC) আসে, টাইপ করা মানে "রাজবাড়ী" (ড় = ড+়) হতে পারে।
// NFKC + ড়→ড় একরূপ + ZWJ/ZWNJ বাদ → select মিলিয়ে নেওয়া যায়।
function bnNorm(s) {
  return String(s || '').normalize('NFKC')
    .replace(/\u09DC/g, '\u09A1\u09BC')
    .replace(/[\u200C\u200D]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
// AUDIT #11 (2026-12-18) — foreign birth / embassy. Verified in code:
// the country could already be non-Bangladesh (manual list + auto text,
// country seated exact-first in _fillAddressSection), and the embassy
// checkbox #bdMissionCheckbox was already checked in S0 — but every
// layer still demanded the Bangladesh division/district/upazila/union/
// ward cascade, a stale BD cascade in a draft was seated under a
// foreign country, and the mission selection was never captured or
// seated. One shared test: empty country is the BD default (old drafts
// unchanged); only a stated non-BD country is foreign. Exact country/
// city travel as typed — no mission, ward or post office is invented.
function isForeignCountry(country) {
  const c = bnNorm(country).toLowerCase();
  if (!c) return false;
  return !['বাংলাদেশ', 'bangladesh', 'bd', 'bgd'].includes(c);
}
// The only mission field names this codebase has ever proven (the
// register-script probe's office group): country -> city -> office.
// Their live widget/options are NOT proven, so _fillMissionSelection
// seats only the user's exact values into visible selects of these
// names, lets the site decide when a field is absent/optional, and
// names the real field + options when a required one cannot be seated.
const MISSION_FIELDS = [
  ['officeAddrCountry', 'missionCountry', 'দূতাবাসের দেশ'],
  ['officeAddrCity', 'missionCity', 'দূতাবাসের শহর'],
  ['officeAddrOffice', 'missionOffice', 'দূতাবাস / মিশন অফিস'],
];
function bnToArab(s) {
  return String(s || '').replace(/[০-৯]/g, d => '০১২৩৪৫৬৭৮৯'.indexOf(d));
}
// Parent-BRN non-block helpers (2026-10-29, permanent):
// normalizeBrn — Bengali digits → Arabic, spaces/dashes stripped.
// The VALUE is never invented or replaced: normalisation only
// removes digit-script/spacing noise so a correct BRN cannot look
// wrong to the registry lookup. Names are never touched here.
function normalizeBrn(v) {
  return bnToArab(String(v || '')).replace(/[\s\-]/g, '');
}
// brnWarning — warning text, never a block: empty or 17 digits → ''.
function brnWarning(v) {
  const n = normalizeBrn(v);
  if (!n) return '';
  return /^\d{17}$/.test(n) ? '' : 'BRN ১৭ ডিজিটের হওয়া উচিত — দেওয়া নম্বরটি মিলিয়ে দেখুন';
}
// isFamilyErrorText — the site's family-validation wording only
// (180-days / age-difference). Used to pick the names-only branch,
// never to rewrite a name or a BRN.
function isFamilyErrorText(t) {
  return /180|difference of age/i.test(String(t || ''));
}
// Narrow known family/180-days block (2026-12-18): the site's exact
// "Difference of age among children needs to be at least 180 days"
// and close variants only — never a bare 180. Non-gating in OUR
// flow: DOB/child order/BRN/names are never altered, no twin status
// invented, legitimate Next is attempted, and a genuine BDRIS block
// becomes sync-pending in the frontend, not a dead end.
const FAMILY_180_REASON_BN = 'BDRIS বলছে সন্তানদের বয়সের ব্যবধান অন্তত ১৮০ দিন হতে হবে (Difference of age among children needs to be at least 180 days)';
function isFamily180Text(t) {
  const x = String(t || '').replace(/\s+/g, ' ');
  return (/difference of age/i.test(x) && /180/.test(x))
    || /at least 180 days/i.test(x)
    || (/180\s*days/i.test(x) && /children|age/i.test(x))
    || (/১৮০\s*দিন/.test(x) && /ব্যবধান|বয়স/.test(x));
}
// isSubmitConfirmWarning — the site's PRE-SUBMIT CONFIRMATION
// wording only (live 2026-10-31): BDRIS asks the applicant to
// re-check everything and SHOW it to the applicant before the
// submit completes. This is a CONFIRMATION checkpoint, never a
// validation error — the old submitS4 surfaced its text as the
// submit failure reason and left the filing stuck at the OTP step
// with the code boxes filled and buttons re-enabled. The core
// phrase covers the live text (…দেখে নিন ও আবেদনকারীকে
// দেখান।) and the mock variant (…দেখে নিন। একবার সাবমিট হয়ে
// গেলে এডিট করা যাবে না।). Narrow on purpose: field validation
// errors (আবশ্যক, পূরণ করুন, field names) never contain this
// phrase, so filtering on it can never swallow a real error.
const SUBMIT_CONFIRM_CORE = 'আবেদনপত্রটি সাবমিট করার পূর্বে সকল তথ্য ঠিক আছে কিনা দেখে নিন';
function isSubmitConfirmWarning(t) {
  return String(t || '').replace(/\s+/g, ' ').includes(SUBMIT_CONFIRM_CORE);
}
// isDuplicateRecordText (2026-12-18) — BDRIS parent-verify wording
// "এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে":
// the real BRN exists but the registry holds multiple records for
// it. Known NON-GATING verify state: we never pick/guess a record,
// never fake verified, and never press Verify again; exact data
// stays and the legitimate Next decides. Narrow: needs both
// একাধিক/multiple AND রেকর্ড/record, so ordinary mismatch or
// success text can never match.
function isDuplicateRecordText(t) {
  const x = String(t || '').replace(/\s+/g, ' ');
  return (/একাধিক/.test(x) && /রেকর্ড/.test(x))
    || /multiple[^.]*\brecords?\b/i.test(x);
}
// normalizeSubmitErr (2026-12-22 live): the same site sentence
// reaches us in several costumes — toast innerText carries the
// material-icon name ("check_circle Error! … ************0823"),
// the inline box carries it bare, the POST page masked. Exact-
// string baseline matching called the costumed copy FRESH, so a
// stale parents-step duplicate line surfaced as the submit's own
// refusal. Comparison form only: icon names, Error wrapper,
// masked/long digit runs and punctuation never decide freshness.
function normalizeSubmitErr(t) {
  return String(t || '')
    .replace(/\b(?:check_circle|error|warning|info|cancel|done|close)\b/gi, ' ')
    .replace(/[⚠❌ℹ⏸🔄📎⏳×✖•✔✓!]/g, ' ')
    .replace(/[*•·]{2,}\s*[\d০-৯]*/g, ' ')
    .replace(/[\d০-৯][\d০-৯\s-]{5,}[\d০-৯]/g, ' ')
    .replace(/[।.,;:—\-()[\]]/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}
function isStaleSubmitErr(t, baseline) {
  const n = normalizeSubmitErr(t);
  if (!n) return true;
  return (baseline || []).some((b) => normalizeSubmitErr(b) === n);
}
// Site field id/name -> the label a customer recognises. Unknown
// ids stay as the site named them (scrubbed by callers), never
// invented; a resolved page label always wins over this map.
const SUBMIT_FIELD_LABELS = {
  declaration: 'ঘোষণা', relationWithApplicant: 'সম্পর্ক',
  applicantName: 'আবেদনকারীর নাম', phone: 'মোবাইল নম্বর',
  otp: 'OTP কোড', email: 'ইমেইল', files: 'কাগজপত্র',
  attachments: 'কাগজপত্র', attachment: 'কাগজপত্র',
};
function submitFieldLabel(field, label) {
  const lab = String(label || '').replace(/\s+/g, ' ').replace(/[*ঃ:]+$/, '').trim();
  if (lab && lab.length <= 60 && !/[\d০-৯]{7,}/.test(lab)) return lab;
  const f = String(field || '').trim();
  return SUBMIT_FIELD_LABELS[f] || f;
}
// One named failure from the probe's per-field errors: the site
// label + its own sentence, confirm-warning instruction and
// stale duplicate text excluded (neither is this click's empty
// field). Returns { field, reason } or null.
function namedSubmitFieldFailure(fieldErrs, errs) {
  const usable = (fieldErrs || []).filter((e) => e && e.text
    && !isSubmitConfirmWarning(e.text) && !isDuplicateRecordText(e.text));
  const first = usable[0];
  if (first) {
    const field = submitFieldLabel(first.field, first.label) || 'চূড়ান্ত সাবমিট';
    const text = cleanSentence(first.text, 200);
    const kind = /কাগজ|ফাইল|attachment|document|upload/i.test(`${field} ${text}`) ? 'docs' : 'field';
    return { field, kind, reason: text.includes(field) ? text : `${field} — ${text}` };
  }
  const bare = (errs || []).find((t) => t && !isSubmitConfirmWarning(t) && !isDuplicateRecordText(t));
  return bare ? { field: 'চূড়ান্ত সাবমিট', reason: cleanSentence(bare, 200) } : null;
}
// locateOthersFields — prefer the site's visible applicant inputs,
// with label/section matching for older layouts (live 2026-11-01:
// relation Others/Guardian was a dead end because the bot clicked
// the radio and then never filled the site's Others block). The
// block is headed "পিতা,মাতা ব্যতিরেকে অন্য কেহ হইলে" and holds
// "জন্ম নিবন্ধন নম্বর" (BRN), "জন্ম তারিখ" (DOB, DD/MM/YYYY) and
// "আবেদনকারীর নাম" (English name, placeholder "নাম ইংরেজিতে").
// Self-contained on purpose: page.evaluate serializes it into the
// site page, and unit tests run it against a fake document.
// Returns { brn, dob, en } CSS selectors (or null per field).
function locateOthersFields() {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const labelOf = (input) => {
    if (input.id) {
      const lab = document.querySelector('label[for="' + input.id + '"]');
      if (lab) return norm(lab.innerText || lab.textContent);
    }
    let p = input.parentElement;
    for (let i = 0; i < 4 && p; i++) {
      if (p.tagName === 'LABEL') return norm(p.innerText || p.textContent);
      const lab = p.querySelector ? p.querySelector('label') : null;
      if (lab) return norm(lab.innerText || lab.textContent);
      p = p.parentElement;
    }
    return '';
  };
  const selOf = (input) => {
    if (input.id) return '#' + input.id;
    const name = input.getAttribute ? input.getAttribute('name') : null;
    if (name) return 'input[name="' + name + '"]';
    return null;
  };
  const inputs = Array.from(document.querySelectorAll('input')).filter((el) => {
    const t = String(el.type || 'text').toLowerCase();
    return el.getClientRects().length > 0
      && ['text', 'date', 'tel', 'number'].includes(t);
  });
  const inOthersBlock = (input) => {
    let p = input;
    for (let i = 0; i < 8 && p; i++) {
      const t = norm(p.innerText || p.textContent || '');
      if (t.includes('পিতা,মাতা ব্যতিরেকে অন্য কেহ হইলে')) return true;
      p = p.parentElement;
    }
    return false;
  };
  const scoped = inputs.filter(inOthersBlock);
  const pool = scoped.length ? scoped : inputs;
  const pick = (field, pred) => {
    const direct = inputs.find(el => el.id === field || el.getAttribute('name') === field);
    const el = direct || pool.find(pred);
    return el ? selOf(el) : null;
  };
  return {
    brn: pick('applicantBrn', el => labelOf(el).includes('জন্ম নিবন্ধন নম্বর')),
    dob: pick('applicantDob', el => labelOf(el).includes('জন্ম তারিখ')),
    en: pick('applicantName', el => labelOf(el).includes('আবেদনকারীর নাম') || norm(el.placeholder || '').includes('নাম ইংরেজিতে')),
  };
}
const PARENT_BRN_PRE2013_NOTE = '২০১৩-পূর্ব নিয়ম: পিতামাতার BRN সাইটে পাঠানো হয়নি — ড্রাফটে রাখা আছে।';
function parentBrnExemptNote(iso) {
  if (isPre2013(iso)) return PARENT_BRN_PRE2013_NOTE;
  return null;
}
const PARENT_BRN_FAMILY_NOTE = 'সাইটের পারিবারিক নিয়ম: পিতামাতার BRN ছাড়াই (নাম + জাতীয়তা দিয়ে) এগোনো হয়েছে — BRN ড্রাফটে রাখা আছে।';
// parentBrnSubmitAction — pure decision for the submit-time branch
// (point 8): 'brn-exempt-names-only' | 'family-names-only' |
// 'surface-only' | null (no parent-BRN error at all). Names are
// never altered by this decision; the names-only attempts only
// clear the BRN field, exactly like the pre-2013 site rule.
function parentBrnSubmitAction(errs, applicantDob) {
  const list = Array.isArray(errs) ? errs : [];
  // A family/180-days text IS a parent-BRN error by itself (the
  // family validation is triggered by the parent linkage), even
  // when the text names no ubrn field.
  const hit = list.some((t) => /ubrn|পিতা|মাতা/i.test(t) || (/verify/i.test(t) && /father|mother/i.test(t)) || isFamilyErrorText(t));
  if (!hit) return null;
  if (isParentBrnExempt(applicantDob)) return 'brn-exempt-names-only';
  return 'surface-only';
}
// ওয়ার্ড: "৩নং" / "3" / "ওয়ার্ড-৩" → ["ওয়ার্ড - 3", ...] candidate list
function wardCandidates(raw) {
  const t = bnNorm(raw);
  const cands = [];
  if (t) cands.push(t);
  const m = bnToArab(t).match(/(\d{1,2})/);
  if (m) {
    const n = String(parseInt(m[1], 10));
    const bn = String(n).replace(/[0-9]/g, d => '০১২৩৪৫৬৭৮৯'[+d]);
    cands.push(`ওয়ার্ড - ${n}`, `ওয়ার্ড-${n}`, `ওয়ার্ড - ${bn}`, `ওয়ার্ড-${bn}`, n, bn);
  }
  return [...new Set(cands)];
}
// পৌরসভা/ইউনিয়ন — সিটি কর্পোরেশনে "অঞ্চল" আসে: "অঞ্চল - ৭" ↔ "অঞ্চল - 7" ↔ "অঞ্চল-৭"
function unionCandidates(raw) {
  const t = bnNorm(raw);
  const cands = [t, bnToArab(t)];
  for (const b of [t, bnToArab(t)]) {
    cands.push(b.replace(/\s*-\s*/, '-'), b.replace(/\s*-\s*/, ' - '));
  }
  return [...new Set(cands.filter(Boolean))];
}

// ═══════════════════════════════════════════════════════════════
// cinno (`) helpers — copied faithfully from v1
// (engines/bdris-apply/server.js :: buildCinnos / applyCinnos /
//  relaxNameRules / relaxEmptyLast / emptyLastVisible / fillDoubledLast)
// v1-এ global appData পড়ত; v2-তে fd = {s1, s2, singleName, gatePassedNames}
// ═══════════════════════════════════════════════════════════════
function buildCinnos(fd) {
  const cinnos = [];
  const add = (sels, v) => {
    const tgt = cleanName(v);
    const clean = transitName(v);
    if (hasNameMarks(tgt) && tgt !== clean) cinnos.push([sels, tgt, clean]);
  };
  const A = (fd && fd.s1) || {};
  add(['#personFirstNameBn', 'input[name$="personFirstNameBn"]'], A.firstNameBn);
  add(['#personLastNameBn', 'input[name$="personLastNameBn"]'], A.lastNameBn);
  add(['#personFirstNameEn', 'input[name$="personFirstNameEn"]'], A.firstNameEn);
  add(['#personLastNameEn', 'input[name$="personLastNameEn"]'], A.lastNameEn);
  // ১-নামের গেট-পাস হয়েছিল? শেষের নামে প্রথম নামের রূপই বসেছিল — cinno-সহ সংস্করণ
  if (fd && fd.gatePassedNames && !hasLetters(transitName(A.lastNameBn))) {
    const tgtBn = cleanName(A.firstNameBn);
    const tgtEn = cleanName(A.firstNameEn);
    if (hasNameMarks(tgtBn)) cinnos.push([['#personLastNameBn', 'input[name$="personLastNameBn"]'], tgtBn, transitName(A.firstNameBn)]);
    if (hasNameMarks(tgtEn)) cinnos.push([['#personLastNameEn', 'input[name$="personLastNameEn"]'], tgtEn, transitName(A.firstNameEn)]);
  }
  {
    // সাইটের join-নিয়ম হুবহু: প্রথম + " " + শেষ (খালি হলেও হুবহু)।
    // ১-নাম স্থায়ী নিয়ম (2026-10-11): single ফ্ল্যাগ থাকলে join-এও নাম একবারই —
    // শেষের নাম যাই থাকুক (খালি / গেট-পাসের ডাবল), চূড়ান্ত রেকর্ডে ডাবল কখনো নয়।
    const gate = !!(fd && fd.gatePassedNames);
    const singleBn = !!((fd && fd.singleName) && fd.singleName.bn);
    const singleEn = !!((fd && fd.singleName) && fd.singleName.en);
    const lastBn = (gate && !hasLetters(transitName(A.lastNameBn))) ? A.firstNameBn : A.lastNameBn;
    const lastEn = (gate && !hasLetters(transitName(A.lastNameEn))) ? A.firstNameEn : A.lastNameEn;
    const joinBn = ['#personNameBn', 'input[name="personInfoForBirth.personNameBn"]'];
    const joinEn = ['#personNameEn', 'input[name="personInfoForBirth.personNameEn"]'];
    if (singleBn && hasLetters(A.firstNameBn)) {
      cinnos.push([joinBn, cleanName(A.firstNameBn), transitName(A.firstNameBn)]);
    } else {
      const tgtBn = cleanName(A.firstNameBn) + ' ' + cleanName(lastBn);
      const clnBn = transitName(A.firstNameBn) + ' ' + transitName(lastBn);
      if (hasNameMarks(tgtBn) && tgtBn !== clnBn) cinnos.push([joinBn, tgtBn, clnBn]);
    }
    if (singleEn && hasLetters(A.firstNameEn)) {
      cinnos.push([joinEn, cleanName(A.firstNameEn), transitName(A.firstNameEn)]);
    } else {
      const tgtEn = cleanName(A.firstNameEn) + ' ' + cleanName(lastEn);
      const clnEn = transitName(A.firstNameEn) + ' ' + transitName(lastEn);
      if (hasNameMarks(tgtEn) && tgtEn !== clnEn) cinnos.push([joinEn, tgtEn, clnEn]);
    }
  }
  const P = (fd && fd.s2) || {};
  if (P.father) {
    add(['#fatherNameBn', 'input[name="personInfoForBirth.father.personNameBn"]'], P.father.nameBn);
    add(['#fatherNameEn', 'input[name="personInfoForBirth.father.personNameEn"]'], P.father.nameEn);
  }
  if (P.mother) {
    add(['#motherNameBn', 'input[name="personInfoForBirth.mother.personNameBn"]'], P.mother.nameBn);
    add(['#motherNameEn', 'input[name="personInfoForBirth.mother.personNameEn"]'], P.mother.nameEn);
  }
  return cinnos;
}
async function applyCinnos(page, cinnos, on) {
  if (!cinnos.length) return 0;
  return await page.evaluate(([items, withCinno]) => {
    let c = 0;
    for (const [sels, tgt, clean] of items) {
      let el = null;
      for (const s of sels) { el = document.querySelector(s); if (el) break; }
      if (!el) continue;
      el.value = withCinno ? tgt : clean;
      c++;
    }
    return c;
  }, [cinnos, !!on]).catch(() => 0);
}
// নামের *Letters* রুলগুলো শিথিল (শুধু এই সেশনের in-page স্টেট — সার্ভারই শেষ বিচারক;
// required/length/date সব অটুট থাকে)। এতে সাইটের নিজের হ্যান্ডলার cinno-সহ নাম পাঠায়।
async function relaxNameRules(page) {
  return await page.evaluate(() => {
    try {
      const $ = window.jQuery;
      if (!$ || !$.validator) return 'no-jquery';
      Object.keys($.validator.methods).forEach((m) => {
        if (/letters/i.test(m)) $.validator.methods[m] = function () { return true; };
      });
      const v = $('.form-to-be-validated').data('validator');
      if (v && v.settings && v.settings.rules) {
        Object.keys(v.settings.rules).forEach((k) => {
          const r = v.settings.rules[k];
          if (r && typeof r === 'object') {
            Object.keys(r).forEach((rk) => { if (/letters/i.test(rk)) delete r[rk]; });
          }
        });
      }
      return 'relaxed';
    } catch (e) { return 'ERR:' + String(e && e.message); }
  }).catch(() => 'eval-fail');
}

// ═══ ১-নাম স্থায়ী নিয়ম (user-mandated, 2026-10-11) ═══
// শেষের নাম ফাঁকা থাকলে ঘর খালিই থাকবে — নাম কখনো ডাবল হবে না, বট কিছু বসাবে না।
// সাইটের required-রুল শুধু এই সেশনের জন্য শিথিল করি; তাতেও সাইট আটকালে
// "নাগরিক আটকাবে না" নিয়মে বাধ্য-পূরণ (ভিজিবল ঘরে) হয় — আর চূড়ান্ত সাবমিটে
// join-নাম trim করে রেকর্ডে এক-নামই রাখা হয় (buildCinnos দেখুন)।
const LAST_SELS = {
  bn: ['#personLastNameBn', 'input[name="personInfoForBirth.personLastNameBn"]', 'input[name$="personLastNameBn"]'],
  en: ['#personLastNameEn', 'input[name="personInfoForBirth.personLastNameEn"]', 'input[name$="personLastNameEn"]'],
};
async function relaxEmptyLast(page, which) {
  if (!which || (!which.bn && !which.en)) return 'skip';
  return await page.evaluate((w) => {
    try {
      const $ = window.jQuery;
      const ids = [];
      if (w.bn) ids.push('personLastNameBn');
      if (w.en) ids.push('personLastNameEn');
      ids.forEach((id) => {
        const el = document.querySelector('#' + id)
          || document.querySelector('input[name="personInfoForBirth.' + id + '"]')
          || document.querySelector('input[name$="' + id + '"]');
        if (!el) return;
        try { el.required = false; el.removeAttribute('required'); } catch (e) {}
        if ($) $(el).removeClass('error').closest('.form-group, .mb-3, .col-md-6, .col-md-4').find('label.error, .text-danger, .invalid-feedback').remove();
      });
      if ($ && $.validator) {
        const v = $('.form-to-be-validated').data('validator');
        if (v && v.settings && v.settings.rules) {
          Object.keys(v.settings.rules).forEach((k) => {
            if (/personLastName(Bn|En)$/.test(k)) {
              const r = v.settings.rules[k];
              if (r && typeof r === 'object' && 'required' in r) delete r.required;
              else if (typeof r === 'string' && /required/.test(r)) delete v.settings.rules[k];
            }
          });
        }
      }
      return 'ok';
    } catch (e) { return 'ERR:' + String(e && e.message); }
  }, which).catch(() => 'fail');
}
// 2013-gate relax (2026-10-29, permanent) — mirrors relaxEmptyLast, but
// for the parents step, NOT for names, and it does NOT touch the
// single-name / cinno logic. RESEARCHED, not assumed (user correction
// 2026-10-29 ~17:17): when the child's DOB is given, the SERVER's own
// page knows the child's age and its parent-registration verify system
// activates keyed off that DOB as held on the site page. The engine's
// frontend exemption (Step 3: no BRN for 2013) is NOT the site's rule:
// the site page's own validator still marks father/mother ubrn and
// father/mother personBirthDate as required, which is exactly what the
// live fill on b2bd0cb2 showed ("please fill this field"
// [father.ubrn] + "Click to select your birth date"
// [father.personBirthDate]) while the frontend said 2013 needs no BRN.
// The pre-2013 clearing rule was live-verified 2026-10-11; the whole-
// 2013 exemption in this codebase is a USER rule (2026-10-29), never
// live-proven at the server. So this relax only passes the IN-PAGE
// gate, exactly like relaxEmptyLast passes the last-name gate: it
// removes the in-page required markers and validator rules for the
// four parent fields, leaves every field EMPTY (no BRN invented, no
// DOB invented or substituted — a gate-pass value may only ever be a
// true value already given by the user, and no such value exists for
// an ungiven parent BRN), and lets the site's advance (parents fields
// gone) be the proof. It cannot override a server-side POST rejection
// at final submit: if the server rejects ubrn/personBirthDate there,
// that rejection is surfaced verbatim by the existing capture and is
// never forced through.
const PARENT_GATE_FIELDS = [
  { id: 'fatherBrn', name: 'personInfoForBirth.father.ubrn' },
  { id: 'motherBrn', name: 'personInfoForBirth.mother.ubrn' },
  { id: 'fatherBirthDate', name: 'personInfoForBirth.father.personBirthDate' },
  { id: 'motherBirthDate', name: 'personInfoForBirth.mother.personBirthDate' },
];
async function relaxParentBrnGate(page) {
  if (!page || typeof page.evaluate !== 'function') return 'skip';
  return await page.evaluate((fields) => {
    try {
      const $ = window.jQuery;
      fields.forEach(({ id, name }) => {
        const el = document.querySelector('#' + id)
          || document.querySelector('input[name="' + name + '"]')
          || document.querySelector('input[name$="' + id + '"]');
        if (!el) return;
        try { el.required = false; el.removeAttribute('required'); } catch (e) {}
        if ($) $(el).removeClass('error').closest('.form-group, .mb-3, .col-md-6, .col-md-4').find('label.error, .text-danger, .invalid-feedback').remove();
      });
      if ($ && $.validator) {
        const v = $('.form-to-be-validated').data('validator');
        if (v && v.settings && v.settings.rules) {
          Object.keys(v.settings.rules).forEach((k) => {
            if (/(father|mother)\.(ubrn|personBirthDate)$/.test(k)) {
              const r = v.settings.rules[k];
              if (r && typeof r === 'object' && 'required' in r) delete r.required;
              else if (typeof r === 'string' && /required/.test(r)) delete v.settings.rules[k];
            }
          });
        }
      }
      return 'ok';
    } catch (e) { return 'ERR:' + String(e && e.message); }
  }, PARENT_GATE_FIELDS).catch(() => 'fail');
}
// Site-held applicant DOB (DD/MM/YYYY as typed on the BDRIS page, or
// ISO) → ISO YYYY-MM-DD, or null when absent/unparseable. The server
// keys its age/verify decision off the DOB as held on ITS page, so a
// mismatch against the draft DOB is a real decision error, not a
// cosmetic one — see _readSiteApplicantDob / submitS2's DOB guard.
function parseSiteDateToIso(v) {
  const t = String(v || '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}
async function emptyLastVisible(page, which) {
  if (!which || (!which.bn && !which.en)) return 0;
  return await page.evaluate((w) => {
    let n = 0;
    const set = (sels) => {
      let el = null;
      for (const s of sels) { el = document.querySelector(s); if (el) break; }
      if (el && String(el.value || '') !== '') { el.value = ''; n++; }
    };
    if (w.bn) set(['#personLastNameBn', 'input[name="personInfoForBirth.personLastNameBn"]', 'input[name$="personLastNameBn"]']);
    if (w.en) set(['#personLastNameEn', 'input[name="personInfoForBirth.personLastNameEn"]', 'input[name$="personLastNameEn"]']);
    return n;
  }, which).catch(() => 0);
}
// শেষ-নামের ঘর (খালি থাকলে) প্রথম নাম দিয়ে বাধ্য-পূরণ — কেবল সাইট আটকালে, শেষ-উপায়ে
async function fillDoubledLast(page, s1, which) {
  const A = s1 || {};
  return await page.evaluate(([w, bnv, env]) => {
    let n = 0;
    const set = (sels, val) => {
      if (!val) return;
      let el = null;
      for (const s of sels) { el = document.querySelector(s); if (el) break; }
      if (el && !/[A-Za-z\u0980-\u09FF]/.test(String(el.value || ''))) { el.value = val; n++; }
    };
    if (w.bn) set(['#personLastNameBn', 'input[name="personInfoForBirth.personLastNameBn"]', 'input[name$="personLastNameBn"]'], bnv);
    if (w.en) set(['#personLastNameEn', 'input[name="personInfoForBirth.personLastNameEn"]', 'input[name$="personLastNameEn"]'], env);
    return n;
  }, [which, transitName(A.firstNameBn), transitName(A.firstNameEn)]).catch(() => 0);
}

// ═══════════════════════════════════════════════════════════════
function isValidPdf(buf) {
  if (!buf || buf.length < 1200) return false;
  return buf.slice(0, 5).toString('latin1') === '%PDF-';
}
// পাবলিক print-লুকআপে সাবমিট হওয়া হুবহু নাম/তারিখ/মোবাইল লাগে। cinno-সহ রূপ
// প্রাইমারি, cinno-ছাড়া রূপ বিকল্প; ১-নাম কখনো ডাবল করা হয় না — এক-নাম রূপই থাকে।
// v1-এ global appData পড়ত; v2-তে fd = {s1, s4prep, singleName, gatePassedNames}
function buildOriginalRec(fd, ackNum) {
  const A = (fd && fd.s1) || {};
  const S4 = (fd && fd.s4prep) || {};
  const singleEn = !!((fd && fd.singleName) && fd.singleName.en);
  const gate = !!((fd && fd.gatePassedNames));
  const fClean = cleanName(A.firstNameEn), fStrip = transitName(A.firstNameEn);
  const lClean = cleanName(A.lastNameEn), lStrip = transitName(A.lastNameEn);
  const variants = [];
  if (singleEn) {
    variants.push(fClean, fStrip);
  } else if (gate && !lStrip) {
    variants.push((fClean + ' ' + fClean).trim(), (fStrip + ' ' + fStrip).trim(), fClean, fStrip);
  } else {
    variants.push([fClean, lClean].filter(Boolean).join(' ').trim());
    variants.push([fStrip, lStrip].filter(Boolean).join(' ').trim());
  }
  const uniq = [...new Set(variants.filter(Boolean))];
  if (!uniq.length) return null;
  const rec = {
    appId: String(ackNum),
    date: isoToBdFormat(String(A.dob || '')),
    nameEn: uniq[0],
    mobileNo: bnToArab(S4.phone).replace(/\D/g, ''),
    email: String(S4.email || '').trim(),
  };
  if (uniq.length > 1) rec.altNameEn = uniq.slice(1);
  if (!rec.date || !rec.mobileNo) return null;
  return rec;
}

class StepHandler {
  constructor(navigator, options = {}) {
    this.navigator = navigator; // BdrisNavigator instance
    this.page = navigator.page;
    this.emit = options.emit || (() => {});
    this.saveOriginalRecord = options.saveOriginalRecord;
    // v1 appData equivalents — explicit, no globals
    this.applicantDob = options.applicantDob || null; // applicant DOB ISO (2013-rule)
    this.singleName = options.singleName || null;     // 1-name relax data
    this.familyNamesOnly = options.familyNamesOnly || false; // family/180 advance already taken in this session
    this.gatePassedNames = options.gatePassedNames || false; // 1-name gate passed (S1)
    this.userId = options.userId || null;             // charge-token verification (S4)
    // OTP send timing (tests shrink these; production defaults
    // respect the 600s SUBMIT_S4_PREP op timeout — see the
    // cooldown wait's reserve).
    this._otpTiming = { cooldownMaxMs: 150000, cooldownPollMs: 2000, netGraceMs: 8000, netPollMs: 400, evidenceMs: 30000, ...(options.otpTiming || {}) };
    // CONTACT-BLANK (2026-12-21): slow-BDRIS page waits (tests
    // shrink these). The homepage alone took ~11s that day, yet
    // the contact anchors got 12s and a blank page then failed
    // the whole code-send. Generous but bounded, with a progress
    // heartbeat so the frontend lock (150s of SILENCE) never
    // hands over while the engine is genuinely working.
    this._pageTiming = { contactAnchorMs: 30000, recoveryAnchorMs: 30000, heartbeatMs: 10000, reloadMs: 45000, ...(options.pageTiming || {}) };
    // Set the moment this attempt clicks the send button. Page
    // recovery must NEVER run after it: a proven or ambiguous
    // send re-played in a fresh session is a second SMS.
    this._otpSendClicked = false;
    // SUBMIT-NETWORK-CONFIRM (2026-12-22): the final wait is bound
    // to the NETWORK, not a fixed 50s of DOM silence (live: clickOk,
    // 53s, unknown — and nothing had ever been sent). Tests shrink
    // these; production fits inside the 600s SUBMIT_S4_OTP op with
    // the receipt/attachments still to come after an acceptance.
    this._submitTiming = { pollMs: 600, noRequestMs: 12000, verifyPostGraceMs: 30000,
      postSettleMs: 20000, maxWaitMs: 480000, progressEveryMs: 10000,
      transientDelayMs: 4000, unknownWatchMs: 300000, unknownWatchPollMs: 5000,
      ...(options.submitTiming || {}) };
  }

  // CONTACT-BLANK: run one long navigation/step with a visible
  // progress heartbeat. The interval is always cleared, and a
  // progress failure can never break the work itself.
  async _withHeartbeat(fn, message) {
    const ms = Math.max(1, this._pageTiming.heartbeatMs || 10000);
    const timer = setInterval(() => {
      try { this.progress(message || '⏳ সরকারি সার্ভার ধীর, অপেক্ষা করুন — আপনার তথ্য অক্ষত আছে…'); } catch { /* progress only */ }
    }, ms);
    if (timer.unref) timer.unref();
    try { return await fn(); } finally { clearInterval(timer); }
  }

  // _waitVisible in heartbeat-sized chunks: a 30s anchor wait on
  // a slow site stays visible instead of silent. Chunk COUNT is
  // bounded, so an instant test double still terminates.
  async _waitVisibleHeartbeat(selectors, timeout, message) {
    const chunk = Math.max(1, this._pageTiming.heartbeatMs || 10000);
    let left = Math.max(0, timeout || 0);
    while (left > 0) {
      const el = await this._waitVisible(selectors, Math.min(chunk, left));
      if (el) return el;
      left -= chunk;
      if (left > 0) this.progress(message || '⏳ সরকারি সার্ভার ধীর, অপেক্ষা করুন — আপনার তথ্য অক্ষত আছে…');
    }
    return null;
  }

  // The step's OWN real reasons, never a bare "submitS0 ব্যর্থ":
  // step methods return {failed:[{field,reason}]} and usually no
  // .message, so the old replay dropped the only diagnosis the
  // user (and the journal) ever had (live 2026-12-21).
  _stepFailReason(r, method) {
    const items = (r && Array.isArray(r.failed) ? r.failed : [])
      .map((x) => x && x.reason && ((x.field ? `${x.field}: ` : '') + x.reason)).filter(Boolean);
    if (items.length) return [...new Set(items)].slice(0, 3).join(' | ');
    return (r && (r.message || r.reason)) || `${method} ব্যর্থ`;
  }

  // Page/engine failure (blank, dead session, wrong step, form
  // never loaded) vs the user's data or a genuine BDRIS block.
  // Only the first class may start a fresh-session replay; a
  // data error or DOCS_NEXT_BLOCKED re-filed unchanged can only
  // fail again (and must keep its real reason).
  _isPageMissingFailure(r) {
    if (!r) return false;
    const codes = [r.code, ...((r.failed || []).map((x) => x && x.code))].filter(Boolean);
    // A named validation block is data/site refusal, never a dead
    // page — fresh replay would re-file the same empty field.
    if (codes.some((c) => ['DOCS_NEXT_BLOCKED', 'NEXT_VALIDATION_BLOCKED'].includes(c))) return false;
    if (codes.some((c) => ['BDRIS_PAGE_NOT_LOADED', 'CONTACT_ANCHORS_MISSING', 'DOCS_ANCHORS_MISSING', 'BDRIS_UNREACHABLE', 'NEXT_ANCHOR_MISSING'].includes(c)
      || /^BOT_PAGE_NOT_ON_/.test(c))) return true;
    const text = [r.reason, r.message, ...((r.failed || []).map((x) => x && x.reason))].filter(Boolean).join(' ');
    // Live 2026-12-22: S1 Next clicked, parents anchor never came,
    // reason "...-এর পর পরের ধাপের ঘর দেখা যায়নি" — the old regex
    // looked for "পরের ধাপ আসেনি" and missed, so no fresh replay.
    // This shape only reaches here with no validation sentence
    // attached (validation carries NEXT_VALIDATION_BLOCKED above).
    return /radio বাটন পাওয়া যায়নি|পেজ পাওয়া যায়নি|নতুন ফর্ম খোলা|ভিত্তি ধাপ আসেনি|পরের ধাপ আসেনি|পরের ধাপের ঘর দেখা যায়নি|কোনো ধাপের ঘরই|খালি\/স্টাব/.test(text);
  }

  // Plain progress stays a string internally (existing listeners);
  // with meta ({parent, verifyState, reason}) it is an object the
  // server socket boundary translates to BOT_STATUS PROGRESS.
  progress(message, meta) {
    this.emit('PROGRESS', meta ? { message, ...meta } : message);
  }

  // AUDIT #11: one mission field's live state — present/visible,
  // provably required (required attr, aria-required, or a * label),
  // and its real option texts. Absent or hidden is a fact, not an
  // error: the site may not ask for a mission at this step at all.
  async _missionFieldState(name) {
    return this.page.evaluate((n) => {
      const e = document.querySelector(`#${n}`) || document.querySelector(`select[name="${n}"]`);
      if (!e || !e.options) return { present: false, visible: false, required: false, options: [], value: '' };
      let visible = false;
      try {
        visible = !!(e.getClientRects && e.getClientRects().length) || e.offsetParent !== null;
        if (visible && typeof getComputedStyle === 'function') {
          const cs = getComputedStyle(e);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) visible = false;
        }
      } catch { visible = false; }
      let required = !!(e.required || (e.getAttribute && e.getAttribute('aria-required') === 'true'));
      if (!required) {
        try {
          const lab = (e.id && document.querySelector(`label[for="${e.id}"]`))
            || (e.closest && e.closest('div,td,li') && e.closest('div,td,li').querySelector('label'));
          required = !!(lab && /\*/.test(String(lab.textContent || '')));
        } catch { /* required stays unproven — the site decides */ }
      }
      return {
        present: true, visible, required,
        options: Array.from(e.options)
          .filter((o) => String(o.value || '').trim() && String(o.value) !== '-1')
          .map((o) => String(o.text || '').trim()).filter(Boolean),
        value: String(e.value || ''),
      };
    }, name).catch(() => ({ present: false, visible: false, required: false, options: [], value: '' }));
  }

  // AUDIT #11: seat the user's EXACT mission country/city/office
  // after the embassy checkbox, cascade order, exact matcher only
  // (_selectFirstMatch never seats a near value). Rules, in order:
  // - field absent/hidden: nothing to seat, the site decides at Next;
  // - value given: it must seat exactly, or the failure names the
  //   field and the site's real options (never a guessed mission);
  // - no value + provably required + still empty: honest named
  //   failure with the options, draft untouched — the own site adds
  //   no requirement the main site does not prove;
  // - no value + optional/unproven: proceed, BDRIS itself decides.
  async _fillMissionSelection(data = {}) {
    const s0 = data.s0 || {};
    const failed = [];
    for (const [siteName, key, label] of MISSION_FIELDS) {
      let state = await this._missionFieldState(siteName);
      if (!state.present || !state.visible) continue;
      if (!state.options.length && this.navigator && typeof this.navigator.waitForOptions === 'function') {
        await this.navigator.waitForOptions(`select[name="${siteName}"], #${siteName}`, 5000).catch(() => {});
        state = await this._missionFieldState(siteName);
        if (!state.present || !state.visible) continue;
      }
      const want = String(data[key] || s0[key] || '').trim();
      if (want) {
        const r = await this._selectFirstMatch(
          [`#${siteName}`, `select[name="${siteName}"]`], [want], label);
        if (r && !r.ok && !r.skipped) failed.push({ field: label, reason: r.reason });
      } else if (state.required && !state.value) {
        const opts = state.options.slice(0, 20);
        failed.push({
          field: label,
          reason: `${label} সরকারি সাইটে আবশ্যক, কিন্তু আবেদনে দেওয়া হয়নি — নিজে থেকে কোনো মিশন বসানো হয়নি।`
            + (opts.length ? ` সাইটে আছে: ${opts.join(', ')}${state.options.length > opts.length ? ` (মোট ${state.options.length}টি)` : ''}।` : '')
            + ' ভিত্তির ধাপে গিয়ে সঠিকটা লিখুন — খসড়ার বাকি তথ্য অপরিবর্তিত আছে।',
        });
      }
    }
    return failed;
  }

  /**
   * Step 0: Select application basis (জন্মস্থান / স্থায়ী ঠিকানা)
   */
  async submitS0(data = {}) {
    // D1 (senior audit 2026-10-26): the old code clicked #aBirth/#aPerm,
    // which are OUR OWN frontend page cards (frontend/bdris-apply.html),
    // NOT site selectors, and clicked #brOfficeSelectionNextBtn, which
    // appears nowhere else in the repo. The site's real controls, ported
    // faithfully from v1 applyS0Core (engines/bdris-apply/server.js):
    // radios #officeBirthplace/#officePermanent, i.e.
    // input[name="officeAddressType"][value="BIRTHPLACE"|"PERMANENT"],
    // embassy checkbox #bdMissionCheckbox, and the generic "পরবর্তী"
    // button via _clickNextAndWait with the S1 anchor (v1's clickNextAndWait
    // uses exactly that anchor for S0 — no site Next-button id exists).
    // Value alignment: the frontend sends BIRTHPLACE and the HTTP layer
    // maps BIRTH->BIRTHPLACE, but the old S0 default was 'BIRTH' and it
    // used the raw value to pick a card id. Canonicalise here so any
    // legacy 'BIRTH' caller still selects the BIRTHPLACE radio.
    // Submit-debug: a ctx-only caller (resume/replay) carries the
    // basis inside data.s0, not as flat fields — read both, so a
    // PERMANENT basis in ctx cannot silently become BIRTHPLACE.
    const raw = String((data.s0 && data.s0.addressType) || data.addressType || 'BIRTHPLACE').toUpperCase();
    const addressType = raw === 'PERMANENT' ? 'PERMANENT' : 'BIRTHPLACE';
    const embassy = !!((data.embassy !== undefined && data.embassy !== null) ? data.embassy : (data.s0 && data.s0.embassy));
    this.progress('🔄 ধাপ ১: আবেদনের ভিত্তি নির্বাচন...');

    // S0-SELF-REPAIR (2026-10-31): a wrong-step page can never
    // select a basis — and retrying on the same page fails
    // identically forever (the 2026-10-31 triple failure), so
    // repair it here instead of reporting it: one fresh-form
    // navigation via the navigator, then re-gate. S0 submits
    // nothing, charges nothing, and sends no OTP, so a fresh
    // form here cannot double-submit or double-charge; it is
    // state repair, the same class as the S4Prep catch-up
    // replay that re-runs S0..S3 on a fresh page by design.
    // Only one repair attempt: if it fails, the gate failure
    // below is honest, and the server destroys this session so
    // the next attempt starts fresh (see SUBMIT_S0 handler).
    let _s0Renavigated = false;
    const _s0GotoForm = async () => {
      if (!this.navigator || typeof this.navigator.gotoForm !== 'function') return false;
      _s0Renavigated = true;
      try {
        await this._withHeartbeat(() => this.navigator.gotoForm(),
          '⏳ সরকারি সার্ভার ধীর, অপেক্ষা করুন — আবেদনের ফর্ম আবার খোলা হচ্ছে…');
        return true;
      } catch (e) {
        console.log('S0-GOTOFORM-FAIL:', scrubLogText(e && e.message, 160));
        return false;
      }
    };
    {
      const gate = await this._ensureBasisStep();
      if (!gate.ok) {
        const renavOk = await _s0GotoForm();
        if (!renavOk) {
          return { ok: false, step: 1, code: gate.code, pageState: gate.pageState, failed: [{ field: 'আবেদনের ভিত্তি', code: 'BDRIS_PAGE_NOT_LOADED', reason: 'সরকারি সাইটের ফর্ম খোলা যায়নি — এটি আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে' }] };
        }
        const gate2 = await this._ensureBasisStep();
        if (!gate2.ok) {
          return { ok: false, step: 1, code: gate2.code, pageState: gate2.pageState, failed: [{ field: 'আবেদনের ভিত্তি', code: 'BDRIS_PAGE_NOT_LOADED', reason: 'নতুন ফর্ম খোলার পরও ভিত্তি ধাপ আসেনি — সরকারি সার্ভার ধীর/অস্থির, আপনার তথ্যের ভুল নয়' }] };
        }
      }
    }

    // Embassy off: clear the mission checkbox first (v1 LIVE_FIELD:
    // unchecking it makes the site itself return to BIRTHPLACE), so the
    // basis radio selected next is not overridden by a stale mission state.
    if (!embassy) {
      const cbOff = await this._waitVisible(['#bdMissionCheckbox'], 3000);
      if (cbOff) {
        const isChecked = await this.page.evaluate(() => {
          const cb = document.querySelector('#bdMissionCheckbox');
          return cb ? !!cb.checked : false;
        }).catch(() => false);
        if (isChecked) await cbOff.uncheck().catch(async () => {
          await this._robustClick(cbOff, 'embassy checkbox off');
        });
      }
    }

    // Select the basis radio (v1 applyS0Core, no reload here).
    // S0-RADIO-SETTLE (2026-10-28): the form's first step renders LATE —
    // probe 2026-10-28 found 0 controls right after the homepage link and
    // the full step only by 25s — so the wait is 30s, not 6s. A 6s wait on
    // a cold load expires before the radios render and fails with exactly
    // 'radio বাটন পাওয়া যায়নি'. 30s stays well inside the frontend's 90s
    // busy watchdog, and _waitVisible returns early when the radio appears,
    // so warm pages pay nothing extra.
    const radioId = addressType === 'PERMANENT' ? '#officePermanent' : '#officeBirthplace';
    let radio = await this._waitVisibleHeartbeat(
      [radioId, `input[name="officeAddressType"][value="${addressType}"]`], 30000);
    if (!radio && !_s0Renavigated) {
      // CONTACT-BLANK root cause (live 2026-12-21): _ensureBasisStep
      // passes a BLANK page (no basis radio, no later step — "slow
      // render, the 30s wait is the arbiter"), so the self-repair
      // above NEVER ran for a blank/dead/homepage page. The replay
      // then waited 30s for a radio on a page with no form at all
      // and died as a bare "submitS0 ব্যর্থ". The slow render has
      // had its full 30s by now: a page still showing no radio is
      // not booting, it is not the form — open the form once
      // (homepage-first, content-verified) and wait again. S0 has
      // submitted nothing and sent no code, so this cannot double
      // anything; if the form itself will not load, the failure
      // below is an honest server failure, never a data error.
      this.progress('⏳ সরকারি সাইটের পেজে ফর্ম দেখা যাচ্ছে না — ফর্ম আবার খুলে এই চেষ্টাতেই এগোনো হচ্ছে…');
      console.log('S0-BLANK-REPAIR: no radio after settle wait, opening the form once');
      if (await _s0GotoForm()) {
        radio = await this._waitVisibleHeartbeat(
          [radioId, `input[name="officeAddressType"][value="${addressType}"]`], 30000);
      }
    }
    if (!radio) {
      const seen = await this._visibleFirstStepControls();
      console.log('S0-NO-RADIO:', JSON.stringify(seen).slice(0, 400));
      return { ok: false, step: 1, failed: [{ field: 'আবেদনের ভিত্তি', code: 'BDRIS_PAGE_NOT_LOADED', reason: 'সরকারি সাইটের ফর্ম আসেনি (radio বাটন পাওয়া যায়নি) — সার্ভার ধীর/অস্থির, আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে' }] };
    }
    await radio.check().catch(async () => { await this._robustClick(radio, 'basis radio'); });
    const radioChecked = await this.page.evaluate(({ id, val }) => {
      const byId = document.querySelector(id);
      if (byId) return !!byId.checked;
      const byVal = document.querySelector(`input[name="officeAddressType"][value="${val}"]`);
      return byVal ? !!byVal.checked : true;
    }, { id: radioId, val: addressType }).catch(() => true);
    if (!radioChecked) {
      return { ok: false, step: 1, failed: [{ field: 'আবেদনের ভিত্তি', reason: 'radio বাটন নির্বাচন হয়নি' }] };
    }

    // Embassy on: check the mission checkbox after the basis radio
    // (v1 applyS0Core order). The site itself then switches the radio
    // to #officeBDMission (v1 LIVE_FIELD comment), so the basis radio
    // is NOT re-asserted after this point.
    if (embassy) {
      const cb = await this._waitVisible(['#bdMissionCheckbox'], 5000);
      if (!cb) {
        return { ok: false, step: 1, failed: [{ field: 'দূতাবাস অপশন', reason: 'দূতাবাস চেকবক্স পাওয়া যায়নি' }] };
      }
      await cb.check().catch(async () => { await this._robustClick(cb, 'embassy checkbox'); });
      // AUDIT #11: the checkbox alone never named a mission. Seat the
      // user's exact mission country/city/office when the site shows
      // those fields; a required-but-unseated field is the honest
      // named failure here, not a generic Next block later.
      if (this.page && typeof this.page.waitForTimeout === 'function') {
        await this.page.waitForTimeout(800).catch(() => {});
      }
      const missionFailed = await this._fillMissionSelection(data);
      if (missionFailed.length) return { ok: false, step: 1, failed: missionFailed };
    }

    // Next via the shared pattern (v1: generic "পরবর্তী" + S1 anchor).
    // _clickNextAndWait returns ok:true even if the anchor never
    // appears, so the advance check below (ce2cd3c) is the honest gate.
    const nxt = await this._clickNextAndWait('পরবর্তী (ধাপ ১)', {
      nextAnchor: ['#personFirstNameBn', 'input[name="personInfoForBirth.personFirstNameBn"]'],
    });
    if (!nxt.ok) {
      return { ok: false, step: 1, failed: [{ field: nxt.field, reason: nxt.reason }] };
    }
    const advanced = await this._waitVisibleHeartbeat(
      ['#personFirstNameBn', 'input[name="personInfoForBirth.personFirstNameBn"]'], 20000);
    if (!advanced) {
      return { ok: false, step: 1, failed: [{ field: 'আবেদনের ভিত্তি', code: 'BDRIS_PAGE_NOT_LOADED', reason: 'পরের ধাপ আসেনি — সরকারি সার্ভার ধীর/অস্থির, আপনার তথ্যের ভুল নয়' }] };
    }
    this.progress('✔ আবেদনের ভিত্তি নির্বাচন সম্পন্ন');
    return { ok: true, step: 1 };
  }

  /**
   * Helper: Fill a text input
   */
  async fillInput(selector, value, label = '') {
    if (!value && value !== '') return { ok: true, skipped: true };

    try {
      const selectors = selector.split(',').map(s => s.trim());
      for (const sel of selectors) {
        const el = await this.page.$(sel);
        if (!el) continue;

        await el.click({ clickCount: 3 }).catch(() => {});
        await el.fill('').catch(() => {});
        await el.type(String(value), { delay: 10 }).catch(async () => {
          // Fallback: set via JS
          await this.page.evaluate(({ s, v }) => {
            const node = document.querySelector(s);
            if (node) {
              node.value = v;
              node.dispatchEvent(new Event('input', { bubbles: true }));
              node.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }, { s: sel, v: String(value) });
        });

        // Verify
        const actual = await this.page.evaluate((s) => {
          const node = document.querySelector(s);
          return node ? node.value : '';
        }, sel).catch(() => '');

        if (actual || !value) {
          return { ok: true, field: label };
        }
      }
      return { ok: false, field: label, reason: 'Element not found' };
    } catch (e) {
      return { ok: false, field: label, reason: e.message };
    }
  }

  /**
   * Helper: Select dropdown option
   */
  async selectDropdown(selector, label, valueLabel) {
    const done = await this.navigator.selectOption(selector, valueLabel);
    if (!done) {
      return { ok: false, field: label, reason: await this._optionMissReason(selector, label, valueLabel) };
    }
    // Wait for dependent fields to update
    await this.page.waitForTimeout(800);
    return { ok: true, field: label };
  }

  /**
   * Step 1: Person info + birth address
   */
  async submitS1(data = {}) {
    this.progress('🔄 ধাপ ২: ব্যক্তির পরিচিতি লেখা হচ্ছে...');
    const failed = [];

    // STEP-GATE (cycle 1, A2): prove the person step before filling
    // anything — filling person fields on a wrong-step page used to
    // fail with confusing per-field errors (or, via the lying
    // _clickNextAndWait, advance falsely). Fail fast with the code.
    let gate1 = await this._ensureSiteStep(2, 'BOT_PAGE_NOT_ON_PERSON_STEP', 'ব্যক্তির');
    // A person edit from the review screen may leave BDRIS on a later step.
    // Reopen through the existing basis flow before applying the edited data.
    if (!gate1.ok && data.s0?.addressType) {
      const basis = await this.submitS0(data.s0);
      if (!basis.ok) return basis;
      gate1 = await this._ensureSiteStep(2, 'BOT_PAGE_NOT_ON_PERSON_STEP', 'ব্যক্তির');
    }
    if (!gate1.ok) {
      return { ok: false, failed: [{ field: 'ব্যক্তির ধাপ', reason: gate1.reason }], message: '❌ ' + gate1.reason, nameCheck: [], code: gate1.code };
    }

    const keep = (r) => {
      if (!r.ok && !r.skipped) failed.push({ field: r.field, reason: r.reason });
    };

    // Names — D2: parents already go through transitName (S2), but
    // the applicant went raw, violating the FINAL RULE (any name
    // form must proceed). Use transitName here too, and verify the
    // exact read-back (fillInput's own check passes on any
    // non-empty value, even a site-mangled one).
    keep(await this.fillInput('#personFirstNameBn, input[name*="personFirstNameBn"]',
      transitName(data.firstNameBn), 'নামের প্রথম অংশ (বাংলা)'));
    keep(await this.fillInput('#personLastNameBn, input[name*="personLastNameBn"]',
      transitName(data.lastNameBn), 'নামের শেষ অংশ (বাংলা)'));
    keep(await this.fillInput('#personFirstNameEn, input[name*="personFirstNameEn"]',
      transitName(data.firstNameEn), 'First Name (English)'));
    keep(await this.fillInput('#personLastNameEn, input[name*="personLastNameEn"]',
      transitName(data.lastNameEn), 'Last Name (English)'));
    // ১-নাম নিয়ম (v1 থেকে): শেষ-নামে অক্ষর না থাকলে single ফ্ল্যাগ,
    // ঘর খালি রাখি এবং required-রুল শিথিল করি।
    const singleBn = !hasLetters(transitName(data.lastNameBn));
    const singleEn = !hasLetters(transitName(data.lastNameEn));
    this.singleName = (singleBn || singleEn) ? { bn: singleBn, en: singleEn } : null;
    if (this.singleName) {
      await relaxEmptyLast(this.page, this.singleName).catch(() => {});
    }
    // Diagnostics (2026-10-27): the ack's failed[] carries only field+reason,
    // so a later panel can never say WHAT the site held. Record the first
    // read-back (want vs got) for exactly the checked fields; attached to
    // every S1 return below, ignored by the frontend panel logic.
    let nameCheck = [];
    try {
      const rb = await this.page.evaluate(() => {
        const g = (id, namePart) => {
          let el = document.querySelector(id);
          if (!el) el = document.querySelector(`input[name*="${namePart}"]`);
          return el ? String(el.value || '') : '';
        };
        return {
          fBn: g('#personFirstNameBn', 'personFirstNameBn'), lBn: g('#personLastNameBn', 'personLastNameBn'),
          fEn: g('#personFirstNameEn', 'personFirstNameEn'), lEn: g('#personLastNameEn', 'personLastNameEn'),
        };
      });
      const checks = [
        ['নামের প্রথম অংশ (বাংলা)', rb.fBn, transitName(data.firstNameBn)],
        ['First Name (English)', rb.fEn, transitName(data.firstNameEn)],
      ];
      if (!singleBn) checks.push(['নামের শেষ অংশ (বাংলা)', rb.lBn, transitName(data.lastNameBn)]);
      if (!singleEn) checks.push(['Last Name (English)', rb.lEn, transitName(data.lastNameEn)]);
      nameCheck = checks.map(([label, actual, want]) => ({ field: label, want, got: actual }));
      for (const [label, actual, want] of checks) {
        if (want && actual !== want) failed.push({ field: label, reason: 'সাইটে নাম ঠিকমতো বসেনি — আবার চেষ্টা করুন' });
      }
    } catch (e) { /* read-back is diagnostic; fill errors already counted */ }

    // DOB — v1 live-verified pattern (2026-10-10/11), NOT v2's old
    // '#personDob' + fillInput(raw ISO): 'personDob' appears NOWHERE
    // else in the repo (no v1, frontend, or site evidence), while the
    // site's masked date field is #personBirthDate /
    // personInfoForBirth.personBirthDate, typed DD/MM/YYYY char-by-char
    // with exact read-back (v1: fill() "মান খেয়ে ফেলে" on masked
    // fields). Parents already use this exact pattern in v2 (S2).
    if (data.dob) {
      keep(await this._typeMaskedDate(
        ['#personBirthDate', 'input[name="personInfoForBirth.personBirthDate"]'],
        isoToBdFormat(data.dob), 'জন্ম তারিখ'));
      // ৪৫+ দিন বয়সে সাইট "অ্যাটাচমেন্ট অ্যাভেইলেবিলিটি চেক" modal
      // দেখায় (v1 S1) — না সামলালে পরের ক্লিক আটকায়। Frontend
      // SUBMIT_S1-এ docsAvailable: true পাঠায় (manual + auto দুটোতেই)।
      const modal = await this._handleAttachmentModal(data.docsAvailable !== false);
      if (!modal.ok) failed.push({ field: 'কাগজপত্র', reason: modal.reason });
    }

    // Gender + child number — v1 live-verified selectors. v2's old
    // '#personGender' / name*="personGender" appears NOWHERE else in
    // the repo; the site field is #gender / personInfoForBirth.gender.
    // thChild was a required frontend field ('*' — ১ম..১১তম) that v2
    // S1 dropped entirely despite its own "child number" comment.
    // GENDER/ORDER-EXACT (audit item 4): unchosen is asked, never
    // defaulted. The old `if (data.x)` skips let the site's own
    // first option (male / 1st) ride silently; the own UI now asks
    // at the field, and this is the bot-side proof for old drafts /
    // replays. Stop BEFORE the address + Next: a Next with the
    // site default seated would carry an invented declaration.
    // Paste spellings (Female, নারী, ১১ম, 11th) canonicalise here
    // too, so a draft saved before the UI fix still seats exactly.
    const childN = thChildNumber(data.thChild);
    const genderBn = normalizeGender(data.gender);
    if (!childN || !genderBn) {
      if (!genderBn) failed.push({ field: 'লিঙ্গ', reason: 'লিঙ্গ বেছে নিন — পুরুষ, মহিলা না তৃতীয় লিঙ্গ, তা ছাড়া আবেদন এগোবে না (নিজে থেকে কিছু বসানো হয়নি)। খসড়া অক্ষত আছে।', code: 'GENDER_UNCHOSEN' });
      if (!childN) failed.push({ field: 'কততম সন্তান', reason: 'পিতা ও মাতার কততম সন্তান তা বেছে নিন (১ম থেকে ১১তম) — নিজে থেকে ১ম বসানো হয়নি। খসড়া অক্ষত আছে।', code: 'CHILD_ORDER_UNCHOSEN' });
      return { ok: false, failed, message: '❌ ' + failed[failed.length - 1].reason, nameCheck };
    }
    keep(await this.selectDropdown(
      ['#thChild', 'select[name="personInfoForBirth.thChild"]'].join(', '),
      'কততম সন্তান', thChildSite(childN)));
    keep(await this.selectDropdown('#gender, select[name="personInfoForBirth.gender"]',
      'লিঙ্গ', genderBn));

    this.progress('🔄 ধাপ ২: জন্মস্থানের ঠিকানা...');
    // Submit-debug (2026-10-26): the old code skipped the whole
    // address block AND the Next click when no division/district/
    // village was supplied, yet still returned ok:true step 2 —
    // the UI then advanced while the site was still on the person
    // section, and the next step failed on the wrong page with a
    // misleading step. The frontend already validates division/
    // district/village before sending S1, so a real application
    // always carries them; a missing address is an honest failure
    // here, never a success. Names-only callers must not use
    // submitS1 as a step-completion probe.
    // AUDIT #11: a foreign birthplace has no BD division/district —
    // its exact city/area is the address. BD drafts keep the old test.
    const foreignBirth = isForeignCountry(data.country);
    if (foreignBirth ? !(data.vilBn || data.birthCityBn || data.vilEn || data.birthCityEn)
      : !(data.division || data.district || data.vilBn)) {
      failed.push({ field: 'জন্মস্থানের ঠিকানা', reason: foreignBirth
        ? 'বিদেশে জন্মস্থানের শহর/এলাকা দেওয়া হয়নি — শহর ছাড়া ধাপ ২ সম্পন্ন নয়'
        : 'জন্মস্থানের ঠিকানা (বিভাগ/জেলা/গ্রাম) দেওয়া হয়নি — ঠিকানা ছাড়া ধাপ ২ সম্পন্ন নয়' });
      return { ok: false, failed, message: `${failed.length}টি ফিল্ড পূরণ হয়নি`, nameCheck };
    }
    {
      await this._fillAddressSection('birthPlace', data, failed);
      const bpFilled = async () => this.page.evaluate(() => {
        const val = (n) => { const e = document.querySelector(`select[name="${n}"]`); return e && e.offsetParent !== null ? String(e.value || '') : 'x'; };
        const txt = (n) => { const e = document.querySelector(`input[name="${n}"]`); return e && e.offsetParent !== null ? String(e.value || '').trim() : 'x'; };
        if (!val('birthPlaceDiv') || !val('birthPlaceDist') || !val('birthPlaceCityCorpCantOrUpazila')) return false;
        if (!txt('birthPlaceVilAreaTownBn') || !txt('birthPlacePostOfc')) return false;
        return true;
      }).catch(() => false);
      if (!foreignBirth && data.division && !(await bpFilled())) {
        this.progress('⏳ জন্মস্থানের কিছু ঘর খালি থেকে গেছে — আবার বসানো হচ্ছে…');
        await this._fillAddressSection('birthPlace', data, failed);
      }
      // v1-proven (applyS1Core): the address cascade's partial
      // re-render can empty the names filled above (live 2026-10-11),
      // so re-verify them here and refill any letter-bearing name
      // that the cascade cleared, before clicking Next.
      try {
        const rbAfter = await this.page.evaluate(() => {
          const g = (id, namePart) => {
            let el = document.querySelector(id);
            if (!el) el = document.querySelector(`input[name*="${namePart}"]`);
            return el ? String(el.value || '') : '';
          };
          return {
            fBn: g('#personFirstNameBn', 'personFirstNameBn'), lBn: g('#personLastNameBn', 'personLastNameBn'),
            fEn: g('#personFirstNameEn', 'personFirstNameEn'), lEn: g('#personLastNameEn', 'personLastNameEn'),
          };
        });
        const recheck = [
          ['#personFirstNameBn, input[name*="personFirstNameBn"]', transitName(data.firstNameBn), 'নামের প্রথম অংশ (বাংলা)', rbAfter.fBn],
          ['#personLastNameBn, input[name*="personLastNameBn"]', transitName(data.lastNameBn), 'নামের শেষ অংশ (বাংলা)', rbAfter.lBn],
          ['#personFirstNameEn, input[name*="personFirstNameEn"]', transitName(data.firstNameEn), 'First Name (English)', rbAfter.fEn],
          ['#personLastNameEn, input[name*="personLastNameEn"]', transitName(data.lastNameEn), 'Last Name (English)', rbAfter.lEn],
        ];
        for (const [sel, want, label, actual] of recheck) {
          if (want && !actual) keep(await this.fillInput(sel, want, label + ' (আবার বসানো হলো)'));
        }
      } catch { /* re-verify is best-effort; Next validation is the gate */ }
      if (failed.some(f => f.field.startsWith('জন্মস্থানের '))) {
        await this._dropStaleAddressFailures('birthPlace', data, failed);
      }
      // Phase 2: first-read-back name misses re-validated HERE
      // (pre-Next) — after Next the person fields may be gone, so
      // a post-Next read-back would see '' and drop nothing.
      await this._dropStaleNameFailures(data, failed);
      // v1-proven (applyS1Core modal2): the attachment modal can
      // appear AFTER the Next click too, not only after DOB. If it
      // is covering the page, the parents anchor will never appear
      // — dismiss it BEFORE the anchor wait (onAfterClick), or the
      // wait itself fails on a covered page. Parents anchor gets
      // S0's 20s (was 8s): a slow render is not a validation block.
      let modalAfter = null;
      const nxt1 = await this._clickNextAndWait('পরবর্তী (ধাপ ২)', {
        nextAnchor: ['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'],
        nextAnchorMs: 20000,
        onAfterClick: async () => {
          modalAfter = await this._handleAttachmentModal(data.docsAvailable !== false);
        },
      });
      if (modalAfter && !modalAfter.ok) failed.push({ field: 'কাগজপত্র', reason: modalAfter.reason });
      if (!nxt1.ok) failed.push({ field: nxt1.field, reason: nxt1.reason, code: nxt1.code });
      else {
        const parentsHere = await this._waitVisible(
          ['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'], 5000);
        if (!parentsHere) {
          const b = await this._detectValidationBlock(null);
          failed.push({ field: 'পরবর্তী (ধাপ ২)', reason: (b.blocked && b.reason) || 'সাইট পরের ধাপে যায়নি — তথ্য মিলিয়ে আবার চেষ্টা করুন' });
        } else {
          // Site নিশ্চিতভাবে পরের ধাপে — প্রথম fill-এর ক্ষণস্থায়ী
          // miss-গুলো stale; page থেকে আবার যাচাই করে বাদ দাও।
          await this._dropStaleAddressFailures('birthPlace', data, failed);
          // Phase 2: same re-validation for names — a no-op if the
          // person fields are gone from the page, a catch for late
          // settles if the form keeps its sections in the DOM.
          await this._dropStaleNameFailures(data, failed);
        }
      }
    }

    if (failed.length) {
      return { ok: false, failed, message: `${failed.length}টি ফিল্ড পূরণ হয়নি`, nameCheck };
    }

    this.progress('✔ ধাপ ২ সম্পন্ন');
    return { ok: true, step: 2, nameCheck };
  }

  /**
   * Step 2 (ধাপ ৩): Parents info — father/mother BRN, DOB, names, nationality
   *
   * Migrated faithfully from v1 applyS2Core:
   * - 2013-rule: pre-2013 DOB → BRN optional (site family-validation "180 days"
   *   live-verified 2026-10-11), BRN field cleared, verify skipped
   * - From 2013: a real 17-digit BRN + DOB per parent is required
   *   (missing/invalid stops here, Next is never attempted unfilled),
   *   but a verify outcome alone NEVER hard-gates: bounded quiet
   *   recovery with the exact same data, then the legitimate Next
   *   attempt always runs and BDRIS itself decides (2026-12-18).
   * - masked DOB fields: char-by-char type + exact read-back, 3 attempts
   * - next-click → validation-block detect → "advanced" check (parents fields gone)
   */
  async submitS2(data = {}) {
    this.progress('🔄 ধাপ ৩: পিতামাতার তথ্য লেখা হচ্ছে...');
    const failed = [];
    const verifyStatus = {};
    const verifyReason = {}; // per-parent site reason text (verbatim) for failed attempts
    // Per-parent machine state: verified|mismatch|inconclusive|
    // unreachable|missing|skipped-pre2013. Legacy verifyStatus:
    // true=verified, false=mismatch/missing-required, null=
    // inconclusive/unreachable (null is NEVER collapsed to false).
    const verifyState = {};
    const keep = (r) => { if (!r.ok && !r.skipped) failed.push({ field: r.field, reason: r.reason }); };

    // STEP-GATE (cycle 1, A2): prove the parents step before filling
    // — same discipline as the S0 basis gate. A wrong-step page
    // fails fast with the code, never with per-field noise.
    let gate2 = await this._ensureSiteStep(3, 'BOT_PAGE_NOT_ON_PARENTS_STEP', 'পিতামাতার');
    if (!gate2.ok && data.s1?.dob && (gate2.step === 2 || data.s0?.addressType)) {
      const person = await this.submitS1({ ...data.s1, s0: data.s0, docsAvailable: true });
      if (!person.ok) return person;
      gate2 = await this._ensureSiteStep(3, 'BOT_PAGE_NOT_ON_PARENTS_STEP', 'পিতামাতার');
    }
    if (!gate2.ok) {
      return { ok: false, step: 3, blocked: true, reason: gate2.reason, message: '❌ ' + gate2.reason, failed: [{ field: 'পিতামাতার ধাপ', reason: gate2.reason }], verifyStatus, verifyState, verifyReason, code: gate2.code };
    }

    // ২০১৩-নিয়ম (live-verified 2026-10-11, সংশোধিত): সাইট applicant-DOB দেখে নিজেই ঠিক
    // করে পিতামাতার BRN চাইবে কি না — 2026-জন্ম ধরা পড়লে (ভুল DOB race) parents-BRN
    // বাধ্যতামূলক ধরে সাইট "not verified [father.ubrn]" দিয়ে আটকেছিল।
    // তাই: BRN থাকলে বসাই + Verify চেষ্টা (বাটন না থাকলে নীরব skip); না থাকলে site-ই শেষ কথা।
    const dobIso = data.applicantDob || this.applicantDob;
    const brnExempt = isParentBrnExempt(dobIso);
    if (dobIso) this.applicantDob = dobIso; // v1: appData.applicantDob update — later steps use it
    // Parent-BRN non-block (2026-10-29, point 4): applicant DOB
    // missing হলে ২০১৩-নিয়ম অনুমান করা যাবে না — post-2013
    // ধরে BRN চাওয়া ভুল হবে। তাই স্পষ্ট কারণ-সহ থামি;
    // এটা BRN-অনুমানের ব্লক নয়, DOB-অনুপস্থিতির নির্ণয়।
    if (!dobIso) {
      const dobReason = 'আবেদনকারীর জন্ম তারিখ পাওয়া যায়নি — ২০১৩-পূর্ব/পর নিয়ম ঠিক করা যাচ্ছে না, তাই পিতামাতার BRN চাওয়া হচ্ছে না। জন্ম তারিখ ঠিক করে আবার চেষ্টা করুন।';
      this.progress('❌ ' + dobReason);
      return { ok: false, step: 3, blocked: true, reason: dobReason, message: '❌ ' + dobReason, failed: [{ field: 'আবেদনকারীর জন্ম তারিখ', reason: dobReason }], verifyStatus, verifyState, verifyReason, applicantDobMissing: true };
    }
    // 2013-gate, researched (user correction 2026-10-29 ~17:17):
    // the server keys its parent-verify decision off the applicant
    // DOB AS HELD ON ITS PAGE. If that held DOB puts the child in a
    // different bracket than the draft DOB, the engine's exemption
    // decision is simply wrong for this page — proceeding would
    // relax (or demand) the wrong gate. Stop honestly instead of
    // guessing; a missing/unreadable held DOB cannot prove a
    // mismatch, so it does not block on its own.
    if (brnExempt) {
      const siteDob = await this._readSiteApplicantDob().catch(() => null);
      if (siteDob && isParentBrnExempt(siteDob) !== brnExempt) {
        const raceReason = 'সাইটে থাকা আবেদনকারীর জন্ম তারিখ ড্রাফটের সঙ্গে মিলছে না — ২০১৩-ছাড়ের সিদ্ধান্ত এই পেজে ভুল হবে, তাই পিতামাতার ধাপে এগোনো হচ্ছে না। জন্ম তারিখ সাইটে ঠিকভাবে বসেছে কিনা মিলিয়ে আবার চেষ্টা করুন।';
        this.progress('❌ ' + raceReason);
        return { ok: false, step: 3, blocked: true, reason: raceReason, message: '❌ ' + raceReason, failed: [{ field: 'আবেদনকারীর জন্ম তারিখ', reason: raceReason }], verifyStatus, verifyState, verifyReason, applicantDobMismatch: true };
      }
      // Pre-fill relax: the site's required markers for ubrn /
      // personBirthDate are removed BEFORE Next is ever clicked,
      // mirroring relaxEmptyLast for a single name. Fields stay
      // empty — no BRN, no DOB is invented here.
      await this._relaxParentBrnGate().catch(() => {});
    }
    let brnNote = null;
    // Family advance persistence (2026-10-29 follow-up): the same
    // handler re-runs submitS2 during replay, and the session may
    // carry the flag across step commands (server.js). A second
    // run must NOT re-fill the BRN that already triggered the
    // family error — it starts names-only, exactly like the
    // advance that already succeeded once. Names/DOB/nationality
    // are still filled; only the BRN field is skipped.
    this.familyNamesOnly = brnExempt && !!(this.familyNamesOnly || data.familyNamesOnly);
    // Seeded run (replay / later step command): the family note
    // is attached only at the advanced-success return below, never
    // at fill time — a seeded run that then fails must not carry
    // an "এগোনো হয়েছে" note it never earned.
    const familySeeded = !!this.familyNamesOnly;
    this._familyAttempted = false;

    const fillParent = async (p, who, verifyIndex) => {
      const base = `personInfoForBirth.${p}.`;
      const brnSel = [`#${p}Brn`, `input[name="${base}ubrn"]`];
      const dobSel = [`#${p}BirthDate`, `input[name="${base}personBirthDate"]`];
      // Parent-BRN non-block (2026-10-29, point 1): বাংলা ডিজিট
      // → আরবি, স্পেস/ড্যাশ বাদ — নইলে সঠিক BRN-ও রেজিস্ট্রি-
      // লুকআপে ভুল দেখাতে পারে। নাম এখানে ছোঁয়া হয় না।
      const brn = normalizeBrn((data[p] || {}).brn);
      const familyAdvance = !!this.familyNamesOnly;
      if (!brnExempt && (!/^\d{17}$/.test(brn) || !data[p]?.dob)) {
        verifyStatus[p] = false;
        verifyState[p] = 'missing';
        verifyReason[p] = '১৭ ডিজিটের জন্ম নিবন্ধন নম্বর ও জন্ম তারিখ দিন।';
        this.progress(`⚠ ${who}-এর ${verifyReason[p]}`, { parent: p, verifyState: 'missing', reason: verifyReason[p] });
        return;
      }
      if (brnExempt || familyAdvance) {
        // ২০১৩-পূর্ব জন্মে পিতামাতার BRN ঐচ্ছিক — আর
        // BRN বসালে সাইট রেজিস্ট্রি-লিংক ধরে ফ্যামিলি-ভ্যালিডেশন
        // চালায় ("Difference of age among children needs to be
        // at least 180 days") → নাগরিক আটকে যায়। তাই ছাড়ের
        // সালে BRN ঘর খালি রাখি — নাম + আইডি কার্ডই যথেষ্ট,
        // কোনো BRN বানানো হয় না।
        const brnEl = await this._waitVisible(brnSel, 2500);
        if (brnEl) await brnEl.fill('').catch(() => {});
        verifyStatus[p] = 'skipped-pre2013';
        verifyState[p] = 'skipped-pre2013';
        verifyReason[p] = null;
        // ছাড়ের নিয়ম থাকল, নীরবতা গেল (point 4): সাইটে BRN
        // না পাঠানোর কথা progress + ack-এর brnNote-এ জানানো
        // হয়। ড্রাফটের BRN বদলায় না, শুধু সাইট-ফর্মে যায় না।
        if (!brnNote && brnExempt) { brnNote = parentBrnExemptNote(dobIso); this.progress('ℹ️ ' + brnNote); }
      } else {
        keep(await this._typeInto(brnSel, brn, `${who}-এর BRN`, { required: true }));
      }
      if (data[p] && data[p].dob) {
        keep(await this._typeMaskedDate(dobSel, isoToBdFormat(data[p].dob), `${who}-এর জন্ম তারিখ`));
      }
      keep(await this._typeInto([`#${p}NameBn`, `input[name="${base}personNameBn"]`], transitName((data[p] || {}).nameBn), `${who}-এর নাম (বাংলা)`, { required: true }));
      keep(await this._typeInto([`#${p}NameEn`, `input[name="${base}personNameEn"]`], transitName((data[p] || {}).nameEn), `${who}-এর নাম (English)`, { required: true }));
      if (!brnExempt && !familyAdvance && brn) {
        // NO-STOP VERIFY (2026-12-18): the real BRN+DOB are present,
        // so no verify outcome is our own hard gate. Bounded quiet
        // recovery with the EXACT same data (only empty-landed fields
        // are refilled; names/single/cinno are never touched here,
        // only digit/date format was normalised above), at most one
        // retry, then the caller always attempts the legitimate Next
        // and BDRIS decides. No fake verified, no validator change,
        // no forcing a genuine rejection.
        //   mismatch + data landed  -> no repeated pressing
        //   mismatch/null + empty   -> refill empty once + retry once
        //   null (button missing / click or session feedback error)
        //                           -> retry the search/click once
        //   null timeout, data landed -> no second 15s wait (step
        //     timeout/RAM safety); Next is the arbiter
        const scrub = (t) => {
          let out = String(t || '');
          // Site reason verbatim, minus identifier values.
          for (const v of [brn, data[p] && data[p].dob, data[p] && isoToBdFormat(data[p].dob)]) {
            if (v) out = out.split(String(v)).join('…');
          }
          return out.replace(/\d{13,}/g, '…');
        };
        const attempt = async () => {
          try {
            return await this._clickVerify(verifyIndex, who, brnSel);
          } catch {
            // Session/feedback error: inconclusive, never a mismatch
            // and never a crashed step. Existing replay (catch-up /
            // _replayToContact) rebuilds a broken session later; no
            // sprawling rebuild is invented inside this step.
            return { verified: null, missing: false, kind: 'unreachable',
              reason: `${who}-এর যাচাইয়ে সংযোগ/সেশনের সমস্যা হয়েছে — তথ্য অপরিবর্তিত রেখে এগোনো হচ্ছে।` };
          }
        };
        let v = await attempt();
        if (v.verified !== true) {
          const landed = await this._readParentLanded(p).catch(() => ({ brn: null, dob: null }));
          const needRefill = landed.brn === '' || (landed.dob === '' && data[p] && data[p].dob);
          const kind = v.kind || (v.missing ? 'missing' : null);
          if (kind !== 'duplicate' && kind !== 'family-180' && (needRefill || (v.verified === null && kind !== 'timeout'))) {
            if (landed.brn === '') keep(await this._typeInto(brnSel, brn, `${who}-এর BRN`, { required: true }));
            if (landed.dob === '' && data[p] && data[p].dob) keep(await this._typeMaskedDate(dobSel, isoToBdFormat(data[p].dob), `${who}-এর জন্ম তারিখ`));
            const v2 = await attempt();
            // A retry verdict replaces the first; a reasonless retry
            // keeps the first attempt's real reason.
            v = { ...v2, reason: v2.reason || v.reason };
          }
        }
        if (v.verified === true) {
          verifyStatus[p] = true;
          verifyState[p] = 'verified';
          verifyReason[p] = null;
          this.progress(`✔ ${who}-এর BRN যাচাই সফল`, { parent: p, verifyState: 'verified', reason: null });
        } else if (v.verified === false) {
          verifyStatus[p] = false;
          verifyState[p] = 'mismatch';
          verifyReason[p] = scrub(v.reason) || 'সাইটের রেকর্ড মেলেনি (কারণ-বার্তা পাওয়া যায়নি)';
          this.progress(`⚠ ${who}-এর BRN যাচাই হয়নি — ${verifyReason[p]}`, { parent: p, verifyState: 'mismatch', reason: verifyReason[p] });
        } else {
          verifyStatus[p] = null; // inconclusive is NOT false
          verifyState[p] = v.kind === 'duplicate' ? 'duplicate'
            : v.kind === 'family-180' ? 'family-180'
            : (v.kind === 'unreachable' || v.kind === 'click-failed') ? 'unreachable' : 'inconclusive';
          verifyReason[p] = scrub(v.reason) || 'যাচাই করা যায়নি (কারণ পাওয়া যায়নি)';
          // Duplicate is quiet, not a dead-end banner: no record is
          // chosen, exact data stays, Next is attempted right after.
          this.progress(v.kind === 'duplicate'
            ? `ℹ️ ${who}-এর নম্বরে একাধিক রেকর্ড দেখাচ্ছে — তথ্য অপরিবর্তিত রেখে পরবর্তী চেষ্টা করা হচ্ছে…`
            : v.kind === 'family-180' ? `ℹ️ সন্তানদের বয়সের ব্যবধান নিয়ে BDRIS-এর বার্তা এসেছে — তথ্য অপরিবর্তিত রেখে পরবর্তী চেষ্টা করা হচ্ছে…`
            : `⚠ ${who}-এর BRN যাচাই নিশ্চিত হয়নি — ${verifyReason[p]}`,
          { parent: p, verifyState: verifyState[p], reason: verifyReason[p] });
        }
      }
      keep(await this._selectFirstMatch([`#${p}Nationality`, `select[name="${base}personNationality"]`],
        [(data[p] || {}).nationality || 'বাংলাদেশী'], `${who}-এর জাতীয়তা`));
    };

    await fillParent('father', 'পিতা', 0);
    await fillParent('mother', 'মাতা', 1);
    if (!brnExempt) {
      // Only missing/invalid required BRN+DOB stops here — Next is
      // never attempted with unfilled parents, and no number/date
      // is invented. Mismatch/inconclusive/unreachable and even a
      // fill failure do NOT pre-block: the legitimate Next attempt
      // below runs, and the advanced proof still refuses success
      // when a fill failure is carried (data integrity unchanged).
      const missing = [['father', 'পিতা'], ['mother', 'মাতা']]
        .filter(([parent]) => verifyState[parent] === 'missing');
      if (missing.length) {
        for (const [parent, label] of missing) {
          failed.push({ field: label + '-এর জন্ম নিবন্ধন', reason: verifyReason[parent] });
        }
        return { ok: false, step: 3, blocked: true, failed, verifyStatus, verifyState, verifyReason,
          message: 'পিতামাতার ১৭ ডিজিটের জন্ম নিবন্ধন নম্বর ও জন্ম তারিখ দিন।' };
      }
    }
    // ডায়াগনস্টিক (2026-10-11, স্থায়ী): নামে ফোটা/ডট/সিনো সাইটের ইনপুটে আসলে কী দাঁড়াল —
    // read-back করে শুধু লগে রাখি (UI-তে দেখা যায় না)।
    try {
      const rb = await this.page.evaluate(() => {
        const g = (s) => { const el = document.querySelector(s); return el ? el.value : '(missing)'; };
        return { fBn: g('#fatherNameBn'), fEn: g('#fatherNameEn'), mBn: g('#motherNameBn'), mEn: g('#motherNameEn') };
      });
      // AUDIT GROUP A #18: parent full names never enter the journal.
      // The diagnostic keeps only what it was for: did a value land,
      // how long, and are dot/cinno marks present.
      const shape = (v) => v === '(missing)' ? 'missing'
        : { len: String(v || '').length, dot: String(v || '').includes('.'), cinno: String(v || '').includes('`') };
      console.log('S3-PARENT-VALUES ' + JSON.stringify({ fBn: shape(rb.fBn), fEn: shape(rb.fEn), mBn: shape(rb.mBn), mEn: shape(rb.mEn) }));
    } catch { /* ঐচ্ছিক */ }

    // পরবর্তী — সাইট সত্যিই এগিয়েছে কিনা সেটাই চূড়ান্ত প্রমাণ
    // (পেজে পড়ে থাকা পুরনো "not verified" টেক্সটে আর বিভ্রান্ত হই না)
    const nxt = await this._clickNextAndWait('পরবর্তী (ধাপ ৩)');
    let siteError = null;
    if (!nxt.ok) {
      failed.push({ field: nxt.field, reason: nxt.reason });
    } else {
      let chk = await this._detectValidationBlock(null);
      if (chk.blocked) {
        // Stale-text re-check (2026-10-29, point 2): আগের চেষ্টার
        // পড়ে থাকা ভুল-বার্তায় নতুন সঠিক তথ্য আটকাবে না — একটু
        // থিতিয়ে আবার দেখি; তবু blocked থাকলেই সেটা আসল ব্লক।
        try { await this.page.waitForTimeout(1200); } catch { /* no-op */ }
        chk = await this._detectValidationBlock(null);
      }
      if (chk.blocked && brnExempt && isFamilyErrorText(chk.reason)) {
        // পারিবারিক (180-days) ADVANCE শাখা (2026-10-29 follow-up):
        // আগের একবারের চেষ্টা এখনো আটকাতে পারত তিনভাবে —
        // (a) সাইট এগিয়ে গেলেও পড়ে থাকা family-বার্তা chk2-কে
        // blocked দেখাত, (b) names-only Next-এর wait ব্যর্থ হলেও
        // সাইট আসলে এগিয়ে যেত, (c) BRN ঘর আসলে খালি হয়েছিল
        // কিনা কেউ যাচাই করত না। তাই: এগোনোই চূড়ান্ত প্রমাণ —
        // পিতামাতার ঘর আর নেই মানেই advance, বার্তা যাই থাকুক।
        // নাম + জাতীয়তা ছাড়া কিছু বদলানো হয় না; এগোলে BRN
        // ড্রাফটেই থাকে, নোট-সহ জানানো হয়; না এগোলে সাইটের
        // আসল বার্তাই ফেরে — advance-এর মিথ্যা দাবি নয়।
        let familyAttempted = false;
        if (await this._parentsFieldsGone()) {
          // সাইট আগেই এগিয়ে গেছে — পড়ে থাকা বার্তায় আটকানো নয়।
          familyAttempted = true;
        } else {
          this.progress('ℹ️ সাইটের পারিবারিক নিয়ম দেখা যাচ্ছে — BRN ছাড়াই (নাম + জাতীয়তা দিয়ে) চেষ্টা করা হচ্ছে…');
          const cleared = await this._clearParentBrnFields();
          if (!cleared) this.progress('⚠ BRN ঘর পুরোপুরি খালি হয়নি — তবু পরবর্তী চেষ্টা করা হচ্ছে…');
          const nxt2 = await this._clickNextAndWait('পরবর্তী (ধাপ ৩ — পারিবারিক নিয়ম)');
          if (nxt2.ok) {
            // chk2-তেও stale re-check: পড়ে থাকা বার্তা যেন
            // names-only সাফল্যকে ব্লক বানাতে না পারে।
            try { await this.page.waitForTimeout(1200); } catch { /* no-op */ }
            const chk2 = await this._detectValidationBlock(null);
            if (!chk2.blocked || await this._parentsFieldsGone()) {
              familyAttempted = true;
            } else {
              siteError = chk2.reason;
            }
          } else if (await this._parentsFieldsGone()) {
            // Next-এর wait ব্যর্থ, কিন্তু সাইট এগিয়ে গেছে।
            familyAttempted = true;
          } else {
            siteError = nxt2.reason || chk.reason;
          }
        }
        if (familyAttempted) {
          // নোট এখানে নয়, নিচের advanced-প্রমাণে: ঘর সত্যিই
          // না গেলে success-এর ভান করা হবে না। শুধু চিহ্ন রাখি।
          this._familyAttempted = true;
        }
      } else if (chk.blocked && brnExempt && /ubrn|personBirthDate/i.test(chk.reason)) {
        // 2013-gate relax-and-retry: the site's in-page validator
        // re-asserted the ubrn/personBirthDate required rules
        // despite the exemption (this is the live b2bd0cb2 failure:
        // frontend says "no BRN for 2013", site page says "fill
        // [father.ubrn] / select [father.personBirthDate]"). Relax
        // the gate again and click Next once more — exactly the
        // single-name shape (relax, then gate). Advance is still
        // only claimed on the fields-gone proof below; if the site
        // still blocks after the relax, its exact text is returned
        // and no advance is claimed. No field is filled here: both
        // ubrn and any ungiven parent DOB stay empty.
        this.progress('ℹ️ সাইটের ২০১৩ গেট (পিতামাতার BRN/জন্ম তারিখের আবশ্যক নিয়ম) শিথিল করে আবার পরবর্তী চেষ্টা করা হচ্ছে…');
        await this._relaxParentBrnGate().catch(() => {});
        const nxtGate = await this._clickNextAndWait('পরবর্তী (ধাপ ৩ — ২০১৩ গেট)');
        if (nxtGate.ok) {
          try { await this.page.waitForTimeout(1200); } catch { /* no-op */ }
          const chkGate = await this._detectValidationBlock(null);
          if (!chkGate.blocked || await this._parentsFieldsGone()) {
            this._gateRelaxRetried = true;
            // No siteError: fall through to the advanced proof
            // below, which alone decides success.
          } else {
            siteError = chkGate.reason;
          }
        } else if (await this._parentsFieldsGone()) {
          this._gateRelaxRetried = true;
        } else {
          siteError = nxtGate.reason || chk.reason;
        }
      } else if (chk.blocked) {
        siteError = chk.reason;
      }
    }
    if (siteError) {
      const family180 = isFamily180Text(siteError);
      const firstChildExists = !family180 && /\bMother already has (?:a )?1(?:st|th) Child\b/i.test(siteError);
      if (family180) siteError = FAMILY_180_REASON_BN;
      const msg = firstChildExists
        ? '❌ BDRIS-এ মায়ের নামে প্রথম সন্তান আগে থেকেই নিবন্ধিত আছে।'
        : '❌ ' + siteError;
      this.progress(msg);
      return {
        ok: false, step: 3, blocked: true, reason: siteError,
        message: firstChildExists ? msg
          : (family180 || isDuplicateRecordText(siteError)) ? msg + ' — আপনার দেওয়া তথ্য অপরিবর্তিত আছে, আবার চেষ্টা করুন।'
          : msg + ' — ঘরটি পূরণ করে আবার চেষ্টা করুন।',
        code: firstChildExists ? 'BDRIS_FIRST_CHILD_EXISTS' : family180 ? 'BDRIS_FAMILY_180_DAYS' : undefined,
        failed: [...failed, { field: 'পরবর্তী (ধাপ ৩)', reason: siteError }], verifyStatus, verifyState, verifyReason, brnNote,
        // Genuine BDRIS block, real reason above — never fake success.
        // verifyUncertain only lets a later replay continue if the
        // parents fields are actually gone (site advanced) by then.
        verifyUncertain: failed.length === 0 && Object.values(verifyStatus).some((v) => v === false || v === null),
      };
    }
    // parents ঘর আর নেই = সাইট নিশ্চিতভাবে পরের ধাপে → verify-নেগেটিভ মিথ্যা, বাদ
    let advanced = false;
    if (nxt.ok) {
      await this.page.waitForTimeout(2500);
      advanced = !(await this._waitVisible(
        ['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'], 1500));
    }
    if (advanced) {
      // STEP-PROOF (cycle 1, A1): fields-gone alone is NOT success
      // proof — on a page already past parents it is trivially true
      // and no parent field was ever checked, yet the old code
      // returned ok:true with failed:[] unconditionally, discarding
      // every fill failure. Success now requires BOTH: no fill
      // failure carried, AND a positive address-step anchor visible.
      const addrAnchor = await this._waitVisible(
        ['select[name="permAddrDiv"]', 'input[name="permAddrHouseRoadEn"]', 'select[name="prsntAddrDiv"]'], 5000);
      if (!addrAnchor) {
        const reason = 'পিতামাতার ঘর চলে গেছে কিন্তু ঠিকানার ধাপের ঘর দেখা যাচ্ছে না — সাইট কোন ধাপে আছে নিশ্চিত নয়, তাই ধাপ ৩ সম্পন্ন ধরা হচ্ছে না।';
        this.progress('❌ ' + reason);
        return { ok: false, step: 3, blocked: true, reason, message: '❌ ' + reason, failed: [...failed, { field: 'ঠিকানার ধাপ', reason }], verifyStatus, verifyState, verifyReason, brnNote };
      }
      if (failed.length) {
        const reason = `${failed.length}টি ফিল্ড পূরণ হয়নি — সাইট এগিয়ে গেলেও ধাপ ৩ সম্পন্ন ধরা হচ্ছে না।`;
        this.progress('❌ ' + reason);
        return { ok: false, step: 3, blocked: true, reason, message: '❌ ' + reason, failed, verifyStatus, verifyState, verifyReason, brnNote };
      }
      // 2013-gate note, only after the fields-gone proof: the
      // in-page gate was relaxed and the site advanced. This is
      // NOT a claim about the server's final-submit decision —
      // that is still the server's, and a submit rejection there
      // is surfaced verbatim, never forced.
      if (this._gateRelaxRetried) {
        this.progress('ℹ️ ২০১৩ গেট শিথিল করে সাইট এগিয়েছে (পিতামাতার BRN/জন্ম তারিখ খালি রাখা হয়েছে, কোনো নম্বর/তারিখ বানানো হয়নি) — চূড়ান্ত সাবমিটে সার্ভারের সিদ্ধান্তই শেষ কথা।');
      }
      // Family advance-এর নোট শুধু এখানে, প্রমাণের পরে:
      // ঘর সত্যিই গেছে মানেই advance, তার আগে নয়।
      if (this._familyAttempted || familySeeded) {
        brnNote = PARENT_BRN_FAMILY_NOTE;
        this.familyNamesOnly = true;
        this.progress('ℹ️ ' + PARENT_BRN_FAMILY_NOTE);
      }
      await this._dismissNotices();
      return {
        ok: true, step: 4, blocked: false,
        message: '✅ ধাপ ৩ সম্পন্ন! স্থায়ী ও বর্তমান ঠিকানা দিন।',
        failed: [], verifyStatus, verifyState, verifyReason, brnNote, familyNamesOnly: !!this.familyNamesOnly,
      };
    }
    // Submit-debug (2026-10-26): the old tail returned ok:true
    // for pre-2013 callers even when the site had NOT advanced
    // (the !pre2013 branch was the only not-advanced failure, and
    // the final fall-through returned ok on an empty failed list).
    // A slow transition gets one more 3s re-check, then not-advanced
    // is an honest failure for every caller — the UI must not
    // advance to the address step while the site is still on parents.
    if (nxt.ok && !advanced) {
      await this.page.waitForTimeout(3000);
      advanced = !(await this._waitVisible(
        ['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'], 1500));
    }
    if (nxt.ok && !advanced) {
      // এগোয়নি — কারণ আর verifyStatus থেকে বানানো নয়
      // (2026-10-29, point 2, RESTORED 2026-10-31): Verify-ফল একা
      // ব্লকের কারণ হতে পারে না — verify-ব্যর্থতা failed[]-এ
      // যায় না, শুধু badge-এ কারণসহ দেখা যায়। সাইটের তাজা
      // ভুল-বার্তা আগেই siteError-এ ধরা হয়েছে; এখানে এলে নতুন
      // বার্তা আসেনি — সত্যিটাই বলি।
      // verifyUncertain শুধু রিপ্লে-র জন্য চিহ্ন (point 7)।
      const verifyUncertain = Object.values(verifyStatus).some((v) => v === false || v === null);
      const dup = ['father', 'mother'].filter((p) => verifyState[p] === 'duplicate');
      // Toast-only 180 block after Next: read only now that the site
      // provably did not advance, so a stale toast can never block
      // a real advance.
      const toast180 = await this.page.evaluate(() => [...document.querySelectorAll('.jq-toast-single')]
        .filter(e => e.getClientRects().length).map(e => e.innerText || '').join(' ')).catch(() => '');
      const fam = ['father', 'mother'].some((p) => verifyState[p] === 'family-180') || isFamily180Text(toast180);
      const reason = fam
        ? 'BDRIS এগোতে দিচ্ছে না — ' + FAMILY_180_REASON_BN + '। আপনার দেওয়া তথ্য অপরিবর্তিত আছে, আবার চেষ্টা করুন।'
        : dup.length
        ? 'BDRIS এগোতে দিচ্ছে না — ' + dup.map((p) => verifyReason[p]).filter(Boolean).join(' | ')
          + ' আপনার দেওয়া তথ্য অপরিবর্তিত আছে, আবার চেষ্টা করুন।'
        : 'BDRIS এগোতে দিচ্ছে না — সাইটের নতুন কোনো ভুল-বার্তা পাওয়া যায়নি। পিতামাতার তথ্য (BRN, জন্ম তারিখ, নাম) মিলিয়ে আবার চেষ্টা করুন।';
      this.progress('❌ ' + reason);
      return { ok: false, step: 3, blocked: true, reason, message: '❌ ' + reason, failed: [...failed, { field: 'পরবর্তী (ধাপ ৩)', reason }], code: fam ? 'BDRIS_FAMILY_180_DAYS' : undefined, verifyStatus, verifyState, verifyReason, verifyUncertain, brnNote };
    }

    return {
      ok: failed.length === 0, step: 4, blocked: false,
      message: `⚠️ ধাপ ৩ শেষ — ${failed.length}টি সমস্যা।`,
      failed, verifyStatus, verifyState, verifyReason, brnNote,
    };
  }

  /**
   * Step 2B (ঠিকানার ধাপ): permanent + present address
   *
   * Migrated faithfully from v1 applyS2BCore:
   * - data থাকলে copy-flag উপেক্ষা করে fill (2026-10-15 permanent rule)
   * - না থাকলে copy-checkbox: "জন্মস্থানের ঠিকানা ও স্থায়ী ঠিকানা একই" /
   *   "স্থায়ী ঠিকানা ও বর্তমান ঠিকানা একই"
   * - fill-এর পর addrFilled re-check → খালি থাকলে আবার বসানো
   * - next → addrStill visible হলে ১ বার retry → validation-block detect
   */
  async submitS2B(data = {}) {
    const failed = [];

    // STEP-GATE (cycle 1, A2): prove the address step before filling
    // — same discipline as the S0 basis gate. A wrong-step page
    // fails fast with the code, never with per-field noise.
    const gate2b = await this._ensureSiteStep(4, 'BOT_PAGE_NOT_ON_ADDRESS_STEP', 'ঠিকানার');
    if (!gate2b.ok) {
      return { ok: false, step: 5, blocked: true, message: '❌ ' + gate2b.reason, failed: [{ field: 'ঠিকানার ধাপ', reason: gate2b.reason }], code: gate2b.code };
    }

    // FINAL-SOLUTION (2026-10-30, problem-map #7): S2B timeout
    // root cause. The op chains TWO full cascade fills + a
    // next-wait + a still-check + a retry-next inside ONE 120s
    // executor window, and the waits are additive: each cascade
    // level can wait up to 8s, each fill is ~35-50s on a slow
    // site, and the partial re-fill loop can add two more full
    // fills — worst case ~240s against a 120s cap. The executor
    // kill then never cancels the bot work (zombie), and the
    // frontend only ever saw a bare timeout ack. The number is
    // NOT raised (banned band-aid). Instead: (a) every phase
    // logs its ms (S2B-PHASE) so the next slowness names its
    // phase; (b) the OPTIONAL parts — the re-fill loop and the
    // retry-next — are skipped once the elapsed budget is nearly
    // spent, and the op returns a REAL ack (success or the
    // validation reason) instead of dying to the executor kill;
    // the frontend's existing fresh-op retry (resendFrom) then
    // gives the step a new window. The mandatory fills and the
    // first next-click are never skipped.
    const s2bT0 = Date.now();
    const s2bElapsed = () => Date.now() - s2bT0;
    const s2bPhase = (name) => console.log(`S2B-PHASE: ${name} elapsed=${s2bElapsed()}ms`);
    // কপি-চেকবক্স: লেবেল-টেক্সট দিয়ে খোঁজা (live label), name দিয়ে fallback
    const findCopyBox = async (labelText, nameFallback) => {
      try {
        const byLabel = this.page.locator(`label:has-text("${labelText}") input[type="checkbox"]`).first();
        if (await byLabel.count() && await byLabel.isVisible()) return byLabel;
      } catch { /* fallback */ }
      return this.page.$(`input[name="${nameFallback}"]`);
    };

    this.progress('🔄 ঠিকানার ধাপ: স্থায়ী ও বর্তমান ঠিকানা...');
    // ঠিকানা সত্যিই ভরা আছে কি না — কপি-চেকবক্সের পরেও যাচাই করি।
    // আগে কপি-শাখায় কোনো যাচাই ছিল না: চেকবক্স না পাওয়া গেলে
    // চুপচাপ কিছুই হতো না, আর চেক করলেও সাইট কপি না করলে
    // বর্তমান ঠিকানা খালিই থেকে যেত — তারপর Next-এ সাইট
    // "খালি" বলত। এখন কপি না হলে সরাসরি বসানো হয়, তাতেও
    // না হলে failed-এ ধরা পড়ে, চুপচাপ Next-এ যাওয়া হয় না।
    const addrFilled = async (pre) => this.page.evaluate((p) => {
      const val = (n) => { const e = document.querySelector(`select[name="${n}"]`); return e && e.offsetParent !== null ? String(e.value || '') : 'x'; };
      const txt = (n) => { const e = document.querySelector(`input[name="${n}"]`); return e && e.offsetParent !== null ? String(e.value || '').trim() : 'x'; };
      const div = val(p + 'Div');
      if (!div || !val(p + 'Dist') || !val(p + 'CityCorpCantOrUpazila')) return false;
      if (!txt(p + 'VilAreaTownBn')) return false;
      // #11: BD selects hidden ('x') = foreign shape — the exact city
      // is the address, an unstated post office is not a failed copy.
      if (div !== 'x' && !txt(p + 'PostOfc')) return false;
      return true;
    }, pre).catch(() => false);
    // স্থায়ী ঠিকানা
    // Permanent (2026-10-15): data থাকলে flag উপেক্ষা করে fill করি — ভুল
    // permCopy=true-তে copy-box চেক করলে ব্যবহারকারীর আলাদা ঠিকানা মুছে যায়।
    const permHasData = data.perm && (data.perm.division || data.perm.district || data.perm.vilBn);
    if (permHasData) {
      this.progress('🔄 স্থায়ী ঠিকানা বসানো হচ্ছে...');
      await this._fillAddressSection('permAddr', data.perm, failed);
    } else {
      const cb1 = await findCopyBox('জন্মস্থানের ঠিকানা ও স্থায়ী ঠিকানা একই', 'copyBirthPlaceToPermAddr');
      if (!cb1) {
        failed.push({ field: 'স্থায়ী ঠিকানা', reason: 'জন্মস্থান থেকে কপির চেকবক্স সাইটে পাওয়া যায়নি' });
      } else {
        const checked = await cb1.isChecked().catch(() => false);
        if (!checked) await cb1.check().catch(async () => { await cb1.click(); });
        await this.page.waitForTimeout(1200);
        if (!(await addrFilled('permAddr'))) {
          const src = await this._readAddressFromPage('birthPlace');
          if (src.division || src.district || src.vilBn || src.villageBn) {
            this.progress('⏳ কপি হয়নি — জন্মস্থান থেকে স্থায়ী ঠিকানা সরাসরি বসানো হচ্ছে…');
            await this._fillAddressSection('permAddr', src, failed);
          }
        }
        if (await addrFilled('permAddr')) this.progress('✔ স্থায়ী ঠিকানা: জন্মস্থান থেকে কপি');
        else failed.push({ field: 'স্থায়ী ঠিকানা', reason: 'জন্মস্থান থেকে কপি হয়নি — স্থায়ী ঠিকানা খালি আছে' });
      }
    }
    s2bPhase('perm-done');
    // বর্তমান ঠিকানা
    const presHasData = data.pres && (data.pres.division || data.pres.district || data.pres.vilBn);
    if (presHasData) {
      this.progress('🔄 বর্তমান ঠিকানা বসানো হচ্ছে...');
      await this._fillAddressSection('prsntAddr', data.pres, failed);
    } else {
      const cb2 = await findCopyBox('স্থায়ী ঠিকানা ও বর্তমান ঠিকানা একই', 'copyPermAddrToPrsntAddr');
      if (!cb2) {
        failed.push({ field: 'বর্তমান ঠিকানা', reason: 'স্থায়ী ঠিকানা থেকে কপির চেকবক্স সাইটে পাওয়া যায়নি' });
      } else {
        const checked = await cb2.isChecked().catch(() => false);
        if (!checked) await cb2.check().catch(async () => { await cb2.click(); });
        await this.page.waitForTimeout(800);
        if (!(await addrFilled('prsntAddr'))) {
          const src = (data.perm && (data.perm.division || data.perm.district || data.perm.vilBn))
            ? data.perm
            : await this._readAddressFromPage('permAddr');
          if (src.division || src.district || src.vilBn || src.villageBn) {
            this.progress('⏳ কপি হয়নি — স্থায়ী ঠিকানা থেকে বর্তমান ঠিকানা সরাসরি বসানো হচ্ছে…');
            await this._fillAddressSection('prsntAddr', src, failed);
          }
        }
        if (await addrFilled('prsntAddr')) this.progress('✔ বর্তমান ঠিকানা: স্থায়ী ঠিকানা থেকে কপি');
        else failed.push({ field: 'বর্তমান ঠিকানা', reason: 'স্থায়ী ঠিকানা থেকে কপি হয়নি — বর্তমান ঠিকানা খালি আছে' });
      }
    }

    s2bPhase('pres-done');
    // partial re-render-এ খালি থাকলে আবার বসাই (যাচাই উপরে আছে)
    // — OPTIONAL: বাজেট প্রায় শেষ হলে এড়িয়ে যাই (নিচে দেখুন)।
    if (s2bElapsed() > 90000) {
      s2bPhase('refill-skipped-budget');
      this.progress('⏳ ঠিকানার ধাপে সময় বেশি লেগেছে — পুনরায় বসানো এড়িয়ে এগোনো হচ্ছে…');
    } else {
      for (const [pre, rec, cp] of [['permAddr', data.perm, data.permCopy], ['prsntAddr', data.pres, data.presCopy]]) {
        if (rec && !cp && !(await addrFilled(pre))) {
          this.progress('⏳ ঠিকানার কিছু ঘর খালি থেকে গেছে — আবার বসানো হচ্ছে…');
          await this._fillAddressSection(pre, rec, failed);
        }
      }
    }
    s2bPhase('refill-done');

    await this._dismissNotices();
    let nxtA = await this._clickNextAndWait('পরবর্তী (ঠিকানার ধাপ)');
    s2bPhase('next-done');
    if (!nxtA.ok) failed.push({ field: nxtA.field, reason: nxtA.reason });
    else {
      await this._dismissNotices();
      // সত্যিই এগিয়েছে কি না — ঠিকানার সেকশন এখনো দৃশ্যমান থাকলে আটকে গেছে (2026-10-11)
      const addrStill = async () => this._waitVisible(['select[name="permAddrDiv"]', 'input[name="permAddrHouseRoadEn"]'], 4000);
      if (await addrStill()) {
        const b1 = await this._detectValidationBlock(null);
        console.log('S2B-BLOCK-1:', scrubLogText(b1.reason));
        // OPTIONAL retry — বাজেট প্রায় শেষ হলে পুনঃচেষ্টা নয়:
        // ব্লকের কারণসহ আসল ack ফেরাই (executor-kill-এর বদলে),
        // আর frontend-এর fresh-op retry (resendFrom) নতুন
        // window-এ আবার চেষ্টা করবে।
        if (s2bElapsed() > 100000) {
          s2bPhase('retry-skipped-budget');
          failed.push({
            field: 'ঠিকানার ধাপ',
            reason: (b1.blocked && b1.reason) || 'সাইট পরের ধাপে যায়নি — তথ্য একবার মিলিয়ে নিন',
          });
        } else {
          this.progress('⏳ ঠিকানার ধাপ এগোয়নি — আবার চেষ্টা করা হচ্ছে…');
          await this.page.waitForTimeout(800);
          nxtA = await this._clickNextAndWait('পরবর্তী (ঠিকানার ধাপ, পুনঃচেষ্টা)');
          s2bPhase('retry-done');
          if (!nxtA.ok || (await addrStill())) {
            const b2 = await this._detectValidationBlock(['input[name="files"]']);
            console.log('S2B-BLOCK-2:', scrubLogText(b2.reason));
            failed.push({
              field: 'ঠিকানার ধাপ',
              reason: (b2.blocked && b2.reason) || (b1.blocked && b1.reason) || 'সাইট পরের ধাপে যায়নি — তথ্য একবার মিলিয়ে নিন',
            });
          } else {
            this.progress('✔ পুনঃচেষ্টায় ঠিকানার ধাপ সম্পন্ন');
          }
        }
      }
    }
    s2bPhase('done');
    return {
      ok: failed.length === 0,
      step: 5, blocked: failed.length > 0,
      message: failed.length ? `⚠️ ঠিকানার ধাপে ${failed.length}টি সমস্যা।` : '✅ ঠিকানার ধাপ সম্পন্ন! ডকুমেন্ট আপলোড করুন।',
      failed,
    };
  }
  /**
   * Step 4 (OTP ধাপ): OTP যাচাই + চূড়ান্ত সাবমিট
   *
   * Migrated faithfully from v1 SUBMIT_S4_OTP (live-mapped 2026-10-09):
   * - server-side charge-token enforcement (C-1 fix 2026-10-15)
   * - OTP = SINGLE input#otp; submit = button "সাবমিট" ("যাচাই" বাটন নেই)
   * - cinno (`) নীতি (2026-10-11 live-verified): সাবমিটের ঠিক আগে আসল রূপ
   *   (cinno-সহ) নীরবে ফিল্ডে বসে; সাইট আটকালে cinno বাদ দিয়ে আবার সাবমিট
   * - ১-নাম স্থায়ী নিয়ম: শেষ-নামের ঘর খালি + রুল শিথিল; আটকালে বাধ্য-পূরণ
   *   + আবার সাবমিট (নাগরিক কোনোভাবেই আটকাবে না)
   * - দৃশ্যমান success-প্রমাণই গ্রহণযোগ্য (hidden template-এ ভুয়া সাফল্য নয়)
   * - সাফল্যের পেজে PDF/ডাউনলোড বাটন → download event (birth_application_print.pdf);
   *   stub/ভাঙা ফাইল হলে নিজস্ব "আবেদন কপি" PDF fallback
   *
   * data: { otp, _chargeToken, s1, s2, s2b, s3, s4prep,
   *         applicantDob, singleName, gatePassedNames }
   * Emits BOT_STATUS COMPLETED on success (v1 wire-compat).
   */


  /**
   * Step 3 (ধাপ ৪): প্রত্যয়ন + ডকুমেন্ট আপলোড
   *
   * Migrated faithfully from v1 SUBMIT_S3_DOCS:
   * - relation radio: দৃশ্যমান রেডিওর মধ্যেই বাছাই; ২০১৩-পূর্ব জন্মে SELF বাধ্য
   *   (user-confirmed 2026-10-11); UI-পছন্দ না মিললে নিজ → পিতা fallback
   * - applicantName খালি থাকলে s1-এর English নাম বসে
   * - docs: শুধু JPG/PNG, প্রতিটি ≤2MB, কমপক্ষে ১টি; ৪০ ও ৪১ দুটোই বাধ্যতামূলক
   * - প্রতি ফাইলে ফ্রেশ file-input হ্যান্ডেল (Angular re-render, 2026-10-11)
   * - typeSel-এ v1-এর "attchment" typo হুবহু রাখা (সাইটের আসল class)
   *
   * data: { relation, other: { brn, dob, en }, docs: [{name, mimeType, base64, docType}], applicantDob, s1 }
   */
  // OTHERS-FILL (2026-11-01): relation Others/Guardian হলে সাইট
  // "পিতা,মাতা ব্যতিরেকে অন্য কেহ হইলে" ব্লকে ওই ব্যক্তির BRN +
  // জন্ম তারিখ + English নাম চায় — খালি থাকলে সাইট এগোতে দেয়
  // না। পুরোনো কোড রেডিওর পর শুধু #applicantName + ঘোষণা
  // ভরত, এই ঘরগুলো কখনো ভরত না — তাই Others filing সাইটের
  // gate-এ আটকাত। ঘর লেবেল দিয়ে খোঁজা হয় (locateOthersFields),
  // id আন্দাজ করা হয় না। ফল { ok:true } বা নামযুক্ত ব্যর্থতা —
  // নীরব skip কখনো নয়, মান বানানোও নয়।
  async _fillOthersPerson(other, pickedRel) {
    const who = pickedRel === 'GUARDIAN' ? 'অভিভাবক' : 'অন্য ব্যক্তি';
    if (!other || !other.brn || !other.dob || !other.en) {
      const missing = !other ? 'তথ্য দেওয়া হয়নি'
        : (!other.brn ? 'জন্ম নিবন্ধন নম্বর' : (!other.dob ? 'জন্ম তারিখ' : 'নাম (English)'));
      return { ok: false, field: who, reason: `${who}-এর ${missing} — ফর্মে অন্য ব্যক্তির তথ্য দিন, তারপর আবার চেষ্টা করুন` };
    }
    let found = null;
    try { found = await this.page.evaluate(locateOthersFields); } catch { found = null; }
    if (!found) return { ok: false, field: who, reason: `${who}-এর তথ্যের ঘর পড়া যায়নি — সাইটের ফর্ম খুলছে কিনা দেখে আবার চেষ্টা করুন` };
    const missing = [];
    if (!found.brn) missing.push('জন্ম নিবন্ধন নম্বর');
    if (!found.dob) missing.push('জন্ম তারিখ');
    if (!found.en) missing.push('নাম (English)');
    if (missing.length) return { ok: false, field: who, reason: `${who}-এর ${missing.join(', ')} ঘর সাইটে পাওয়া যায়নি — সাইটের অন্যান্য-ব্লক খুলছে কিনা দেখে আবার চেষ্টা করুন` };
    const brn = normalizeBrn(other.brn);
    const dobBd = isoToBdFormat(other.dob);
    const enName = transitName(other.en);
    // Marks-only / one-letter transit is no usable name (the site
    // field needs 2+ characters): never doubled or invented to
    // pass — named here, draft intact, the user corrects the form.
    if (enName.length < 2) return { ok: false, field: who, reason: `${who}-এর নাম (English) ঠিক নেই — শুধু চিহ্ন বা এক অক্ষরে নাম হয় না; ফর্মে পুরো নামটি লিখুন (এক-শব্দের নাম চলবে, ডট/চিহ্নসহই লিখুন), তারপর আবার চেষ্টা করুন` };
    const r1 = await this._typeInto([found.brn], brn, `${who}-এর BRN`, { required: true });
    if (!r1.ok) return r1;
    const r2 = await this._typeMaskedDate([found.dob], dobBd, `${who}-এর জন্ম তারিখ`);
    if (!r2.ok) return r2;
    const r3 = await this._typeInto([found.en], enName, `${who}-এর নাম (English)`, { required: true });
    if (!r3.ok) return r3;
    // Read-back: _typeInto landed value যাচাই করে না (audit C7) —
    // তিনটি মান সত্যিই বসেছে কিনা নিশ্চিত না হয়ে এগোনো যাবে না।
    const landed = await this.page.evaluate((sels) => {
      const out = {};
      for (const k of ['brn', 'dob', 'en']) {
        const el = sels[k] ? document.querySelector(sels[k]) : null;
        out[k] = el ? String(el.value || '') : '';
      }
      return out;
    }, found).catch(() => null);
    if (!landed) return { ok: false, field: who, reason: `${who}-এর তথ্য বসেছে কিনা যাচাই করা যায়নি — আবার চেষ্টা করুন` };
    const bad = [];
    if (String(landed.brn).replace(/\D/g, '') !== String(brn).replace(/\D/g, '')) bad.push('জন্ম নিবন্ধন নম্বর');
    if (String(landed.dob).replace(/\s+/g, '') !== String(dobBd).replace(/\s+/g, '')) bad.push('জন্ম তারিখ');
    if (String(landed.en).trim() !== String(enName).trim()) bad.push('নাম (English)');
    if (bad.length) return { ok: false, field: who, reason: `${who}-এর ${bad.join(', ')} সাইটে ঠিকভাবে বসেনি — আবার চেষ্টা করুন` };
    this.progress(`✔ ${who}-এর তথ্য পূরণ হয়েছে`);
    return { ok: true };
  }

  // ── DOCS-NEXT-REAL-REASON (2026-12-18) ──
  // Live: both documents uploaded (row collapse), documents Next
  // clicked, contact step never came, and the customer only got the
  // generic "ক্লিকের পর পরের ধাপ আসেনি". Root causes, all here:
  // _detectValidationBlock read only visible .text-danger /
  // .invalid-feedback, ~15s after the click (BDRIS toasts are gone
  // by then, and label.error was never read); the attachment type
  // select was fire-and-forget (.catch(()=>{}), no read-back); the
  // declaration tick was never read back; the uploaded list was
  // never checked. The helpers below capture the site's OWN fresh
  // words promptly, prove what can be proven, and allow exactly
  // one bounded recovery. No document is invented or substituted,
  // a proven upload is never duplicated, and a genuine BDRIS block
  // is reported with its real (number-scrubbed) reason, not forced.

  // Site error text can carry a BRN / phone / application number.
  // Any run of 6+ digits (ASCII or Bengali, separators included)
  // is masked before the text is logged or shown; short numbers
  // that ARE the reason (type 40/41, 2MB, 180 days) survive.
  _scrubSiteReason(text) {
    return String(text || '')
      .replace(/[^\s@]+@[^\s@]+/g, '•••@•••')
      .replace(/[0-9০-৯]+(?:[ \-][0-9০-৯]+)*/g, (m) => (
        (m.match(/[0-9০-৯]/g) || []).length >= 6 ? '•••' : m
      ))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  // ── OFFICE-ADDRESS-TYPE / REQUIRED-FILE (2026-12-18, live) ──
  // Live code send after the real-reason fix showed exactly:
  // "× Error প্রয়োজনীয় ফাইল আপলোড করা হয়নি [officeAddressType]".
  // Two separate facts, both code-proven:
  //  1. "[officeAddressType]" was OUR OWN spurious field label,
  //     not BDRIS attaching the error to that field. officeAddressType
  //     is the step-1 basis radio (BIRTHPLACE/PERMANENT, set and read
  //     back in submitS0; #officeBirthplace/#officePermanent). A
  //     .jq-toast-single has no for/id and jq-toast appends its wrap
  //     to <body>, so fieldOf()'s parent walk reached <body> and its
  //     first non-hidden input IS that radio. Toasts/modals now carry
  //     no field, and the inline parent walk stops at FORM/BODY/HTML.
  //  2. The site's words are the real block: a required file is not
  //     uploaded (mock-bdris.html maps the same sentence to "40 or 41
  //     missing"). Classification DID match it ("আপলোড করা"), but the
  //     recovery could still do nothing: the code-send replay at the
  //     docs step (_replayToContact 5) had NO attachment recovery at
  //     all ("docs already on the site are NOT re-uploaded" — an
  //     assumption the site had just disproved), and submitS3
  //     suppressed the re-upload whenever the exposed list claimed
  //     both types. The site's explicit "required file not uploaded"
  //     outranks row-collapse and any list we read: the exact saved
  //     40/41 files are uploaded once more, bounded, in the SAME
  //     attempt. A rejecting message (size/format/rejected) still
  //     never re-uploads, and nothing is invented or substituted.

  // Bengali from the site may carry precomposed য় (U+09DF) or
  // য + nukta; NFC + nukta-strip makes both spellings one string,
  // so "হয়নি" is matched as হযনি and can never match "হয়েছে".
  _docsBlockKind(text) {
    const t = String(text || '').normalize('NFC').replace(/়/g, '');
    const attachment = /attachment|attach|document|file|upload|files|কাগজ|ডকুমেন্ট|ফাইল|আপলোড|সংযুক্ত|সনদ|প্রমাণ/i.test(t);
    const requiredFileNotUploaded = attachment && (
      /আপলোড করা হযনি|আপলোড হযনি|আপলোড করা নাই|আপলোড বাকি|ফাইল নেই|কাগজ নেই|ডকুমেন্ট নেই/.test(t)
      || /not (?:been )?uploaded|no (?:file|attachment|document)s? (?:uploaded|attached|found)|(?:required|mandatory) (?:file|attachment|document)[^.]{0,40}(?:not|missing|absent)/i.test(t)
    );
    const rejecting = !requiredFileNotUploaded
      && /rejected|invalid|too large|too big|exceed|size|format|unsupported|বাতিল|আকার|বড|ছোট/i.test(t);
    const explicitMissing = requiredFileNotUploaded || (!rejecting
      && /required|missing|please upload|upload (a|the|your)|no file|at least|আপলোড করুন|আপলোড করা|দিতে হবে|নেই|বাদ পড|অবশ্যই|আবশ্যক|কমপক্ষে|খালি/i.test(t));
    return { attachment, requiredFileNotUploaded, explicitMissing, rejecting };
  }

  // The basis radio's state at the documents step, logged scrubbed
  // (enum value only). submitS0 sets and reads it back, so a checked
  // radio is never touched here — not even to "correct" it mid-form.
  // Only a provably UNCHECKED group (a form that cannot submit
  // correctly anyway) is restored, by clicking the site's own radio
  // for the basis the draft already chose (s0.addressType, embassy
  // -> the mission radio). No draft basis known: nothing is guessed.
  async _ensureOfficeAddressType(data = {}) {
    const s0 = (data && data.s0) || {};
    const embassy = !!(s0.embassy || data.embassy);
    const raw = String(s0.addressType || data.officeAddressType || data.addressType || '').toUpperCase();
    const want = embassy || raw === 'MISSION' ? 'MISSION'
      : raw === 'PERMANENT' ? 'PERMANENT'
      : (raw === 'BIRTHPLACE' || raw === 'BIRTH') ? 'BIRTHPLACE' : '';
    const state = await this.page.evaluate((wantValue) => {
      let radios = [];
      try { radios = Array.from(document.querySelectorAll('input[name="officeAddressType"]') || []); } catch { radios = []; }
      const out = { present: radios.length > 0, checked: null, restored: false, want: wantValue || null };
      if (!radios.length) return out;
      const checked = radios.find((r) => r.checked);
      if (checked) { out.checked = String(checked.value || ''); return out; }
      if (!wantValue) return out;
      let t = radios.find((r) => String(r.value || '').toUpperCase() === wantValue);
      if (!t && wantValue === 'MISSION') {
        try { t = document.querySelector('#officeBDMission'); } catch { t = null; }
        if (t && !radios.includes(t)) t = null;
      }
      if (!t) return out;
      try { t.click(); } catch { /* read-back decides */ }
      if (!t.checked && !t.disabled) {
        t.checked = true;
        try {
          t.dispatchEvent(new Event('input', { bubbles: true }));
          t.dispatchEvent(new Event('change', { bubbles: true }));
          if (typeof jQuery !== 'undefined') jQuery(t).trigger('change');
        } catch { /* read-back decides */ }
      }
      const now = radios.find((r) => r.checked);
      out.checked = now ? String(now.value || '') : null;
      out.restored = !!now;
      return out;
    }, want).catch(() => ({ present: false, checked: null, restored: false, want: want || null }));
    console.log('S3-OFFICE-TYPE:', JSON.stringify(state));
    return state;
  }

  // One snapshot of every error surface BDRIS is known to use:
  // toasts (.jq-toast-single, success toasts excluded), jQuery-
  // validate label.error, .text-danger / .invalid-feedback, and a
  // visible modal/dialog. Hidden errors contribute their FIELD
  // NAME only — hidden text/values never leave the page.
  async _snapshotSiteErrors() {
    return this.page.evaluate(() => {
      const visible = [];
      const hiddenFields = [];
      const isVis = (e) => {
        try {
          if (!(e.getClientRects && e.getClientRects().length) && e.offsetParent === null) return false;
          if (typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(e);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
          }
          return true;
        } catch { return false; }
      };
      const fieldOf = (e, kind) => {
        // A toast/modal is attached to no field: jq-toast appends
        // its wrap to <body>, so a parent walk used to label the
        // documents toast "[officeAddressType]" — the body's first
        // non-hidden input (live 2026-12-18). Never invent a field.
        if (kind === 'toast' || kind === 'modal') return '';
        try {
          const forId = e.htmlFor || (e.getAttribute && e.getAttribute('for')) || '';
          if (forId) return String(forId);
          if (e.id && /-error$/i.test(e.id)) return String(e.id).replace(/-error$/i, '');
          let p = e.parentElement;
          for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
            // Stop at the form/body: their first input is the step-1
            // basis radio, never this error's field.
            if (/^(FORM|BODY|HTML)$/i.test(String(p.tagName || ''))) break;
            const inp = p.querySelector && p.querySelector('input:not([type=hidden]), select, textarea');
            if (inp && (inp.name || inp.id)) return String(inp.name || inp.id);
          }
        } catch { /* field is diagnostic only */ }
        return '';
      };
      const collect = (sel, kind) => {
        let els = [];
        try { els = Array.from(document.querySelectorAll(sel) || []); } catch { els = []; }
        for (const e of els) {
          if (kind === 'toast' && /jq-icon-success/.test(String(e.className || ''))) continue;
          const t = String(e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
          // A bare required asterisk is decoration, not a reason.
          if (t.length < 3 || /^[\*\s:।.]+$/.test(t)) continue;
          if (isVis(e)) visible.push({ kind, text: t.slice(0, 300), field: fieldOf(e, kind) });
          else if (kind !== 'toast' && kind !== 'modal') {
            const f = fieldOf(e, kind);
            if (f && !hiddenFields.includes(f)) hiddenFields.push(f);
          }
        }
      };
      collect('.jq-toast-single', 'toast');
      collect('label.error', 'label');
      collect('.text-danger, .invalid-feedback', 'inline');
      collect('.modal.show, .modal.in, .swal2-popup, [role="dialog"]', 'modal');
      return { visible, hiddenFields };
    }).catch(() => ({ visible: [], hiddenFields: [] }));
  }

  // Errors present in `after` that were NOT already on screen in
  // `before` — a stale toast or a static inline note can never be
  // presented as this click's reason.
  _freshSiteErrors(before, after) {
    const key = (e) => `${e.kind}|${e.text}|${e.field || ''}`;
    const seen = new Set(((before && before.visible) || []).map(key));
    const visible = [];
    for (const e of ((after && after.visible) || [])) {
      if (seen.has(key(e)) || visible.some((v) => key(v) === key(e))) continue;
      visible.push(e);
    }
    const hiddenBefore = new Set((before && before.hiddenFields) || []);
    const hiddenFields = (((after && after.hiddenFields) || [])).filter((f) => !hiddenBefore.has(f));
    return { visible, hiddenFields };
  }

  // The site's own validateForm() probe, extracted from S4Prep
  // (same shape it always consumed, plus per-field errors so the
  // documents step can keep only docs-relevant lines — a whole-form
  // probe on the docs step may also flag the not-yet-reached phone).
  async _validateFormProbe() {
    return this.page.evaluate(() => {
      try {
        const ok = (typeof validateForm === 'function') ? validateForm() : null;
        const errs = [];
        const fieldErrs = [];
        document.querySelectorAll('.form-to-be-validated label.error, .form-to-be-validated .text-danger, .form-to-be-validated .invalid-feedback').forEach((e) => {
          if (e.offsetParent === null) return;
          const t = (e.innerText || '').trim();
          if (!t) return;
          if (!errs.includes(t)) errs.push(t.slice(0, 100));
          let field = String(e.htmlFor || (e.getAttribute && e.getAttribute('for')) || '');
          if (!field && e.id && /-error$/i.test(e.id)) field = String(e.id).replace(/-error$/i, '');
          if (!field) {
            let p = e.parentElement;
            for (let i = 0; i < 4 && p && !field; i++, p = p.parentElement) {
              if (/^(FORM|BODY|HTML)$/i.test(String(p.tagName || ''))) break;
              const inp = p.querySelector && p.querySelector('input:not([type=hidden]), select, textarea');
              if (inp) field = String(inp.name || inp.id || '');
            }
          }
          // The site's own label for that field, so a failure can
          // NAME the empty ঘর instead of "চূড়ান্ত সাবমিট".
          let label = '';
          if (field) {
            try {
              const lab = document.querySelector('label[for="' + field + '"]:not(.error)');
              if (lab) label = String(lab.innerText || lab.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
            } catch { /* label stays empty; id map decides */ }
          }
          if (!fieldErrs.some((x) => x.text === t.slice(0, 300) && x.field === field)) {
            fieldErrs.push({ text: t.slice(0, 300), field, label });
          }
        });
        // Presence only — the phone/email VALUES never leave the
        // page (they used to ride this probe straight into logs).
        const g = (s) => { const el = document.querySelector(s); return el ? String(el.value || '') : ''; };
        return { valid: ok, errs: errs.slice(0, 5), fieldErrs: fieldErrs.slice(0, 8), phoneDigits: g('#phone').replace(/\D/g, '').length, emailPresent: !!g('#email').trim() };
      } catch (e) { return { valid: null, errs: [], fieldErrs: [], phoneDigits: 0, emailPresent: false }; }
    }).then((p) => {
      // The pre-submit confirmation INSTRUCTION is never a
      // validation error (live: it became the failure reason).
      if (!p) return p;
      p.errs = (p.errs || []).filter((t) => !isSubmitConfirmWarning(t));
      p.fieldErrs = (p.fieldErrs || []).filter((e) => e && !isSubmitConfirmWarning(e.text));
      return p;
    }).catch(() => ({ valid: null, errs: [], fieldErrs: [], phoneDigits: 0, emailPresent: false }));
  }

  // Seat EXACTLY the chosen relation radio and read it back
  // (audit item 3). Visible radios only — a hidden checked radio
  // breaks the site's jQuery-validate (live bug 2026-10-11). No
  // SELF/FATHER/vis[0] fallback ever: when the chosen value is not
  // in the site's visible list nothing is clicked, and the real
  // list comes back for the honest stop. OTHER/OTHERS are the same
  // enum. A wrong visible check is corrected only to the exact
  // chosen radio. Returns { exact, value, visible, options }.
  async _pickExactRelation(want) {
    return this.page.evaluate((wantVal) => {
      const isVis = (e) => !!(e && e.offsetParent !== null && e.getClientRects && e.getClientRects().length);
      const same = (v) => v === wantVal
        || (['OTHER', 'OTHERS'].includes(wantVal) && ['OTHER', 'OTHERS'].includes(v));
      let radios = [];
      try { radios = Array.from(document.querySelectorAll('input[name="relationWithApplicant"]') || []); } catch { radios = []; }
      const vis = radios.filter(isVis);
      const labelOf = (r) => {
        try {
          const byFor = r.id ? document.querySelector('label[for="' + r.id + '"]') : null;
          const wrap = byFor || (r.closest ? r.closest('label') : null);
          return String((wrap && (wrap.innerText || wrap.textContent)) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        } catch { return ''; }
      };
      const options = vis.map((r) => ({ value: String(r.value || ''), label: labelOf(r) }));
      if (wantVal) {
        const t = vis.find((r) => same(String(r.value || '')));
        if (t && !t.checked) { try { t.click(); } catch { /* read-back decides */ } }
      }
      let checked = radios.find((r) => r.checked && isVis(r)) || null;
      if (!checked) {
        try {
          const c = document.querySelector('input[name="relationWithApplicant"]:checked');
          if (c && isVis(c)) checked = c;
        } catch { /* no checked radio */ }
      }
      return {
        exact: !!(checked && wantVal && same(String(checked.value || ''))),
        value: checked ? String(checked.value || '') : null,
        visible: !!checked,
        options,
      };
    }, want || '').catch(() => ({ exact: false, value: null, visible: false, options: [] }));
  }

  // Declaration + relation + applicantName: tick/refill exactly
  // what is missing, then READ BACK. Both declaration selectors
  // (input[name="declaration"] here, #declaration in S4's autofix)
  // are honoured. The relation is re-proven EXACTLY as chosen
  // (audit item 3): a missing or wrong visible check is corrected
  // only to the chosen radio (OTHER/OTHERS interchangeable), never
  // to SELF/FATHER/first-visible. With no wanted relation known,
  // none is invented. Returns proof state,
  // never a claim: declaration null = no checkbox on the page.
  async _ensureDocsAttestation({ wantRelation = null, otherRelation = false, applicantNameFallback = '' } = {}) {
    return this.page.evaluate(({ want, other, nmFb }) => {
      const out = { declaration: null, relation: null, relationVisible: false, nameFilled: false, namePresent: false };
      const isVis = (e) => !!(e && e.offsetParent !== null && e.getClientRects && e.getClientRects().length);
      // Relation first: picking it may auto-fill #applicantName.
      const otp = document.querySelector('#otp, input[name="otp"], input[placeholder="OTP"]');
      const otpForm = isVis(otp) ? otp.form : null;
      const radios = Array.from(document.querySelectorAll('input[name="relationWithApplicant"]'));
      const active = radios.filter(r => (!otpForm || r.form === otpForm)
        && !r.disabled && !(r.matches && r.matches(':disabled')));
      if (radios.length) {
        const same = (v) => v === want
          || (['OTHER', 'OTHERS'].includes(want) && ['OTHER', 'OTHERS'].includes(v));
        const visible = active.filter(isVis);
        let checked = visible.find(r => r.checked);
        if (want && !(checked && same(String(checked.value || '')))) {
          const target = visible.find(r => same(String(r.value || '')));
          if (target) { try { target.click(); } catch { /* read-back decides */ } }
          checked = active.find(r => r.checked && isVis(r));
        }
        // On the OTP step the earlier section is collapsed. A checked,
        // enabled control in this same form still carries the chosen value.
        const retained = otpForm && !active.some(isVis) ? active.filter(r => r.checked) : [];
        const selected = checked || (retained.length === 1 ? retained[0] : null);
        out.relation = selected ? String(selected.value || '') : null;
        out.relationVisible = !!checked;
        out.relationExact = want ? !!(selected && same(out.relation)) : null;
      }
      const boxes = [];
      for (const sel of ['input[name="declaration"]', '#declaration']) {
        try {
          const e = document.querySelector(sel);
          if (e && !boxes.includes(e)) boxes.push(e);
        } catch { /* next selector */ }
      }
      if (boxes.length) {
        for (const d of boxes) {
          if (d.checked) continue;
          try { d.click(); } catch { /* read-back decides */ }
          if (!d.checked && !d.disabled) {
            d.checked = true;
            try {
              d.dispatchEvent(new Event('input', { bubbles: true }));
              d.dispatchEvent(new Event('change', { bubbles: true }));
            } catch { /* read-back decides */ }
          }
        }
        out.declaration = boxes.every((d) => !!d.checked);
      }
      const nm = document.querySelector('#applicantName');
      if (nm) {
        out.namePresent = true;
        if (String(nm.value || '').trim().length < 2 && nmFb) {
          if (nm.removeAttribute) nm.removeAttribute('readonly');
          nm.value = nmFb;
          try {
            nm.dispatchEvent(new Event('input', { bubbles: true }));
            nm.dispatchEvent(new Event('change', { bubbles: true }));
          } catch { /* value is set either way */ }
          out.nameFilled = String(nm.value || '').trim().length >= 2;
        }
        // Read-back either way: a name already seated is proof,
        // not only one this call had to refill.
        out.nameFilled = String(nm.value || '').trim().length >= 2;
      }
      return out;
    }, { want: wantRelation, other: !!otherRelation, nmFb: applicantNameFallback || '' })
      .catch(() => ({ declaration: null, relation: null, relationVisible: false, nameFilled: false, namePresent: false }));
  }


  // ── DOCS-TYPE-SELECT (2026-12-18 live journal) ──
  // "S3-TYPE: selectOption failed, want=40/41", each after
  // Playwright's full 30s default, office basis proven BIRTHPLACE.
  // The old code assumed the DOM option VALUE is literally
  // "40"/"41" and called selectOption blind: a visible select
  // whose options load late, carry a framework value
  // ("number:40" — this form re-renders Angular-style), a
  // different site id, or only the Bengali label all timed out
  // identically, and the one correction re-checked the same
  // literal value. 40/41 are proven as the upload API's
  // attachmentType (http/client.js) and the live-mapped
  // categories, NOT as DOM values. So: read the real options,
  // poll bounded while they populate / the select enables,
  // match by exact value, framework value token, structured
  // attribute, type number in the label, or the known category
  // label — never a guess between equals, never a wrong type —
  // then select the site's OWN actual value and read it back.
  _docTypeOptionMatch(options, wantType) {
    const want = String(wantType);
    const ascii = (x) => String(x || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
    const ints = (x) => (ascii(x).match(/\d+/g) || []).map((n) => String(parseInt(n, 10)));
    const KNOWN = {
      40: ['চিকিৎসক কর্তৃক প্রত্যয়ন', 'শিক্ষা সনদ', 'ডাক্তারি সনদ', 'ডাক্তারি/শিক্ষা'],
      41: ['ঠিকানার প্রমাণ', 'ঠিকানা প্রমাণ', 'কর রসিদ', 'proof of address', 'address proof', 'পিতা/মাতার nid', 'পিতা-মাতার nid'],
    };
    const WORDS = {
      40: ['চিকিৎসক', 'ডাক্তার', 'চিকিৎসা', 'শিক্ষা', 'হাসপাতাল', 'টিকা', 'medical', 'doctor', 'education', 'hospital', 'vaccine'],
      41: ['ঠিকানা', 'হোল্ডিং', 'জাতীয় পরিচয়', 'nid', 'পাসপোর্ট', 'দলিল', 'বিদ্যুৎ বিল', 'address', 'tax', 'passport', 'deed', 'utility'],
    };
    const scored = [];
    (options || []).forEach((o, index) => {
      const value = String((o && o.value) ?? '');
      if (!value.trim() || (o && o.disabled)) return;
      const label = String((o && o.label) || '');
      const low = label.toLowerCase();
      let score = 0;
      if (value.trim() === want) score = 100;
      else if (ints(value).length === 1 && ints(value)[0] === want) score = 90;
      else if (Object.values((o && o.attrs) || {}).some((a) => String(a).trim() === want
        || (ints(a).length === 1 && ints(a)[0] === want))) score = 85;
      else if (ints(label).includes(want)) score = 80;
      if ((KNOWN[want] || []).some((k) => low.includes(k))) score = Math.max(score, 70);
      const hits = (WORDS[want] || []).filter((k) => low.includes(k)).length;
      const other = want === '40' ? '41' : '40';
      const otherHits = (WORDS[other] || []).filter((k) => low.includes(k)).length;
      if (score < 70 && hits) score = Math.max(score, 20 + hits * 10 - otherHits * 10);
      if (score > 0) scored.push({ index, value, label, score });
    });
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    // Equals with different values are a guess, not a match.
    if (scored[1] && scored[1].score === scored[0].score && scored[1].value !== scored[0].value) return null;
    return scored[0];
  }

  async _inspectDocTypeSelect(sel, token) {
    if (!sel || typeof sel.evaluate !== 'function') return null;
    return sel.evaluate((e, tok) => {
      try { if (e.dataset) e.dataset.abcDocToken = tok; } catch { /* diagnostic only */ }
      const safe = (x) => (/^[A-Za-z][\w-]{0,60}$/.test(String(x || '')) ? String(x) : '');
      return {
        id: safe(e.id), name: safe(e.name),
        className: String(e.className || '').slice(0, 120),
        disabled: !!e.disabled,
        hidden: e.getClientRects ? !(e.offsetParent !== null && e.getClientRects().length) : false,
        value: String(e.value || ''),
        selectedIndex: typeof e.selectedIndex === 'number' ? e.selectedIndex : -1,
        options: Array.from(e.options || []).map((o) => {
          const attrs = {};
          try {
            for (const a of ['data-id', 'data-type', 'data-attachment-type', 'data-file-type', 'data-value', 'ng-value']) {
              const v = o.getAttribute && o.getAttribute(a);
              if (v) attrs[a] = String(v);
            }
          } catch { /* value/label still apply */ }
          return {
            value: String(o.value ?? ''),
            label: String(o.textContent || o.label || o.innerText || '').replace(/\s+/g, ' ').trim(),
            disabled: !!o.disabled, selected: !!o.selected, attrs,
          };
        }),
      };
    }, token).catch(() => null);
  }

  async _selectDocType(sel, wantType, token) {
    let state = null;
    let match = null;
    // Bounded: ~15s of polling replaces one blind 30s timeout.
    for (let i = 0; i < 31; i++) {
      state = await this._inspectDocTypeSelect(sel, token);
      match = state ? this._docTypeOptionMatch(state.options, wantType) : null;
      if (match && !state.disabled) break;
      if (i === 0 || i === 10) {
        // Some widgets populate on first focus; the site's own
        // focus events only, no value is written here.
        await sel.evaluate((e) => {
          try {
            if (e.focus) e.focus();
            e.dispatchEvent(new Event('focus', { bubbles: true }));
            e.dispatchEvent(new Event('focusin', { bubbles: true }));
          } catch { /* polling continues */ }
        }).catch(() => {});
      }
      if (i < 30) await this.page.waitForTimeout(500);
    }
    const logState = (st, ok) => console.log('S3-TYPE-OPTIONS:', JSON.stringify({
      want: wantType, ok: !!ok,
      id: (st && st.id) || '', name: (st && st.name) || '',
      disabled: !!(st && st.disabled), hidden: !!(st && st.hidden),
      className: (st && st.className) || '',
      options: ((st && st.options) || []).slice(0, 20).map((o) => ({
        v: this._scrubSiteReason(o.value), t: this._scrubSiteReason(o.label).slice(0, 80),
        ...(o.disabled ? { disabled: true } : {}),
      })),
    }));
    if (!state || !match || state.disabled) { logState(state, false); return null; }
    const landed = (st) => !!(st && st.options[match.index]
      && (st.value === match.value || st.selectedIndex === match.index || st.options[match.index].selected));
    if (!state.hidden && typeof sel.selectOption === 'function') {
      await sel.selectOption(match.value, { timeout: 3000 }).catch(() => {});
      state = await this._inspectDocTypeSelect(sel, token);
      if (landed(state)) { logState(state, true); return { ...match, hidden: false }; }
    }
    // Hidden (select2-style) or Playwright refused: set the
    // site's own option and fire the site's own change events.
    await sel.evaluate((e, m) => {
      try { e.selectedIndex = m.index; } catch { /* value below */ }
      e.value = m.value;
      try {
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
        if (typeof jQuery !== 'undefined') { jQuery(e).trigger('change'); jQuery(e).trigger('change.select2'); }
      } catch { /* read-back decides */ }
    }, match).catch(() => {});
    state = await this._inspectDocTypeSelect(sel, token);
    logState(state, landed(state));
    return landed(state) ? { ...match, hidden: !!(state && state.hidden) } : null;
  }

  // Best-effort read of the site's uploaded-attachment list.
  // LIMIT (honest): BDRIS may not expose a recognisable list at
  // all, or may label rows in words not known here — then this
  // returns exposed:false and the proof stays row-collapse + type
  // read-back; absence of a list never fails a good upload and is
  // never presented as proof either way. A pending row (still
  // holding the type select / file input) is excluded: its option
  // list mentions every type. A type counts only from a structured
  // value (data-*, hidden input), an exact type cell, or a known
  // type label — never from digits inside a file name.
  async _uploadedDocTypes() {
    return this.page.evaluate(() => {
      const sels = [
        '.uploaded-files tr', '.uploaded-files li', '#uploadedFiles tr', '#uploadedFiles li',
        '.attachment-list tr', '.attachment-list li', '#attachmentList tr', '#attachmentList li',
        '[class*="uploaded"] tr', '[class*="uploaded"] li', 'table.files tr', '.files tr',
        '.fileupload .files tr', '[class*="attachment"] tbody tr',
      ];
      const rows = [];
      for (const sel of sels) {
        try {
          for (const e of Array.from(document.querySelectorAll(sel) || [])) {
            if (!rows.includes(e)) rows.push(e);
          }
        } catch { /* next selector */ }
      }
      const usable = rows.filter((r) => {
        try {
          if (r.querySelector && r.querySelector('select.attchment-type-upload, select.attachment-type-upload, input[type="file"]')) return false;
        } catch { /* keep the row */ }
        return String(r.innerText || r.textContent || '').trim().length > 0;
      });
      const types = [];
      const add = (t) => { if (t && !types.includes(t)) types.push(t); };
      for (const r of usable) {
        const structured = [];
        try {
          for (const a of ['data-type', 'data-attachment-type', 'data-file-type', 'data-value']) {
            const v = r.getAttribute && r.getAttribute(a);
            if (v) structured.push(String(v).trim());
          }
          if (r.querySelectorAll) {
            for (const h of Array.from(r.querySelectorAll('input[type="hidden"], select') || [])) {
              structured.push(String(h.value || '').trim());
            }
          }
        } catch { /* labels below still apply */ }
        for (const v of structured) if (v === '40' || v === '41') add(v);
        let cells = [];
        try { cells = r.querySelectorAll ? Array.from(r.querySelectorAll('td, span') || []) : []; } catch { cells = []; }
        for (const c of cells) {
          const t = String(c.innerText || c.textContent || '').trim();
          if (t === '40' || t === '৪০') add('40');
          if (t === '41' || t === '৪১') add('41');
        }
        const text = String(r.innerText || r.textContent || '');
        if (/ডাক্তার|চিকিৎসা|শিক্ষা|medical|education/i.test(text)) add('40');
        if (/ঠিকানার প্রমাণ|ঠিকানা প্রমাণ|address proof|proof of address/i.test(text)) add('41');
      }
      // Hidden `attachments` inputs are how the form carries the
      // uploaded ids at submit (http/client.js) — COUNT only, never
      // an id, and diagnostic only: their absence proves nothing
      // (the widget may keep ids in JS), so no gate keys on it.
      let attachmentsHidden = 0;
      try { attachmentsHidden = Array.from(document.querySelectorAll('input[name="attachments"]') || []).length; } catch { attachmentsHidden = 0; }
      return { exposed: usable.length > 0 && types.length > 0, types, rowCount: usable.length, attachmentsHidden };
    }).catch(() => ({ exposed: false, types: [], rowCount: 0, attachmentsHidden: 0 }));
  }

  async _attemptDocsNext(label, contactAnchors) {
    const before = await this._snapshotSiteErrors();
    const nxt = await this._clickNextAndWait(label, { skipPostClickWaits: true });
    if (!nxt.ok) {
      return {
        advanced: false, clickReason: nxt.reason || `"${label}" ক্লিক করা যায়নি`,
        fresh: { visible: [], hiddenFields: [] }, current: await this._snapshotSiteErrors(),
      };
    }
    const freshVisible = [];
    const freshHidden = [];
    let current = before;
    for (let i = 0; i < 14; i++) {
      current = await this._snapshotSiteErrors();
      const f = this._freshSiteErrors(before, current);
      for (const e of f.visible) {
        if (!freshVisible.some((v) => v.kind === e.kind && v.text === e.text && v.field === e.field)) freshVisible.push(e);
      }
      for (const h of f.hiddenFields) if (!freshHidden.includes(h)) freshHidden.push(h);
      if (await this._waitVisible(contactAnchors, 200)) return { advanced: true };
      // A duplicate warning can hold the advance until OK — the
      // old flow dismissed it before waiting; keep that, once.
      if (i === 2) await this._dismissNotices().catch(() => false);
      await this.page.waitForTimeout(150);
    }
    return { advanced: false, fresh: { visible: freshVisible, hiddenFields: freshHidden }, current };
  }

  async submitS3(data = {}) {
    const failed = [];
    this.progress('🔄 ধাপ ৪: প্রত্যয়ন ও কাগজপত্র...');
    let anchor = await this._waitVisible(['input[name="relationWithApplicant"]', 'input[name="files"]'], 10000);
    if (!anchor) {
      // DOCPAGE FIX (2026-10-29): do NOT fail immediately like before.
      // The old code treated "anchors not visible in 10s" as "document
      // page not open", even when the site page was merely one step
      // behind (address step after an S2B timeout, slow cascade, or
      // socket-death replay) — while the engine UI already showed
      // the documents as present, because those are draft uploads,
      // not site uploads. S4Prep already solved the same problem for
      // the contact step (detect site step + replay at most once);
      // mirror that pattern here, but with pre-docs catch-up only:
      // calling _replayToContact would recurse into submitS3 itself
      // and, after the inner call's Next, leave this call with no
      // docs anchor to find. So catch up with S0/S1/S2/S2B only,
      // then continue with THIS call's upload below.
      console.log('S3-ANCHOR: missing');
      const det = await this._detectSiteStep().catch(() => ({ step: 0, probe: {} }));
      console.log('S3-DETECT: step=' + det.step);
      if (det.step === 6) {
        // Site already past docs: the documents are on the site in
        // this session. Failing here would block a preview whose
        // documents are genuinely present — recognise, don't invent.
        this.progress('✔ কাগজপত্রের ধাপ সাইটে ইতিমধ্যে পার হয়ে গেছে — আবার আপলোড নয়।');
        return { ok: true, step: 6, message: '✅ প্রত্যয়ন ও ডকুমেন্ট সাইটে ইতিমধ্যে সম্পন্ন', failed: [], docsAlreadyOnSite: true };
      }
      let replay = null;
      if (det.step === 5) {
        // Probe sees docs elements but they are not Playwright-
        // visible yet (Angular re-render settling): wait once more.
        anchor = await this._waitVisible(['input[name="relationWithApplicant"]', 'input[name="files"]'], 15000);
      } else {
        replay = await this._catchUpToDocs(det.step, data);
        console.log('S3-REPLAY:', replay.ok ? 'ok' : 'fail ' + scrubLogText(replay.reason || ''));
        anchor = await this._waitVisible(
          ['input[name="relationWithApplicant"]', 'input[name="files"]'],
          replay.ok ? 12000 : 3000,
        );
      }
      if (!anchor) {
        // Classify the actual page state (presence only, no values),
        // like S4Prep does — never again just "page not open".
        const probe = (await this._detectSiteStep().catch(() => null))?.probe || det.probe || {};
        _pageProbe = probe;
      const where = probe.docs ? 'কাগজপত্রের ধাপেই আছে কিন্তু ঘর দৃশ্যমান নয়'
          : det.step === 4 ? 'সাইট এখনো ঠিকানার ধাপে আছে'
          : det.step === 3 ? 'সাইট এখনো পিতামাতার ধাপে আছে'
          : det.step === 2 ? 'সাইট এখনো ব্যক্তির ধাপে আছে'
          : det.step === 1 ? 'সাইট এখনো শুরুর ধাপে আছে'
          : (!probe.form && probe.bodyLen >= 0 && probe.bodyLen < 100 ? 'খালি/স্টাব পাতা'
          : probe.form ? 'ফরম আছে কিন্তু ডকুমেন্ট ঘর দেখা যাচ্ছে না' : 'কোনো ধাপের ঘরই দেখা যাচ্ছে না');
        const failList = [{ field: 'ডকুমেন্ট পেজ', reason: `পেজ পাওয়া যায়নি (${where})`, code: 'DOCS_ANCHORS_MISSING', engineFailure: true }];
        if (replay && !replay.ok && replay.reason) {
          failList.push({ field: 'পুনঃচেষ্টা', reason: replay.reason, code: 'S3_REPLAY_FAILED' });
        }
        this.progress('❌ ডকুমেন্ট পেজ পাওয়া যায়নি — ' + where + '।');
        return {
          ok: false, step: 4, blocked: true,
          message: '❌ ডকুমেন্ট পেজ পাওয়া যায়নি',
          failed: failList,
        };
      }
    }

    // Basis radio state, before anything is uploaded: logged
    // scrubbed, restored only if provably unchecked (see helper).
    await this._ensureOfficeAddressType(data);
    // আবেদনকারী কে (relation radio) — ১৮+ বয়সী ব্যক্তির জন্য সাইট পিতা/মাতা-রেডিও
    // লুকিয়ে রাখে; লুকানো রেডিও চেক থাকলে jQuery-validate (ignore :hidden) ব্যর্থ
    // হয়ে OTP চুপচাপ আটকে যায় (live bug 2026-10-11 — user-reported)। তাই দৃশ্যমান
    // রেডিওর মধ্যেই বাছাই। RELATION-EXACT (audit item 3): শুধু বাছা সম্পর্কটাই —
    // পুরোনো SELF → FATHER → vis[0] fallback ২০১৩-পূর্ব অপ্রাপ্তবয়স্কের ক্ষেত্রে
    // মাতা/পিতামহ বাছলেও পিতা ঘোষণা করত (SELF বাধ্য, দৃশ্যমান নয়, তাই FATHER)।
    // ২০১৩-পূর্ব প্রাপ্তবয়স্ক অপরিবর্তিত: নিজের UI-তেই তাঁর তালিকা নিজ/অন্যান্য,
    // তাই নিজ বসে বাছা বলেই, বদলি হিসেবে নয়। সাইটের তালিকায় বাছা সম্পর্ক না
    // থাকলে সৎ থামা — আসল তালিকা + ঠিক করার পথ, খসড়া অক্ষত, আপলোড/জমা নয়।
    let relBn = '';
    let docsWantRelation = null;
    let docsOtherRelation = false;
    if (data.relation) {
      const requested = relationSiteValue(data.relation);
      const otherRelation = ['OTHER', 'OTHERS', 'GUARDIAN'].includes(requested);
      docsWantRelation = requested;
      docsOtherRelation = otherRelation;
      let state = await this._pickExactRelation(requested);
      await this.page.waitForTimeout(700);
      // One bounded re-check: the radio list can populate late, and
      // a site handler can re-render it after the click. The second
      // read is the proof either way — exact, or the honest stop.
      state = await this._pickExactRelation(requested);
      if (!state.exact) {
        await this.page.waitForTimeout(600);
        state = await this._pickExactRelation(requested);
      }
      if (!state.exact) {
        const reason = relationStopReason(data.relation, state.options);
        console.log('S3-RELATION:', JSON.stringify({ want: requested, site: (state.options || []).map((o) => o.value) }));
        this.progress('❌ ' + reason);
        return { ok: false, step: 4, blocked: true, code: 'RELATION_NOT_ON_SITE', message: reason, failed: [{ field: 'আবেদনকারী', reason, code: 'RELATION_NOT_ON_SITE' }] };
      }
      relBn = RELATION_BN[state.value] || data.relation;
      this.progress(`✔ আবেদনকারী: ${relBn}`);
      // applicantName (required, min ২ অক্ষর) — auto-fill খালি থাকলে নিজের নাম বসাই
      const nmNow = await this.page.evaluate(() => {
        const nm = document.querySelector('#applicantName');
        return nm ? String(nm.value || '').trim() : '';
      }).catch(() => '');
      if (nmNow.length < 2) {
        const s1 = data.s1 || {};
        const fullEn = [s1.firstNameEn, s1.lastNameEn].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
        const fallback = otherRelation ? transitName(data.other?.en) : (fullEn.length >= 2 ? fullEn : 'Applicant');
        const okFill = await this.page.evaluate((v) => {
          const nm = document.querySelector('#applicantName');
          if (!nm) return false;
          nm.removeAttribute('readonly');
          nm.value = v;
          nm.dispatchEvent(new Event('input', { bubbles: true }));
          nm.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }, fallback).catch(() => false);
        if (okFill) this.progress('✔ আবেদনকারীর নাম পূরণ হয়েছে');
      }
      await this.page.waitForTimeout(300);
      // OTHERS-FILL (2026-11-01): সাইটে বসা মানটাই (state.value) শেষ
      // কথা — RELATION-EXACT-এর পর সেটা বাছা সম্পর্কটাই, কখনো বদলি
      // নয়। GUARDIAN/OTHERS বাছলে ব্লক
      // আসবেই, আর তার ঘর খালি থাকলে সাইট এগোতে দেবে না — তাই
      // এখানেই সৎভাবে থামা (ডকুমেন্টে এগিয়ে গিয়ে সাইটের gate-এ
      // অস্পষ্টভাবে আটকানোর চেয়ে)।
      if (['GUARDIAN', 'OTHER', 'OTHERS'].includes(state.value)) {
        const of = await this._fillOthersPerson(data.other, state.value);
        if (!of.ok) {
          this.progress('❌ ' + of.reason);
          failed.push({ field: of.field, reason: of.reason });
          return { ok: false, step: 4, message: '❌ অন্য ব্যক্তির তথ্য অসম্পূর্ণ', failed, blocked: true };
        }
      }
    }
    // ঘোষণা checkbox
    // DOCS-NEXT-REAL-REASON: the old tick was never read back and a
    // missing checkbox was silently skipped. Now declaration (both
    // selectors), relation and applicantName are ticked/refilled
    // exactly and read back; the proof state is kept for the blocked
    // reason, never pushed as a failure before the site has spoken.
    const docsNameFallback = () => {
      const s1 = data.s1 || {};
      const fullEn = [s1.firstNameEn, s1.lastNameEn].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
      return docsOtherRelation ? transitName(data.other?.en) : (fullEn.length >= 2 ? fullEn : 'Applicant');
    };
    const ensureAttestation = async () => {
      const state = await this._ensureDocsAttestation({
        wantRelation: docsWantRelation,
        otherRelation: docsOtherRelation,
        applicantNameFallback: docsNameFallback(),
      });
      if (state.relationExact) {
        // Proven exact now: an earlier transient relation miss is stale.
        const i = failed.findIndex((f) => f.field === 'আবেদনকারী' && /রেডিও নির্বাচন হয়নি/.test(f.reason || ''));
        if (i >= 0) failed.splice(i, 1);
      }
      return state;
    };
    let attestation = await ensureAttestation();

    // ডকুমেন্ট — শুধু image (jpg/jpeg/png), প্রতিটি ≤2MB, কমপক্ষে ১টি বাধ্যতামূলক
    const docs = (Array.isArray(data.docs) ? data.docs : []).filter(d => typeof d?.base64 === 'string' && d.base64.length);
    const bad = [];
    // DOC UPLOAD (audit item 10): bytes + explicit slot type decide
    // (validateDocUpload) — never the claimed mime, never a
    // default 40 for an untyped file.
    const good = [];
    for (const d of docs) {
      const v = validateDocUpload(d);
      if (v.ok) good.push(v.doc); else bad.push(v.reason);
    }
    bad.forEach(b => failed.push({ field: 'ডকুমেন্ট', reason: b }));
    if (good.length === 0) {
      this.progress('❌ ডকুমেন্ট ছাড়া BDRIS এগোতে দেবে না। ছবি যোগ করে আবার চেষ্টা করুন।');
      failed.push({ field: 'ডকুমেন্ট', reason: 'কমপক্ষে ১টি JPG/PNG ছবি বাধ্যতামূলক — BDRIS ফাইল ছাড়া এগোতে দেয় না' });
      return { ok: false, step: 4, message: '❌ ডকুমেন্ট বাধ্যতামূলক', failed, blocked: true };
    }
    const anyInput = await this.page.$('input[type="file"]');
    let attemptUpload = null;
    const uploadedTypes = new Set();
    const reasonOf = (code, wantType) => code === 'no-input' ? 'আপলোড ঘর পাওয়া যায়নি'
      : code === 'no-row' ? 'File Type row আসেনি'
      : code === 'type-wrong' ? `কাগজের ধরন ${wantType || ''} সাইটে ঠিকমতো বসেনি — ভুল ধরনে আপলোড করা হয়নি, আবার চেষ্টা করুন`
      : code === 'no-start' ? 'Start বাটন পাওয়া যায়নি'
      : code === 'start-failed' ? 'Start চাপা যায়নি'
      : code === 'not-confirmed' ? 'আপলোড শেষ হয়েছে কিনা নিশ্চিত হওয়া যায়নি — আবার চেষ্টা করুন'
      : 'আপলোড করা যায়নি';
    if (!anyInput) {
      failed.push({ field: 'ডকুমেন্ট', reason: 'ফাইল ইনপুট পাওয়া যায়নি' });
    } else {
      // প্রতি ফাইলে: row আসে → File Type (40/41) সিলেক্ট → Start চাপ → collapse
      // GATE: 40 ও 41 দুটোই না হলে BDRIS "পরবর্তী" আটকায় (live-mapped 2026-10-09)
      // 2026-10-11: প্রতিটি আপলোডের পর Angular input নোড নতুন করে বানায় — তাই
      // প্রতি ফাইলে ফ্রেশ হ্যান্ডেল নিতে হয়, নাহলে ২য় ফাইলে row-ই আসে না (stale node)।
      const typeSel = 'select.attchment-type-upload, select.attachment-type-upload';
      attemptUpload = async (d, wantType) => {
        const fi = await this.page.$('input[type="file"][name="files"], input[type="file"]');
        if (!fi) return 'no-input';
        await fi.setInputFiles([{
          name: d.name || 'document.jpg',
          mimeType: d.mimeType || 'image/jpeg',
          buffer: Buffer.from(d.base64, 'base64'),
        }]);
        // Attached, not visible: a select2-style widget keeps the
        // real select hidden. Among several rows the NEWEST is
        // this file's — the old code took the first, so a row left
        // by a failed attempt was re-driven for the next file.
        let sel = await this.page.waitForSelector(typeSel, { state: 'visible', timeout: 12000 }).catch(() => null)
          || await this.page.waitForSelector(typeSel, { state: 'attached', timeout: 2000 }).catch(() => null);
        if (!sel) return 'no-row';
        const token = 'doc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        if (typeof this.page.$$ === 'function') {
          const all = await this.page.$$(typeSel).catch(() => []);
          if (all && all.length > 1) {
            let lastVisible = null;
            for (const h of all) {
              const st = await this._inspectDocTypeSelect(h, token + 'x');
              if (st && !st.hidden) lastVisible = h;
            }
            sel = lastVisible || all[all.length - 1];
          }
        }
        // DOCS-TYPE-SELECT: real options, bounded poll, the site's
        // own actual value, read back (see _selectDocType). Without
        // proof Start is never clicked under a wrong type.
        const picked = await this._selectDocType(sel, wantType, token);
        if (!picked) return 'type-wrong';
        await this.page.waitForTimeout(500);
        // Start in THIS row when the DOM shows it; the first Start
        // on the page may belong to an older failed row.
        let startBtn = null;
        const marked = await sel.evaluate((e, tok) => {
          let n = e;
          for (let i = 0; i < 8 && n; i++) {
            const btns = n.querySelectorAll ? Array.from(n.querySelectorAll('button, a, input[type="button"]')) : [];
            const b = btns.find((x) => /start/i.test(String(x.innerText || x.textContent || x.value || '')));
            if (b) { try { b.dataset.abcStartToken = tok; return true; } catch { return false; } }
            n = n.parentElement;
          }
          return false;
        }, token).catch(() => false);
        if (marked) startBtn = await this.page.$(`[data-abc-start-token="${token}"]`).catch(() => null);
        if (!startBtn) startBtn = await this.page.locator('button:has-text("Start")').first().elementHandle().catch(() => null);
        if (!startBtn) return 'no-start';
        // STEP-PROOF (cycle 1, A4): a failed Start click and an
        // unconfirmed upload are distinct failures, never 'ok'.
        const startClicked = await startBtn.click().then(() => true).catch(() => false);
        if (!startClicked) return 'start-failed';
        // THIS row collapses (an older failed row may stay, so the
        // old "no type select anywhere" wait could never pass).
        // A select that started hidden must actually leave.
        const collapsed = await this.page.waitForFunction(
          (a) => {
            const e = document.querySelector(`[data-abc-doc-token="${a.token}"]`);
            if (!e) return true;
            return !a.requireAbsent && e.offsetParent === null;
          },
          { token, requireAbsent: !!picked.hidden }, { timeout: 20000 }
        ).then(() => true).catch(() => false);
        if (!collapsed) return 'not-confirmed';
        await this.page.waitForTimeout(800);
        return 'ok';
      };
      for (const d of good) {
        const wantType = d.docType; // validated explicit 40/41 — never a default
        try {
          let r = await attemptUpload(d, wantType);
          if (r === 'no-row') { // রি-রেন্ডার টাইমিং — একবার পুনঃচেষ্টা
            await this.page.waitForTimeout(1200);
            r = await attemptUpload(d, wantType);
          }
          if (r === 'ok') {
            uploadedTypes.add(wantType);
            this.progress(`✔ ডকুমেন্ট: ${d.name} (ধরন ${wantType})`);
          } else {
            failed.push({ field: 'ডকুমেন্ট', reason: `${d.name} — ${reasonOf(r, wantType)}` });
          }
        } catch (e) {
          failed.push({ field: 'ডকুমেন্ট', reason: `${d.name}: আপলোড করা যায়নি — আবার চেষ্টা করুন` });
        }
      }
      if (!uploadedTypes.has('40') || !uploadedTypes.has('41')) {
        failed.push({ field: 'ডকুমেন্ট', reason: 'BDRIS দুই ধরনের কাগজ চায় — ডাক্তারি/শিক্ষা সনদ (৪০) ও ঠিকানার প্রমাণ (৪১); দুটোই আপলোড করুন' });
        this.progress('❌ দুই ধরনের ডকুমেন্ট (৪০ ও ৪১) ছাড়া BDRIS এগোতে দেবে না।');
        return { ok: false, step: 4, message: '❌ দুই ধরনের ডকুমেন্ট বাধ্যতামূলক', failed, blocked: true };
      }
    }
    const contactAnchors = ['#email', 'input[name="email"]', '#phone', 'input[name="phone"]'];
    // Uploaded-list proof, recorded before Next (best effort; an
    // unexposed list changes nothing — see _uploadedDocTypes).
    const listBeforeNext = await this._uploadedDocTypes();
    console.log('S3-UPLOADED-LIST:', JSON.stringify(listBeforeNext));
    // DOCS-NEXT-REAL-REASON: snapshot BEFORE the click, click with
    // the post-click waits skipped, then poll the site's error
    // surfaces and the contact anchors together while a toast is
    // still on screen. Fresh errors (not on screen before) are this
    // click's reason; errors still present at the end are the
    // fallback (a toast that outlived the first attempt is not
    // "fresh" again on the retry).
    const attemptDocsNext = (label) => this._attemptDocsNext(label, contactAnchors);
    // The real reason, in evidence order: fresh site words, site
    // words still on screen, hidden field names only, the click's
    // own failure, docs-relevant validateForm() lines, a provably
    // unticked declaration — else null (the site said nothing).
    const blockReason = async (attempt) => {
      const line = (e) => this._scrubSiteReason(e.text) + (e.field ? ` [${e.field}]` : '');
      const visible = attempt.fresh.visible.length ? attempt.fresh.visible : (attempt.current.visible || []);
      if (visible.length) {
        const lines = [...new Set(visible.map(line))].slice(0, 3);
        return { text: `BDRIS এগোতে দিচ্ছে না — ${lines.join(' | ')}`, fresh: !!attempt.fresh.visible.length };
      }
      const hidden = attempt.fresh.hiddenFields.length ? attempt.fresh.hiddenFields : (attempt.current.hiddenFields || []);
      if (hidden.length) return { text: `BDRIS এগোতে দিচ্ছে না — লুকানো ঘরে ভুল আছে: ${hidden.slice(0, 5).join(', ')}`, fresh: !!attempt.fresh.hiddenFields.length };
      if (attempt.clickReason) return { text: this._scrubSiteReason(attempt.clickReason), fresh: true };
      const p = await this._validateFormProbe();
      const relevant = (p.fieldErrs || []).filter((e) => /declaration|applicant|relation|files|attachment|ঘোষণা|প্রত্যয়ন|আবেদনকারী|সম্পর্ক|কাগজ|ডকুমেন্ট|ফাইল|সংযুক্ত/i.test(`${e.field || ''} ${e.text || ''}`));
      if (relevant.length) {
        return { text: `BDRIS এগোতে দিচ্ছে না — ${[...new Set(relevant.map(line))].slice(0, 3).join(' | ')}` };
      }
      if (attestation.declaration === false) {
        return { text: 'ঘোষণা ঘরে টিক বসানো যায়নি — সাইট ঘরটি বন্ধ রেখেছে। একটু পরে আবার চেষ্টা করুন।' };
      }
      return { text: null };
    };
    let docsBlockedReason = null;
    let attempt = await attemptDocsNext('পরবর্তী (ধাপ ৪)');
    if (!attempt.advanced) {
      const block = await blockReason(attempt);
      console.log('S3-BLOCK:', scrubLogText(block.text || 'সাইট কোনো ভুল-বার্তা দেখায়নি'));
      // ── Exactly ONE bounded recovery, then Next once more. No
      // loops, no invented document, no duplicate of a proven
      // upload, and a genuine BDRIS block is reported, not forced.
      const text = block.text || '';
      const kind = this._docsBlockKind(text);
      const attachmentBlock = kind.attachment;
      let advanced = false;
      if (!block.text) {
        // The site said nothing: it may simply be slow. One longer
        // wait for the contact step before any second click.
        advanced = !!(await this._waitVisible(contactAnchors, 10000));
      }
      if (!advanced) {
        this.progress('🔄 কাগজপত্রের ধাপ আটকেছে — কারণ মিলিয়ে একবার আবার চেষ্টা হচ্ছে…');
        if (attachmentBlock && attemptUpload) {
          const list = await this._uploadedDocTypes();
          const unproven = ['40', '41'].filter((t) => !list.types.includes(t));
          // List exposed: only the unproven types. List unexposed:
          // only an explicit "attachment missing" from the site
          // justifies one re-upload of the exact required files —
          // a vague or rejecting message (size/format) never does.
          // REQUIRED-FILE (live 2026-12-18): the site's own
          // "প্রয়োজনীয় ফাইল আপলোড করা হয়নি" outranks our proof. If
          // the list names a missing type, that type only; if it
          // claims both (or is unexposed) while the site says a
          // required file is not uploaded, the exact saved 40+41 go
          // once more — bounded, same attempt, never a loop. Row
          // collapse is the widget closing a row, not the site
          // counting the attachment; only the site can say that.
          const missing = kind.requiredFileNotUploaded
            ? (list.exposed && unproven.length ? unproven : ['40', '41'])
            : list.exposed ? (kind.rejecting ? [] : unproven)
            : (kind.explicitMissing ? ['40', '41'] : []);
          console.log('S3-RECOVERY:', JSON.stringify({
            exposed: list.exposed, types: list.types, rowCount: list.rowCount,
            attachmentsHidden: list.attachmentsHidden,
            requiredFileNotUploaded: kind.requiredFileNotUploaded, missing,
          }));
          if (missing.length) this.progress('🔄 BDRIS বলছে প্রয়োজনীয় কাগজ সাইটে নেই — থাকা কাগজই আবার পাঠানো হচ্ছে…');
          for (const t of missing) {
            const d = good.find((x) => x.docType === t);
            if (!d) continue;
            try {
              let r = await attemptUpload(d, t);
              if (r === 'no-row') { await this.page.waitForTimeout(1200); r = await attemptUpload(d, t); }
              if (r === 'ok') { uploadedTypes.add(t); this.progress(`✔ ডকুমেন্ট আবার আপলোড হয়েছে: ${d.name} (ধরন ${t})`); }
              else console.log('S3-RECOVERY-UPLOAD:', t, r);
            } catch { console.log('S3-RECOVERY-UPLOAD:', t, 'threw'); }
          }
        }
        // Declaration / relation / applicantName are re-proven on
        // every recovery: exact, cheap, and the named fix when the
        // reason points at them.
        attestation = await ensureAttestation();
        attempt = await attemptDocsNext('পরবর্তী (ধাপ ৪ — পুনঃচেষ্টা)');
        advanced = attempt.advanced;
        if (!advanced) {
          const again = await blockReason(attempt);
          // A retry with no FRESH words must not let stale on-screen
          // text replace the first click's proven fresh reason.
          docsBlockedReason = (again.fresh ? again.text : null) || block.text || again.text
            || 'BDRIS পরের ধাপে যায়নি এবং সাইট কোনো ভুল-বার্তাও দেখায়নি — কাগজপত্র ও ঘোষণা মিলিয়ে আবার চেষ্টা করুন।';
        }
      }
      if (docsBlockedReason) {
        console.log('S3-BLOCK:', scrubLogText(docsBlockedReason));
        failed.push({ field: 'ডকুমেন্ট ধাপ', reason: docsBlockedReason, code: 'DOCS_NEXT_BLOCKED' });
      }
    }
    return {
      ok: failed.length === 0,
      step: 6, blocked: failed.length > 0,
      code: docsBlockedReason ? 'DOCS_NEXT_BLOCKED' : undefined,
      message: failed.length ? `⚠️ ধাপ ৪ শেষ — ${failed.length}টি সমস্যা।` : `✅ প্রত্যয়ন ও ডকুমেন্ট সম্পন্ন (${good.length}টি)!`,
      failed,
      relationBn: relBn || undefined,
    };
  }

  /**
   * S4Prep replay (2026-10-26, permanent fix): detect the BDRIS site step
   * once, using v1-style anchors ported from engines/bdris-apply/server.js
   * detectSiteStep (6=contact, 5=docs, 4=perm-addr, 3=parents, 2=person,
   * 1=office, 0=unknown). Returns { step, probe } where probe is the
   * presence-only page state (no values) used for honest failure text.
   */
  async _detectSiteStep() {
    const probe = await this.page.evaluate(() => {
      const vis = (sels) => {
        for (const s of sels) {
          try {
            const e = document.querySelector(s);
            if (e && e.offsetParent !== null && e.getClientRects().length) return true;
          } catch { /* next */ }
        }
        return false;
      };
      const steps = [
        [6, ['#email', 'input[name="email"]', '#phone', 'input[name="phone"]']],
        [5, ['input[name="relationWithApplicant"]', 'input[name="files"]', '#filesInput']],
        [4, ['select[name="permAddrDiv"]', 'input[name="copyBirthPlaceToPermAddr"]', '#permFields']],
        [3, ['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]']],
        [2, ['#personFirstNameBn', 'input[name="personInfoForBirth.personFirstNameBn"]', '#personBirthDate']],
        [1, ['#officeBirthplace', 'input[name="officeAddressType"]']],
      ];
      let step = 0;
      for (const [n, sels] of steps) if (vis(sels)) { step = n; break; }
      const any = (s) => {
        try { const e = document.querySelector(s); return !!(e && e.offsetParent !== null); }
        catch { return false; }
      };
      return {
        step, contact: any('#email') || any('#phone'),
        docs: any('input[name="relationWithApplicant"]') || any('input[name="files"]'),
        start: any('#officeBirthplace'), form: !!document.querySelector('form'),
        bodyLen: document.body ? (document.body.innerText || '').length : 0,
      };
    }).catch(() => ({ step: 0, contact: false, docs: false, start: false, form: false, bodyLen: -1 }));
    return { step: probe.step || 0, probe };
  }

  // STEP-GATE (cycle 1, A2): entry gate for S1/S2/S2B, mirroring the
  // S0 _ensureBasisStep discipline — prove the page step BEFORE
  // filling, and fail fast with a machine-readable code on a
  // definitive wrong-step page. Reuses _detectSiteStep (highest
  // visible step: 6=contact, 5=docs, 4=address, 3=parents,
  // 2=person, 1=office, 0=unknown). An unknown/empty page passes:
  // the step's own waits stay the arbiter there (booting / slow
  // render), exactly like the basis gate. Callers with enough draft
  // context can replay prerequisite steps before filling the form.
  async _ensureSiteStep(expected, code, label) {
    const det = await this._detectSiteStep().catch(() => ({ step: 0 }));
    const step = det.step || 0;
    if (step === expected || step === 0) return { ok: true };
    const STEP_BN = { 1: 'শুরুর (ভিত্তি)', 2: 'ব্যক্তির', 3: 'পিতামাতার', 4: 'ঠিকানার', 5: 'ডকুমেন্টের', 6: 'যোগাযোগের' };
    const reason = `বটের পেজ ${label} ধাপে নেই (সাইট এখন ${STEP_BN[step] || 'অন্য'} ধাপে আছে) — ভুল পেজে তথ্য বসানো হবে না। সঠিক ধাপ থেকে আবার চেষ্টা করুন।`;
    this.progress('❌ ' + reason);
    return { ok: false, code, step, reason };
  }

  /**
   * DOCPAGE FIX (2026-10-29): pre-docs catch-up only, used by submitS3
   * when the docs anchors are missing. Unlike _replayToContact, this
   * NEVER calls submitS3 itself: the caller is submitS3, and after an
   * inner S3's Next the outer call would find no docs anchor left.
   * Runs at most the steps before docs, once, from the merged ctx
   * (data.s0/s1/s2/s2b, as mergeStepParams supplies). The submitS2
   * verify-uncertain exception mirrors _replayToContact point 7
   * (2026-10-29): if the parents fields are gone, the site advanced
   * and uncertainty alone must not stop the catch-up. No document
   * is invented, uploaded twice, or claimed present here — the
   * caller's upload below is still the only upload.
   * Returns { ok } or { ok:false, reason, failed }.
   */
  async _catchUpToDocs(siteStep, data = {}) {
    const plan = {
      0: ['submitS0', 'submitS1', 'submitS2', 'submitS2B'],
      1: ['submitS0', 'submitS1', 'submitS2', 'submitS2B'],
      2: ['submitS1', 'submitS2', 'submitS2B'],
      3: ['submitS2', 'submitS2B'],
      4: ['submitS2B'],
    }[siteStep];
    if (!plan) return { ok: false, reason: `চেনা যায়নি এমন সাইট ধাপ (${siteStep})` };
    const ctx = data || {};
    for (const method of plan) {
      let args;
      if (method === 'submitS0') args = ctx.s0 || {};
      else if (method === 'submitS1') args = { ...(ctx.s1 || {}), docsAvailable: true };
      else if (method === 'submitS2') args = { ...(ctx.s2 || {}), s0: ctx.s0, s1: ctx.s1, applicantDob: (ctx.s1 && ctx.s1.dob) || this.applicantDob };
      else args = ctx.s2b || {};
      this.progress(`🔄 ধাপ আবার বসানো হচ্ছে: ${method}…`);
      let r;
      try {
        r = await this._withHeartbeat(() => this[method](args));
      } catch (e) {
        console.log('REPLAY-STEP-THREW:', method, scrubLogText(e && e.message, 160));
        const dead = /closed|crashed|target.*(closed|destroyed)|browser has been|context.*closed|page.*closed/i.test(String((e && e.message) || e || ''));
        return { ok: false, code: dead ? 'BDRIS_PAGE_NOT_LOADED' : undefined,
          failed: dead ? [{ code: 'BDRIS_PAGE_NOT_LOADED' }] : [],
          reason: dead ? 'সরকারি সাইটের সংযোগ বন্ধ হয়ে গেছে — আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে'
            : 'সরকারি সাইটে ধাপ বসানো যায়নি — সার্ভার ধীর/অস্থির হতে পারে, খসড়া অক্ষত আছে' };
      }
      if (!r || r.ok === false) {
        if (method === 'submitS2' && r && r.verifyUncertain) {
          let stillThere = null;
          try { stillThere = await this._waitVisible(['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'], 1500); } catch { stillThere = null; }
          if (!stillThere) {
            this.progress('⚠ ধাপ ৩ পুনরায় বসানোয় যাচাই-ফল অনিশ্চিত ছিল, কিন্তু সাইট এগিয়ে গেছে — এগোনো হচ্ছে।');
            continue;
          }
        }
        return { ok: false, reason: this._stepFailReason(r, method), code: r && r.code, failed: r && r.failed, method };
      }
    }
    return { ok: true };
  }

  /**
   * S4Prep replay (2026-10-26, permanent fix): run AT MOST ONCE per
   * submitS4Prep call, and only to REACH the contact step — never to
   * click the OTP button, verify an OTP, or submit. Docs step (5):
   * press Next first; docs already on the site are not re-uploaded
   * unless the site itself says a required file is missing — then
   * the exact saved docs run through submitS3 once (2026-12-18).
   * Unknown / steps 1-4: catch up from session formCtx (s0/s1/s2/s2b)
   * through S3, using the same step methods the normal chain uses.
   * Returns { ok, replayed } or { ok:false, reason, failed }.
   */
  async _replayToContact(siteStep, data = {}) {
    if (siteStep === 6) {
      return { ok: false, reason: 'যোগাযোগ ধাপ চেনা গেছে কিন্তু ঘর দৃশ্যমান নয় — পরবর্তী চাপলে ধাপ ছেড়ে যাবে' };
    }
    if (siteStep === 5) {
      this.progress('🔄 কাগজপত্রের ধাপে আছে — পরবর্তী চেপে যোগাযোগে যাওয়া হচ্ছে…');
      // DOCS-NEXT-REAL-REASON: same prompt error capture as S3 —
      // this code-send replay used to claim ok on a blocked Next
      // and the toast was gone by the caller's anchor wait. The
      // declaration is re-ticked (no relation/name invented); fresh
      // site words are acted on below (missing file) or fail
      // honestly with the real scrubbed reason, while silence still
      // lets the caller's longer contact wait decide.
      await this._ensureOfficeAddressType(data);
      await this._ensureDocsAttestation();
      const attempt = await this._attemptDocsNext('পরবর্তী (ধাপ ৪)',
        ['#email', 'input[name="email"]', '#phone', 'input[name="phone"]']);
      if (attempt.clickReason) return { ok: false, reason: this._scrubSiteReason(attempt.clickReason) };
      if (!attempt.advanced && attempt.fresh.visible.length) {
        const reason = 'BDRIS এগোতে দিচ্ছে না — ' + [...new Set(attempt.fresh.visible.map(
          (e) => this._scrubSiteReason(e.text) + (e.field ? ` [${e.field}]` : '')))].slice(0, 3).join(' | ');
        console.log('S3-BLOCK:', scrubLogText(reason));
        // REQUIRED-FILE (live 2026-12-18): this code-send path had
        // NO attachment recovery — "docs already on the site" was an
        // assumption, and the site's "প্রয়োজনীয় ফাইল আপলোড করা
        // হয়নি" disproves it (uploads from an earlier session/page
        // do not ride along). S4Prep already carries the draft's
        // exact docs + relation for its catch-up, so the same
        // attempt now runs the real documents step ONCE: relation,
        // declaration, exact 40/41 uploads with type read-back, its
        // own bounded recovery, and Next. Only on an explicit
        // missing-file block with saved files in hand — a rejecting
        // message, a declaration block, or no saved docs still fail
        // honestly with the site's reason (the frontend's
        // "কাগজ আবার পাঠান" remains the manual route then). No loop:
        // submitS3 is called once and never calls back here (the
        // docs anchors are already on screen).
        const kind = this._docsBlockKind(reason);
        const savedDocs = (Array.isArray(data.docs) && data.docs.length ? data.docs
          : (data.s3 && Array.isArray(data.s3.docs) ? data.s3.docs : []))
          .filter((d) => d && typeof d.base64 === 'string' && d.base64.length);
        if (kind.attachment && kind.explicitMissing && savedDocs.length) {
          console.log('S3-RECOVERY:', JSON.stringify({
            path: 's4prep-docs-step', requiredFileNotUploaded: kind.requiredFileNotUploaded,
            savedTypes: savedDocs.map((d) => String(d.docType || '')),
          }));
          this.progress('🔄 BDRIS বলছে প্রয়োজনীয় কাগজ সাইটে নেই — থাকা কাগজই এই চেষ্টাতেই আবার পাঠানো হচ্ছে…');
          const r = await this.submitS3({
            ...data,
            relation: data.relation, docs: savedDocs, other: data.other,
            s1: data.s1 || {}, applicantDob: (data.s1 && data.s1.dob) || data.applicantDob || this.applicantDob,
          });
          if (r && r.ok) return { ok: true, replayed: 'docs-reupload' };
          const docsItem = r && (r.failed || []).find((x) => x && x.code === 'DOCS_NEXT_BLOCKED');
          if (docsItem) return { ok: false, reason: docsItem.reason, code: 'DOCS_NEXT_BLOCKED', failed: r.failed };
          const first = r && (r.failed || [])[0];
          return {
            ok: false, code: 'DOCS_NEXT_BLOCKED', failed: (r && r.failed) || [],
            reason: (first && first.reason) || (r && r.message) || reason,
          };
        }
        return { ok: false, reason, code: 'DOCS_NEXT_BLOCKED' };
      }
      if (!attempt.advanced && attempt.fresh.hiddenFields.length) {
        const reason = `BDRIS এগোতে দিচ্ছে না — লুকানো ঘরে ভুল আছে: ${attempt.fresh.hiddenFields.slice(0, 5).join(', ')}`;
        console.log('S3-BLOCK:', scrubLogText(reason));
        return { ok: false, reason, code: 'DOCS_NEXT_BLOCKED' };
      }
      return { ok: true, replayed: 'docs-next' };
    }
    const plan = {
      0: ['submitS0', 'submitS1', 'submitS2', 'submitS2B', 'submitS3'],
      1: ['submitS0', 'submitS1', 'submitS2', 'submitS2B', 'submitS3'],
      2: ['submitS1', 'submitS2', 'submitS2B', 'submitS3'],
      3: ['submitS2', 'submitS2B', 'submitS3'],
      4: ['submitS2B', 'submitS3'],
    }[siteStep];
    if (!plan) return { ok: false, reason: `চেনা যায়নি এমন সাইট ধাপ (${siteStep})` };
    const ctx = data || {};
    for (const method of plan) {
      let args;
      if (method === 'submitS0') args = ctx.s0 || {};
      else if (method === 'submitS1') args = { ...(ctx.s1 || {}), s0: ctx.s0, docsAvailable: true };
      // Pre-2013 / no-BRN replay shape: applicantDob rides along so
      // submitS2 takes its names-only exemption exactly as the
      // first filing did — no parent BRN is ever assumed here, and
      // s0/s1 let its step gate repair a slow advance itself.
      else if (method === 'submitS2') args = { ...(ctx.s2 || {}), s0: ctx.s0, s1: ctx.s1, applicantDob: (ctx.s1 && ctx.s1.dob) || this.applicantDob };
      else if (method === 'submitS2B') args = { ...(ctx.s2b || {}), s1: ctx.s1 };
      else args = {
        // The EXACT draft: chosen relation (নিজ included), the other
        // block, and the saved documents with their exact types —
        // the old args dropped `other` and the ctx submitS3's own
        // catch-up/office checks read.
        s0: ctx.s0, s1: ctx.s1 || {}, s2: ctx.s2, s2b: ctx.s2b,
        relation: data.relation, other: data.other,
        docs: data.docs || (data.s3 && data.s3.docs) || [],
        applicantDob: (ctx.s1 && ctx.s1.dob) || this.applicantDob,
      };
      this.progress(`🔄 ধাপ আবার বসানো হচ্ছে: ${method}…`);
      let r;
      try {
        r = await this._withHeartbeat(() => this[method](args));
      } catch (e) {
        console.log('REPLAY-STEP-THREW:', method, scrubLogText(e && e.message, 160));
        const dead = /closed|crashed|target.*(closed|destroyed)|browser has been|context.*closed|page.*closed/i.test(String((e && e.message) || e || ''));
        return { ok: false, code: dead ? 'BDRIS_PAGE_NOT_LOADED' : undefined,
          failed: dead ? [{ code: 'BDRIS_PAGE_NOT_LOADED' }] : [],
          reason: dead ? 'সরকারি সাইটের সংযোগ বন্ধ হয়ে গেছে — আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে'
            : 'সরকারি সাইটে ধাপ বসানো যায়নি — সার্ভার ধীর/অস্থির হতে পারে, খসড়া অক্ষত আছে' };
      }
      if (!r || r.ok === false) {
        // Replay non-block (2026-10-29, point 7): ধাপ ৩-এ
        // Verify-অনিশ্চয়তা একা রিপ্লে আটকাবে না — সাইট আসলেই
        // এগিয়ে গিয়ে থাকলে (পিতামাতার ঘর আর নেই) সেটাই
        // প্রমাণ, এগিয়ে যাই। ঘর এখনো থাকলে আসল ব্লক, থামি।
        if (method === 'submitS2' && r && r.verifyUncertain) {
          let stillThere = null;
          try { stillThere = await this._waitVisible(['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'], 1500); } catch { stillThere = null; }
          if (!stillThere) {
            this.progress('⚠ ধাপ ৩ পুনরায় বসানোয় যাচাই-ফল অনিশ্চিত ছিল, কিন্তু সাইট এগিয়ে গেছে — এগোনো হচ্ছে।');
            continue;
          }
        }
        const docsItem = r && (r.failed || []).find((x) => x && x.code === 'DOCS_NEXT_BLOCKED');
        if (docsItem) return { ok: false, reason: docsItem.reason, code: 'DOCS_NEXT_BLOCKED', failed: r.failed, method };
        const failReason = this._stepFailReason(r, method);
        const failCode = (r && r.code) || ((r && r.failed || []).find((x) => x && x.code) || {}).code || null;
        // Journal the replay death properly (live 2026-12-22: only
        // the scrubbed reason survived — no method, step or probe).
        const detAfter = await this._detectSiteStep().catch(() => ({ step: 0, probe: null }));
        console.log('S4PREP-REPLAY-FAIL:', JSON.stringify({
          method, code: failCode, stepAfter: detAfter.step || 0,
          probe: detAfter.probe || null,
          validation: scrubLogText(failReason, 200),
        }));
        return { ok: false, reason: failReason, code: failCode, failed: r && r.failed, method };
      }
    }
    return { ok: true, replayed: 'catch-up' };
  }

  /**
   * CONTACT-BLANK (2026-12-21): fresh-session replay to contact.
   * The page has no step fields at all (blank / stub / dead session
   * / homepage), or the in-page replay died on a page-missing
   * failure — retrying steps on THAT page can only fail identically
   * (the live "কোনো ধাপের ঘরই দেখা যাচ্ছে না + submitS0 ব্যর্থ").
   * Bounded: at most TWO fresh sessions, each a brand-new browser
   * context when the server wired the factory (the old page is
   * closed there, session.page swapped), the form opened
   * homepage-first and content-verified, then the EXACT draft
   * replayed through the same step methods (documents included,
   * exact types — uploads from a dead session never ride along).
   * A data error or a genuine BDRIS documents block stops at once
   * with its real reason: re-filing it unchanged proves nothing.
   * NEVER after this attempt's send click (proven or ambiguous):
   * a fresh-session re-send would be a second SMS.
   */
  async _freshReplayToContact(data = {}) {
    if (this._otpSendClicked) {
      return { ok: false, code: 'OTP_SEND_ALREADY_CLICKED', reason: 'এই চেষ্টায় কোড পাঠানো ইতিমধ্যে চাপা হয়েছে — দ্বিতীয় কোড পাঠানো হবে না' };
    }
    let last = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      this.progress(`⏳ সরকারি সাইটের পেজ খালি/অচল — নতুন সংযোগে আপনার থাকা তথ্যই আবার বসানো হচ্ছে (${attempt}/২)…`);
      console.log('S4PREP-FRESH-RECOVERY: attempt=' + attempt);
      if (this.navigator && typeof this.navigator.createFreshPage === 'function') {
        try {
          const fresh = await this.navigator.createFreshPage();
          if (fresh) { this.navigator.page = fresh; this.page = fresh; }
        } catch (e) {
          console.log('S4PREP-FRESH-PAGE-FAIL:', scrubLogText(e && e.message, 120));
        }
      }
      let loaded = false;
      if (this.navigator && typeof this.navigator.gotoForm === 'function') {
        try {
          await this._withHeartbeat(() => this.navigator.gotoForm(),
            '⏳ সরকারি সার্ভার ধীর, অপেক্ষা করুন — আবেদনের ফর্ম খোলা হচ্ছে…');
          loaded = true;
        } catch (e) {
          console.log('S4PREP-FRESH-GOTOFORM-FAIL:', scrubLogText(e && e.message, 160));
          last = { ok: false, code: 'BDRIS_PAGE_NOT_LOADED', failed: [{ code: 'BDRIS_PAGE_NOT_LOADED' }],
            reason: 'সরকারি সাইটের ফর্ম খুলছে না — সার্ভার ধীর/অস্থির, আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে' };
          continue;
        }
      }
      if (!loaded) {
        last = { ok: false, code: 'BDRIS_PAGE_NOT_LOADED', reason: 'সরকারি সাইটের ফর্ম খোলার পথ পাওয়া যায়নি — আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে' };
        break;
      }
      const det = await this._detectSiteStep().catch(() => ({ step: 0 }));
      const from = (det.step >= 1 && det.step <= 4) ? det.step : 0;
      const replay = await this._replayToContact(from, data);
      console.log('S4PREP-FRESH-RECOVERY:', replay.ok ? 'ok attempt=' + attempt
        : 'fail attempt=' + attempt + ' ' + scrubLogText(replay.reason || ''));
      if (replay.ok) return { ok: true, replayed: 'fresh-session', attempts: attempt };
      last = replay;
      if (!this._isPageMissingFailure(replay)) break; // real data/BDRIS reason stands
    }
    return last || { ok: false, code: 'BDRIS_PAGE_NOT_LOADED', reason: 'সরকারি সাইটের ফর্ম আসেনি — আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে' };
  }

  /**
   * Step 4-prep: Contact info (email/phone) + "ওটিপি পাঠান" button
   * Migrated from v1 SUBMIT_S4_PREP (server.js) — selectors/timing preserved.
   * v1 appData-equivalents come from data + constructor options.
   */
  async submitS4Prep(data = {}) {
    if (!this.page) {
      this.progress('❌ সংযোগ নেই — আবার চেষ্টা করুন।');
      return { ok: false, message: '❌ সংযোগ নেই — আবার চেষ্টা করুন।' };
    }
    // Debug-2 (2026-10-26): S4Prep is the ONLY step that ever sees
    // the contact (frontend sends {email, phone} flat here, and the
    // S4_OTP payload carries only {otp} + ctx {s0,s1,s2,s2b} — no
    // phone/email at all). Without carrying it, submitS4's
    // buildOriginalRec always got an empty s4prep, mobileNo was
    // empty, and originalRec was always null — so the post-submit
    // original-PDF path could never work. The server copies
    // this.contact onto the session (like singleName/applicantDob)
    // and merges it into S4's s4prep; the handler itself never
    // stores it anywhere else.
    this.contact = { email: String(data.email || '').trim(), phone: String(data.phone || '').trim() };
    // v1 appData-equivalent for cinno / probe-autofix
    const fd = {
      s1: data.s1 || {},
      singleName: data.singleName !== undefined ? data.singleName : this.singleName,
      gatePassedNames: data.gatePassedNames !== undefined ? data.gatePassedNames : this.gatePassedNames,
    };
    const failed = [];
    let resumable = false;
    let otpSent = false;
    const _prepStartedAt = Date.now();
    let _sendNet = null; let _cooldownWaitedMs = 0;
    // Last 4 only — proves WHICH number this attempt carried (the
    // 2026-12-18 cap journal could not), never the full number.
    const _phoneTail = (() => { const d = bnToArab(String(data.phone || '')).replace(/\D/g, ''); return d.length >= 4 ? d.slice(-4) : ''; })();

    this.progress('🔄 যোগাযোগের তথ্য বসানো হচ্ছে...');
    const CONTACT_ANCHORS = ['#email', 'input[name="email"]', '#phone', 'input[name="phone"]'];
    let anchor = await this._waitVisibleHeartbeat(CONTACT_ANCHORS, this._pageTiming.contactAnchorMs);
    // S4PREP silent-timeout fix (2026-10-28): journal stage lines.
    // progress() is socket-only, so a pre-send replay in progress
    // was journal-invisible — a hang left no trace at all. Every
    // stage below logs one line (step numbers / ok-fail only, never
    // form values, names, or phone numbers).
    console.log('S4PREP-ANCHOR:', anchor ? 'found' : 'missing');
    let s4prepReplay = null;
    let _pageProbe = null;
    if (!anchor) {
      // Permanent fix (2026-10-26): do NOT fail immediately. Detect
      // the site step once and replay AT MOST ONCE to reach contact.
      // Only when there is no formCtx at all do we keep the old
      // resumable path (fresh session, UI chain replay).
      const det = await this._detectSiteStep();
      console.log('S4PREP-DETECT: step=' + det.step);
      const hasCtx = !!(data.s0 || data.s1 || data.s2 || data.s2b);
      if (det.step === 1 && !hasCtx) {
        resumable = true;
        this.progress('🔄 নতুন সেশন — তথ্যগুলো আবার বসিয়ে ওটিপি পাঠানো হবে…');
        return {
          ok: true, step: 6, otpSent: false, resumable: true, failed: [], blocked: false,
          message: '🔄 তথ্য আবার বসিয়ে ওটিপি পাঠানো হবে — একটু অপেক্ষা করুন।',
        };
      }
      // CONTACT-BLANK (2026-12-21): no step fields at all. The
      // generous anchor wait above already gave a slow render its
      // time; one reload, then the in-page replay (submitS0 now
      // opens the form itself on a blank page), and only then a
      // bounded fresh-session replay — all inside THIS code-send
      // press, before any send click, with visible progress. A
      // page sitting on a real step is never reloaded: seated data
      // there is worth more than a guess.
      let siteStep = det.step;
      if (siteStep === 0 && this.page && typeof this.page.reload === 'function') {
        this.progress('⏳ সরকারি সার্ভার ধীর, অপেক্ষা করুন — পেজ আবার লোড করা হচ্ছে…');
        console.log('S4PREP-BLANK-RELOAD: once');
        await this._withHeartbeat(() => this.page.reload({ waitUntil: 'domcontentloaded', timeout: this._pageTiming.reloadMs }))
          .catch((e) => console.log('S4PREP-BLANK-RELOAD-FAIL:', scrubLogText(e && e.message, 120)));
        anchor = await this._waitVisibleHeartbeat(CONTACT_ANCHORS, this._pageTiming.recoveryAnchorMs);
        if (!anchor) siteStep = (await this._detectSiteStep().catch(() => ({ step: 0 }))).step || 0;
      }
      if (!anchor) {
        console.log('S4PREP-REPLAY: start step=' + siteStep);
        let replay = await this._replayToContact(siteStep, data);
        console.log('S4PREP-REPLAY:', replay.ok ? 'ok ' + (replay.replayed || '') : 'fail ' + scrubLogText(replay.reason || ''));
        anchor = replay.ok
          ? await this._waitVisibleHeartbeat(CONTACT_ANCHORS, this._pageTiming.recoveryAnchorMs)
          : await this._waitVisible(CONTACT_ANCHORS, 3000);
        if (!anchor && hasCtx && replay.code !== 'DOCS_NEXT_BLOCKED') {
          const nowStep = replay.ok
            ? (await this._detectSiteStep().catch(() => ({ step: 0 }))).step || 0 : siteStep;
          // Fresh session only for a blank/dead page or a
          // page-missing failure — a data error or a genuine BDRIS
          // block keeps its real reason and is never re-filed.
          if ((replay.ok && nowStep === 0) || this._isPageMissingFailure(replay)) {
            const fresh = await this._freshReplayToContact(data);
            if (fresh.ok || fresh.reason) replay = fresh;
            anchor = fresh.ok
              ? await this._waitVisibleHeartbeat(CONTACT_ANCHORS, this._pageTiming.recoveryAnchorMs)
              : await this._waitVisible(CONTACT_ANCHORS, 3000);
          }
        }
        s4prepReplay = { siteStep, ok: replay.ok, replayed: replay.replayed || null, reason: replay.reason || null, code: replay.code || null, failed: replay.failed || null, method: replay.method || null };
      }
    }
    if (!anchor) {
      console.log('S4PREP-ANCHORS-MISSING');
      // "পেজ পাওয়া যায়নি" was a mislabel: it only meant neither
      // contact nor start anchors were visible in 15s. Classify the
      // actual page state (presence only, no values) so the next
      // failure names its cause: docs step, stub page, or hidden fields.
      // Machine-readable code for the frontend: branch on this, never
      // on the Bengali reason text.
      const probe = (s4prepReplay && (await this._detectSiteStep().catch(() => null))?.probe)
        || await this.page.evaluate(() => {
          const vis = (s) => { const e = document.querySelector(s); return !!(e && e.offsetParent !== null); };
          return {
            contact: vis('#email') || vis('#phone'),
            docs: vis('input[name="relationWithApplicant"]') || vis('input[name="files"]'),
            start: vis('#officeBirthplace'),
            form: !!document.querySelector('form'),
            bodyLen: (document.body ? (document.body.innerText || '').length : 0),
          };
        }).catch(() => ({ contact: false, docs: false, start: false, form: false, bodyLen: -1 }));
      const where = probe.docs ? 'কাগজপত্রের ধাপেই আছে (পরবর্তী চাপা হয়নি/আটকেছে)'
        : (!probe.form && probe.bodyLen >= 0 && probe.bodyLen < 100 ? 'খালি/স্টাব পাতা'
        : probe.form ? 'ফরম আছে কিন্তু যোগাযোগের ঘর দেখা যাচ্ছে না' : 'কোনো ধাপের ঘরই দেখা যাচ্ছে না');
      // Engine/server failure only when the PAGE is the problem:
      // a data error or a genuine BDRIS block below must keep the
      // data heading and its real reason, never a server alibi.
      const _engineFail = !s4prepReplay || s4prepReplay.ok || this._isPageMissingFailure(s4prepReplay);
      failed.push(_engineFail
        ? { field: 'সরকারি সাইট', reason: `পেজ পাওয়া যায়নি (${where}) — নতুন সংযোগে আবার বসানোর পরও সার্ভার ফর্ম দিচ্ছে না। এটি আপনার তথ্যের ভুল নয়, খসড়া ও কাগজ অক্ষত আছে; কিছুক্ষণ পর আবার কোড পাঠান চাপুন`, code: 'CONTACT_ANCHORS_MISSING', engineFailure: true }
        : { field: 'যোগাযোগ ধাপ', reason: `পেজ পাওয়া যায়নি (${where}) — নিচের আসল কারণটি দেখুন`, code: 'CONTACT_ANCHORS_MISSING' });
      if (s4prepReplay && !s4prepReplay.ok && s4prepReplay.reason) {
        // DOCS_NEXT_BLOCKED must survive replay so the frontend shows the real documents reason + retry, not a generic replay failure.
        failed.push({ field: s4prepReplay.code === 'DOCS_NEXT_BLOCKED' ? 'ডকুমেন্ট ধাপ' : 'পুনঃচেষ্টা', reason: s4prepReplay.reason, code: s4prepReplay.code === 'DOCS_NEXT_BLOCKED' ? 'DOCS_NEXT_BLOCKED' : 'S4PREP_REPLAY_FAILED' });
      }
    }
    if (anchor && data.email) {
      const r = await this._typeInto(['#email', 'input[name="email"]'], data.email, 'ইমেইল', {});
      if (!r.ok && !r.skipped) failed.push({ field: r.field, reason: r.reason });
    }
    if (anchor && data.phone) {
      const r = await this._typeInto(['#phone', 'input[name="phone"]', 'input[type="tel"]'],
        bnToArab(data.phone), 'মোবাইল নম্বর', { required: true });
      if (!r.ok) failed.push({ field: r.field, reason: r.reason });
      // সাইটের getPhone() সরাসরি #phone.value পড়ে — intl-tel-input স্পেস/ড্যাশ বসালে
      // digitOrPlus/length রুল ফেল করে validateForm() চুপচাপ আটকায় (2026-10-11)।
      // তাই মান নরমালাইজ (শুধু ডিজিট/প্লাস) করে দিই, তারপর ফাঁকা হলে নতুন করে লিখি।
      const normPhone = await this.page.evaluate(() => {
        const el = document.querySelector('#phone');
        if (!el) return { raw: '', clean: '' };
        const raw = String(el.value || '');
        const clean = raw.replace(/[০-৯]/g, d => '০১২৩৪৫৬৭৮৯'.indexOf(d)).replace(/[^\d+]/g, '');
        if (clean !== raw) {
          el.value = clean;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { raw, clean };
      }).catch(() => ({ raw: '', clean: '' }));
      if (!/\d{4,}/.test(String(normPhone.clean).replace(/[^\d]/g, ''))) {
        await this._typeInto(['#phone', 'input[name="phone"]'], bnToArab(data.phone).replace(/\D/g, ''),
          'মোবাইল নম্বর (পুনঃলিখন)', { typeCharByChar: true });
      }
    }
    // ── cinno-প্রথম (2026-10-11): ওটিপি পাঠানোর *আগেই* নামে cinno-সহ আসল রূপ
    // (hidden join সহ) + name-rule শিথিল — সার্ভারে যাওয়া তথ্যেই cinno থাকে।
    // আটকালে নিচের probe-ফলব্যাক সাথে সাথে cinno বাদ দেয় — নাগরিক আটকাবে না।
    let cinnosPre = [];
    if (anchor) {
      cinnosPre = buildCinnos(fd);
      if (cinnosPre.length) {
        const n = await applyCinnos(this.page, cinnosPre, true);
        const rx = await relaxNameRules(this.page);
        console.log('S4PREP-CINNO-SNEAK:', JSON.stringify({ applied: n + '/' + cinnosPre.length, relax: rx }));
      }
    }
    // ── সাবমিট-পূর্ব যাচাই (probe) + অটো-ফিক্স — সাইটের validateForm() কখনো
    // চুপচাপ আটকায় (না toast, না SMS); এখানেই ধরব ও নিজেরাই সারাব।
    if (anchor) {
      const probe = () => this._validateFormProbe();
      if (fd.singleName) await relaxEmptyLast(this.page, fd.singleName).catch(() => {});
      let p = await probe();
      console.log('S4-PRE-PROBE:', scrubLogText(JSON.stringify(p)));
      if (p.valid === false) {
        console.log('S4-PROBE-BLOCKED:', scrubLogText(JSON.stringify(p)));
        // GUARDIAN/OTHERS (audit item 8): an empty applicant name
        // is refilled with the FILER's name, never the subject's.
        const nmFallback = applicantNameTransit(data);
        // RELATION-EXACT (audit item 3): the probe autofix re-seats
        // ONLY the chosen relation (it travels with S4Prep); the old
        // SELF/FATHER/vis[0] pick here could re-declare the father
        // at OTP time. No chosen relation in hand = click nothing;
        // the site's own validation reason then shows honestly.
        const relFix = data.relation ? await this._pickExactRelation(relationSiteValue(data.relation)) : null;
        const fix = await this.page.evaluate((nmFb) => {
          const out = {};
          const d = document.querySelector('#declaration');
          if (d && !d.checked) { d.click(); out.decl = true; }
          const nm = document.querySelector('#applicantName');
          if (nm && nm.offsetParent !== null && String(nm.value || '').trim().length < 2 && nmFb) {
            nm.removeAttribute('readonly');
            nm.value = nmFb;
            nm.dispatchEvent(new Event('input', { bubbles: true }));
            nm.dispatchEvent(new Event('change', { bubbles: true }));
            out.name = true;
          }
          return out;
        }, nmFallback).catch(() => ({}));
        console.log('S4-AUTOFIX:', JSON.stringify({ ...fix, relation: relFix ? relFix.value : undefined, relationExact: relFix ? relFix.exact : undefined }));
        await this.page.waitForTimeout(800);
        p = await probe();
      }
      if (p.valid === false && fd.singleName && !fd.gatePassedNames) {
        // ১-নাম: খালি শেষ-নামে সাইটের validateForm() আটকালে — OTP-ধাপ পার হতেই
        // বাধ্য-পূরণ; চূড়ান্ত সাবমিটে আবার খালি করে এক-নাম রেকর্ড রাখার চেষ্টা হবে
        const f = await fillDoubledLast(this.page, fd.s1 || {}, fd.singleName);
        console.log('S4PREP-SINGLE-FORCE-FILL:', f);
        await this.page.waitForTimeout(600);
        p = await probe();
        console.log('S4-PRE-PROBE(after fill):', scrubLogText(JSON.stringify(p)));
      }
      if (p.valid === false && cinnosPre.length) {
        // cinno-র কারণেই আটকেছে — নাগরিক আটকাবে না: cinno বাদ দিয়ে আবার যাচাই
        await applyCinnos(this.page, cinnosPre, false);
        console.log('S4PREP-CINNO-REVERT (validateForm blocked)');
        await this.page.waitForTimeout(400);
        p = await probe();
        console.log('S4-PRE-PROBE(clean):', scrubLogText(JSON.stringify(p)));
      }
      if (p.valid === false) {
        failed.push({ field: 'ফরম যাচাই', reason: `সাইটের নিজস্ব যাচাইয়ে বাকি: ${p.errs.join(' | ') || 'কিছু ঘর অসম্পূর্ণ'}` });
      }
    }
    // ── "ওটিপি পাঠান" ক্লিক + সত্যিকারের প্রমাণ ──
    // OTP-SEND-NET (2026-10-28): the site can fail a send SILENTLY — click ok,
    // no toast, no countdown, button still visible (5× live 2026-10-28) — and
    // the engine previously had no visibility past the click. So the send is
    // now wrapped in a one-shot network tap: the send response (path + status,
    // plus — for a non-2xx ONLY — the site's own error code/message string,
    // truncated; the request query and the full body are never logged) is
    // recorded, and a non-2xx send, or no send request at all, is surfaced
    // in the failure reason.
    if (anchor) {
      // No phone in the payload = no click, ever: the page may
      // still hold a stale number from an earlier draft, and a
      // code to that number is a code to a stranger.
      const phoneDigits = bnToArab(String(data.phone || '')).replace(/\D/g, '');
      const exact = phoneDigits ? await this._ensureExactPhone(data.phone) : null;
      if (!phoneDigits) {
        failed.push({ field: 'মোবাইল নম্বর', reason: 'মোবাইল নম্বর পাওয়া যায়নি — পেজে থাকা পুরনো নম্বরে কোড পাঠানো হয়নি', code: 'PHONE_MISSING' });
      } else if (!exact.ok) {
        failed.push({ field: 'মোবাইল নম্বর', reason: exact.reason, code: 'PHONE_READBACK_MISMATCH' });
      } else {
        // #sendOtp first (the site's own id), visible text only as
        // the fallback — text alone can match a resend/secondary
        // control. _waitVisible tries selectors in order.
        const sendBtn = await this._waitVisible(['#sendOtp', 'button:has-text("ওটিপি পাঠান")'], 10000);
        if (!sendBtn) {
          failed.push({ field: 'ওটিপি পাঠান', reason: 'বাটন পাওয়া যায়নি' });
        } else {
          // FINAL-SOLUTION (2026-10-30, problem-map #3): snapshot
          // the pre-click evidence state FIRST, so only FRESH
          // evidence can prove this click (see _waitOtpEvidence).
          let beforeEv = await this._snapshotOtpEvidence();
          // COOLDOWN (2026-12-18): #sendOtp disabled behind the
          // site's own countdown is a legitimate rate limit, not
          // a dead end and never something to force-enable or
          // dodge with a fresh session. Wait it out boundedly,
          // with progress (which also keeps the frontend watchdog
          // fed), then click ONCE. Still disabled at the bound =
          // honest OTP_SEND_DISABLED with the remaining text.
          const cooled = await this._waitSendEnabled(sendBtn, beforeEv, _prepStartedAt);
          beforeEv = cooled.beforeEv;
          _cooldownWaitedMs = cooled.waitedMs;
          const countdown = (beforeEv.interval && beforeEv.intervalText)
            ? ` — কাউন্টডাউন চলছে (${beforeEv.intervalText})` : '';
          if (cooled.disabled) {
            console.log('S4-SENDOTP-DISABLED:', JSON.stringify({ waitedMs: cooled.waitedMs }));
            failed.push({ field: 'ওটিপি পাঠান', reason: `কোড পাঠানোর বাটন এখন নিষ্ক্রিয়${countdown} — সাইটের অপেক্ষা শেষ হলে আবার চেষ্টা করুন, কোড পাঠানো হয়নি`, code: 'OTP_SEND_DISABLED' });
          } else {
            // The exact number again after any wait — nothing may
            // have drifted while the countdown ran.
            const stillExact = cooled.waitedMs ? await this._ensureExactPhone(data.phone) : { ok: true };
            if (!stillExact.ok) {
              failed.push({ field: 'মোবাইল নম্বর', reason: stillExact.reason, code: 'PHONE_READBACK_MISMATCH' });
            } else {
              const net = this._tapOtpSendNet();
              _sendNet = net;
              this._otpSendClicked = true; // no page recovery may re-send after this
              const clickedOk = await this._robustClick(sendBtn, 'ওটিপি পাঠান', 8000);
              console.log('S4-SENDOTP-CLICK:', clickedOk ? 'ok' : 'fail', JSON.stringify({ phoneTail: _phoneTail }));
              if (!clickedOk) {
                net.detach();
                failed.push({ field: 'ওটিপি পাঠান', reason: `কোড পাঠানোর বাটনে ক্লিক হয়নি${countdown} — আবার চেষ্টা করুন`, code: 'OTP_SEND_CLICK_FAILED' });
              } else {
                let ev;
                try {
                  ev = await this._waitOtpEvidence(this._otpTiming.evidenceMs, beforeEv);
                  // UI evidence alone is not the verdict: the
                  // network tap must not contradict it (non-2xx),
                  // and a countdown the page started by itself,
                  // with no send request at all, is not a send.
                  ev = await this._otpSendVerdict(net, ev);
                } finally {
                  net.detach();
                }
                // Structured, scrubbed FIELD BY FIELD as text
                // (2026-12-22): scrubLogText(JSON.stringify(...))
                // masked every quoted segment, so the site's own
                // 400 sentence the user saw on screen reached the
                // journal as '•••'. JSON is built only AFTER each
                // text field is scrubbed — wording survives,
                // numbers/identifiers do not.
                console.log('OTP-SEND-NET:', JSON.stringify(this._otpSendNetLogEntries(net.seen)));
                if (ev.ok) {
                  otpSent = true;
                  if (ev.note) console.log('OTP-SITE-MSG:', scrubLogText(ev.note));
                  this.progress('📲 কোড পাঠানো হয়েছে — হাতে আসা কোড নিচে বসান');
                } else {
                  failed.push({ field: 'ওটিপি পাঠান', reason: ev.reason, code: ev.code || 'OTP_SEND_UNPROVEN' });
                }
              }
            }
          }
        }
      }
    }
    // A PROVEN send wins (2026-12-18): the site accepted the
    // send and the code is on its way, so a pre-click complaint
    // (validateForm() false, an email fill that flaked) must not
    // keep the OTP view shut — the user would hold a live code
    // with nowhere to type it. Those become warnings (field names
    // logged, never values); the result is a clean success, which
    // is all the frontend needs to open the code view.
    const warnings = otpSent ? failed.splice(0, failed.length) : [];
    if (warnings.length) {
      console.log('S4PREP-SENT-WITH-WARNINGS:', JSON.stringify(warnings.map((f) => f.field)));
    }
    await this._dismissNotices();
    // FINAL-SOLUTION (2026-10-30, problem-map #4): capture the
    // page state on S4PREP failure — anchor presence, whether a
    // replay ran, and the failed field names (never values) — so
    // a dropped prep can be diagnosed from the journal. The
    // frontend's pending-submit repair (a queued S4_OTP held
    // across this failure and re-emitted after the next good prep)
    // is the other half; this log is the server-side half.
    if (failed.length) {
      console.log('S4PREP-PAGESTATE:', JSON.stringify({ anchor: !!anchor, s4prepReplay: !!s4prepReplay, replayMethod: (s4prepReplay && s4prepReplay.method) || null, replayCode: (s4prepReplay && s4prepReplay.code) || null, probe: _pageProbe, failedFields: failed.map((f) => f.field) }));
    }
    const _topCode = !anchor ? 'CONTACT_ANCHORS_MISSING'
      : ((failed.find((f) => f && f.code) || {}).code || undefined);
    // One scrubbed outcome line per attempt: codes, statuses and
    // timings + phone LAST-4 only — never a full phone, email or site sentence.
    console.log('S4PREP-OUTCOME:', JSON.stringify({
      otpSent, code: _topCode || null,
      failedCodes: failed.map((f) => f.code || f.field),
      warnings: warnings.map((f) => f.field),
      tapAttached: !!(_sendNet && _sendNet.attached),
      net: _sendNet ? _sendNet.seen.map((r) => ({ path: r.path, status: r.status })) : [],
      cooldownWaitedMs: _cooldownWaitedMs, phoneTail: _phoneTail,
    }));
    return {
      ok: failed.length === 0,
      step: 6, otpSent, resumable, phoneTail: _phoneTail,
      // Machine-readable failure code (frontend branches on this):
      // CONTACT_ANCHORS_MISSING = contact anchors still missing after
      // at most one replay; absent on success and on other failures.
      code: _topCode, // first coded failure (OTP_SEND_DISABLED / _NO_REQUEST / _REJECTED / …), not undefined
      s4prepReplay,
      message: otpSent ? '📲 ওটিপি পাঠানো হয়েছে! কোডটি বসিয়ে জমা দিন।'
        : (!anchor && failed.some((f) => f && f.engineFailure)
          ? '⚠️ সরকারি সাইট খুলছে না/ধীর — আপনার তথ্যের ভুল নয়, খসড়া অক্ষত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।'
          : `⚠️ ওটিপি পাঠানো যায়নি — ${failed.length}টি কারণে.`),
      failed,
      warnings,
      blocked: failed.length > 0,
    };
  }

  /**
   * OTP-SEND-NET (2026-10-28): one-shot network tap for the OTP send.
   * Records every otp-ish response seen while attached as { path, status }
   * — the URL path WITHOUT the query (the query carries the phone number
   * and must never be logged). For a non-2xx ONLY, the response body's
   * error message is also captured via _otpSendBodyMsg (the site's own
   * code/message string, truncated; the full body is never kept, and the
   * payload field — which could carry anything — is never read).
   * Detached by the caller after the evidence wait, so repeated resends
   * cannot accumulate taps. Safe on pages without on/off (returns an
   * empty, no-op tap). The body read is best-effort: a missing or
   * unreadable body leaves the entry as path + status alone.
   * OTP-SEND-BODY (2026-10-28): live 400s on /api/otp/sent carry the
   * site's reason only in the response body — status alone cannot name
   * it — so the tap now keeps that message for non-2xx responses.
   */
  // OTP-SEND-NET journal entries: status, path (query/hash dropped
  // again here, though the tap never records them) and — non-2xx
  // only, as captured — the site's message scrubbed as TEXT via
  // scrubLogReason, so its Bengali/English wording survives while
  // codes, phones, BRNs, emails and long identifiers do not.
  // Nothing else from a response is ever carried into the log.
  _otpSendNetLogEntries(seen) {
    return (Array.isArray(seen) ? seen : []).map((r) => {
      const entry = {
        path: scrubLogReason(String((r && r.path) || '').split(/[?#]/)[0], 120),
        status: Number.isFinite(Number(r && r.status)) ? Number(r.status) : null,
      };
      if (r && r.msg) entry.msg = scrubLogReason(r.msg, 200);
      return entry;
    });
  }

  _tapOtpSendNet() {
    const seen = [];
    const tap = async (res) => {
      try {
        const u = new URL(res.url());
        if (!/otp/i.test(u.pathname)) return;
        const entry = { path: u.pathname, status: res.status() };
        seen.push(entry);
        if (entry.status < 200 || entry.status >= 300) {
          try {
            const txt = typeof res.text === 'function' ? await res.text() : '';
            const msg = this._otpSendBodyMsg(txt);
            if (msg) entry.msg = msg;
          } catch (_) { /* body unreadable — status alone still stands */ }
        }
      } catch (_) { /* non-URL response — ignore */ }
    };
    const attached = !!(this.page && typeof this.page.on === 'function');
    if (attached) this.page.on('response', tap);
    return {
      seen, attached,
      detach: () => {
        if (this.page && typeof this.page.off === 'function') this.page.off('response', tap);
      },
    };
  }

  /**
   * OTP-SEND-BODY (2026-10-28): extract ONLY the site's own error
   * wording from a non-2xx send response body. The known send shape is
   * { code, message, success, payload } — message (else code) is the
   * server's reason string and carries no OTP or phone number. The
   * payload field is never read. Plain-text bodies are kept as-is.
   * Everything is whitespace-collapsed and truncated to 200 chars.
   * Returns '' when nothing safe and usable is present.
   */
  _otpSendBodyMsg(txt) {
    if (!txt || typeof txt !== 'string') return '';
    const clean = (s) => s.replace(/\s+/g, ' ').trim().slice(0, 200);
    try {
      const j = JSON.parse(txt);
      if (typeof j === 'string') return clean(j);
      if (j && typeof j === 'object') {
        const m = typeof j.message === 'string' ? j.message
          : (typeof j.code === 'string' ? j.code : '');
        return m.trim() ? clean(m) : '';
      }
      return '';
    } catch (_) { /* not JSON — plain text below */ }
    return clean(txt);
  }

  /**
   * OTP-SEND-NET (2026-10-28): map network evidence + the evidence-wait
   * reason to the user-facing failure reason. A non-2xx send names its
   * status — and, when the tap captured one, the site's own error
   * message instead of the generic evidence reason; no send request at
   * all says so plainly; otherwise the evidence-wait reason stands
   * unchanged.
   */
  _otpSendFailReason(netSeen, evReason) {
    const bad = (netSeen || []).find((r) => r.status < 200 || r.status >= 300);
    if (bad) {
      if (bad.msg) return `সাইটের সেন্ড-জবাব: ${bad.status} — ${bad.msg}`;
      return `সাইটের সেন্ড-জবাব: ${bad.status} — ${evReason}`;
    }
    if (!netSeen || netSeen.length === 0) return `ক্লিকের পর সাইট কোনো সেন্ড-রিকোয়েস্টই পাঠায়নি — ${evReason}`;
    return evReason;
  }

  // ── OTP/SUBMIT NO-BLIND-SPOTS (2026-12-18) ──
  // Exact read-backs and one shared submit probe. Two DOM facts
  // drive all of it, both proven in this file already: jq-toast
  // puts .jq-icon-success/.jq-icon-error ON .jq-toast-single
  // itself (see _snapshotSiteErrors and the parent-verify toast
  // selector), never only on a descendant; and a position:fixed
  // toast has offsetParent === null while fully visible, so
  // visibility is getClientRects(), not offsetParent.

  // Bounded cooldown wait (see submitS4Prep). A countdown gets
  // up to cooldownMaxMs (~150s); disabled with NO countdown is
  // treated as transient and gets a short wait only. Either way
  // the wait ends early enough to leave click + evidence + grace
  // inside the 600s op timeout. The evidence baseline is
  // re-snapshotted every poll, so only evidence fresh against
  // the moment of the click can prove the send. No force-enable,
  // no fresh session around the site's rate limit.
  async _waitSendEnabled(btn, beforeEv, startedAt) {
    const t = this._otpTiming;
    let state = await this._buttonState(btn);
    if (!state.disabled) return { disabled: false, waitedMs: 0, beforeEv };
    const cap = (beforeEv && beforeEv.interval) ? t.cooldownMaxMs : Math.min(15000, t.cooldownMaxMs);
    const begin = Date.now();
    const until = Math.min(begin + cap, (startedAt || begin) + 540000); // 600s op: recovery + cooldown + evidence
    let polls = 0;
    const maxPolls = Math.ceil(Math.max(0, until - begin) / Math.max(1, t.cooldownPollMs)) + 2;
    while (state.disabled && Date.now() < until && polls++ < maxPolls) {
      const left = (beforeEv && beforeEv.intervalText) ? ` (${beforeEv.intervalText})` : '';
      this.progress(`⏳ সাইটের কোড-পাঠানোর অপেক্ষা চলছে${left} — বাটন চালু হলেই এই নম্বরে কোড পাঠানো হবে`);
      await this.page.waitForTimeout(Math.min(t.cooldownPollMs, Math.max(1, until - Date.now())));
      beforeEv = await this._snapshotOtpEvidence();
      state = await this._buttonState(btn);
    }
    return { disabled: !!state.disabled, waitedMs: Date.now() - begin, beforeEv };
  }

  // Send verdict = UI evidence AND the network tap. Tap
  // reliability, checked in this file: it attaches via
  // page.on('response') before the click and matches /otp/i on
  // the pathname — the known live endpoint is /api/otp/sent
  // (400s captured 2026-10-28), and entries are pushed
  // synchronously before any body read. So with the tap attached,
  // a UI "success" with zero otp responses after a grace poll
  // (a slow response whose countdown the page started locally)
  // is honestly OTP_SEND_NO_REQUEST, and a non-2xx with no later
  // 2xx is the site's rejection, whatever the page painted.
  // With NO tap (page without on()), UI evidence stands alone —
  // a genuine send is never broken on a tap that never existed.
  async _otpSendVerdict(net, ev) {
    if (!net || !net.attached) {
      return ev.ok ? ev : { ...ev, code: 'OTP_SEND_UNPROVEN' };
    }
    const t = this._otpTiming;
    const grace = async (ms, done) => {
      const until = Date.now() + ms;
      let polls = 0;
      while (!done() && Date.now() < until && polls++ < Math.ceil(ms / Math.max(1, t.netPollMs)) + 2) {
        await this.page.waitForTimeout(Math.min(t.netPollMs, Math.max(1, until - Date.now())));
      }
    };
    if (ev.ok && net.seen.length === 0) await grace(t.netGraceMs, () => net.seen.length > 0);
    const badIdx = net.seen.map((r, i) => ((r.status < 200 || r.status >= 300) ? i : -1)).filter((i) => i >= 0).pop();
    const bad = badIdx === undefined ? null : net.seen[badIdx];
    const okAfter = bad && net.seen.slice(badIdx + 1).some((r) => r.status >= 200 && r.status < 300);
    if (bad && !okAfter) {
      if (!bad.msg) await grace(Math.min(2000, t.netGraceMs), () => !!bad.msg);
      return { ok: false, code: 'OTP_SEND_REJECTED', reason: this._otpSendFailReason(net.seen, ev.reason || 'সাইট কোড পাঠাতে রাজি হয়নি') };
    }
    if (net.seen.length === 0) {
      return { ok: false, code: 'OTP_SEND_NO_REQUEST', reason: 'ক্লিকের পর সাইট কোনো কোড-পাঠানোর রিকোয়েস্টই পাঠায়নি — কোড পাঠানো হয়নি, আবার চেষ্টা করুন' };
    }
    return ev.ok ? ev : { ...ev, code: 'OTP_SEND_UNPROVEN', reason: this._otpSendFailReason(net.seen, ev.reason) };
  }

  // Same-number canonical form for the phone read-back: Bengali
  // digits folded, punctuation dropped, and a +880 rendering of
  // the SAME Bangladeshi number folded to its local 0… form.
  // Nothing else is normalised — a different number stays different.
  _phoneCanon(v) {
    const d = bnToArab(String(v || '')).replace(/\D/g, '');
    if (/^8800\d{10}$/.test(d)) return d.slice(3);
    if (/^880\d{10}$/.test(d)) return '0' + d.slice(3);
    if (/^1\d{9}$/.test(d)) return '0' + d; // intl widget may drop the trunk 0
    return d;
  }

  async _readPhoneValue() {
    return this.page.evaluate(() => {
      const el = document.querySelector('#phone, input[name="phone"], input[type="tel"]');
      return el ? String(el.value == null ? '' : el.value) : null;
    }).catch(() => null);
  }

  // The digits ON THE PAGE must be the intended number before any
  // send click — intl-tel-input can truncate/reformat a fill, and
  // a code sent to a truncated number is lost. One char-by-char
  // retype of the exact same digits, then read back again; still
  // wrong = no click, honest reason (digit count only, never the
  // number itself in a log or reason).
  async _ensureExactPhone(phone) {
    const want = this._phoneCanon(phone);
    let onPage = await this._readPhoneValue();
    if (onPage === null) {
      return { ok: false, missing: true, reason: 'মোবাইল নম্বরের ঘর পাওয়া যায়নি — কোড পাঠানো হয়নি' };
    }
    if (this._phoneCanon(onPage) === want) return { ok: true };
    await this._typeInto(['#phone', 'input[name="phone"]'], bnToArab(phone).replace(/\D/g, ''),
      'মোবাইল নম্বর (হুবহু পুনঃলিখন)', { typeCharByChar: true });
    onPage = await this._readPhoneValue();
    if (onPage !== null && this._phoneCanon(onPage) === want) return { ok: true };
    const got = onPage === null ? 0 : bnToArab(String(onPage)).replace(/\D/g, '').length;
    return {
      ok: false,
      reason: `মোবাইল নম্বর সাইটের ঘরে হুবহু বসেনি (ঘরে ${got} ডিজিট আছে) — ভুল নম্বরে কোড পাঠানো হয়নি; আবার চেষ্টা করুন`,
    };
  }

  async _readOtpValue() {
    return this.page.evaluate(() => {
      const el = document.querySelector('#otp, input[name="otp"], input[placeholder="OTP"]');
      return el ? String(el.value == null ? '' : el.value) : null;
    }).catch(() => null);
  }

  // Same discipline for the code: a masked field can eat a digit,
  // and submitting a code the user never typed burns the attempt
  // on a guessed "code does not match". Exact digits or no click,
  // after one bounded retype of the exact same code.
  async _ensureExactOtp(otp, otpSels) {
    const digits = (v) => bnToArab(String(v == null ? '' : v)).replace(/\D/g, '');
    let onPage = await this._readOtpValue();
    if (onPage === null) return { ok: false, reason: 'কোডের ঘর পাওয়া যায়নি — জমা দেওয়া হয়নি' };
    if (digits(onPage) === otp) return { ok: true };
    await this._typeInto(otpSels, otp, 'OTP কোড (হুবহু পুনঃলিখন)', { required: true, typeCharByChar: true });
    onPage = await this._readOtpValue();
    if (onPage !== null && digits(onPage) === otp) return { ok: true };
    return {
      ok: false,
      reason: 'কোডটি সাইটের ঘরে হুবহু বসেনি — ভুল কোডে জমা দেওয়া হয়নি; কোডটি আবার বসান',
    };
  }

  // A disabled button's DOM click is a silent no-op that
  // _robustClick would report as success, so disabled state is
  // read BEFORE clicking. Unknown (no locator evaluate) is not
  // treated as disabled — the click result still decides.
  async _buttonState(target) {
    if (!target || typeof target.evaluate !== 'function') return { disabled: false, unknown: true };
    try {
      const s = await target.evaluate((el) => ({
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
        text: String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      }));
      return { disabled: !!(s && s.disabled), text: (s && s.text) || '' };
    } catch { return { disabled: false, unknown: true }; }
  }

  // One submit-outcome probe, shared by the click, the outcome
  // poll and the final failure: visible success, visible inline
  // errors, visible ERROR toasts (fixed-position safe, icon class
  // on the toast element itself or a descendant), and whether the
  // page is still visibly on the OTP step.
  async _probeSubmitPost() {
    const st = await this.page.evaluate(() => {
      const vis = (el) => {
        if (!el) return false;
        try { if (el.getClientRects) return el.getClientRects().length > 0; } catch (_) { /* below */ }
        return el.offsetParent !== null;
      };
      // SUBMIT-HONESTY: NARROW success selectors only. [class*="success"]
      // matched any green badge/icon/input state on the form and
      // [id*="ack"] any ack-ish id — neither is a filing accepted.
      // Texts (not just a flag) so the caller can require a success
      // that was NOT already on screen before the click.
      const succTexts = [];
      document.querySelectorAll('.alert-success, .success-message, #applicationId, [id*="trackingId"]').forEach((el) => {
        if (!vis(el)) return;
        const t = String(el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 200);
        const key = t || ('\u0000' + String(el.id || el.className || 'success'));
        if (!succTexts.includes(key)) succTexts.push(key);
      });
      const errs = [];
      const push = (t) => { const x = String(t || '').trim().replace(/\s+/g, ' ').slice(0, 160); if (x && !errs.includes(x)) errs.push(x); };
      document.querySelectorAll('.text-danger, .invalid-feedback').forEach((e) => {
        if (vis(e)) push(e.innerText || '');
      });
      document.querySelectorAll('.jq-toast-single').forEach((t) => {
        if (!vis(t)) return;
        const isErr = /jq-icon-error/.test(String(t.className || ''))
          || !!(t.querySelector && t.querySelector('.jq-icon-error, .jq-icon-error-circle'));
        if (isErr) { push(t.innerText || ''); return; }
        // SUBMIT-NETWORK-CONFIRM: a SUCCESS toast counts only when
        // its own words are about the application/submit — a green
        // "code verified" toast is not a filing accepted.
        const isOk = /jq-icon-success/.test(String(t.className || ''))
          || !!(t.querySelector && t.querySelector('.jq-icon-success, .jq-icon-success-circle'));
        const txt = String(t.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 200);
        if (isOk && /(আবেদন|সাবমিট|submit)/i.test(txt) && !succTexts.includes(txt)) succTexts.push(txt);
      });
      // The success page's own shape (DESIGN.md, verified): the
      // exact phrase in the body and the print link. Either used to
      // be invisible here when it sat outside .alert-success, so a
      // filing the site HAD taken read as silence. Markers ride
      // succTexts so the pre-click baseline filter still applies.
      const bodyText = document.body ? String(document.body.innerText || '') : '';
      const successPhrase = bodyText.includes('আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে');
      if (successPhrase && !succTexts.some((x) => x.includes('সফল ভাবে সাবমিট'))) {
        succTexts.push('আবেদনপত্রটি সফল ভাবে সাবমিট করা হয়েছে');
      }
      let printLink = false;
      document.querySelectorAll('a[href]').forEach((a) => {
        if (String(a.getAttribute ? a.getAttribute('href') : a.href || '').includes('/admin/br/application/print')) printLink = true;
      });
      if (printLink && !succTexts.includes('\u0000print-link')) succTexts.push('\u0000print-link');
      const otpEl = document.querySelector('#otp, input[name="otp"]');
      return { succ: succTexts.length > 0, succTexts, errs: errs.slice(0, 5), hasOtp: !!otpEl,
        otpVisible: vis(otpEl), successPhrase, printLink,
        urlPath: (typeof location !== 'undefined' && location && location.pathname) || '' };
    }).catch(() => ({ succ: false, succTexts: [], errs: [], hasOtp: false, otpVisible: false }));
    let urlPath = (st && st.urlPath) || '';
    if (!urlPath && this.page && typeof this.page.url === 'function') {
      try { urlPath = new URL(this.page.url()).pathname; } catch { urlPath = ''; }
    }
    return {
      succ: !!(st && st.succ),
      succTexts: (st && Array.isArray(st.succTexts)) ? st.succTexts : [],
      errs: (st && Array.isArray(st.errs)) ? st.errs : [],
      hasOtp: !!(st && st.hasOtp),
      otpVisible: !!(st && st.otpVisible),
      successPhrase: !!(st && st.successPhrase),
      printLink: !!(st && st.printLink),
      urlPath: String(urlPath || '').slice(0, 120),
    };
  }

  // An automatic submit re-click is allowed ONLY when the page is
  // still visibly on the OTP step, THIS click produced a fresh
  // validation error (not one already on screen), and the button
  // is enabled. Anything else could double-submit an accepted
  // filing or loop on a stale message. The cinno / single-name /
  // parent-BRN logics themselves are untouched — this only gates
  // when they may re-click.
  async _canRetrySubmit(post, btn) {
    if (!post || post.succ || !post.otpVisible) return false;
    if (!Array.isArray(post.freshErrs) || post.freshErrs.length === 0) return false;
    return !(await this._buttonState(btn)).disabled;
  }

  // Labelled application number anywhere in the page text, every
  // label shape (see extractAckNumber). Whole-page text requires
  // the label because it can also contain BRNs and phone numbers.
  async _readLabelledAck() {
    return this.page.evaluate(() => {
      const body = document.body ? (document.body.innerText || '') : '';
      const m = body.match(/(?:আবেদন(?:পত্র)?\s*(?:নম্বর|নং\.?)|Application\s*(?:No\.?|Number))\s*[:：#-]?\s*([\d\u09E6-\u09EF]{4,20})/i);
      return m ? m[1] : '';
    }).catch(() => '');
  }

  /**
   * OTP পাঠানোর সত্যিকারের প্রমাণ — toast / #otpIntervalText পর্যবেক্ষণ।
   * v1 waitOtpEvidence(ms) থেকে faithful port (this.page ব্যবহার)।
   */
  // Pre-click OTP-evidence snapshot (see submitS4Prep): the
  // countdown text + visible toast texts before this click, so
  // the wait below can require FRESH evidence.
  async _snapshotOtpEvidence() {
    return this.page.evaluate(() => {
      const vis = (el) => {
        if (!el) return false;
        try { if (el.getClientRects) return el.getClientRects().length > 0; } catch (_) { /* below */ }
        return el.offsetParent !== null;
      };
      const toasts = [];
      document.querySelectorAll('.jq-toast-single').forEach((t) => {
        if (!vis(t)) return;
        const txt = (t.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 160);
        if (txt) toasts.push(txt);
      });
      const it = document.querySelector('#otpIntervalText');
      return {
        toasts,
        interval: vis(it),
        intervalText: it ? (it.innerText || '').trim().slice(0, 48) : '',
      };
    }).catch(() => ({ toasts: [], interval: false, intervalText: '' }));
  }

  async _waitOtpEvidence(ms, before = null) {
    const deadline = Date.now() + ms;
    let last = { toasts: [], interval: false };
    // Freshness, split per signal (2026-12-18). The old single
    // isFresh() returned true when ANY fresh toast existed, so a
    // fresh ERROR toast plus a STALE countdown passed as "sent".
    // Success is now only a fresh countdown (absent -> present, or
    // a RESET to a larger remaining time — ticking only goes down)
    // or a fresh SUCCESS toast. An unparsable countdown whose text
    // merely changed proves nothing. Without a snapshot, any
    // visible interval/success toast still counts (callers that
    // cannot snapshot). Fresh toasts accumulate across polls, so a
    // toast that fades before the window ends keeps its reason.
    const toSec = (t) => {
      const s = String(t || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
      const m = s.match(/(\d+):(\d+)/);
      if (m) return (+m[1]) * 60 + (+m[2]);
      // Bare seconds: "45", "৪৫ সেকেন্ড", "আবার পাঠানো যাবে 45" —
      // the interval element carries one number and it is the
      // remaining time. Two or more numbers is not a shape we
      // guess at.
      const nums = s.match(/\d+/g) || [];
      return nums.length === 1 ? +nums[0] : null;
    };
    const beforeToasts = (before && before.toasts) || [];
    const freshToasts = [];
    const freshInterval = (st) => {
      if (!st.interval) return false;
      if (!before || !before.interval) return true;
      const now = toSec(st.intervalText);
      const was = toSec(before.intervalText);
      return now !== null && was !== null && now > was;
    };
    // Poll count is bounded as well as the clock, so an instant
    // waitForTimeout can never spin the window.
    let polls = 0;
    const maxPolls = Math.ceil(ms / 600) + 2;
    while (Date.now() < deadline && polls++ < maxPolls) {
      const st = await this.page.evaluate(() => {
        const vis = (el) => {
          if (!el) return false;
          try { if (el.getClientRects) return el.getClientRects().length > 0; } catch (_) { /* below */ }
          return el.offsetParent !== null;
        };
        const toasts = [];
        document.querySelectorAll('.jq-toast-single').forEach((t) => {
          if (!vis(t)) return;
          const txt = (t.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 160);
          if (!txt) return;
          const cls = String(t.className || '');
          toasts.push({
            txt,
            err: /jq-icon-error/.test(cls) || !!(t.querySelector && t.querySelector('.jq-icon-error, .jq-icon-error-circle')),
            ok: /jq-icon-success/.test(cls) || !!(t.querySelector && t.querySelector('.jq-icon-success, .jq-icon-success-circle')),
          });
        });
        const it = document.querySelector('#otpIntervalText');
        const sb = document.querySelector('#sendOtp');
        return {
          toasts: toasts.slice(-3),
          interval: vis(it),
          intervalText: it ? (it.innerText || '').trim().slice(0, 48) : '',
          sendHidden: !!(sb && !vis(sb)),
        };
      }).catch(() => ({ toasts: [], interval: false, intervalText: '', sendHidden: false }));
      last = st;
      for (const t of (st.toasts || [])) {
        if (before && beforeToasts.includes(t.txt)) continue;
        if (!freshToasts.some((x) => x.txt === t.txt)) freshToasts.push(t);
      }
      // Error FIRST: a fresh error toast beside a fresh-looking
      // countdown (the page can start one on click) is the site
      // refusing — never a send.
      const bad = freshToasts.find((t) => t.err);
      if (bad) return { ok: false, reason: `সাইটের বার্তা: ${bad.txt}` };
      const good = freshToasts.find((t) => t.ok);
      if (freshInterval(st) || good) {
        return { ok: true, note: good ? good.txt : '' };
      }
      await this.page.waitForTimeout(600);
    }
    console.log('OTP-EVIDENCE-TIMEOUT:', scrubLogText(JSON.stringify(last)));
    const kept = freshToasts[0] || (last.toasts || [])[0];
    return {
      ok: false,
      reason: kept ? `সাইটের বার্তা: ${kept.txt}` : 'সাইট কোড পাঠানোর নিশ্চিত প্রমাণ দেয়নি — নম্বর দেখে আবার চেষ্টা করুন',
    };
  }

  // ── SUBMIT-NETWORK-CONFIRM bridges (2026-12-22) ──
  // User rule: even when BDRIS gives an error, our site should
  // still get the submission taken — for the errors that are the
  // SITE/session/seating failing, never by forcing a substantive
  // rejection or changing one true value. Every bridge below is
  // bounded, named in S4OTP-OUTCOME, and only ever runs when the
  // network tap proves the application POST has not landed (or was
  // answered with an explicit recoverable rejection).

  // Nothing was sent: find out why on the page itself and re-seat
  // exactly what did not seat — declaration, the CHOSEN relation,
  // the filer's name, the exact phone, and the established
  // single-name / backtick-dot logics when the site's own
  // validateForm() is the blocker. Returns what it found; the
  // caller decides the one re-click.
  async _submitReseatBridge({ data = {}, fd = {}, cinnos = [], preClick = false } = {}) {
    const notes = [];
    let withCinno = true;
    // EMPTY-FIELD (2026-12-22 live): three submit clicks, zero
    // verify/POST requests, reason "অনুগ্রহ করে ঘরটি পূরণ করুন!"
    // then the declaration INSTRUCTION as reason. The bridge
    // re-seated blindly: attestation/relation/phone return values
    // were discarded and fieldErrs dropped, so the same empty ঘর
    // was clicked three times over ~140s and never named. Now
    // every seat is read back and an unseated ঘর returns as a
    // named failure; unknown (null) never blocks a good filing.
    let attest = null;
    try { attest = await this._ensureDocsAttestation({
      wantRelation: relationSiteValue(data.relation || (fd.s3 && fd.s3.relation)) || null,
      otherRelation: isOtherPersonRelation(data.relation),
      applicantNameFallback: applicantNameTransit(data),
    }); notes.push('attestation'); } catch { /* probe below decides */ }
    const phone = (data.s4prep && data.s4prep.phone) || data.phone || '';
    let phoneExact = null;
    if (phone) {
      phoneExact = await this._ensureExactPhone(phone).catch(() => ({ ok: false }));
      if (phoneExact && phoneExact.ok) notes.push('phone-exact');
    }
    let probe = await this._validateFormProbe().catch(() => ({ valid: null, errs: [], fieldErrs: [] }));
    if (!preClick && probe.valid === false && fd.singleName && !fd.gatePassedNames) {
      // Same established bridge as prep/submit-restore: the joined
      // record name stays single, only the gate field is filled.
      await fillDoubledLast(this.page, fd.s1 || {}, fd.singleName).catch(() => {});
      await relaxEmptyLast(this.page, fd.singleName).catch(() => {});
      notes.push('single-name');
      probe = await this._validateFormProbe().catch(() => probe);
    }
    if (!preClick && probe.valid === false && cinnos.length) {
      withCinno = false; // mark-free site form; draft keeps the exact name
      notes.push('cinno-mark-free');
      await applyCinnos(this.page, cinnos, false).catch(() => {});
      probe = await this._validateFormProbe().catch(() => probe);
    }
    // Documents presence where the page exposes it; absence of a
    // recognisable list proves nothing and never blocks.
    let docsPresent = null;
    const docsExpected = (Array.isArray(data.docs) && data.docs.length)
      || (fd.s3 && Array.isArray(fd.s3.docs) && fd.s3.docs.length) || 0;
    if (docsExpected && typeof this._uploadedDocTypes === 'function') {
      const seen = await this._uploadedDocTypes().catch(() => null);
      if (seen && (seen.rowCount > 0 || seen.attachmentsHidden > 0)) docsPresent = true;
    }
    const failures = [];
    if (attest && attest.declaration === false) {
      failures.push({ field: 'ঘোষণা', reason: 'ঘোষণা — টিক দেওয়া হয়নি, ঘরটি পূরণ করুন' });
    }
    if (attest && attest.relationExact === false) {
      failures.push({ field: 'সম্পর্ক', reason: 'সম্পর্ক — বেছে নেওয়া সম্পর্কটি সাইটের ঘরে বসেনি, ঘরটি পূরণ করুন' });
    }
    if (attest && attest.namePresent && !attest.nameFilled) {
      failures.push({ field: 'আবেদনকারীর নাম', reason: 'আবেদনকারীর নাম — ঘরটি পূরণ করুন' });
    }
    if (phoneExact && !phoneExact.ok && !phoneExact.missing) {
      failures.push({ field: 'মোবাইল নম্বর', reason: cleanSentence(phoneExact.reason || 'মোবাইল নম্বর — ঘরটি পূরণ করুন', 200) });
    }
    if (probe.valid === false) {
      const named = namedSubmitFieldFailure(probe.fieldErrs, probe.errs);
      // Pre-click, name-shape validation belongs to the established
      // single-name/cinno bridges after the click, not a hard stop.
      const nameBridge = preClick && named
        && /নাম|name|অক্ষর/i.test(`${named.field} ${named.reason}`)
        && (cinnos.length || (fd.singleName && !fd.gatePassedNames));
      if (named && !nameBridge
          && !failures.some((f) => normalizeSubmitErr(f.reason) === normalizeSubmitErr(named.reason))) {
        failures.push(named);
      }
    }
    const errs = (probe.errs || [])
      .filter((t) => !isSubmitConfirmWarning(t) && !isDuplicateRecordText(t))
      .map((t) => cleanSentence(t)).filter(Boolean).slice(0, 3);
    return { withCinno, notes, valid: probe.valid, errs,
      fieldErrs: probe.fieldErrs || [], failures,
      failedField: failures.length ? failures[0].field : null,
      namedReason: failures.length ? failures[0].reason : '',
      proof: { declaration: attest ? attest.declaration : null,
        relationExact: attest ? (attest.relationExact ?? null) : null,
        nameFilled: attest ? !!attest.nameFilled : null,
        phoneExact: phoneExact ? !!phoneExact.ok : null, docsPresent } };
  }

  // Session/CSRF/blank/dead page, or a POST the site answered by
  // refusing the session or the seating: rebuild the EXACT draft
  // through the existing replay machinery (same step methods, exact
  // documents and types, ward/geo matchers, docs re-upload — never
  // a second implementation), re-seat the contact, and hand back
  // only if the code field is really there. No code is re-sent
  // here: the code the user already holds is typed by the caller,
  // and if the site will not show the field without a new send,
  // that is said plainly instead of guessed around.
  async _replayForSubmit(data = {}, { fresh = false } = {}) {
    const ctx = { ...data,
      docs: (Array.isArray(data.docs) && data.docs.length) ? data.docs : ((data.s3 && data.s3.docs) || []),
      relation: data.relation || (data.s3 && data.s3.relation),
      other: data.other || (data.s3 && data.s3.other) };
    if (!ctx.s1 || !Object.keys(ctx.s1).length) {
      return { ok: false, reason: 'খসড়ার তথ্য এই চেষ্টায় হাতে নেই — খসড়া খুলে আবার জমা দিন, তথ্য অক্ষত আছে' };
    }
    let replay = null;
    if (fresh) {
      replay = await this._freshReplayToContact(ctx);
    } else {
      const det = await this._detectSiteStep().catch(() => ({ step: 0 }));
      replay = (det.step === 6)
        ? await this._freshReplayToContact(ctx)
        : await this._replayToContact(det.step || 0, ctx);
      if (!replay.ok && this._isPageMissingFailure(replay)) replay = await this._freshReplayToContact(ctx);
    }
    if (!replay || !replay.ok) {
      return { ok: false, reason: cleanSentence((replay && replay.reason) || 'সরকারি সাইটে তথ্য আবার বসানো যায়নি — খসড়া অক্ষত আছে, কিছুক্ষণ পর আবার জমা দিন', 300) };
    }
    const email = (data.s4prep && data.s4prep.email) || data.email || '';
    if (email) await this._typeInto(['#email', 'input[name="email"]'], email, 'ইমেইল', {}).catch(() => {});
    const phone = (data.s4prep && data.s4prep.phone) || data.phone || '';
    if (phone) {
      const exact = await this._ensureExactPhone(phone).catch(() => ({ ok: false }));
      if (!exact || !exact.ok) return { ok: false, rebuilt: true, reason: (exact && exact.reason) || 'মোবাইল নম্বর হুবহু বসেনি — জমা দেওয়া হয়নি, খসড়া অক্ষত আছে' };
    }
    const otpEl = await this._waitVisible(['#otp', 'input[name="otp"]', 'input[placeholder="OTP"]'], 8000);
    if (!otpEl) {
      return { ok: false, rebuilt: true,
        reason: 'তথ্য নতুন করে বসানো হয়েছে, কিন্তু সাইট নতুন কোড ছাড়া কোডের ঘর দিচ্ছে না — আবার কোড পাঠিয়ে জমা দিন, খসড়া অক্ষত আছে' };
    }
    return { ok: true, replayed: replay.replayed || 'replay' };
  }

  // Still unknown after the network-bound wait (the POST may have
  // landed): the ENGINE keeps watching this same session for a
  // bounded few minutes instead of sending the user to a BDRIS
  // login wall. A late number completes through the same success
  // record path (token consumed once, signed proof, original
  // record, COMPLETED); silence changes nothing — money stays
  // held, the draft stays, no success is invented. Read-only
  // probes only, and it stops the moment the page is swapped.
  _startSubmitUnknownWatch({ net, data = {}, fd = {}, baselineAck = '', trace = {} } = {}) {
    const t = this._submitTiming;
    if (!t.unknownWatchMs || trace._watching) return null;
    trace._watching = true;
    const page = this.page;
    const started = Date.now();
    let stopped = false;
    let endSent = false;
    const finish = (found) => {
      stopped = true; trace._watching = false; if (net) net.detach();
      // WATCH-END (2026-12-22): the watch used to expire in silence,
      // so the screen said "খোঁজা হচ্ছে" forever — live, the user was
      // still staring at it minutes after the engine had stopped.
      if (!found && !endSent) {
        endSent = true;
        console.log('S4OTP-WATCH:', JSON.stringify({ found: false,
          stage: net ? net.stage() : null, afterMs: Date.now() - started }));
        this.emit('BOT_STATUS', { status: 'SUBMIT_WATCH_END',
          message: 'সরকারি সাইটে নম্বর পাওয়া যায়নি — খসড়া আর ধরা টাকা অক্ষত আছে।' });
      }
    };
    const tick = async () => {
      if (stopped) return;
      try {
        if (this.page !== page || Date.now() - started > t.unknownWatchMs) { finish(); return; }
        const netAck = net && net.post.ackNum && net.post.ackNum !== baselineAck ? net.post.ackNum : '';
        const domAck = netAck || await this._readLabelledAck().catch(() => '');
        const ackNum = String(netAck || (domAck && domAck !== baselineAck ? domAck : ''))
          .replace(/[০-৯]/g, (c) => String(c.charCodeAt(0) - 0x09E6));
        if (/^\d{4,20}$/.test(ackNum) && !isSubmitTokenConsumed(data._chargeToken)) {
          consumeSubmitToken(data._chargeToken);
          let originalSaved = false;
          try {
            const rec = buildOriginalRec(fd, ackNum);
            if (rec) originalSaved = this.saveOriginalRecord?.(ackNum, rec) === true;
          } catch { /* receipt still stands */ }
          console.log('S4OTP-WATCH:', JSON.stringify({ found: true, ackTail: ackNum.slice(-4),
            stage: net ? net.stage() : null, afterMs: Date.now() - started }));
          this.emit('BOT_STATUS', {
            status: 'COMPLETED', message: '🎉 BDRIS আবেদন সফলভাবে জমা হয়েছে!',
            level: 'ok', ackId: 'আবেদন নম্বর: ' + ackNum, ackNum,
            submissionProof: signApplication(this.userId, ackNum),
            chargeRef: chargeTokenRef(data._chargeToken),
            screenshot: null, pdf: null, original: originalSaved ? { appId: ackNum } : null,
          });
          finish(true);
          return;
        }
        this.emit('BOT_STATUS', { status: 'SUBMIT_WATCHING',
          message: '⏳ সরকারি সাইটে জমার ফল খোঁজা হচ্ছে — পেজটি খোলা রাখুন, আবার জমা দেবেন না…' });
      } catch { /* one bad probe never ends the watch early */ }
      if (!stopped) { const h = setTimeout(tick, Math.max(1, t.unknownWatchPollMs)); if (h.unref) h.unref(); }
    };
    const first = setTimeout(tick, Math.max(1, t.unknownWatchPollMs));
    if (first.unref) first.unref();
    return { stop: finish };
  }

  // S4OTP-OUTCOME (2026-12-22): the final submit used to be
  // journal-invisible — progress() is socket-only, so a live
  // SUBMIT_S4_OTP that failed in ~18s left NO lines between EMIT
  // and ACK, and its real reason had to be dug out of the DB.
  // Prep already had S4PREP-OUTCOME; this is the same discipline
  // for the final submit: exactly ONE outcome line per call, on
  // every exit (success, definitive, unknown, early gates and
  // exception alike), from a finally behind a guard flag. The
  // per-call trace (never instance state, so concurrent calls
  // cannot cross) carries only flags the inner submit sets as
  // they happen; the reason is scrubbed as TEXT, and the exact
  // code / charge token / phone this call carried are redacted
  // first, so no OTP, BRN or token can reach the journal even
  // inside an exception message. Phone last-4 only, as in prep.
  // Logging can never change the outcome: a log failure is
  // swallowed, the result and any exception pass through exact.
  async submitS4(data = {}) {
    const startedAt = Date.now();
    const trace = {
      exit: null, clicked: false, submitClicks: 0, clickOk: null,
      confirmSeen: false, confirmClicked: false,
      freshError: false, freshErrorCount: 0, sawSuccess: false,
      bridges: [], urlPath: null, _net: null, _watching: false, _startedAt: startedAt,
    };
    let result = null;
    let thrown = null;
    let logged = false;
    try {
      result = await this._submitS4Once(data, trace);
      return result;
    } catch (e) {
      thrown = e;
      trace.exit = 'EXCEPTION';
      throw e;
    } finally {
      if (!logged) {
        logged = true;
        try {
          const failed0 = (result && Array.isArray(result.failed) && result.failed[0]) || null;
          const safeCode = (v) => (/^[A-Z][A-Z0-9_]*$/.test(String(v || '')) ? String(v) : null);
          let reason = thrown
            ? String((thrown && thrown.message) || thrown || '')
            : String((failed0 && failed0.reason) || (result && result.message) || '');
          // Exact values this call carried, out before any scrub:
          // the code (ASCII + Bengali rendering), the charge
          // token, the full phone digits.
          const otpDigits = String(data.otp || '').replace(/\D/g, '');
          const phoneDigits = bnToArab(String(data.phone
            || (data.s4prep && data.s4prep.phone)
            || (this.contact && this.contact.phone) || '')).replace(/\D/g, '');
          const exact = [String(data._chargeToken || ''),
            otpDigits.length >= 4 ? otpDigits : '',
            otpDigits.length >= 4 ? otpDigits.replace(/\d/g, (d) => '০১২৩৪৫৬৭৮৯'[Number(d)]) : '',
            phoneDigits.length >= 7 ? phoneDigits : ''].filter(Boolean);
          for (const v of exact) reason = reason.split(v).join('•••');
          // Stage/network FIRST, reason last: live, a 300-char
          // forwarder cap cut this line at "phoneTa" and the tap's
          // whole answer was lost. The cap is fixed in the adapter;
          // this order means no future cap can eat the cause first.
          console.log('S4OTP-OUTCOME:', JSON.stringify({
            stage: trace._net && trace._net.attached ? trace._net.stage() : null,
            exit: safeCode(trace.exit)
              || safeCode(result && result.code)
              || (result && result.ok ? 'SUCCESS' : 'RETURNED_FAILURE'),
            durationMs: Date.now() - startedAt,
            submitClicks: trace.submitClicks, bridges: (trace.bridges || []).slice(0, 6),
            network: trace._net && trace._net.attached ? trace._net.summary() : null,
            urlPath: trace.urlPath || null, watching: trace._watching || undefined,
            ok: !!(result && result.ok),
            code: safeCode((result && result.code) || (failed0 && failed0.code)),
            definitive: !!(result && result.filingFailed),
            unknown: !!(result && result.submitUnknown),
            clicked: trace.clicked, clickOk: trace.clickOk,
            confirmSeen: trace.confirmSeen, confirmClicked: trace.confirmClicked,
            freshError: trace.freshError, freshErrorCount: trace.freshErrorCount,
            sawSuccess: trace.sawSuccess,
            phoneTail: phoneDigits.length >= 7 ? phoneDigits.slice(-4) : '',
            failedField: failed0 && failed0.field ? scrubLogReason(failed0.field, 60) : null,
            reason: scrubLogReason(reason, 200),
          }));
          if (trace._net && !trace._watching) trace._net.detach();
        } catch { /* journal only — never the filing */ }
      }
    }
  }

  async _submitS4Once(data = {}, trace = {}) {
    if (!this.page) {
      this.progress('❌ সংযোগ নেই — আবার চেষ্টা করুন।');
      // Proven pre-click: no page, nothing sent. Refundable only when
      // the charge token itself verifies (the gate below never ran).
      trace.exit = 'NO_PAGE';
      const noPage = { ok: false, message: '❌ সংযোগ নেই — আবার চেষ্টা করুন।' };
      return verifyChargeToken(data._chargeToken, this.userId, 'submit', getJwtSecret())
        ? definitiveSubmitFailure(data._chargeToken, this.userId, noPage) : noPage;
    }
    // C-1 fix (2026-10-15): server-side charge enforcement — frontend-এর charge
    // ছাড়া সরাসরি emit করলেও টাকা না কেটে সাবমিট হবে না।
    // Fail-CLOSED (2026-10-26, A-to-Z audit): the old `if (secret)` made
    // a missing secret silently skip the gate. That cannot happen in
    // production — backend/auth.js refuses to start without JWT_SECRET,
    // the adapter spawns this engine with the backend's full env
    // (engines/bdris-apply/index.js), and backend mints with JWT_SECRET
    // while this checks ABC_JWT_SECRET || JWT_SECRET — and free services
    // still get a minted ('free') token, so fail-closed blocks nobody
    // legitimate. verifyChargeToken already returns false on empty
    // secret, so dropping the guard is the whole change here.
    const secret = getJwtSecret();
    if (!verifyChargeToken(data._chargeToken, this.userId, 'submit', secret)) {
      trace.exit = 'CHARGE_TOKEN_UNVERIFIED';
      this.progress('❌ পেমেন্ট যাচাই হয়নি — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।');
      return {
        ok: false, blocked: true,
        message: '❌ পেমেন্ট যাচাই হয়নি — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।',
        failed: [{ field: 'পেমেন্ট', reason: 'চার্জ টোকেন যাচাই হয়নি' }],
      };
    }
    const spent = spentSubmitTokenResult(data._chargeToken, this.userId);
    if (spent) {
      trace.exit = spent.code;
      this.progress(spent.message);
      return spent;
    }
    // v1 appData-equivalent for cinno / copy-PDF / original-rec
    const fd = {
      s1: data.s1 || {}, s2: data.s2 || {}, s2b: data.s2b || {},
      s3: data.s3 || {}, s4prep: data.s4prep || {},
      singleName: data.singleName !== undefined ? data.singleName : this.singleName,
      gatePassedNames: data.gatePassedNames !== undefined ? data.gatePassedNames : this.gatePassedNames,
    };
    this.progress('🔄 কোড বসানো হচ্ছে...');
    const otp = String(data.otp || '').replace(/\D/g, '');
    // Submit-debug (2026-10-26): the old check accepted 7+ digit
    // input and typed it into the 6-digit masked OTP field, where
    // the site would truncate/reject it and fail with a generic
    // message. An OTP is exactly 6 digits — anything else is a
    // wrong user input and fails here, clearly, before any submit.
    if (otp.length !== 6) {
      trace.exit = 'OTP_LENGTH_INVALID';
      this.progress('❌ কোডটি ৬ ডিজিটের — মোবাইলে আসা পুরো কোডটি লিখুন।');
      return definitiveSubmitFailure(data._chargeToken, this.userId, { ok: false, message: '❌ কোডটি ৬ ডিজিটের — মোবাইলে আসা পুরো কোডটি লিখুন।' });
    }
    const otpSels = ['#otp', 'input[name="otp"]', 'input[placeholder="OTP"]'];
    // SUBMIT-FINAL (2026-10-30): OTP-STEP GATE — the direct
    // fallback emits bare SUBMIT_S4_OTP (frontend directSubmitAck)
    // without driving the bot page through S0–S4Prep, so the page
    // is often NOT at the OTP step (warm form page / step 1).
    // Typing blindly then fails with the misleading 'কোডের ঘর
    // পাওয়া যায়নি' even though the field is absent because the
    // STEP is absent, not because the OTP view broke (live
    // 2026-10-30 ×2, code re-entered + verified on screen). Wait
    // boundedly for the OTP step to appear (covers a slow render
    // / in-flight replay); if it never appears, fail with the
    // page STATE, never the field error — and log that state.
    // A second full replay is NOT driven from here: it would
    // re-send an already-sent code (400-unexpired) and, for a
    // BRN-free filing, cannot pass the site's parent gate.
    const otpStep = await this._ensureOtpStep(otpSels);
    if (!otpStep.ok) {
      trace.exit = 'BOT_PAGE_NOT_ON_OTP_STEP';
      this.progress(otpStep.message);
      return definitiveSubmitFailure(data._chargeToken, this.userId, { ok: false, code: 'BOT_PAGE_NOT_ON_OTP_STEP', message: otpStep.message, pageState: otpStep.pageState });
    }
    const r = await this._typeInto(otpSels, otp, 'OTP কোড', { required: true, typeCharByChar: true });
    if (!r.ok) {
      trace.exit = 'OTP_FIELD_MISSING';
      this.progress('❌ কোডের ঘর পাওয়া যায়নি — আবার চেষ্টা করুন।');
      return definitiveSubmitFailure(data._chargeToken, this.userId, { ok: false, message: '❌ কোডের ঘর পাওয়া যায়নি — আবার চেষ্টা করুন।' });
    }
    // Exact read-back before any submit click: a mask that ate a
    // digit must fail here, named — never as the site blaming the
    // user's code. One bounded retype inside the helper.
    const otpExact = await this._ensureExactOtp(otp, otpSels);
    if (!otpExact.ok) {
      trace.exit = 'OTP_READBACK_MISMATCH';
      this.progress('❌ ' + otpExact.reason);
      return definitiveSubmitFailure(data._chargeToken, this.userId, { ok: false, code: 'OTP_READBACK_MISMATCH', message: '❌ ' + otpExact.reason, failed: [{ field: 'OTP কোড', reason: otpExact.reason }] });
    }
    let btn = await this._waitVisible([
      'button:has-text("সাবমিট")', 'button[type="submit"]',
    ], 12000);
    if (!btn) {
      trace.exit = 'SUBMIT_BUTTON_MISSING';
      this.progress('❌ জমা দেওয়ার বাটন পাওয়া যায়নি — আবার চেষ্টা করুন।');
      return definitiveSubmitFailure(data._chargeToken, this.userId, { ok: false, message: '❌ জমা দেওয়ার বাটন পাওয়া যায়নি — আবার চেষ্টা করুন।' });
    }

    // SUBMIT-NETWORK-CONFIRM: tap BEFORE the first click, so
    // "nothing was sent" is a proven fact, not an absence of DOM.
    const net = tapSubmitNetwork(this.page);
    trace._net = net;
    // Automatic re-clicks (the established cinno/single/BRN
    // branches below) may only run when the network proves the
    // click sent nothing; with no tap their old DOM guards stand.
    const canRetrySubmit = async (p) => (!net.attached || net.nothingSent())
      && await this._canRetrySubmit(p, btn);

    // ═══ cinno (`) নীতি — 2026-10-11 live-verified ═══
    const cinnos = buildCinnos(fd);
    if (cinnos.length) {
      const rx = await relaxNameRules(this.page);
      console.log('S4OTP-CINNO-RELAX:', rx);
    }
    const applyCinnosLocal = async (withCinno) => applyCinnos(this.page, cinnos, withCinno);
    // SUBMIT-CONFIRM (2026-10-31): set when the pre-submit
    // confirmation warning was seen in this submitS4 call, so
    // the final failure path can name it instead of guessing an
    // OTP error. Never a success signal on its own.
    let confirmSeen = false;
    // At most ONE confirm click in this whole submit, however late
    // the modal arrives; a modal with no button yet may be retried
    // on a later poll (nothing was clicked), a clicked one never is.
    let confirmClicked = false;
    let confirmNoteShown = false;
    let confirmMissShown = false;
    let submitBlockReason = '';
    // Errors that were NOT on screen before the first click,
    // accumulated across every probe — an error toast that fades
    // during the outcome wait keeps its real text for the failure.
    let baselineErrs = null;
    // SUBMIT-HONESTY baseline: success banners / labelled number
    // already on screen BEFORE the first click can never be this
    // filing's acceptance (a stale banner used to complete a submit
    // that never landed). Snapshot once, in clickSubmit.
    let baselineSucc = null;
    let baselineAck = '';
    const freshAccumulated = [];
    const readFreshAck = async () => {
      const n = await this._readLabelledAck();
      return (n && n !== baselineAck) ? n : '';
    };
    const cleanPost = (post, preErrs) => {
      if (post && post.urlPath) trace.urlPath = post.urlPath;
      // SUBMIT-CONFIRM: the warning is never a validation error
      // and never feeds a retry branch.
      post.errs = (post.errs || []).filter((t) => !isSubmitConfirmWarning(t));
      // Normalized freshness: "check_circle Error! …0823" and the
      // bare sentence are the SAME stale line, never a fresh refusal.
      post.freshErrs = post.errs.filter((t) => !isStaleSubmitErr(t, preErrs || []));
      for (const t of post.errs) {
        if (baselineErrs && !isStaleSubmitErr(t, baselineErrs)
            && !freshAccumulated.some((x) => normalizeSubmitErr(x) === normalizeSubmitErr(t))) {
          freshAccumulated.push(t);
          trace.freshError = true; trace.freshErrorCount = freshAccumulated.length;
        }
      }
      // Fresh success only: a banner identical to the pre-click one
      // is stale; a real acceptance that reuses the same generic
      // wording is still caught by its fresh labelled number.
      if (baselineSucc) {
        post.succTexts = (post.succTexts || []).filter((t) => !baselineSucc.includes(t));
        post.succ = post.succTexts.length > 0;
      }
      return post;
    };
    // Complete THIS submit through the site's own confirm control
    // if the warning is up — called after the click AND on every
    // outcome poll, so a modal that arrives late (slow server) is
    // still confirmed, once. Never the submit button again.
    const maybeConfirm = async (post, preErrs, waitAfterMs) => {
      if (post.succ || confirmClicked) return post;
      const warn = await this._detectSubmitConfirm();
      if (!warn) return post;
      confirmSeen = true; trace.confirmSeen = true;
      if (!confirmNoteShown) {
        confirmNoteShown = true;
        this.progress('⚠ সাবমিটের আগে নিশ্চিতকরণ চাইছে — সাইটের নিশ্চিত বাটনে চাপ দেওয়া হচ্ছে…');
      }
      const confirmed = await this._confirmSubmitDialog();
      if (!confirmed) {
        if (!confirmMissShown) {
          confirmMissShown = true;
          this.progress('⚠ নিশ্চিতকরণ বার্তা এসেছে কিন্তু নিশ্চিত বাটন পাওয়া যায়নি — আসল কারণসহ জানানো হবে');
        }
        return post;
      }
      confirmClicked = true; trace.confirmClicked = true;
      if (waitAfterMs) await this.page.waitForTimeout(waitAfterMs);
      const after = cleanPost(await this._probeSubmitPost(), preErrs);
      if (after.succ) this.progress('✔ নিশ্চিতকরণের পর সাবমিট গৃহীত হয়েছে');
      return after;
    };
    // A re-click needs the exact code back on the page first (the
    // site often clears it); a mismatch blocks the re-click and
    // names itself in the final failure.
    const otpStillExact = async () => {
      const e = await this._ensureExactOtp(otp, otpSels);
      if (!e.ok) submitBlockReason = e.reason;
      return e.ok;
    };
    const clickSubmit = async (withCinno) => {
      const n = await applyCinnosLocal(withCinno);
      if (cinnos.length) console.log('CINNO-SNEAK: applied ' + n + '/' + cinnos.length + (withCinno ? ' (cinno-সহ)' : ' (cinno-বাদ)'));
      // What was already on screen BEFORE this click can never be
      // this click's fresh error (see _canRetrySubmit).
      const pre = await this._probeSubmitPost();
      const preErrs = (pre.errs || []).filter((t) => !isSubmitConfirmWarning(t));
      if (baselineErrs === null) {
        baselineErrs = preErrs;
        baselineSucc = pre.succTexts || [];
        baselineAck = await this._readLabelledAck();
      }
      if (net.attached && net.nothingSent()) confirmClicked = false; // a modal for a click that sent nothing may confirm the next
      trace.clicked = true; trace.submitClicks = (trace.submitClicks || 0) + 1;
      const _clickOk = await this._robustClick(btn, withCinno ? 'চূড়ান্ত সাবমিট' : 'চূড়ান্ত সাবমিট (cinno-বাদ)', 8000);
      trace.clickOk = typeof _clickOk === 'boolean' ? _clickOk : null;
      await this.page.waitForTimeout(2400);
      return maybeConfirm(cleanPost(await this._probeSubmitPost(), preErrs), preErrs, 2400);
    };
    // ১-নাম স্থায়ী নিয়ম: সাবমিটের ঠিক আগে শেষ-নামের ঘর খালি + রুল শিথিল —
    // join-নামও ইতিমধ্যেই এক-নাম রূপে বসানো (buildCinnos)। সাইট তবু আটকালে
    // নিচের restore-শাখা বাধ্য-পূরণ করে আবার সাবমিট করে (নাগরিক আটকাবে না)।
    if (fd.singleName && !fd.gatePassedNames) {
      const rx2 = await relaxEmptyLast(this.page, fd.singleName);
      const em = await emptyLastVisible(this.page, fd.singleName);
      console.log('S4OTP-SINGLE:', JSON.stringify({ relax: rx2, emptied: em }));
    }
    // EMPTY-FIELD pre-click read-back: declaration, chosen
    // relation, applicant name, exact phone (OTP proven above),
    // documents where exposed, and the site's own per-field
    // validation — reseated with exact draft values first. A ঘর
    // still unseated stops BEFORE any click, named; unknown
    // proof (null) never blocks. Nothing sent = proven not
    // submitted, so the signed refund proof stands.
    const preSeat = await this._submitReseatBridge({ data, fd, cinnos, preClick: true })
      .catch(() => null);
    const preFailures = preSeat && preSeat.failures
      ? preSeat.failures.filter((f) => f.kind !== 'docs') : [];
    if (preFailures.length) {
      const f0 = preFailures[0];
      trace.exit = 'SUBMIT_FIELD_UNSEATED';
      this.progress('❌ ' + f0.reason);
      return definitiveSubmitFailure(data._chargeToken, this.userId,
        { ok: false, code: 'SUBMIT_FIELD_UNSEATED', message: '❌ ' + f0.reason,
          failed: [{ field: f0.field, code: 'SUBMIT_FIELD_UNSEATED', reason: f0.reason }] });
    }
    let singleRestored = false;
    let post = await clickSubmit(true);
    if (post.succ) {
      this.progress('✔ চূড়ান্ত সাবমিট গৃহীত হয়েছে');
    } else if ((post.freshErrs || []).some(t => /অক্ষর/.test(t)) && cinnos.length
        && await canRetrySubmit(post)) {
      // সাইট cinno নামে নিচ্ছে না — নাগরিক আটকাবে না: cinno বাদ দিয়ে সাথে সাথে আবার।
      // Guarded re-click only: still on the OTP step, this click's
      // FRESH error, button enabled, exact code back on the page.
      if (await otpStillExact()) {
        this.progress('🔁 নামের dot/cinno সাইট নিচ্ছে না — চিহ্ন ছাড়া রূপে আবার পাঠানো হচ্ছে, খসড়ায় আসল নাম অপরিবর্তিত…');
        post = await clickSubmit(false);
        this.progress(post.succ ? '✔ সাবমিট গৃহীত হয়েছে (নাম সাইট-নিয়মে)' : '⚠ সাইটের উত্তর এখনো আসেনি — অপেক্ষা করা হচ্ছে…');
      }
    } else {
      this.progress('✔ চূড়ান্ত সাবমিট দেওয়া হয়েছে');
    }
    // ১-নাম restore-ফলব্যাক: খালি শেষ-নামে সাইট সাবমিট আটকালে — বাধ্য-পূরণ + আবার
    // সাবমিট (join-নাম trim থাকায় রেকর্ডে নাম একবারই থাকবে)
    if (!post.succ && !singleRestored && fd.singleName && !fd.gatePassedNames
        && (post.freshErrs || []).some(t => /আবশ্য|পূরণ|নাম|required|last/i.test(t))
        && await canRetrySubmit(post)) {
      singleRestored = true;
      if (await otpStillExact()) {
        await fillDoubledLast(this.page, fd.s1, fd.singleName);
        await relaxEmptyLast(this.page, fd.singleName);
        console.log('S4OTP-SINGLE-RESTORE-RETRY');
        post = await clickSubmit(true);
        this.progress(post.succ ? '✔ সাবমিট গৃহীত হয়েছে' : '⚠ সাইটের উত্তর এখনো আসেনি — অপেক্ষা করা হচ্ছে…');
      }
    }
    // Parent-BRN parallel branch (2026-10-29, point 8) — cinno /
    // single-name রিট্রাইগুলো ছোঁয়া হয়নি; এটা তার পাশে
    // আলাদা শাখা। সাবমিট-ভুলে ubrn/পিতা/মাতা থাকলে landed
    // মান একবার মিলিয়ে দেখি (উপস্থিতি-মাত্র লগে)। শুধু
    // ২০১৩-পূর্ব বা পারিবারিক-ভুলের ক্ষেত্রে সাইট-নিয়মের
    // নাম-মাত্র চেষ্টা (BRN ঘর খালি করে, cinno-স্নিক-সহ আবার
    // সাবমিট — নাম বদলানো হয় না); অন্য ক্ষেত্রে BRN
    // বদলানো/আবার পাঠানো নয়, সাইটের আসল ভুল-বার্তাই
    // নিচের ব্যর্থতায় ফিরবে। একই rejected সাবমিট জোর করে
    // আবার পাঠানো হয় না।
    let s4BrnNote = null;
    const s4BrnAction = parentBrnSubmitAction(post.freshErrs || [], fd.s1.dob || data.applicantDob || this.applicantDob);
    if (!post.succ && s4BrnAction && s4BrnAction !== 'surface-only'
        && await canRetrySubmit(post) && await otpStillExact()) {
      const landedF = await this._readParentLanded('father');
      const landedM = await this._readParentLanded('mother');
      console.log(`S4-PARENT-BRN-LANDED father-brn=${landedF.brn === null ? 'unknown' : (landedF.brn ? 'present' : 'empty')} mother-brn=${landedM.brn === null ? 'unknown' : (landedM.brn ? 'present' : 'empty')}`);
      const noteS4 = s4BrnAction === 'brn-exempt-names-only' ? (parentBrnExemptNote(fd.s1.dob || data.applicantDob || this.applicantDob) || PARENT_BRN_PRE2013_NOTE) : PARENT_BRN_FAMILY_NOTE;
      this.progress('🔁 পিতামাতার BRN-ভুলে সাইট-নিয়মের চেষ্টা — BRN ছাড়াই (নাম দিয়ে) আবার সাবমিট করা হচ্ছে…');
      await this._clearParentBrnFields();
      post = await clickSubmit(true);
      if (post.succ) {
        s4BrnNote = noteS4;
        this.progress('✔ সাবমিট গৃহীত হয়েছে (' + noteS4 + ')');
      } else {
        this.progress('⚠ সাইটের উত্তর এখনো আসেনি — অপেক্ষা করা হচ্ছে…');
      }
    }
    this.progress('⏳ সাইটের উত্তর আসার অপেক্ষায়...');

    // Outcome window (2026-12-18, submit-honesty): POLLED, not one
    // blind waitForSelector — every poll re-probes fresh
    // success/errors (fresh errors accumulate), confirms a late
    // modal at most once, and accepts a fresh labelled application
    // number outside the banner. 50s, not 25s: BDRIS accepting at
    // ~30s used to land after we had already blamed the user's
    // code, inviting a duplicate resubmit. Bounded poll count too;
    // visible progress keeps the frontend stuck-guard alive. An
    // EXPLICIT fresh site error is the answer, so it ends the wait
    // after a short grace instead of holding the user 50s.
    let ackText = '';
    let freshAckNum = '';
    let sawSuccess = !!post.succ;
    trace.sawSuccess = sawSuccess;
    // SUBMIT-NETWORK-CONFIRM: with the tap attached the wait is
    // bound to the NETWORK. A POST in flight is waited out (never
    // reloaded, never re-clicked, visible progress so the frontend
    // silence guard stays fed); nothing sent is repaired in this
    // same press; a recoverable site error takes its bounded
    // bridge; a substantive rejection stops with the site's own
    // sentence. Virtual waited-ms (the polls we actually slept)
    // bounds everything, so an instant test double travels minutes
    // and a real slow page can never loop.
    let terminal = null;
    if (net.attached && !sawSuccess) {
      const T = this._submitTiming;
      let waited = 0; let sinceAction = 0; let settle = 0; let lastProgress = -T.progressEveryMs;
      let reseatErrs = [];
      const used = new Set();
      // A POST-page error identical (normalized) to the pre-click
      // baseline is stale text riding the re-rendered form, never
      // this submit's refusal; fresh text still decides.
      const siteErr = () => cleanSentence(
        (net.post.errorText && !isStaleSubmitErr(net.post.errorText, baselineErrs || [])
          ? net.post.errorText : '')
        || freshAccumulated[0] || reseatErrs[0] || '', 300);
      const definitive = (reason, field) => { terminal = { kind: 'definitive', reason, field: field || null }; };
      const unknown = (reason) => { terminal = { kind: 'unknown', reason: reason || SUBMIT_UNKNOWN_BN }; };
      const reclick = async (withCinno = true) => {
        const freshBtn = await this._waitVisible(['button:has-text("সাবমিট")', 'button[type="submit"]'], 8000).catch(() => null);
        if (freshBtn) btn = freshBtn;
        if (!btn || (await this._buttonState(btn)).disabled) return false;
        if (!(await otpStillExact())) return false;
        submitBlockReason = '';
        post = await clickSubmit(withCinno);
        sinceAction = 0; settle = 0;
        return true;
      };
      const bridge = async (name, fn) => {
        if (used.has(name)) return false;
        used.add(name); trace.bridges.push(name);
        console.log('S4OTP-BRIDGE:', JSON.stringify({ bridge: name, stage: net.stage() }));
        return !!(await fn());
      };
      const replayBridge = async (fresh) => {
        this.progress('🔄 সরকারি সাইটে সমস্যা হয়েছে — আপনার থাকা তথ্যই আবার বসিয়ে এই চাপেই জমা দেওয়া হচ্ছে…');
        const r = await this._replayForSubmit(data, { fresh });
        net.reattach(this.page);
        if (!r.ok) { definitive(r.reason); return false; }
        net.newAttempt();
        return reclick(true);
      };
      while (!sawSuccess && !terminal) {
        if (net.post.ackNum && net.post.ackNum !== baselineAck) {
          sawSuccess = true; trace.sawSuccess = true;
          freshAckNum = net.post.ackNum; ackText = 'আবেদন নম্বর: ' + freshAckNum; break;
        }
        if (post.succ) { sawSuccess = true; trace.sawSuccess = true; break; }
        // Real clock too: a long replay plus a slow POST must still
        // end inside the 600s op (receipt/watch, never a timeout
        // that destroys the session under a landed filing).
        if (waited >= T.maxWaitMs || Date.now() - (trace._startedAt || Date.now()) > 520000) {
          if (net.postSent()) unknown();
          else definitive(siteErr() || 'সরকারি সাইট জমার অনুরোধ নেয়নি — আবেদন জমা হয়নি, খসড়া অক্ষত আছে; কিছুক্ষণ পর আবার জমা দিন');
          break;
        }
        await this.page.waitForTimeout(T.pollMs).catch(() => {});
        waited += T.pollMs; sinceAction += T.pollMs;
        post = cleanPost(await this._probeSubmitPost(), baselineErrs || []);
        post = await maybeConfirm(post, baselineErrs || [], 0);
        const labelled = await readFreshAck();
        if (labelled) { sawSuccess = true; trace.sawSuccess = true; freshAckNum = labelled; ackText = 'আবেদন নম্বর: ' + labelled; break; }
        if (post.succ || (net.post.ackNum && net.post.ackNum !== baselineAck)) continue;
        const stage = net.stage();
        if (waited - lastProgress >= T.progressEveryMs) {
          lastProgress = waited;
          this.progress(stage === 'post_in_flight'
            ? '⏳ আবেদন সরকারি সাইটে যাচ্ছে — সার্ভার ধীর, পেজ বন্ধ করবেন না, আবার চাপবেন না…'
            : '⏳ সরকারি সাইটের উত্তর আসার অপেক্ষায় — পেজ বন্ধ করবেন না, আবার চাপবেন না…');
        }
        if (stage === 'no_verify_request') {
          // The click sent NOTHING (the live 53s case): proven not
          // submitted, so repair is safe and owed in this press.
          if (sinceAction < T.noRequestMs) continue;
          if (!used.has('reseat')) {
            await bridge('reseat', async () => {
              this.progress('🔄 সাইট জমা নেয়নি — যা বসেনি তা হুবহু বসিয়ে এই চাপেই আবার দেওয়া হচ্ছে…');
              const r = await this._submitReseatBridge({ data, fd, cinnos });
              reseatErrs = r.errs || [];
              // Same validation after reseat: naming the ঘর ends
              // it — no replay/reclick loop over one empty field.
              const hardFail = r.failures && r.failures.find((f) => f.kind !== 'docs');
              if (hardFail) { definitive(hardFail.reason, hardFail.field); return false; }
              if (r.failures && r.failures.length) return false; // docs: replay re-uploads exact files
              return reclick(r.withCinno);
            });
          } else if (!used.has('replay')) {
            await bridge('replay', () => replayBridge(false));
          } else {
            definitive(siteErr() || 'সরকারি সাইট জমার অনুরোধ নেয়নি — আবেদন জমা হয়নি, খসড়া অক্ষত আছে; কিছুক্ষণ পর আবার জমা দিন');
          }
        } else if (stage === 'verify_in_flight' || stage === 'post_in_flight') {
          continue; // travelling: wait it out, touch nothing
        } else if (stage === 'verify_rejected' || stage === 'verify_failed') {
          const status = net.verify.status;
          const cls = classifySubmitError(siteErr(), status);
          if (cls === 'cap') {
            definitive('এই মোবাইল নম্বরে আজকের কোডের সীমা শেষ — অন্য একটি মোবাইল নম্বর দিয়ে কোড পাঠান, খসড়া অক্ষত আছে');
          } else if (net.verifyEverOk) {
            definitive('কোড যাচাই হলেও সাইট আবেদন পাঠায়নি — আবেদন জমা হয়নি, নতুন কোডে আবার জমা দিন');
          } else if (cls === 'session' && !used.has('replay')) {
            await bridge('replay', () => replayBridge(true));
          } else if (cls === 'reseat' && !used.has('reseat')) {
            // Formatting/seating refusal, no POST landed: re-seat
            // the exact data (mark-free name form included) once.
            await bridge('reseat', async () => {
              const r = await this._submitReseatBridge({ data, fd, cinnos });
              reseatErrs = r.errs || reseatErrs;
              const hardFail = r.failures && r.failures.find((f) => f.kind !== 'docs');
              if (hardFail) { definitive(hardFail.reason, hardFail.field); return false; }
              if (r.failures && r.failures.length) return false; // docs: replay re-uploads exact files
              return reclick(r.withCinno);
            });
          } else if ((stage === 'verify_failed' || (status && status >= 500)) && !used.has('transient-verify')) {
            await bridge('transient-verify', async () => {
              this.progress('🔄 সরকারি সার্ভার সাময়িক সমস্যা দিয়েছে — একটু থেমে এই চাপেই আবার জমা দেওয়া হচ্ছে…');
              await this.page.waitForTimeout(T.transientDelayMs).catch(() => {});
              waited += T.transientDelayMs;
              return reclick(true);
            });
          } else if (stage === 'verify_failed' && !used.has('replay')) {
            await bridge('replay', () => replayBridge(true));
          } else {
            definitive(siteErr() || (stage === 'verify_failed'
              ? 'সরকারি সাইটে সংযোগ ছিঁড়ে গেছে — আবেদন জমা হয়নি, খসড়া অক্ষত আছে; কিছুক্ষণ পর আবার জমা দিন'
              : 'কোডটি সাইট গ্রহণ করেনি — মোবাইলে আসা সর্বশেষ কোডটি বসিয়ে আবার জমা দিন'));
          }
        } else if (stage === 'verify_ok_no_post') {
          // Code accepted, application never sent. The POST is
          // PROVEN absent, so one careful completion click cannot
          // duplicate; if the spent code is then refused, that exit
          // is named honestly above (verifyEverOk), never blamed.
          if (sinceAction < T.verifyPostGraceMs) continue;
          if (!used.has('verify-ok-complete')) {
            await bridge('verify-ok-complete', async () => {
              this.progress('🔄 কোড যাচাই হয়েছে, জমাটি শেষ করা হচ্ছে…');
              const r = await this._submitReseatBridge({ data, fd, cinnos });
              reseatErrs = r.errs || reseatErrs;
              const hardFail = r.failures && r.failures.find((f) => f.kind !== 'docs');
              if (hardFail) { definitive(hardFail.reason, hardFail.field); return false; }
              if (r.failures && r.failures.length) return false; // docs: replay re-uploads exact files
              return reclick(r.withCinno);
            });
            if (!terminal && net.stage() === 'verify_ok_no_post' && sinceAction === 0) continue;
          } else {
            definitive('কোড যাচাই হলেও সাইট আবেদন পাঠায়নি — আবেদন জমা হয়নি, নতুন কোডে আবার জমা দিন');
          }
        } else if (stage === 'post_failed') {
          unknown(); // the POST left; it may have landed — watch, never re-send
        } else if (stage === 'post_response') {
          if (net.post.successPhrase || net.post.printLink) { sawSuccess = true; trace.sawSuccess = true; break; }
          const status = net.post.status;
          const err = siteErr();
          const cls = classifySubmitError(err, status);
          if (status && status >= 500) {
            unknown(); // a 5xx can follow a saved record
          } else if (cls === 'cap') {
            definitive('এই মোবাইল নম্বরে আজকের কোডের সীমা শেষ — অন্য একটি মোবাইল নম্বর দিয়ে কোড পাঠান, খসড়া অক্ষত আছে');
          } else if ((cls === 'session' || cls === 'reseat') && !used.has('replay')) {
            // Explicit recoverable refusal: the site answered and
            // did not take it, so rebuilding the exact draft once
            // cannot duplicate a filing.
            await bridge('replay', () => replayBridge(cls === 'session'));
          } else if (err) {
            definitive(err); // duplicate / substantive / unrecognised explicit refusal: the site's own sentence
          } else if (settle < T.postSettleMs) {
            settle += T.pollMs; // success shape may still be rendering
          } else {
            unknown();
          }
        }
      }
    }
    if (!net.attached) {
      let deadline = Date.now() + 50000;
      let polls = 0;
      let maxPolls = 88;
      let confirmExtended = false;
      let freshErrPolls = 0;
      // Only THIS click's answer ends the wait early: an error the
      // last click itself produced, or one arriving during the poll.
      // An earlier retry's error (cinno/single/BRN) must never cut
      // short a slow acceptance of the click that followed it.
      const errAtStart = (post.freshErrs || []).length > 0;
      const accumulatedAtStart = freshAccumulated.length;
      while (!sawSuccess && Date.now() < deadline && polls++ < maxPolls) {
        await this.page.waitForTimeout(600);
        post = cleanPost(await this._probeSubmitPost(), baselineErrs || []);
        post = await maybeConfirm(post, baselineErrs || [], 0);
        // A modal confirmed near the end of the window gets one
        // bounded extension for the server's answer — otherwise a
        // just-confirmed filing would be reported unknown.
        if (confirmClicked && !confirmExtended) {
          confirmExtended = true;
          deadline = Math.max(deadline, Date.now() + 25000);
          maxPolls += 42;
        }
        if (post.succ) { sawSuccess = true; trace.sawSuccess = true; break; }
        const labelled = await readFreshAck();
        if (labelled) { sawSuccess = true; trace.sawSuccess = true; freshAckNum = labelled; ackText = 'আবেদন নম্বর: ' + labelled; break; }
        if ((errAtStart || freshAccumulated.length > accumulatedAtStart) && ++freshErrPolls >= 5) break;
        if (polls % 16 === 0) this.progress('⏳ সাইটের উত্তর এখনো আসেনি — অপেক্ষা করা হচ্ছে, আবার চাপবেন না…');
      }
    }
    if (sawSuccess && !ackText) {
      ackText = await this.page.evaluate(() => {
        const sels = ['.alert-success', '.success-message', '#applicationId', '[id*="trackingId"]'];
        for (const sel of sels) {
          const el = document.querySelector(sel);
          const value = el?.innerText?.trim();
          if (!value) continue;
          if ((sel === '#applicationId' || sel === '[id*="trackingId"]')
              && /^[\d\u09E6-\u09EF]{4,20}$/.test(value)) return 'আবেদন নম্বর: ' + value;
          return value;
        }
        return '';
      }).catch(() => '');
      // The first banner in the DOM may be the stale pre-click one:
      // its text/number is never this filing's receipt.
      const normAck = String(ackText || '').trim().replace(/\s+/g, ' ').slice(0, 200);
      if ((baselineSucc || []).includes(normAck)
          || (baselineAck && labelledAckNumber(ackText) === baselineAck)) ackText = '';
    }

    // লাইভ 2026-10-11: সাফল্যের banner-এ নম্বর থাকে না — নম্বর থাকে নিচের প্যানেলে
    // ("আবেদনপত্র নম্বর : 265370215")। Whole-page text requires the
    // label because it can also contain BRNs. A number panel that
    // renders LATE gets one bounded extra poll (15s); the fresh
    // labelled panel number is authoritative over banner text.
    if (sawSuccess && !freshAckNum) {
      const deadline = Date.now() + 15000;
      let polls = 0;
      freshAckNum = await readFreshAck();
      while (!freshAckNum && !labelledAckNumber(ackText)
          && Date.now() < deadline && polls++ < 26) {
        await this.page.waitForTimeout(600);
        freshAckNum = await readFreshAck();
      }
      if (freshAckNum && labelledAckNumber(ackText) !== freshAckNum) {
        ackText = (ackText && !labelledAckNumber(ackText) ? ackText + ' — ' : '')
          + 'আবেদন নম্বর: ' + freshAckNum;
      }
    }
    const ackNum = String(freshAckNum || labelledAckNumber(ackText) || '')
      .replace(/[\u09E6-\u09EF]/g, (c) => String(c.charCodeAt(0) - 0x09E6));

    // SUBMIT-HONESTY (audit item 2). Three honest outcomes only:
    //  (1) explicit site error / unconfirmed warning -> that real
    //      reason (a wrong code BDRIS names stays named);
    //  (2) silence, or success wording with NO real number ->
    //      SUBMIT_OUTCOME_UNKNOWN: not code blame, not failure, not
    //      DONE, no invented number, charge token NOT consumed,
    //      draft kept by the frontend as submitted-unknown. There
    //      is no safe anonymous existence check in this session
    //      (the labelled number above was the last in-page proof);
    //      the site's own account status view is the check path;
    //  (3) fresh success + real labelled number -> DONE below.
    if (!sawSuccess || !/^\d{4,20}$/.test(ackNum)) {
      // SUBMIT-NETWORK-CONFIRM terminal: definitive only when the
      // tap PROVED the POST never landed or was explicitly refused
      // (that, and only that, carries the signed refund proof);
      // unknown only when a POST may have landed, and then the
      // engine watches this session instead of handing the user a
      // login wall. One direct Bengali reason, no codes or wrappers.
      if (terminal && !sawSuccess) {
        if (terminal.kind === 'definitive') {
          this.progress('❌ ' + terminal.reason);
          trace.exit = 'DEFINITIVE_FAILURE';
          return definitiveSubmitFailure(data._chargeToken, this.userId,
            { ok: false, message: '❌ ' + terminal.reason,
              failed: [{ field: terminal.field || 'চূড়ান্ত সাবমিট', reason: terminal.reason }] });
        }
        this._startSubmitUnknownWatch({ net, data, fd, baselineAck, trace });
        this.progress('⚠️ ' + terminal.reason);
        trace.exit = 'SUBMIT_OUTCOME_UNKNOWN';
        return { ok: false, code: 'SUBMIT_OUTCOME_UNKNOWN', submitUnknown: true, watching: true,
          message: '⚠️ ' + terminal.reason,
          failed: [{ field: 'চূড়ান্ত সাবমিট', code: 'SUBMIT_OUTCOME_UNKNOWN', reason: terminal.reason }] };
      }
      if (!sawSuccess) {
        const perr = cleanPost(await this._probeSubmitPost(), baselineErrs || []);
        const why = submitBlockReason || freshAccumulated[0] || (perr.errs || [])[0]
          || (confirmSeen && !confirmClicked
            ? 'সাবমিটের নিশ্চিতকরণ বার্তা এসেছে কিন্তু নিশ্চিত করা যায়নি — আবার চেষ্টা করুন' : '');
        if (why) {
          this.progress('❌ ' + why);
          const rejected = { ok: false, message: '❌ ' + why, failed: [{ field: 'চূড়ান্ত সাবমিট', reason: why }] };
          // Refund proof ONLY on this click's own answer: a fresh BDRIS
          // rejection (wrong/expired code named by the site included),
          // a re-click blocked after such an error, or a confirmation
          // that was never confirmed. A merely STALE pre-click error
          // (perr.errs fallback) proves nothing about this submit, so
          // it stays unproven — recorded, held, never refunded.
          const proven = !!(submitBlockReason || freshAccumulated.length
            || (confirmSeen && !confirmClicked));
          trace.exit = proven ? 'DEFINITIVE_FAILURE' : 'UNPROVEN_FAILURE';
          return proven ? definitiveSubmitFailure(data._chargeToken, this.userId, rejected) : rejected;
        }
      }
      const why = sawSuccess
        ? 'সাইট সাফল্যের বার্তা দেখিয়েছে কিন্তু আবেদন নম্বর পাওয়া যায়নি — নম্বর ছাড়া জমা নিশ্চিত বলা যায় না। ' + SUBMIT_UNKNOWN_BN
        : SUBMIT_UNKNOWN_BN;
      if (net.attached) this._startSubmitUnknownWatch({ net, data, fd, baselineAck, trace });
      this.progress('⚠️ ' + why);
      trace.exit = 'SUBMIT_OUTCOME_UNKNOWN';
      return {
        ok: false, code: 'SUBMIT_OUTCOME_UNKNOWN', submitUnknown: true, watching: net.attached || undefined,
        message: '⚠️ ' + why,
        failed: [{ field: 'চূড়ান্ত সাবমিট', code: 'SUBMIT_OUTCOME_UNKNOWN', reason: why }],
      };
    }

    // ALL-BUGS (c): the success banner must show the MOMENT the
    // site accepts — never after screenshot + PDF capture (which
    // can cost 15s + 10s + 25s + copy-PDF generation, the exact
    // delay users reported). Emit COMPLETED at once with the ack;
    // the attachments follow on COMPLETED_ATTACHMENTS and the
    // frontend merges them into the already-shown DONE page.
    // Charge token: consumed here — the clean success point is
    // site acceptance (sawSuccess + ack above), unchanged.
    consumeSubmitToken(data._chargeToken); // only fresh success + real labelled number reaches here
    const submissionProof = signApplication(this.userId, ackNum);
    let originalRec = null;
    let originalSaved = false;
    try {
      originalRec = buildOriginalRec(fd, ackNum);
      if (originalRec) originalSaved = this.saveOriginalRecord?.(ackNum, originalRec) === true;
    } catch { /* The final completion still has a chance to save the record. */ }
    this.emit('BOT_STATUS', {
      status: 'COMPLETED', message: '🎉 BDRIS আবেদন সফলভাবে জমা হয়েছে!',
      level: 'ok', ackId: ackText || 'BDRIS পোর্টালে সফলভাবে জমা হয়েছে.',
      ackNum, submissionProof, chargeRef: chargeTokenRef(data._chargeToken),
      screenshot: null, pdf: null, original: originalSaved ? { appId: ackNum } : null,
      attachmentsPending: true,
      brnNote: s4BrnNote || undefined,
    });

    let screenshot = null;
    try {
      const buf = await this.page.screenshot({ fullPage: false, timeout: 15000 });
      screenshot = 'data:image/png;base64,' + buf.toString('base64');
    } catch (e) { console.warn('Screenshot failed:', scrubLogText(e.message, 80)); }

    // one-click main-copy PDF: সাফল্যের পেজে PDF/ডাউনলোড বাটন খুঁজে ধরা
    let pdf = null;
    try {
      const dlBtn = await this._waitVisible([
        'a:has-text("PDF")', 'button:has-text("PDF")',
        'a:has-text("ডাউনলোড")', 'button:has-text("ডাউনলোড")',
        'a:has-text("Download")', 'button:has-text("Download")',
        'a[href$=".pdf"]',
        // লাইভ 2026-10-11: সাফল্যের পাতায় "আবেদনপত্র প্রিন্ট" (=প্রিন্ট) বাটনই আসল
        // PDF-এর রাস্তা — download event আসে birth_application_print.pdf নামে
        'button:has-text("প্রিন্ট")', 'a:has-text("প্রিন্ট")',
      ], 10000);
      if (dlBtn) {
        this.progress('📥 আবেদনের PDF কপি ডাউনলোড হচ্ছে...');
        const dlPromise = this.page.waitForEvent('download', { timeout: 25000 }).catch(() => null);
        await dlBtn.click().catch(() => {});
        const dl = await dlPromise;
        if (dl) {
          const dp = await dl.path().catch(() => null);
          if (dp) {
            const buf = fs.readFileSync(dp);
            const pdfName = (dl.suggestedFilename() || 'bdris-application.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
            try {
              const ddir = path.join(__dirname, 'downloads');
              fs.mkdirSync(ddir, { recursive: true });
              fs.writeFileSync(path.join(ddir, Date.now() + '-' + pdfName), buf);
            } catch { /* সংরক্ষণ ঐচ্ছিক */ }
            pdf = { name: pdfName, base64: buf.toString('base64') };
            this.progress('✔ আবেদনের PDF কপি পাওয়া গেছে');
          }
        }
      } else {
        this.progress('⊘ এই পেজে PDF ডাউনলোড বাটন পাওয়া যায়নি');
      }
    } catch (e) { console.warn('PDF capture:', scrubLogText(e.message, 80)); }

    if (pdf && !isValidPdf(Buffer.from(pdf.base64, 'base64'))) {
      this.progress('⚠️ সাইট থেকে সম্পূর্ণ PDF পাওয়া যায়নি');
      pdf = null;
    }

    // ALL-BUGS (c): attachments for the already-shown banner —
    // never a second DONE. The legacy handler also re-emits
    // COMPLETED with these attachments; the frontend dedupes by
    // ackId, so both paths converge on a merge, never a double.
    // (Charge token already consumed at the clean success point
    // above, right after site acceptance — unchanged semantics.)
    if (screenshot || pdf) {
      this.emit('BOT_STATUS', {
        status: 'COMPLETED_ATTACHMENTS',
        ackId: ackText || 'BDRIS পোর্টালে সফলভাবে জমা হয়েছে.', ackNum,
        screenshot: screenshot || null,
        pdf: pdf ? { name: pdf.name, base64: pdf.base64 } : null,
      });
    }

    trace.exit = 'SUCCESS'; trace.sawSuccess = true;
    return {
      ok: true, completed: true, step: 7, blocked: false,
      message: '🎉 BDRIS আবেদন সফলভাবে জমা হয়েছে!',
      ackId: ackText, ackNum, submissionProof, chargeRef: chargeTokenRef(data._chargeToken), screenshot,
      pdf: pdf ? { name: pdf.name, bytes: pdf.base64.length } : null,
      originalRec, originalSaved,
      failed: [],
      brnNote: s4BrnNote || undefined,
    };
  }
  // ═══════════════════════════════════════════════════════════════
  // v1 private helpers — copied faithfully from engines/bdris-apply/server.js
  // (selectors, timing, workarounds unchanged)
  // ═══════════════════════════════════════════════════════════════

  // union selector-এ সবসময় প্রথম VISIBLE element (hidden ডুপ্লিকেট এড়াতে)
  async _waitVisible(selectors, timeout = 12000) {
    const list = Array.isArray(selectors)
      ? selectors
      : selectors.split(/,(?![^(]*\))/).map(s => s.trim()).filter(Boolean);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (const sel of list) {
        let n = 0;
        try { n = await this.page.locator(sel).count(); } catch { n = 0; }
        for (let i = 0; i < n; i++) {
          const el = this.page.locator(sel).nth(i);
          try { if (await el.isVisible()) return el; } catch { /* next */ }
        }
      }
      // A closed/crashed page rejects waitForTimeout — that is a
      // dead session to recover from, never an exception that
      // kills the whole code-send with a generic executor error.
      try { await this.page.waitForTimeout(350); } catch { return null; }
    }
    return null;
  }

  // SUBMIT-FINAL (2026-10-30): OTP-step gate for submitS4.
  // Returns {ok:true} when an OTP field is visible, else a
  // distinct page-state failure — never the misleading field
  // error. The state carries URL PATH only (query/hash
  // stripped — a query could carry personal data), a site flag,
  // a form flag, a plain-language step hint, and visible
  // control descriptors (tag/type/id/name only, same discipline
  // as _visibleFirstStepControls — values and text are never
  // read). The state is logged (S4OTP-PAGE-STATE) so the next
  // live filing's bot page state is provable from the journal.
  async _ensureOtpStep(otpSels) {
    let el = null;
    try { el = await this._waitVisible(otpSels, 8000); } catch { el = null; }
    if (el) return { ok: true };
    const pageState = await this._otpPageState();
    console.log('S4OTP-PAGE-STATE:', JSON.stringify(pageState));
    return {
      ok: false,
      code: 'BOT_PAGE_NOT_ON_OTP_STEP',
      pageState,
      // ALL-BUGS (h): the old message ended "try the direct path
      // again" — a loop back into the failing path. The true
      // recovery is a fresh bot-path send (the typed code belongs
      // to a different send and can never submit here); the
      // frontend branches on the code above, never on wording.
      message: `❌ বটের পেজ OTP ধাপে নেই (${pageState.hint}${pageState.url ? `, পেজ: ${pageState.url}` : ''}) — এই কোড দিয়ে জমা হবে না; বটের পথে আবার কোড পাঠিয়ে জমা দিন।`,
    };
  }

  // SUBMIT-CONFIRM (2026-10-31): the pre-submit confirmation
  // warning. After the final submit click, BDRIS shows a
  // confirmation checkpoint (the warning text above) and waits
  // for the applicant to confirm — it is NOT a validation error
  // and must never be reported as one. _detectSubmitConfirm
  // reads visible BODY text (the warning can live in a modal,
  // an alert-info, or a toast — never only in the error
  // selectors), so the shape of its container does not matter.
  // Returns the warning text, or null when absent.
  async _detectSubmitConfirm() {
    try {
      const body = await this.page.evaluate(() => (document.body ? (document.body.innerText || '') : ''));
      const flat = String(body || '').replace(/\s+/g, ' ');
      if (!isSubmitConfirmWarning(flat)) return null;
      const i = flat.indexOf(SUBMIT_CONFIRM_CORE);
      return flat.slice(Math.max(0, i - 20), i + SUBMIT_CONFIRM_CORE.length + 60).trim();
    } catch { return null; }
  }

  // SUBMIT-CONFIRM (2026-10-31): click the site's OWN confirm /
  // accept control for the warning above, and nothing else.
  // Scoped first: a button inside the warning's container
  // (dialog / modal / alert), then a visible global confirm
  // button. Cancel / close controls (বাতিল, বন্ধ, Cancel, না)
  // are never clicked. Returns true only when a confirm control
  // was actually clicked — this click COMPLETES the already-sent
  // submit, it is never a second submit: the submit button is
  // never touched here. At most one button, once per call.
  async _confirmSubmitDialog() {
    try {
      return await this.page.evaluate(() => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const CORE = 'আবেদনপত্রটি সাবমিট করার পূর্বে সকল তথ্য ঠিক আছে কিনা দেখে নিন';
        const vis = (el) => !!(el && (el.offsetParent !== null || el.getClientRects().length));
        const clean = (t) => norm(t).replace(/[![।.]+$/, '');
        // Inside the dialog, its own সাবমিট/জমা দিন IS the confirm
        // control. OUTSIDE a dialog those labels are the form's
        // submit button — a body-wide fallback that clicks them is
        // a second submit, so the fallback accepts only explicit
        // confirm labels and never a type=submit control.
        const isExplicitConfirm = (t) => {
          const c = clean(t);
          return c === 'নিশ্চিত করুন' || c === 'ঠিক আছে' || c === 'OK' || c === 'Confirm'
            || c === 'হ্যাঁ' || c === 'Yes' || c.includes('নিশ্চিত');
        };
        const isConfirm = (t) => isExplicitConfirm(t) || clean(t) === 'সাবমিট' || clean(t) === 'জমা দিন';
        const isCancel = (t) => /(বাতিল|বন্ধ|Cancel|ফিরে যান|^না$|×)/.test(norm(t));
        // Deepest visible element holding the warning text.
        let holder = null;
        const all = document.querySelectorAll('body *');
        for (const el of all) {
          if (!vis(el)) continue;
          if (!norm(el.innerText || '').includes(CORE)) continue;
          if (!holder || (el.innerText || '').length < (holder.innerText || '').length) holder = el;
        }
        if (!holder) return false;
        // Walk up to a dialog-ish container, else use the holder.
        // NOTE: 'alert' is deliberately NOT dialog-ish — the
        // warning itself often lives in an .alert-info box whose
        // buttons are siblings in the modal, not children; stopping
        // at the alert would strand the search on a leaf.
        let box = holder;
        for (let i = 0; i < 6 && box && box !== document.body; i++) {
          const cls = (box.className && box.className.baseVal !== undefined ? '' : String(box.className || ''));
          if (box.getAttribute && (box.getAttribute('role') === 'dialog' || box.getAttribute('role') === 'alertdialog'
            || /modal|dialog|popup|confirm/i.test(cls))) break;
          box = box.parentElement;
        }
        if (!box) box = holder;
        const pick = (root, explicitOnly) => {
          const btns = root.querySelectorAll('button, input[type="button"], input[type="submit"], a');
          for (const b of btns) {
            if (!vis(b)) continue;
            if (explicitOnly && (b.type === 'submit' || (b.getAttribute && b.getAttribute('type') === 'submit'))) continue;
            const t = b.innerText || b.value || '';
            if (!t || isCancel(t)) continue;
            if (explicitOnly ? isExplicitConfirm(t) : isConfirm(t)) { b.click(); return true; }
          }
          return false;
        };
        // A walk that ended at <body> found no dialog: that search
        // is the fallback, with the fallback's stricter labels.
        if (box !== document.body && pick(box, false)) return true;
        return pick(document.body, true);
      });
    } catch { return false; }
  }

  // S0-BASIS-GATE (2026-10-31): the 2026-10-31 triple failure.
  // Root cause, code-proven: a new filing's SUBMIT_S0 ran on a
  // REUSED session page that had already walked BDRIS steps
  // S0..S3_DOCS for an earlier filing (socket disconnect does
  // NOT destroy the session — server.js disconnect handler —
  // and INIT_SESSION reuses it via findByUser when it still has
  // ANY form content, verifyReusedSession's formContent-only
  // check). submitS0 never navigated and never verified the
  // page is on step 0 — it just waited 30s for the basis radio
  // and failed with the misleading 'radio বাটন পাওয়া যায়নি'
  // field error, identically on every retry (retries reuse the
  // same page; nothing re-navigates). A fresh-navigation probe
  // found the radios fine, so the selectors and the form are
  // healthy — only the page state was wrong. This gate mirrors
  // the S4 _ensureOtpStep pattern: prove the page step BEFORE
  // the step's own wait, and say so with a machine-readable
  // code instead of a field error.
  // Discipline: one evaluate, booleans + URL path only — no
  // values, no text (same as _visibleFirstStepControls).
  // Visibility uses offsetParent, the same discipline as
  // _visibleFirstStepControls; the 30s _waitVisible (Playwright
  // isVisible) below remains the arbiter for the proceed case.
  async _basisPageState() {
    let path = '';
    try {
      const rawUrl = (this.page && typeof this.page.url === 'function' ? this.page.url() : '') || '';
      try { path = new URL(rawUrl).pathname || ''; } catch { path = String(rawUrl).split('?')[0].split('#')[0]; }
    } catch { path = ''; }
    try {
      const s = await this.page.evaluate(() => {
        const vis = (sel) => {
          try {
            const el = document.querySelector(sel);
            return !!el && el.offsetParent !== null;
          } catch { return false; }
        };
        const basisVisible = vis('#officeBirthplace') || vis('#officePermanent')
          || vis('input[name="officeAddressType"]');
        const laterStepVisible = vis('#personFirstNameBn')
          || vis('input[name="personInfoForBirth.personFirstNameBn"]')
          || vis('#fatherBrn') || vis('input[name="personInfoForBirth.father.ubrn"]')
          || vis('select[name="permAddrDiv"]') || vis('input[name="permAddrHouseRoadEn"]')
          || vis('input[name="files"]') || vis('input[name="relationWithApplicant"]')
          || vis('#otp') || vis('input[name="otp"]')
          || vis('input[type="password"]');
        return { basisVisible, laterStepVisible };
      });
      if (!s || typeof s !== 'object') return { basisVisible: false, laterStepVisible: false, path: String(path).slice(0, 200) };
      return { basisVisible: !!s.basisVisible, laterStepVisible: !!s.laterStepVisible, path: String(path).slice(0, 200) };
    } catch {
      return { basisVisible: false, laterStepVisible: false, path: String(path).slice(0, 200) };
    }
  }

  // Returns {ok:true} when S0 may proceed: the basis radio is
  // visible, OR the page shows no step at all yet (booting /
  // slow render — the existing 30s S0-RADIO-SETTLE wait below
  // stays the arbiter there). Returns the gate failure ONLY
  // when a later-step control is visibly present while no basis
  // radio is — definitive proof the page is on another step.
  async _ensureBasisStep() {
    const st = await this._basisPageState();
    if (st.basisVisible) return { ok: true };
    if (st.laterStepVisible) {
      const seen = await this._visibleFirstStepControls();
      console.log('S0-WRONG-STEP:', JSON.stringify({ path: st.path, seen }).slice(0, 400));
      return {
        ok: false,
        code: 'BOT_PAGE_NOT_ON_BASIS_STEP',
        pageState: { path: st.path, seen },
      };
    }
    return { ok: true };
  }

  async _otpPageState() {
    let rawUrl = '';
    try { rawUrl = (this.page && typeof this.page.url === 'function' ? this.page.url() : '') || ''; } catch { rawUrl = ''; }
    let path = '';
    try { path = new URL(rawUrl).pathname || ''; } catch { path = String(rawUrl).split('?')[0].split('#')[0]; }
    let info = { hasForm: false, hasLogin: false, inputs: [] };
    try {
      info = await this.page.evaluate(() => {
        const hasForm = !!document.querySelector('form');
        const hasLogin = !!document.querySelector('input[type="password"]');
        const inputs = [];
        document.querySelectorAll('input').forEach((el) => {
          if (el.offsetParent === null) return;
          inputs.push({ type: el.getAttribute('type') || '', id: el.id || '', name: el.getAttribute('name') || '' });
        });
        return { hasForm, hasLogin, inputs: inputs.slice(0, 10) };
      });
      if (!info || typeof info !== 'object') info = { hasForm: false, hasLogin: false, inputs: [] };
    } catch { info = { hasForm: false, hasLogin: false, inputs: [] }; }
    const hint = info.hasLogin ? 'লগইন পেজ' : info.hasForm ? 'ফর্ম পেজ (OTP ধাপ নয়)' : 'অজানা পেজ';
    return {
      url: String(path || '').slice(0, 200),
      onBdris: String(rawUrl).startsWith('https://bdris.gov.bd'),
      hasForm: !!info.hasForm,
      hint,
      inputs: Array.isArray(info.inputs) ? info.inputs : [],
    };
  }

  /**
   * S0-RADIO-SETTLE (2026-10-28): visible first-step control descriptors
   * for the radio-not-found diagnostic — tag + type + id + name ONLY.
   * Values and text are never read (they could carry personal data), and
   * hidden elements are skipped. Never throws: any failure yields [].
   */
  async _visibleFirstStepControls() {
    try {
      const seen = await this.page.evaluate(() => {
        const out = [];
        document.querySelectorAll('input, button').forEach((el) => {
          if (el.offsetParent === null) return;
          const tag = (el.tagName || '').toLowerCase();
          const type = el.getAttribute('type') || '';
          if (tag === 'input' && type !== 'radio' && type !== 'checkbox') return;
          out.push({ tag, type, id: el.id || '', name: el.getAttribute('name') || '' });
        });
        return out.slice(0, 20);
      });
      return Array.isArray(seen) ? seen : [];
    } catch (_) {
      return [];
    }
  }

  // Playwright-এর viewport-চেক মাঝে মাঝে modal-বাটনে "element is outside of the
  // viewport" retry-loop করে ৩০s নষ্ট করে ব্যর্থ হয় (live 2026-10-11)। তাই
  // লাগলে DOM-level ক্লিক ফলব্যাক — jQuery handler তাতেও ঠিকঠাক চলে।
  async _robustClick(target, label = '', timeout = 8000) {
    try {
      await target.click({ timeout });
      return true;
    } catch (e) {
      try {
        await target.evaluate((el) => el.click());
        console.log('ROBUST-CLICK (dom):', label);
        return true;
      } catch (e2) {
        console.error('robustClick failed:', label, scrubLogText(e2.message, 120));
        return false;
      }
    }
  }

  async _typeInto(selector, value, label, opts = {}) {
    if (value === undefined || value === null || String(value).trim() === '') {
      if (opts.required) {
        const reason = `${label} খালি — পূরণ আবশ্যক`;
        this.progress(`⚠ ${reason}`);
        return { ok: false, field: label, reason };
      }
      return { ok: true, skipped: true };
    }
    const el = await this._waitVisible(selector);
    if (!el) {
      const reason = `${label} ঘর পাওয়া যায়নি`;
      this.progress(`⚠ ${reason}`);
      return { ok: false, field: label, reason };
    }
    try {
      await el.fill('');
      if (opts.typeCharByChar) await el.type(String(value), { delay: 60 });
      else await el.fill(String(value));
      if (opts.pressTab !== false) { await this.page.keyboard.press('Tab').catch(() => {}); }
      if (opts.readBack && typeof el.inputValue === 'function') {
        const got = await el.inputValue().catch(() => null);
        const reason = got == null ? null : houseRoadReadBack(value, got, label);
        if (reason) { this.progress(`⚠ ${reason}`); return { ok: false, field: label, reason, code: 'HOUSE_ROAD_READBACK' }; }
      }
      this.progress(`✔ ${label} পূরণ হয়েছে`);
      return { ok: true };
    } catch (e) {
      console.error(`${label} fill:`, scrubLogText(e.message, 200)); // #18: Playwright errors carry the typed value
      const reason = `${label} ঘরে লেখা যায়নি — আবার চেষ্টা করুন`;
      this.progress(`⚠ ${reason}`);
      return { ok: false, field: label, reason };
    }
  }

  // mask-যুক্ত তারিখ ঘর: fill() মান খেয়ে ফেলে — ক্লিক করে অক্ষর ধরে টাইপ +
  // EXACT read-back, ৩ বার পর্যন্ত। (2026-10-11 live)
  // Attachment-availability modal — ported from v1 handleAttachmentModal
  // (live-verified): the site shows it after DOB when the applicant is
  // 45+ days old (i.e. nearly every applicant). Shown + docs available
  // -> click "আমার কাছে এই ডকুমেন্টগুলি আছে"; shown + docs not
  // available -> fail honestly instead of stalling on Next. No modal
  // text -> no-op. v2 previously had no handling at all.
  async _handleAttachmentModal(docsAvailable = true) {
    let text = '';
    try {
      text = await this.page.evaluate(() => (document.body ? (document.body.innerText || '') : ''));
    } catch { return { ok: true, shown: false }; }
    if (!/অ্যাটাচমেন্ট অ্যাভেইলেবিলিটি চেক/.test(text)) return { ok: true, shown: false };
    if (!docsAvailable) {
      return { ok: false, shown: true, reason: 'প্রয়োজনীয় ডকুমেন্ট হাতে নেই — BDRIS এগোতে দেবে না' };
    }
    const btn = await this._waitVisible(['button:has-text("আমার কাছে এই ডকুমেন্টগুলি আছে")'], 8000);
    if (!btn) {
      return { ok: false, shown: true, reason: 'কাগজপত্র সংক্রান্ত বার্তার "আছে" বাটন পাওয়া যায়নি — আবার চেষ্টা করুন' };
    }
    const clicked = await btn.click({ timeout: 6000 }).then(() => true).catch(() => false);
    if (!clicked) {
      return { ok: false, shown: true, reason: 'কাগজপত্র সংক্রান্ত বার্তার বাটনে ক্লিক হয়নি — আবার চেষ্টা করুন' };
    }
    await this.page.waitForTimeout(1200).catch(() => {});
    return { ok: true, shown: true };
  }

  async _typeMaskedDate(selectors, dobF, label) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const el = await this._waitVisible(list);
    if (!el) {
      this.progress(`⚠ ${label} ঘর পাওয়া যায়নি`);
      return { ok: false, field: label, reason: `${label} ঘর পাওয়া যায়নি` };
    }
    const want = String(dobF).replace(/\s+/g, '');
    let got = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await el.click({ timeout: 4000 }).catch(() => {});
        await this.page.keyboard.press('Control+A').catch(() => {});
        await this.page.keyboard.press('Delete').catch(() => {});
        await el.type(String(dobF), { delay: 80 });
        await this.page.keyboard.press('Tab').catch(() => {});
        await this.page.waitForTimeout(350);
        got = await this.page.evaluate((sels) => {
          for (const s of sels) { const e = document.querySelector(s); if (e) return e.value || ''; }
          return '';
        }, list).catch(() => '');
        if (String(got).replace(/\s+/g, '') === want) {
          this.progress(`✔ ${label}: "${got}"`);
          return { ok: true };
        }
      } catch { /* পরের চেষ্টা */ }
    }
    this.progress(`⚠ ${label} ঠিকভাবে বসেনি (ঘরে আছে "${got}")`);
    return { ok: false, field: label, reason: `${label} ঘরে সঠিক মান বসেনি` };
  }

  // Honest no-match reason (audit item 1, 2026-12-18): the exact
  // matcher never seats a near ward/zone/union, so a miss must say
  // what was wanted, what the site really lists, and how to correct
  // it — the draft keeps the user's value, nothing is overwritten.
  async _optionMissReason(selector, label, want) {
    let present = [];
    try {
      if (this.navigator && typeof this.navigator.getOptions === 'function') {
        present = await this.navigator.getOptions(
          Array.isArray(selector) ? selector.join(', ') : selector) || [];
      }
    } catch { present = []; }
    const names = present.slice(0, 20).map((o) => o.name).filter(Boolean);
    return `${label}: "${want}" সাইটের তালিকায় ঠিকমতো মেলেনি — কাছাকাছি মান বসানো হয়নি।`
      + (names.length ? ` সাইটে আছে: ${names.join(', ')}${present.length > names.length ? ` (মোট ${present.length}টি)` : ''}।` : ' সাইটের তালিকা খালি এসেছে।')
      + ` ঠিকানার ধাপে গিয়ে সঠিক ${label} বাছুন — ড্রাফটের বাকি তথ্য অপরিবর্তিত আছে।`;
  }

  // v1 selectByLabel-এর candidate-loop সেমান্টিক্স: candidates ক্রমানুসারে চেষ্টা,
  // প্রথম মিললেই থামো। সফল হলে 1100ms অপেক্ষা (cascade timing)।
  async _selectFirstMatch(selector, candidates, label, value) {
    const cands = (Array.isArray(candidates) ? candidates : [candidates]).filter(c => c && String(c).trim());
    if (!cands.length) {
      this.progress(`⊘ ${label}: মান দেওয়া হয়নি, এড়িয়ে যাওয়া হলো`);
      return { ok: true, skipped: true };
    }
    const el = await this._waitVisible(selector);
    if (!el) {
      const reason = `${label} ঘর পাওয়া যায়নি`;
      this.progress(`⚠ ${reason}`);
      return { ok: false, field: label, reason };
    }
    // Phase 1 (2026-10-27): value-first (geo id) — spelling-proof.
    // Falls through to the text candidates below when absent.
    if (value != null && String(value) !== '') {
      const byVal = await this.navigator.selectOptionByValue(selector, String(value));
      if (byVal) {
        await this.page.waitForTimeout(1100);
        this.progress(`✔ ${label} (আইডি দিয়ে মিলেছে)`);
        return { ok: true };
      }
    }
    for (const cand of cands) {
      const done = await this.navigator.selectOption(selector, cand);
      if (done) {
        await this.page.waitForTimeout(1100);
        this.progress(`✔ ${label}: "${cand}"`);
        return { ok: true };
      }
    }
    const reason = await this._optionMissReason(selector, label, cands[0]);
    this.progress(`⚠ ${reason}`);
    return { ok: false, field: label, reason };
  }

  // Parent-BRN landed re-read (2026-10-29, point 3): ঘরে কী
  // বসেছে শুধু উপস্থিতি-মাত্র জানি — মান কখনো লগে বা
  // রেজাল্টে যায় না (নাম/BRN-মান লগ করা নিষেধ)।
  async _readParentLanded(p) {
    const sels = {
      brn: [`#${p}Brn`, `input[name="personInfoForBirth.${p}.ubrn"]`],
      dob: [`#${p}BirthDate`, `input[name="personInfoForBirth.${p}.personBirthDate"]`],
    };
    try {
      const vals = await this.page.evaluate((s) => {
        const out = {};
        for (const [k, list] of Object.entries(s)) {
          let v = null;
          for (const sel of list) { const el = document.querySelector(sel); if (el) { v = el.value || ''; break; } }
          out[k] = v;
        }
        return out;
      }, sels);
      return {
        brn: vals && typeof vals.brn === 'string' ? vals.brn : null,
        dob: vals && typeof vals.dob === 'string' ? vals.dob : null,
      };
    } catch {
      return { brn: null, dob: null };
    }
  }

  // Parents fields gone = site advanced past parents (the same
  // proof the Step-3 tail uses). Used by the family advance branch
  // so a leftover error text cannot block an advanced page.
  async _parentsFieldsGone() {
    try {
      return !(await this._waitVisible(
        ['#fatherBrn', 'input[name="personInfoForBirth.father.ubrn"]'], 1500));
    } catch {
      return false;
    }
  }

  // Parent-BRN site-rule clear (2026-10-29, points 5+8; 2026-10-29
  // family-advance follow-up): শুধু BRN ঘর খালি করে — নাম/
  // জাতীয়তা/জন্ম তারিখ ছোঁয়া হয় না, ড্রাফটের BRN-ও বদলায় না
  // (সাইট-ফর্ম থেকেই শুধু সরে)। Returns true only when both BRN
  // fields are actually empty afterwards (or gone — the page
  // advanced); a silent failed fill no longer passes as cleared.
  // Presence only in logs, never values.
  async _clearParentBrnFields() {
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const pp of ['father', 'mother']) {
        const el = await this._waitVisible([`#${pp}Brn`, `input[name="personInfoForBirth.${pp}.ubrn"]`], 2500).catch(() => null);
        if (el) await el.fill('').catch(() => {});
      }
      const landedF = await this._readParentLanded('father');
      const landedM = await this._readParentLanded('mother');
      const fClear = landedF.brn === '' || landedF.brn === null;
      const mClear = landedM.brn === '' || landedM.brn === null;
      console.log(`FAMILY-BRN-CLEARED attempt=${attempt} father=${landedF.brn === null ? 'unknown' : (fClear ? 'empty' : 'present')} mother=${landedM.brn === null ? 'unknown' : (mClear ? 'empty' : 'present')}`);
      if (fClear && mClear) return true;
    }
    return false;
  }

  // PARENT-VERIFY (2026-10-31): real verify path — never a silent skip.
  // Search order: (1) fixed ids #father-check/#mother-check,
  // (2) a Verify/যাচাই control next to THIS parent's BRN field
  // (scoped to the field's container — a global index mapping
  // breaks when only one parent's button exists), (3) any global
  // Verify/যাচাই button/link by index (legacy fallback).
  // Returns { verified: true|false|null, reason: string|null, missing: bool }:
  //  - true: the site showed a fresh success signal.
  //  - false: the site showed a fresh mismatch signal; reason is the
  //    site's text verbatim (the line carrying the failure pattern,
  //    capped), never invented.
  //  - null: no control found (missing:true) or no definitive
  //    signal within the wait (missing:false), with kind
  //    'missing'|'click-failed'|'timeout'. The caller records null
  //    as inconclusive/unreachable and still attempts Next.
  // The wait itself (15s poll) is the genuine verify wait; the
  // caller retries the step on failure, never guesses an outcome.
  async _clickVerify(index, who, brnSel) {
    const idSel = index === 0 ? '#father-check' : (index === 1 ? '#mother-check' : null);
    const parent = index === 0 ? 'father' : 'mother';
    const brnList = (Array.isArray(brnSel) ? brnSel : [brnSel]).filter(Boolean);
    // Read inline errors and the parent-specific success toast in one snapshot.
    const readNear = (how) => this.page.evaluate((a) => {
      const climb = (el, n) => { let c = el; for (let i = 0; i < n && c && c.parentElement; i++) c = c.parentElement; return c; };
      let brnInput = null;
      for (const selector of a.brnList) {
        try { brnInput = document.querySelector(selector); } catch { /* next selector */ }
        if (brnInput) break;
      }
      let region = null;
      if (a.kind === 'id' && a.sel) {
        const b = document.querySelector(a.sel);
        if (b) region = climb(b, 3);
      } else if (a.kind === 'near') {
        if (brnInput) region = climb(brnInput, 4);
      } else if (a.kind === 'global') {
        const btns = Array.from(document.querySelectorAll('button, a'))
          .filter(x => /verify|যাচাই/i.test(x.innerText || x.value || ''));
        const b = btns[a.idx];
        if (b) region = climb(b, 3);
      }
      // BDRIS also renders verification errors directly under the BRN input,
      // outside the row that holds the Verify button.
      const otherBrn = document.querySelector(a.otherBrnSelector);
      const regions = new Set();
      for (const candidate of [brnInput && climb(brnInput, 2), region]) {
        if (candidate && (!otherBrn || !candidate.contains?.(otherBrn))) {
          regions.add(candidate);
        }
      }
      const raw = [...regions].map(candidate => candidate.innerText || '').join('\n');
      // The current BDRIS page appends its success toast to the body,
      // outside both parent fields. Only accept the exact parent's heading.
      const successToasts = [...document.querySelectorAll(
        '.jq-toast-wrap .jq-toast-single.jq-icon-success .jq-toast-heading'
      )].filter(heading => heading.getClientRects().length
        && heading.textContent.trim() === a.successHeading).length;
      const toasts = [...document.querySelectorAll('.jq-toast-single')]
        .filter(e => e.getClientRects().length).map(e => e.innerText || '').join('\n');
      return { text: raw.replace(/\s+/g, ' ').trim(), raw, successToasts, toasts };
    }, {
      brnList,
      successHeading: index === 0 ? 'Father record found' : 'Mother record found',
      kind: how.kind,
      sel: how.sel || null,
      idx: how.idx || 0,
      otherBrnSelector: index === 0
        ? '#motherBrn, input[name="personInfoForBirth.mother.ubrn"]'
        : '#fatherBrn, input[name="personInfoForBirth.father.ubrn"]',
    }).catch(() => ({ text: '', raw: '', successToasts: null, toasts: '' }));
    // The failing line, verbatim from the site's own text (capped).
    const extractReason = (raw, fallback) => {
      const lines = String(raw || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
      const hit = lines.find(l => isDuplicateRecordText(l) || /no birth record|not found|not verified|verification failed|পাওয়া যায়নি|যাচাই হয়নি/i.test(l));
      const txt = (hit || lines.join(' ') || fallback || '').replace(/\s+/g, ' ').trim();
      return txt ? txt.slice(0, 240) : fallback;
    };

    // (1) Fixed id, primary (audit fix 2026-10-11).
    let how = null;
    let btn = null;
    let nearBefore;
    if (idSel) {
      const l = this.page.locator(idSel).first();
      if ((await l.count().catch(() => 0)) && (await l.isVisible().catch(() => false))) {
        how = { kind: 'id', sel: idSel };
        btn = l;
      }
    }
    // (2) Near-field control (scoped to this parent's BRN field).
    if (!how) {
      nearBefore = await readNear({ kind: 'near' });
      const nearClicked = await this.page.evaluate((a) => {
        for (const s of a.brnList) {
          let input = null;
          try { input = document.querySelector(s); } catch { /* next */ }
          if (!input) continue;
          let scope = input;
          for (let i = 0; i < 4 && scope.parentElement; i++) {
            scope = scope.parentElement;
            let btns = [];
            try { btns = Array.from(scope.querySelectorAll('button, a, input[type="button"]')); } catch { btns = []; }
            for (const b of btns) {
              const t = ((b.innerText || b.value) || '').trim();
              if (/verify|যাচাই/i.test(t) && !/পরবর্তী|next|submit|জমা/i.test(t)) {
                try { b.click(); } catch { return false; }
                return true;
              }
            }
          }
        }
        return false;
      }, { brnList }).catch(() => false);
      if (nearClicked) how = { kind: 'near' };
    }
    // (3) Global Verify/যাচাই button/link by index (legacy fallback).
    if (!how) {
      const btns = this.page.locator('button:has-text("Verify"), button:has-text("যাচাই"), a:has-text("Verify"), a:has-text("যাচাই")');
      const n = await btns.count().catch(() => 0);
      if (n > index) {
        const cand = btns.nth(index);
        if (await cand.isVisible().catch(() => false)) {
          how = { kind: 'global', idx: index };
          btn = cand;
        }
      }
    }
    if (!how) {
      const reason = `${who}-এর Verify নিয়ন্ত্রণ সাইটে পাওয়া যায়নি (খোঁজা হয়েছে: ${idSel || 'স্থির আইডি'}, BRN ঘরের পাশের যাচাই বাটন, Verify/যাচাই বাটন) — সাইটের পরের ধাপই ঠিক করবে এগোনো যাবে কিনা।`;
      this.progress(`⚠ ${reason}`, { parent });
      return { verified: null, reason, missing: true, kind: 'missing' };
    }
    const before = how.kind === 'near' ? nearBefore : await readNear(how);
    if (btn) {
      try {
        await btn.click({ timeout: 5000 });
      } catch {
        const reason = `${who}-এর যাচাই বাটন কাজ করেনি — আবার চেষ্টা করুন।`;
        this.progress(`⚠ ${reason}`, { parent });
        return { verified: null, reason, missing: false, kind: 'click-failed' };
      }
    }
    this.progress(`⏳ ${who}-এর BRN যাচাই হচ্ছে…`, { parent });
    let sawProgress = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const cur = await readNear(how);
      const famText = [cur.text, cur.toasts || ''].join(' ');
      if (isFamily180Text(famText) && (sawProgress || cur.text !== before.text || (cur.toasts || '') !== (before.toasts || ''))) {
        return { verified: null, reason: FAMILY_180_REASON_BN, missing: false, kind: 'family-180' };
      }
      if (before.successToasts !== null && cur.successToasts > before.successToasts) {
        this.progress(`✔ ${who}-এর BRN যাচাই সফল`);
        return { verified: true, reason: null, missing: false };
      }
      const t = cur.text;
      if (/যাচাই হচ্ছে|যাচাই চলছে/.test(t)) {
        sawProgress = true;
        await this.page.waitForTimeout(250);
        continue;
      }
      if (isDuplicateRecordText(t) && (sawProgress || t !== before.text)) {
        // Fresh multiple-records answer: definitive non-gating
        // state, no 15s timeout wait, no record chosen, caller
        // does not press Verify again and attempts Next.
        const reason = extractReason(cur.raw, `${who}-এর জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে`);
        return { verified: null, reason, missing: false, kind: 'duplicate' };
      }
      const failedTxt = /no birth record|not found|not verified|verification failed|পাওয়া যায়নি|যাচাই হয়নি/i.test(t);
      const okTxt = !failedTxt && !/নয়নি/.test(t)
        && /যাচাই সফল|সফলভাবে যাচাই|যাচাই সম্পন্ন|verified|সফল/i.test(t);
      if (okTxt && (sawProgress || t !== before.text)) {
        this.progress(`✔ ${who}-এর BRN যাচাই সফল`);
        return { verified: true, reason: null, missing: false };
      }
      if (failedTxt) {
        // আগের ডেড বার্তা নাকি এই ক্লিকের ফল? — progress দেখা গেলে বা টেক্সট
        // বদলালেই বিশ্বাস করি; নইলে uncertain (নিচের inconclusive শাখা)।
        if (sawProgress || t !== before.text) {
          const reason = extractReason(cur.raw, `${who}-এর BRN রেজিস্ট্রিতে পাওয়া যায়নি`);
          this.progress(`⚠ ${reason}`);
          return { verified: false, reason, missing: false };
        }
      }
      await this.page.waitForTimeout(250);
    }
    const reason = `${who}-এর BRN যাচাইয়ের ফলাফল সময়মতো পাওয়া যায়নি — আবার চেষ্টা করুন`;
    this.progress(`⚠ ${reason}`, { parent });
    return { verified: null, reason, missing: false, kind: 'timeout' };
  }

  // ১-নাম: প্রতিটি ধাপের "পরবর্তী"-র আগে required-রুল শিথিল রাখি (সাইট কোনো ধাপে
  // আবার রুল বসালেও যেন খালি শেষ-নামে আটকাতে না পারে)
  async _relaxEmptyLast() {
    const which = this.singleName;
    if (!which || (!which.bn && !which.en)) return 'skip';
    return await this.page.evaluate((w) => {
      try {
        const $ = window.jQuery;
        const ids = [];
        if (w.bn) ids.push('personLastNameBn');
        if (w.en) ids.push('personLastNameEn');
        ids.forEach((id) => {
          const el = document.querySelector('#' + id)
            || document.querySelector('input[name="personInfoForBirth.' + id + '"]')
            || document.querySelector('input[name$="' + id + '"]');
          if (!el) return;
          try { el.required = false; el.removeAttribute('required'); } catch (e) {}
          if ($) $(el).removeClass('error').closest('.form-group, .mb-3, .col-md-6, .col-md-4').find('label.error, .text-danger, .invalid-feedback').remove();
        });
        if ($ && $.validator) {
          const v = $('.form-to-be-validated').data('validator');
          if (v && v.settings && v.settings.rules) {
            Object.keys(v.settings.rules).forEach((k) => {
              if (/personLastName(Bn|En)$/.test(k)) {
                const r = v.settings.rules[k];
                if (r && typeof r === 'object' && 'required' in r) delete r.required;
                else if (typeof r === 'string' && /required/.test(r)) delete v.settings.rules[k];
              }
            });
          }
        }
        return 'ok';
      } catch (e) { return 'ERR:' + String(e && e.message); }
    }, which).catch(() => 'fail');
  }

  // 2013-gate relax (see relaxParentBrnGate): only when the
  // applicant DOB held by THIS handler is in the exempt range.
  // A non-exempt applicant is never relaxed, and a missing DOB
  // never relaxes (isParentBrnExempt('') is false).
  async _relaxParentBrnGate() {
    if (!isParentBrnExempt(this.applicantDob)) return 'skip';
    return relaxParentBrnGate(this.page);
  }

  // Best-effort read of the applicant DOB AS HELD ON THE SITE PAGE
  // (the value the server's age/verify logic actually keys off).
  // Returns an ISO date, or null when the field is not in the DOM
  // (SPA sections may be hidden) or unparseable — null means
  // "cannot prove", never "assume the draft is right".
  async _readSiteApplicantDob() {
    try {
      const raw = await this.page.evaluate(() => {
        const el = document.querySelector('input[name="personInfoForBirth.personBirthDate"]');
        return el ? (el.value || '') : '';
      });
      return parseSiteDateToIso(raw);
    } catch { return null; }
  }

  // "পরবর্তী" — visible বাটন খুঁজে, enabled যাচাই করে ক্লিক
  async _clickNextAndWait(label, opts = {}) {
    // ১-নাম: প্রতিটি ধাপের "পরবর্তী"-র আগে required-রুল শিথিল রাখি
    if (this.singleName && (this.singleName.bn || this.singleName.en)) {
      await this._relaxEmptyLast().catch(() => {});
    }
    // 2013-gate: same shape — before EVERY Next click, re-relax the
    // parent ubrn/personBirthDate required rules for an exempt
    // applicant, in case the site re-applied them (a replay or a
    // later step command revisits the parents page). Non-exempt
    // applicants and missing DOB are never relaxed.
    if (isParentBrnExempt(this.applicantDob)) {
      await this._relaxParentBrnGate().catch(() => {});
    }
    // একাধিক সেকশনের "পরবর্তী" একসাথে দৃশ্যমান থাকলে সবার নিচেরটি (চলমান সেকশনেরটিই)
    // বাছাই করি — নাহলে ভুল সেকশনের বাটনে ক্লিক পড়ে চুপচাপ আটকে থাকতে পারে (2026-10-11 live)
    // STEP-PROOF (cycle 1, A3): the old code then ignored the click
    // result AND the anchor wait and returned ok:true unconditionally,
    // so callers reported a successful advance on a blocked click.
    // Contract now: ok:true means the click was actually performed
    // and, when the caller gave a nextAnchor, the destination anchor
    // was seen. Section scoping: candidates are grouped by their
    // nearest id-bearing ancestor section; a button inside a section
    // holding visible form controls (a real step section) is
    // preferred over a bare container (nav/footer stray) — within
    // the preferred group the lowest button still wins (live
    // 2026-10-11). Callers without nextAnchor must verify advance
    // themselves (S2 parents-gone, S2B addrStill, S3 contact
    // anchors already do) — a performed click alone is not advance
    // proof, and this function no longer pretends otherwise.
    const btnSels = ['button:has-text("পরবর্তী")', 'button:has-text("Next")'];
    let el = null;
    const deadline = Date.now() + 12000;
    while (!el && Date.now() < deadline) {
      const found = [];
      for (const sel of btnSels) {
        const n = await this.page.locator(sel).count().catch(() => 0);
        for (let i = 0; i < n; i++) {
          const cand = this.page.locator(sel).nth(i);
          try {
            if (await cand.isVisible()) {
              const bb = await cand.boundingBox();
              if (bb) found.push({ cand, y: bb.y });
            }
          } catch { /* next */ }
        }
      }
      if (found.length) {
        const scoped = [];
        for (const c of found) {
          let hasControls = false;
          try {
            hasControls = await c.cand.evaluate((e) => {
              let node = e;
              for (let i = 0; i < 10 && node; i++, node = node.parentElement) {
                if (node.id) break;
              }
              const scope = node || (e.ownerDocument || document);
              return !!scope.querySelector('input:not([type=hidden]), select, textarea');
            });
          } catch { hasControls = false; }
          scoped.push({ ...c, hasControls });
        }
        let pool = scoped.filter((c) => c.hasControls);
        if (!pool.length) pool = scoped;
        pool.sort((a, b) => a.y - b.y);
        el = pool[pool.length - 1].cand;
        break;
      }
      await this.page.waitForTimeout(350);
    }
    if (!el) {
      const reason = `"${label}" বাটন পাওয়া যায়নি`;
      this.progress(`⚠ ${reason}`);
      return { ok: false, field: label, reason };
    }
    // BDRIS "পরবর্তী" required পূর্ণ না হলে disabled রাখে
    let enabled = await el.isEnabled().catch(() => true);
    if (!enabled) {
      this.progress(`⏳ "${label}" বাটন এখনো সক্রিয় হয়নি — ৩ সেকেন্ড অপেক্ষা…`);
      await this.page.waitForTimeout(3000);
      enabled = await el.isEnabled().catch(() => true);
    }
    if (!enabled) {
      const reason = `"${label}" বাটন সক্রিয় হয়নি — কোনো আবশ্যক (*) ঘর বাদ পড়েছে বা ভুল আছে`;
      this.progress(`⚠ ${reason}`);
      return { ok: false, field: label, reason };
    }
    const beforeUrl = this.page.url();
    try {
      const binfo = await el.evaluate((e) => {
        let p = e, sec = '';
        for (let i = 0; i < 10 && p; i++, p = p.parentElement) { if (p.id) { sec = p.id; break; } }
        return `"${(e.innerText || '').trim().slice(0, 22)}" @${sec || '?'}`;
      });
      console.log('CLICK-NEXT:', binfo);
    } catch { /* ডায়াগনস্টিক — ব্যর্থ হলেও চলবে */ }
    const clicked = await this._robustClick(el, `next:${label}`, 10000);
    if (!clicked) {
      const reason = `"${label}" বাটনে ক্লিক করা যায়নি`;
      this.progress(`⚠ ${reason}`);
      return { ok: false, field: label, reason };
    }
    this.progress(`✔ "${label}" ক্লিক করা হয়েছে`);
    // এগোনোর লক্ষণ: URL বদল / বাটন লুকানো / পরের ধাপের anchor
    // DOCS-NEXT-REAL-REASON: opts.skipPostClickWaits (documents step
    // only) returns right after the performed click so the caller can
    // poll the site's toast/label errors while they are still on
    // screen — the default 3s+6s+0.9s waits outlived the toast.
    // Every other caller keeps the exact waits below.
    if (!opts.skipPostClickWaits) {
      try {
        await this.page.waitForFunction(([u]) => location.href !== u, [beforeUrl], { timeout: 3000 }).catch(() => {});
        await el.waitFor({ state: 'hidden', timeout: 6000 }).catch(() => {});
      } catch { /* advance evidence is the anchor check below */ }
    }
    // Caller hook (S1 attachment modal) runs BEFORE the anchor
    // wait: a modal covering the page makes the anchor invisible
    // through no fault of the data.
    if (typeof opts.onAfterClick === 'function') {
      try { await opts.onAfterClick(); } catch { /* caller's own result handling */ }
    }
    if (opts.nextAnchor) {
      const anchorMs = opts.nextAnchorMs || 8000;
      const anchor = anchorMs > 8000
        ? await this._waitVisibleHeartbeat(opts.nextAnchor, anchorMs,
          '⏳ সরকারি সার্ভার ধীর, অপেক্ষা করুন — পরের ধাপ আসছে…')
        : await this._waitVisible(opts.nextAnchor, anchorMs);
      if (!anchor) {
        // Validation FIRST (live 2026-12-22): the anchor missing
        // is exactly what a validation block looks like, yet the
        // old code never read the site's sentence here — the
        // journal got a generic shape and fresh-recovery gating
        // guessed. A fresh named field error is the real reason
        // (instruction/duplicate stale text excluded); only with
        // NO validation is this a slow/dead page.
        const b = await this._detectValidationBlock(null).catch(() => null);
        const usable = ((b && b.errors) || []).filter((e) => e && e.text
          && !isSubmitConfirmWarning(e.text) && !isDuplicateRecordText(e.text));
        if (usable.length) {
          const first = usable[0];
          const field = submitFieldLabel(first.field, first.label) || label;
          const text = cleanSentence(first.text, 200);
          const reason = text.includes(field) ? text : `${field} — ${text}`;
          this.progress(`⚠ ${reason}`);
          return { ok: false, field, reason, code: 'NEXT_VALIDATION_BLOCKED', validation: usable };
        }
        const reason = `"${label}"-এর পর পরের ধাপের ঘর দেখা যায়নি`;
        this.progress(`⚠ ${reason}`);
        return { ok: false, field: label, reason, code: 'NEXT_ANCHOR_MISSING' };
      }
    }
    if (!opts.skipPostClickWaits) await this.page.waitForTimeout(900);
    return { ok: true };
  }

  // "পরবর্তী" ক্লিকের পর সাইট validation-এ আটকালো কিনা — modal handle-এর পরে ডাকতে হবে
  async _detectValidationBlock(nextAnchorSels) {
    const errors = await this.page.evaluate(() => {
      const out = [];
      const seen = new Set();
      document.querySelectorAll('.text-danger, .invalid-feedback').forEach(e => {
        if (e.offsetParent === null) return;
        const t = (e.innerText || '').trim();
        if (!t || seen.has(t)) return;
        seen.add(t);
        // কোন ঘরের error — কাছের input/select-এর name + label
        let field = '';
        let label = '';
        let p = e.parentElement;
        for (let i = 0; i < 4 && p && !field; i++, p = p.parentElement) {
          const inp = p.querySelector('input:not([type=hidden]), select, textarea');
          if (inp) {
            field = inp.name || inp.id || '';
            const lab = (inp.id && document.querySelector(`label[for="${inp.id}"]`))
              || (p.querySelector && p.querySelector('label'));
            if (lab) label = String(lab.innerText || lab.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
          }
        }
        out.push({ text: t, field, label });
      });
      return out.slice(0, 3);
    }).catch(() => []);
    const msgs = errors.map((e) => (e.field ? `${e.text} [${e.field}]` : e.text));
    let advanced = true;
    if (nextAnchorSels) advanced = !!(await this._waitVisible(nextAnchorSels, 5000));
    if (!advanced || msgs.length) {
      return {
        blocked: true,
        errors,
        reason: msgs.length ? `সাইট এগোতে দিচ্ছে না — ${msgs.join(' | ')}` : 'ক্লিকের পর পরের ধাপ আসেনি',
      };
    }
    return { blocked: false, errors };
  }

  async _dismissNotices() {
    let bodyText = '';
    try { bodyText = await this.page.evaluate(() => document.body.innerText || ''); } catch { return false; }
    if (!/duplicate|ডুপ্লিকেট/i.test(bodyText)) return false;
    this.progress('⚠️ BDRIS ডুপ্লিকেট সতর্কতা দেখাচ্ছে — স্বীকার করে এগোনো হচ্ছে');
    const btn = await this._waitVisible([
      'button:has-text("ঠিক আছে")', 'button:has-text("OK")', 'button:has-text("বুঝেছি")',
      'button:has-text("এগিয়ে যান")', 'button:has-text("হ্যাঁ")', 'button:has-text("Yes")',
      'button:has-text("Continue")', 'button:has-text("অবিরত রাখুন")',
    ], 6000);
    if (btn) {
      await this._robustClick(btn, 'ডুপ্লিকেট-সতর্কতা OK', 5000);
      await this.page.waitForTimeout(1200);
      this.progress('✔ ডুপ্লিকেট সতর্কতা স্বীকার করে এগোনো হলো');
      return true;
    }
    this.progress('⚠️ ডুপ্লিকেট সতর্কতা সামলানো যায়নি — একটু পরে আবার চেষ্টা করুন');
    return false;
  }

  // ── ঠিকানা cascade (BDRIS logic): যেকোনো section-এ বসানো যায় ──
  // prefix: 'birthPlace' | 'permAddr' | 'prsntAddr'  (live-verified 2026-10-10)
  // NOTE: BDRIS-এ পোস্ট কোডের ঘর নেই — d.postCode থাকলেও বসানো হয় না।
  // সাইটের পেজ থেকে একটি ঠিকানা সেকশনের মান পড়া: সিলেক্টের
  // নির্বাচিত অপশনের লেখা + ইনপুটের মান। কপি-চেকবক্স কাজ না
  // করলে এই মান দিয়েই লক্ষ্য সেকশন সরাসরি বসানো হয়।
  async _readAddressFromPage(prefix) {
    return this.page.evaluate((pre) => {
      const selText = (n) => {
        const e = document.querySelector(`select[name="${pre}${n}"]`);
        if (!e || !e.options || e.selectedIndex < 0) return '';
        const t = String(e.options[e.selectedIndex].text || '').trim();
        return /^---/.test(t) ? '' : t;
      };
      const inp = (n) => {
        const e = document.querySelector(`input[name="${pre}${n}"]`);
        return e ? String(e.value || '').trim() : '';
      };
      const cityWard = selText('WardInCityCorp');
      const union = selText('PaurasavaOrUnion');
      return {
        country: selText('Country') || 'বাংলাদেশ',
        division: selText('Div'),
        district: selText('Dist'),
        cityCorpUpazila: selText('CityCorpCantOrUpazila'),
        paurasavaUnion: cityWard || union,
        ward: selText('WardInPaurasavaOrUnion'),
        postOfficeBn: inp('PostOfc'),
        postOfficeEn: inp('PostOfcEn'),
        postCode: inp('PostCode'),
        villageBn: inp('VilAreaTownBn'),
        villageEn: inp('VilAreaTownEn'),
        houseRoadBn: inp('HouseRoadBn'),
        houseRoadEn: inp('HouseRoadEn'),
      };
    }, prefix).catch(() => ({}));
  }

  // Phase 1 (2026-10-27): S1 stale-fail fix (S2-র advance-নিয়মের আদলে)।
  // Site পরের ধাপে গেছে (parents anchor দেখা গেছে) অথচ failed[]-এ
  // প্রথম _fillAddressSection-এর ক্ষণস্থায়ী miss রয়ে গেছে — UI
  // আগেই এগিয়ে গেছে বলে late ack-এ পুরনো ভুল প্যানেল দেখায়।
  // শুধু ঠিকানা-ফিল্ডগুলো page থেকে আবার পড়ে যাচাই করি: যেটা
  // এখন ঠিকমতো বসেছে সেটা বাদ, আসলেই ভুলটা থাকে।
  async _dropStaleAddressFailures(prefix, data, failed) {
    const FIELD_MAP = [
      ['দেশ', 'Country', null, data.country || 'বাংলাদেশ', false],
      ['বিভাগ', 'Div', null, data.division, false],
      ['জেলা', 'Dist', null, data.district, false],
      ['সিটি কর্পোরেশন/উপজেলা', 'CityCorpCantOrUpazila', null, data.cityCorpUpazila, false],
      ['অঞ্চল', 'WardInCityCorp', 'PaurasavaOrUnion', data.paurasavaUnion, false],
      ['পৌরসভা/ইউনিয়ন', 'PaurasavaOrUnion', null, data.paurasavaUnion, false],
      ['ওয়ার্ড', 'WardInPaurasavaOrUnion', 'WardInCityCorp', data.ward, false],
      ['ডাকঘর (বাংলা)', 'PostOfc', null, data.postOfficeBn || data.postBn, true],
      ['ডাকঘর (ইংরেজি)', 'PostOfcEn', null, data.postOfficeEn || data.postEn, true],
      ['পোস্ট কোড', 'PostCode', null, data.postCode, true],
      ['গ্রাম/পাড়া/মহল্লা', 'VilAreaTownBn', null, data.villageBn || data.vilBn, true],
      ['গ্রাম/পাড়া/মহল্লা (ইংরেজি)', 'VilAreaTownEn', null, data.villageEn || data.vilEn, true],
      ['বাসা ও সড়ক (বাংলা)', 'HouseRoadBn', null, data.houseRoadBn || data.houseBn, true],
      ['বাসা ও সড়ক (ইংরেজি)', 'HouseRoadEn', null, data.houseRoadEn || data.houseEn, true],
    ];
    const actual = await this.page.evaluate((pre) => {
      const out = {};
      const selText = (n) => {
        const e = document.querySelector(`select[name="${pre}${n}"]`);
        if (!e || !e.options || e.selectedIndex < 0) return '';
        const t = String(e.options[e.selectedIndex].text || '').trim();
        return /^---/.test(t) ? '' : t;
      };
      const inp = (n) => {
        const e = document.querySelector(`input[name="${pre}${n}"]`);
        return e ? String(e.value || '').trim() : '';
      };
      for (const n of ['Country', 'Div', 'Dist', 'CityCorpCantOrUpazila', 'WardInCityCorp', 'PaurasavaOrUnion', 'WardInPaurasavaOrUnion']) out['S:' + n] = selText(n);
      for (const n of ['PostOfc', 'PostOfcEn', 'PostCode', 'VilAreaTownBn', 'VilAreaTownEn', 'HouseRoadBn', 'HouseRoadEn']) out['I:' + n] = inp(n);
      return out;
    }, prefix).catch(() => null);
    if (!actual) return 0;
    // Use the dropdown matcher for localities and punctuation-insensitive
    // equality for free text. A different ward must keep its failure.
    const loose = (s) => String(s || '').replace(/[\.\-\u2010-\u2015,\u0964]/g, '').replace(/\s+/g, '');
    const kept = [];
    let dropped = 0;
    const section = prefix === 'birthPlace' ? 'জন্মস্থানের '
      : prefix === 'permAddr' ? 'স্থায়ী ঠিকানার ' : prefix === 'prsntAddr' ? 'বর্তমান ঠিকানার ' : '';
    for (const f of failed) {
      const label = section && f.field.startsWith(section) ? f.field.slice(section.length) : f.field;
      const m = FIELD_MAP.find(([lbl]) => lbl === label);
      if (!m) { kept.push(f); continue; }
      const [, primary, alt, want, isInput] = m;
      if (!want) { kept.push(f); continue; }
      const got = isInput ? (actual['I:' + primary] || '')
        : (actual['S:' + primary] || (alt ? actual['S:' + alt] || '' : ''));
      if (got && (isInput ? loose(got) === loose(want) : exactGeoMatchIndex([got], want) === 0)) {
        dropped++; continue;
      }
      kept.push(f);
    }
    if (dropped) {
      failed.splice(0, failed.length, ...kept);
      this.progress(`↻ ধাপ ২: ${dropped}টি পুরনো ভুল বাদ দেওয়া হলো (সাইটে ঠিকমতো বসেছে)`);
    }
    return dropped;
  }

  // Phase 2 (2026-10-27): S1 stale name-fail fix — the name
  // counterpart of _dropStaleAddressFailures. The FIRST read-back
  // in submitS1 uses strict equality (actual !== want), while
  // fillInput's own check passes on ANY non-empty value — so a
  // site-mangled or cascade-cleared name that is later present in
  // equivalent form still leaves a 'সাইটে নাম ঠিকমতো বসেনি' entry
  // in the S1 ack, which the optimistic UI then paints as a late
  // panel on step 4. Names are re-validated BEFORE Next (unlike
  // addresses, which are re-checked after the parents anchor):
  // after Next the person fields may no longer be on the page, so
  // a post-Next read-back would see '' and drop nothing. Only the
  // exact read-back reason is dropped, and only on strict loose
  // equality (dots/dashes/commas/danda/spaces stripped, case-insensitive,
  // same key as addresses) — a genuine mismatch (wrong name, near-miss,
  // empty field) is KEPT, because that is a real data-quality
  // issue, not display staleness. A pure case difference is DROPPED:
  // live journal capture 2026-10-27 proved the site itself uppercases
  // English names (want Demo/Test, site holds DEMO/TEST), so case
  // alone is display form, not a different name.
  async _dropStaleNameFailures(data, failed) {
    const NAME_MAP = [
      ['নামের প্রথম অংশ (বাংলা)', 'personFirstNameBn', data.firstNameBn],
      ['নামের শেষ অংশ (বাংলা)', 'personLastNameBn', data.lastNameBn],
      ['First Name (English)', 'personFirstNameEn', data.firstNameEn],
      ['Last Name (English)', 'personLastNameEn', data.lastNameEn],
    ];
    const actual = await this.page.evaluate(() => {
      const g = (id, namePart) => {
        let el = document.querySelector(id);
        if (!el) el = document.querySelector(`input[name*="${namePart}"]`);
        return el ? String(el.value || '') : '';
      };
      return {
        personFirstNameBn: g('#personFirstNameBn', 'personFirstNameBn'),
        personLastNameBn: g('#personLastNameBn', 'personLastNameBn'),
        personFirstNameEn: g('#personFirstNameEn', 'personFirstNameEn'),
        personLastNameEn: g('#personLastNameEn', 'personLastNameEn'),
      };
    }).catch(() => null);
    if (!actual) return 0;
    const loose = (s) => String(s || '').replace(/[\.\-\u2010-\u2015,\u0964]/g, '').replace(/\s+/g, '').toLowerCase();
    const READBACK_REASON = 'সাইটে নাম ঠিকমতো বসেনি — আবার চেষ্টা করুন';
    const kept = [];
    let dropped = 0;
    for (const f of failed) {
      const m = NAME_MAP.find(([lbl]) => lbl === f.field);
      if (!m || f.reason !== READBACK_REASON) { kept.push(f); continue; }
      const [, key, rawWant] = m;
      const want = transitName(rawWant);
      const got = actual[key] || '';
      if (want && got && loose(got) === loose(want)) { dropped++; continue; }
      kept.push(f);
    }
    if (dropped) {
      failed.splice(0, failed.length, ...kept);
      this.progress(`↻ ধাপ ২: ${dropped}টি পুরনো নামের ভুল বাদ দেওয়া হলো (সাইটে ঠিকমতো বসেছে)`);
    }
    return dropped;
  }


  // Address cascade seat (2026-12-22 live): country seating resets
  // the division list async; the old code slept a fixed 1100ms and
  // seated division with no option-load wait and no delayed
  // read-back, so a late reload emptied it and Next failed with
  // "বিভাগ — যেকোনো একটি নির্বাচন করুন!". Every level now: wait
  // for options, seat exact draft value (id first), delayed
  // value/text read-back, one reseat on reset/late options.
  async _readSelectState(selectors) {
    try {
      return await this.page.evaluate((ss) => {
        for (const sel of ss) {
          try {
            const e = document.querySelector(sel);
            if (e && e.options) {
              const cur = e.selectedIndex >= 0 ? e.options[e.selectedIndex] : null;
              return { value: String(e.value || ''), text: cur ? String(cur.text || '').trim() : '' };
            }
          } catch { /* next */ }
        }
        return null;
      }, selectors);
    } catch { return null; }
  }

  // Cascade settle (2026-12-22 live, reset twice): seating country
  // triggers an async cascade reload that can wipe division/
  // district/upazila AFTER their delayed read-back and reseat —
  // the refill then re-seated country and reset them again.
  // Signature = selected value + option count; settle means the
  // same non-empty signature on two polls spaced apart.
  async _cascadeSignature(selectors) {
    try {
      const r = await this.page.evaluate((arg) => {
        for (const sel of arg.selectors) {
          try {
            const e = document.querySelector(sel);
            if (e && e.options) {
              return { value: String(e.value || ''), optCount: e.options.length,
                optSig: Array.from(e.options).map((o) => String(o.value || '')).join(',') };
            }
          } catch { /* next */ }
        }
        return null;
      }, { kind: 'cascade-signature', selectors });
      return (r && typeof r === 'object' && typeof r.optCount === 'number') ? r : null;
    } catch { return null; }
  }

  async _waitCascadeSettle(selectors, timeoutMs = 8000) {
    const sleep = async (ms) => {
      if (this.page && typeof this.page.waitForTimeout === 'function') {
        await this.page.waitForTimeout(ms).catch(() => {});
      }
    };
    let prev = await this._cascadeSignature(selectors);
    if (!prev) return true; // unknown (mock/field gone): seat waits stand
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(600);
      const cur = await this._cascadeSignature(selectors);
      if (!cur) return true;
      if (cur.optCount > 1 && cur.optSig === prev.optSig && cur.value === prev.value) return true;
      prev = cur;
    }
    return false;
  }

  _cascadeStateOk(st, valueId, candidates = []) {
    if (!st || typeof st !== 'object') return true; // unknown: seat result stands
    if (!st.value || st.value === '-1' || !st.text || /নির্বাচন করুন/.test(st.text)) return false;
    if (valueId != null && String(valueId) !== '') {
      // The official form can resolve a saved locality by its label under
      // the verified parent even when the saved ID is no longer offered.
      return st.value === String(valueId)
        || candidates.some(candidate => exactGeoMatchIndex([st.text], candidate) === 0);
    }
    return true;
  }

  // Whole-chain stability proof: every seated level read back
  // twice, spaced — a late async reset between the two passes
  // (or before the first) names the wiped levels instead of
  // letting Next discover them one validation at a time.
  async _verifyCascadeChain(prefix, descriptors) {
    const bad = new Map();
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1 && this.page && typeof this.page.waitForTimeout === 'function') {
        await this.page.waitForTimeout(700).catch(() => {});
      }
      for (const dsc of descriptors) {
        const st = await this._readSelectState(dsc.selectors);
        if (!this._cascadeStateOk(st, dsc.valueId, dsc.candidates)) bad.set(dsc.level, dsc);
      }
    }
    return [...bad.values()];
  }

  async _seatCascadeLevel(prefix, level, selectors, candidates, label, valueId, failed, sectionLabel) {
    const cands = [...new Set((Array.isArray(candidates) ? candidates : [candidates])
      .filter((c) => c && String(c).trim()).map((c) => String(c).trim()))];
    const field = `${sectionLabel} ${label}`;
    if (!cands.length && (valueId == null || String(valueId) === '')) {
      if (level === 'division') {
        console.log('ADDR-CASCADE-READBACK-FAIL:', JSON.stringify({ section: prefix, level, cause: 'empty-draft' }));
        failed.push({ field, reason: `${field} দেওয়া হয়নি — ঠিকানার ধাপে গিয়ে বিভাগ বাছুন, বাকি তথ্য অপরিবর্তিত আছে` });
        return false;
      }
      return true; // optional level unstated: site decides, as before
    }
    const readBackOk = async () => {
      if (this.page && typeof this.page.waitForTimeout === 'function') {
        await this.page.waitForTimeout(600).catch(() => {});
      }
      const st = await this._readSelectState(selectors);
      return this._cascadeStateOk(st, valueId, cands);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.navigator && typeof this.navigator.waitForOptions === 'function') {
        await this.navigator.waitForOptions(selectors.join(', '), 8000).catch(() => false);
      }
      const r = await this._selectFirstMatch(selectors, cands, label, valueId);
      if (r && r.ok && await readBackOk()) return true;
      if (attempt === 1) {
        console.log('ADDR-CASCADE-READBACK-FAIL:', JSON.stringify({ section: prefix, level, cause: r && r.ok ? 'reset-after-seat' : 'seat-failed' }));
        if (r && !r.ok && !r.skipped) failed.push({ field, reason: r.reason });
        else failed.push({ field, reason: `${field} বসার পর খালি হয়ে গেছে — আবার চেষ্টা করুন, তথ্য অপরিবর্তিত আছে` });
        return false;
      }
      this.progress(`⏳ ${field} আবার বসানো হচ্ছে…`);
    }
    return false;
  }

  async _fillAddressSection(prefix, d, failed) {
    const keep = (r) => { if (r && !r.ok && !r.skipped) failed.push({ field: r.field, reason: r.reason }); };
    // দেশ আগে বসাই — কোনো সেকশনে খালি থাকলে সাইট "পরবর্তী"-তে আটকায় (2026-10-11)
    const countrySels = [`#${prefix}Country`, `select[name="${prefix}Country"]`];
    const hasCountry = await this.page.evaluate((ss) => {
      for (const s of ss) {
        try { const e = document.querySelector(s); if (e && e.options && e.options.length > 1) return true; } catch { /* next */ }
      }
      return false;
    }, countrySels).catch(() => false);
    if (hasCountry) {
      // Never re-seat an already-exact country: the seat itself
      // fires the async cascade reset that wipes lower levels
      // (live reset-twice: refill re-seated country, division/
      // district/upazila emptied again). Exact = id match, or
      // selected text is the draft country / বাংলাদেশ / Bangladesh.
      const cur = await this._readSelectState(countrySels);
      const wantTexts = [...new Set([d.country, 'বাংলাদেশ', 'Bangladesh'].filter(Boolean).map((x) => String(x).trim()))];
      const countryExact = !!(cur && typeof cur === 'object' && cur.value && cur.value !== '-1' && (
        (d.countryId != null && String(d.countryId) !== '' && cur.value === String(d.countryId))
        || wantTexts.includes(String(cur.text || '').trim())));
      if (!countryExact) {
        keep(await this._selectFirstMatch(countrySels, [d.country || 'বাংলাদেশ'], 'দেশ', d.countryId));
        // Let the country-triggered reload finish BEFORE seating
        // division: stable division options on two spaced polls.
        if (!isForeignCountry(d.country)) {
          await this._waitCascadeSettle([`#${prefix}Div`, `select[name="${prefix}Div"]`]);
        }
      }
    }
    // AUDIT #11: a stated non-BD country has no Bangladesh division/
    // district/upazila/union/ward — the cascade is skipped whole, so
    // a stale BD cascade left in a draft can never be seated under a
    // foreign country, and no ward is invented. The exact city/area
    // text below is the address; the site's own Next decides the rest.
    const foreign = isForeignCountry(d.country);
    const sectionLabel = prefix === 'birthPlace' ? 'জন্মস্থানের'
      : prefix === 'permAddr' ? 'স্থায়ী ঠিকানার'
      : prefix === 'prsntAddr' ? 'বর্তমান ঠিকানার' : 'ঠিকানার';
    if (!foreign) {
    // Whole-chain guard: seat top-down into a scratch failure
    // list, prove every level stable (two spaced read-backs),
    // and on a late reset re-seat the WHOLE chain once from
    // division — country untouched, so no new reset is fired.
    const chainFailed = [];
    const descriptors = [];
    const seatLevel = async (level, selectors, candidates, label, valueId) => {
      const cands = [...new Set((Array.isArray(candidates) ? candidates : [candidates])
        .filter((c) => c && String(c).trim()).map((c) => String(c).trim()))];
      if (cands.length || (valueId != null && String(valueId) !== '')) {
        descriptors.push({ level, selectors, candidates: cands, label, valueId });
      }
      return this._seatCascadeLevel(prefix, level, selectors, candidates, label, valueId, chainFailed, sectionLabel);
    };
    await seatLevel('division', [`#${prefix}Div`, `select[name="${prefix}Div"]`],
      [d.division, d.divisionBn, d.divisionEn], 'বিভাগ', d.divisionId);
    await seatLevel('district', [`#${prefix}Dist`, `select[name="${prefix}Dist"]`],
      [d.district, d.districtBn, d.districtEn], 'জেলা', d.districtId);
    await seatLevel('upazila', [`#${prefix}CityCorpCantOrUpazila`, `select[name="${prefix}CityCorpCantOrUpazila"]`],
      [d.cityCorpUpazila, d.cityCorpUpazilaBn, d.cityCorpUpazilaEn], 'সিটি কর্পোরেশন/উপজেলা', d.cityCorpUpazilaId);
    // ── অঞ্চল/পৌরসভা-ইউনিয়ন + ওয়ার্ড (live-verified 2026-10-11, ঢাকা দক্ষিণ সিটি কর্পোরেশন) ──
    // সিটি কর্পোরেশন-ধাঁচ: PaurasavaOrUnion select খালি থাকে; "অঞ্চল - ৭" আসে WardInCityCorp
    // select-এ; অঞ্চল বাছলে ওয়ার্ড ("ওয়ার্ড - 71") লোড হয় WardInPaurasavaOrUnion select-এ।
    // ইউনিয়ন-ধাঁচ আগের মতোই: PaurasavaOrUnion → WardInPaurasavaOrUnion।
    const cityCorp = /সিটি কর্পোরেশন/.test(String(d.cityCorpUpazila || ''));
    const unionSlot = [`#${prefix}PaurasavaOrUnion`, `select[name="${prefix}PaurasavaOrUnion"]`];
    const cityWard = [`#${prefix}WardInCityCorp`, `select[name="${prefix}WardInCityCorp"]`];
    const unionWard = [`#${prefix}WardInPaurasavaOrUnion`, `select[name="${prefix}WardInPaurasavaOrUnion"]`];
    const hasOpts = (sels) => this.page.evaluate((ss) => {
      for (const s of ss) {
        try { const e = document.querySelector(s); if (e && e.options && e.options.length > 1) return true; } catch { /* next */ }
      }
      return false;
    }, sels).catch(() => false);
    if (d.paurasavaUnion) {
      let zonePath = cityCorp && (await hasOpts(cityWard));
      if (!zonePath && cityCorp) {
        // সিটি কর্পোরেশন বাছার পর অঞ্চল-তালিকা অ্যাসিন্ক লোড হয় — একটু অপেক্ষা করি
        zonePath = (await this.navigator.waitForOptions(`select[name="${prefix}WardInCityCorp"]`, 5000)) && (await hasOpts(cityWard));
      }
      if (zonePath) {
        await seatLevel('zone', cityWard, unionCandidates(d.paurasavaUnion), 'অঞ্চল', d.paurasavaUnionId);
      } else {
        if (!(await hasOpts(unionSlot))) await this.navigator.waitForOptions(`select[name="${prefix}PaurasavaOrUnion"]`, 8000);
        await seatLevel('union', unionSlot, unionCandidates(d.paurasavaUnion), 'পৌরসভা/ইউনিয়ন', d.paurasavaUnionId);
      }
    }
    if (d.ward) {
      if (cityCorp) {
        // অঞ্চল বাছার পর ওয়ার্ড-তালিকা অ্যাসিন্ক আসে — অপেক্ষা করে বসাই
        if (!(await hasOpts(unionWard))) await this.navigator.waitForOptions(`select[name="${prefix}WardInPaurasavaOrUnion"]`, 8000);
        if (await hasOpts(unionWard)) await seatLevel('ward', unionWard, wardCandidates(d.ward), 'ওয়ার্ড', d.wardId);
        else if (await hasOpts(cityWard)) await seatLevel('ward', cityWard, wardCandidates(d.ward), 'ওয়ার্ড', d.wardId);
        else chainFailed.push({ field: 'ওয়ার্ড', reason: 'ওয়ার্ড অপশনের তালিকা আসেনি — আবার চেষ্টা করুন, তথ্য অপরিবর্তিত আছে' });
      } else {
        if (!(await hasOpts(unionWard))) await this.navigator.waitForOptions(`select[name="${prefix}WardInPaurasavaOrUnion"]`, 6000);
        if (await hasOpts(unionWard)) await seatLevel('ward', unionWard, wardCandidates(d.ward), 'ওয়ার্ড', d.wardId);
        else if (await hasOpts(cityWard)) await seatLevel('ward', cityWard, wardCandidates(d.ward), 'ওয়ার্ড', d.wardId);
        else chainFailed.push({ field: 'ওয়ার্ড', reason: 'ওয়ার্ড অপশনের তালিকা আসেনি — আবার চেষ্টা করুন, তথ্য অপরিবর্তিত আছে' });
      }
    }
    let badLevels = await this._verifyCascadeChain(prefix, descriptors);
    if (badLevels.length || chainFailed.length) {
      for (const dsc of badLevels) {
        console.log('ADDR-CASCADE-RESET:', JSON.stringify({ section: prefix, level: dsc.level, cause: 'reset-after-chain' }));
      }
      this.progress(`⏳ ${sectionLabel} ঠিকানা আবার বসানো হচ্ছে…`);
      const reseatFailed = [];
      for (const dsc of descriptors) {
        await this._seatCascadeLevel(prefix, dsc.level, dsc.selectors, dsc.candidates,
          dsc.label, dsc.valueId, reseatFailed, sectionLabel);
      }
      badLevels = await this._verifyCascadeChain(prefix, descriptors);
      for (const f of reseatFailed) failed.push(f);
      for (const dsc of badLevels) {
        const field = `${sectionLabel} ${dsc.label}`;
        console.log('ADDR-CASCADE-RESET:', JSON.stringify({ section: prefix, level: dsc.level, cause: 'reset-after-reseat' }));
        if (!failed.some((f) => f.field === field)) {
          failed.push({ field, reason: `${field} বসার পর খালি হয়ে গেছে — আবার চেষ্টা করুন, তথ্য অপরিবর্তিত আছে` });
        }
      }
      // Empty-draft division is a data fact, not a reset: keep it
      // even when the chain reseat ran.
      for (const f of chainFailed) {
        if (/দেওয়া হয়নি/.test(f.reason) && !failed.some((x) => x.field === f.field)) failed.push(f);
      }
    }
    } // end BD cascade (#11)
    const addr = async (idPart, value, label, required, readBack) => {
      if (!value && !required) return;
      keep(await this._typeInto([`#${idPart}`, `input[name="${idPart}"]`], value, label, { required, readBack: !!readBack }));
    };
    // #11: abroad, a post office the user did not state is not
    // invented from the city — optional here, the site decides.
    await addr(prefix + 'PostOfc', d.postOfficeBn || d.postBn, 'ডাকঘর (বাংলা)', !foreign);
    await addr(prefix + 'PostOfcEn', d.postOfficeEn || d.postEn, 'ডাকঘর (ইংরেজি)', !foreign);
    // পোস্ট কোড — সাইটের দৃশ্যমান ফর্মে সাধারণত hidden থাকে (validation-এ কখনো দাবি করে না,
    // live-verified 2026-10-10); দৃশ্যমান থাকলে বসাই, নইলে চুপচাপ এড়াই
    if (d.postCode) {
      const pcEl = await this._waitVisible([`#${prefix}PostCode`, `input[name="${prefix}PostCode"]`], 3000);
      if (pcEl) keep(await this._typeInto([`#${prefix}PostCode`, `input[name="${prefix}PostCode"]`], d.postCode, 'পোস্ট কোড', {}));
    }
    // #11: the exact birth city is the area when no separate area
    // was typed — the user's own city, never an invented place.
    await addr(prefix + 'VilAreaTownBn', d.villageBn || d.vilBn || d.birthCityBn, 'গ্রাম/পাড়া/মহল্লা', true);
    await addr(prefix + 'VilAreaTownEn', d.villageEn || d.vilEn || d.birthCityEn, 'গ্রাম/পাড়া/মহল্লা (ইংরেজি)', true);
    await addr(prefix + 'HouseRoadBn', d.houseRoadBn || d.houseBn, 'বাসা ও সড়ক (বাংলা)', false, true);
    await addr(prefix + 'HouseRoadEn', d.houseRoadEn || d.houseEn, 'বাসা ও সড়ক (ইংরেজি)', false, true);
  }
}

module.exports = { StepHandler, cleanName, transitName, hasNameMarks, buildCinnos, verifyChargeToken, bnToArab, thChildSite, thChildNumber, normalizeGender, relationSiteValue, relationMatches, relationStopReason, RELATION_BN, consumeSubmitToken, isSubmitTokenConsumed, submitTokenSpentOutcome, spentSubmitTokenResult, chargeTokenRef, definitiveSubmitFailure, _setConsumedTokensFile, _clearConsumedTokensMemory, extractAckNumber, labelledAckNumber, SUBMIT_UNKNOWN_BN, normalizeBrn, brnWarning, isFamilyErrorText, isFamily180Text, FAMILY_180_REASON_BN, isSubmitConfirmWarning, isDuplicateRecordText, normalizeSubmitErr, isStaleSubmitErr, submitFieldLabel, namedSubmitFieldFailure, locateOthersFields, parentBrnSubmitAction, isParentBrnExempt, parentBrnExemptNote, PARENT_BRN_PRE2013_NOTE, PARENT_BRN_FAMILY_NOTE, relaxParentBrnGate, parseSiteDateToIso, PARENT_GATE_FIELDS, isOtherPersonRelation, applicantNameTransit, docMagicKind, validateDocUpload, DOC_MAX_BYTES, isForeignCountry, MISSION_FIELDS, houseRoadReadBack };
