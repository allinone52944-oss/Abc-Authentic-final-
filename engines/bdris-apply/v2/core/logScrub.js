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
/* An application/ack number in a log line: last 4 only, enough to
   follow one job through the journal, never the number itself. */
function maskLogId(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return 'unknown';
  return s.length <= 4 ? '•••' : '•••' + s.slice(-4);
}
module.exports = { scrubLogText, maskLogId };
