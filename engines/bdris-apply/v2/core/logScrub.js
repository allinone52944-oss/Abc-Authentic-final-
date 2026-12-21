'use strict';
/* AUDIT #18 — one log scrub for the whole engine.
   Journal lines must never carry a name, phone, BRN, DOB, email,
   application number, OTP or a typed field value. Numbers and
   emails are recognisable; names are not, so quoted segments
   (where Playwright and site errors put the value: fill('…'),
   "…") are masked whole, URL query/hash are dropped, and long
   digit runs (ASCII or Bengali, separators included) collapse.
   Short numbers that ARE the diagnosis (type 40/41, 180 days,
   HTTP 400, timeouts in ms) survive. Customer-facing reasons are
   NOT scrubbed here — the user needs the real reason for their
   own filing; this is for logs only. */
function scrubLogText(text, max = 300) {
  return String(text == null ? '' : text)
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1')
    .replace(/[^\s@'"]+@[^\s@'"]+/g, '•••@•••')
    .replace(/'[^'\n]{2,}'/g, "'•••'")
    .replace(/"[^"\n]{2,}"/g, '"•••"')
    .replace(/[0-9০-৯]{1,4}[\/\-][0-9০-৯]{1,2}[\/\-][0-9০-৯]{1,4}/g, '•••') // dates
    .replace(/[0-9০-৯]+(?:[ \-][0-9০-৯]+)*/g, (m) => {
      const n = (m.match(/[0-9০-৯]/g) || []).length;
      // A spaced phone/BRN is 9+ digits; 'HTTP 400 180 days' is not.
      return (/[ \-]/.test(m) ? n >= 9 : n >= 6) ? '•••' : m;
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
/* A site REASON for the journal (2026-12-22). The caller passes the
   raw message TEXT, never JSON.stringify(...) of an object holding
   it: JSON puts the whole sentence in quotes and scrubLogText then
   masks it whole ('•••'), which is exactly how a live BDRIS 400 the
   user could see on screen became unreadable in the journal.
   This keeps the unquoted Bengali/English wording (and short
   diagnostic numbers: HTTP 400, type 40/41, 180) while masking,
   BEFORE scrubLogText runs on top of it (quoted segments, emails,
   dates, URL queries stay masked exactly as before):
   - credential assignments (token=…, OTP: 123456, Bearer …)
   - dotted tokens (charge/JWT shape), mixed letter+digit
     identifiers of 8+ chars and any 12+ char token with a digit
     (letter-only codes like SUBMIT_OUTCOME_UNKNOWN survive)
   - every digit run totalling 6+ digits, separators included, so
     a 6-digit code, a spaced '123 456', an 11-digit phone, a
     17-digit BRN and an application number all collapse — stricter
     than scrubLogText, whose spaced-run rule starts at 9.
   scrubLogText itself is unchanged, so its existing callers mask
   exactly what they masked before. */
function scrubLogReason(text, max = 300) {
  let s = String(text == null ? '' : text)
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1')
    .replace(/[^\s@'"]+@[^\s@'"]+/g, '•••@•••')
    .replace(/\b(token|secret|password|authorization|bearer|cookie|csrf|otp|brn|nid|phone)\b(\s*[:=]\s*|\s+)(\S+)/gi,
      (m, k, sep, v) => (/[0-9০-৯]/.test(v) || /^[A-Za-z0-9._-]{8,}$/.test(v) ? `${k}${sep}•••` : m))
    .replace(/\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,}\b/g, '•••')
    .replace(/\b[A-Za-z0-9_-]{8,}\b/g, (m) => (
      (/[0-9]/.test(m) && (/[A-Za-z]/.test(m) || m.length >= 12)) ? '•••' : m))
    .replace(/\+?[0-9০-৯]+(?:[ \-.][0-9০-৯]+)*/g, (m) => (
      ((m.match(/[0-9০-৯]/g) || []).length >= 6) ? '•••' : m));
  return scrubLogText(s, max);
}
/* An application/ack number in a log line: last 4 only, enough to
   follow one job through the journal, never the number itself. */
function maskLogId(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return 'unknown';
  return s.length <= 4 ? '•••' : '•••' + s.slice(-4);
}
module.exports = { scrubLogText, scrubLogReason, maskLogId };
