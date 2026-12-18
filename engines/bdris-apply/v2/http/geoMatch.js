/**
 * Shared Bengali geo-name matcher — the ONE matcher for every geo
 * lookup: HTTP chain, HttpGeoService, the Playwright navigator
 * (injected by source into page.evaluate) and the frontend (a
 * byte-identical copy of exactGeoMatchIndex in
 * frontend/bdris-apply.html, locked by test).
 *
 * Why shared (2026-10-27, live-proven): the Stage A probe's
 * walkGeoChain matched by STRICT nameBn equality and failed live
 * at step 1 — no entry strictly equal to "চট্টগ্রাম" under parent
 * 1 — while the working path's walkToUpazila calls the SAME
 * endpoint and succeeds, because it matches loosely. Two matchers
 * had drifted apart; the probe inherited the strict one.
 *
 * EXACT matcher (2026-12-18, audit item 1): the old loose layers
 * used substring-includes either way, so ward ১২ with only ১–৯
 * listed silently seated ward ১, bare ১ could seat ১০, and a long
 * union name matched a shorter different union — then ✔ anyway,
 * with no read-back. Substring/prefix matching is GONE. Rules:
 *  - Digits are a hard gate: Bengali+ASCII normalised, the digit
 *    groups must be exactly equal (leading zeros ignored, so
 *    "ওয়ার্ড নং-০১" = "ওয়ার্ড - ১"). A numbered want never matches
 *    an unnumbered option or a different number.
 *  - Tier 1 exact normalised text; tier 2 punctuation/space-free
 *    equality (live-proven "P.M. Khali" vs "PMKhali"); tier 3 same
 *    core name where the only extra words are generic admin words
 *    on ONE side ("চট্টগ্রাম" = "চট্টগ্রাম বিভাগ", "বাগোয়ান" =
 *    "বাগোয়ান ইউনিয়ন পরিষদ", Zone-8 = অঞ্চল - ৮, Ward = ওয়ার্ড) —
 *    but "সাভার পৌরসভা" never matches "সাভার ইউনিয়ন", and
 *    "উত্তর গুনাইঘর" / "কক্সবাজার সদর" never match the short name;
 *    tier 4 a bare number ("১২") bridges only to a ward/zone label
 *    with that exact number.
 *  - More than one option in the winning tier = ambiguous = NO
 *    match. The caller fails honestly with the real options;
 *    a near value is never guessed into a government application.
 *
 * exactGeoMatchIndex is deliberately self-contained (no closures)
 * so its source can run unchanged in the browser. Do not reference
 * anything outside it. Node built-ins only. No network, no state.
 */

'use strict';

function normalizeBn(text) {
  return String(text || '')
    .replace(/[\u09DC]/g, '\u09A1\u09BC')
    .replace(/[\u09DD]/g, '\u09A2\u09BC')
    .replace(/[\u09DF]/g, '\u09AF\u09BC')
    .replace(/[\u0981\u200C\u200D]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function exactGeoMatchIndex(names, want) {
  const BN = '০১২৩৪৫৬৭৮৯';
  const norm = (t) => String(t || '')
    .replace(/\u09DC/g, '\u09A1\u09BC')
    .replace(/\u09DD/g, '\u09A2\u09BC')
    .replace(/\u09DF/g, '\u09AF\u09BC')
    .replace(/[\u0981\u200C\u200D]/g, '')
    .replace(/[০-৯]/g, (d) => String(BN.indexOf(d)))
    .toLowerCase()
    .replace(/\s+/g, ' ').trim();
  const compact = (t) => norm(t).replace(/[\s.\-\u2010-\u2015,\u0964:ঃ/()]/g, '');
  const digitsOf = (t) => (norm(t).match(/\d+/g) || [])
    .map((n) => n.replace(/^0+(?=\d)/, '')).join('-');
  const WARD = norm('ওয়ার্ড');
  const ZONE = norm('অঞ্চল');
  const SYN = { ward: WARD, zone: ZONE };
  SYN[norm('জোন')] = ZONE;
  const GENERIC = new Set(['বিভাগ', 'জেলা', 'উপজেলা', 'ইউনিয়ন', 'পরিষদ', 'পৌরসভা',
    'সিটি', 'কর্পোরেশন', 'থানা', 'নং', 'নম্বর', 'division', 'district', 'upazila',
    'union', 'parishad', 'paurasava', 'pourashava', 'municipality', 'city',
    'corporation', 'no', 'number'].map(norm));
  // Core = name tokens minus digits and generic admin words;
  // generic kept apart so পৌরসভা vs ইউনিয়ন can never merge.
  const parts = (t) => {
    const core = []; const generic = new Set();
    for (const raw of norm(t).split(/[^\p{L}\p{M}\p{N}]+/u)) {
      const tok0 = raw.replace(/\d+/g, '');
      if (!tok0) continue;
      const tok = SYN[tok0] || tok0;
      if (GENERIC.has(tok)) generic.add(tok); else core.push(tok);
    }
    return { core: core.sort().join(' '), generic };
  };
  const subset = (a, b) => [...a].every((x) => b.has(x));
  const w = norm(want);
  if (!w) return -1;
  const wDigits = digitsOf(want);
  const wCompact = compact(want);
  const wParts = parts(want);
  const list = (names || []).map((n, i) => ({ n: String(n || ''), i }))
    .filter((o) => norm(o.n) && digitsOf(o.n) === wDigits);
  const tiers = [
    (o) => norm(o.n) === w,
    (o) => !!wCompact && compact(o.n) === wCompact,
    (o) => {
      const p = parts(o.n);
      return !!wParts.core && p.core === wParts.core
        && (subset(wParts.generic, p.generic) || subset(p.generic, wParts.generic));
    },
    // Bare number <-> ward/zone label with that exact number only.
    (o) => {
      if (!wDigits) return false;
      const p = parts(o.n);
      const bare = (x) => !x.core;
      const wardZone = (x) => x.core === WARD || x.core === ZONE;
      return (bare(wParts) && wardZone(p)) || (wardZone(wParts) && bare(p));
    },
  ];
  for (const tier of tiers) {
    const hits = list.filter(tier);
    if (hits.length === 1) return hits[0].i;
    if (hits.length > 1) return -1; // ambiguous — never guess
  }
  return -1;
}

function findGeoEntry(entries, name) {
  const list = entries || [];
  const i = exactGeoMatchIndex(list.map((e) => e && e.nameBn), name);
  return i >= 0 ? list[i] : null;
}

module.exports = { normalizeBn, findGeoEntry, exactGeoMatchIndex };
