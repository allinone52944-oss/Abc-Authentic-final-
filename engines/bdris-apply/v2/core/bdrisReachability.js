'use strict';
/* AUDIT #17 — BDRIS unreachable: circuit breaker + real Bengali error.
   Proven shape (2026-11-26 routing loop): bdris.gov.bd simply does
   not open from this server, yet every session, warm page and
   retry paid the full navigation timeout again and the customer
   got an English Playwright line or a generic "try again". Now:
   - a navigation failure is classified (network/timeout/no form
     content = unreachable; anything else is not the breaker's);
   - 3 consecutive unreachable failures open the breaker for 60s:
     further attempts answer immediately in Bengali, no browser
     navigation, no RAM spent on a route that is down;
   - after the window ONE probe is allowed (half-open); success
     closes the breaker, failure re-opens it. A success at any
     time resets the streak, so a healed route needs no restart.
   The breaker never blocks an already-loaded session, a draft, or
   the own flow — only new navigations to the government site. */
const BDRIS_UNREACHABLE_BN = 'সরকারি সাইট (bdris.gov.bd) এখন এই সার্ভার থেকে খুলছে না — এটি আপনার তথ্যের ভুল নয়। আপনার তথ্য ও খসড়া অক্ষত আছে; কিছুক্ষণ পর আবার চেষ্টা করুন।';
const BDRIS_TIMEOUT_BN = 'সরকারি সাইট সময়মতো উত্তর দেয়নি — আপনার তথ্য ও খসড়া অক্ষত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।';

function isBdrisUnreachable(err) {
  const m = String((err && (err.message || err.code)) || err || '');
  return /net::|ERR_(TIMED_OUT|CONNECTION|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|NETWORK|INTERNET|TUNNEL|PROXY|SSL|CERT)|ECONN(REFUSED|RESET|ABORTED)|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|form content not loaded|no \/br\/application link|Navigation timeout|page\.goto: Timeout|Timeout \d+ms exceeded/i.test(m);
}

class BdrisCircuitBreaker {
  constructor({ threshold = 3, openMs = 60000, now = () => Date.now() } = {}) {
    this.threshold = threshold; this.openMs = openMs; this.now = now;
    this.failures = 0; this.openUntil = 0; this.probeInFlight = false;
  }
  /* true = a navigation may run now. In half-open exactly one
     probe runs; concurrent callers get the honest Bengali answer
     instead of piling navigations onto a down route. */
  allow() {
    if (!this.openUntil) return true;
    if (this.now() < this.openUntil) return false;
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }
  recordSuccess() { this.failures = 0; this.openUntil = 0; this.probeInFlight = false; }
  recordFailure(err) {
    const wasProbe = this.probeInFlight;
    this.probeInFlight = false;
    if (!isBdrisUnreachable(err)) return false;
    this.failures++;
    if (wasProbe || this.failures >= this.threshold) this.openUntil = this.now() + this.openMs;
    return true;
  }
  isOpen() { return !!this.openUntil && this.now() < this.openUntil; }
  unreachableError() {
    const e = new Error(BDRIS_UNREACHABLE_BN);
    e.code = 'BDRIS_UNREACHABLE';
    return e;
  }
}
module.exports = { BdrisCircuitBreaker, isBdrisUnreachable, BDRIS_UNREACHABLE_BN, BDRIS_TIMEOUT_BN };
