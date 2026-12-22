'use strict';
// OTP CODE-ENTRY STATE (2026-12-22). Live: code sent 200, reload/
// second press rejected 400 'ওটিপি-এর মেয়াদ শেষ হয়নি... পূর্বে
// পাঠানো ওটিপি ব্যবহার করুন', anchor found, but UI showed only
// কোড পাঠান — no boxes/submit. User held a valid code, could not enter.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/bdris-apply.html'), 'utf8');
const slice = (from, to) => {
  const a = html.indexOf(from); const b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('slice missing: ' + from);
  return html.slice(a, b);
};
const proofSrc = slice('function otpProofPhone()', 'function inFlightPrepPhone()');
function ctx() {
  const notes = [];
  const c = { S: { d: { phone: '01700000000' } }, note: (m, cls) => notes.push([m, cls]), Date, console };
  vm.createContext(c); vm.runInContext(proofSrc, c);
  return { c, notes };
}

describe('otp code-entry state survives reload / unexpired rejection', () => {
  test('proof persists in draft (phone+time, no code) and restores after reload', () => {
    const { c } = ctx();
    c.recordOtpProof('01700000000');
    expect(c.S.d.otpSentProof.phone).toBe('01700000000');
    expect(c.S.d.otpSentProof.at).toBeGreaterThan(0);
    expect(JSON.stringify(c.S.d.otpSentProof)).not.toMatch(/code|otp[^S]/i);
    // reload: fresh page memory, draft data only
    const r = ctx();
    r.c.S.d = { phone: '01700000000', otpSentProof: c.S.d.otpSentProof };
    expect(r.c.restoreOtpProof()).toBe(true);
    expect(r.c.otpProofPhone()).toBe('01700000000');
    expect(r.c.freshOtpProof()).toBe(true);
  });

  test('expired or changed-number proof does not restore', () => {
    const { c } = ctx();
    c.S.d.otpSentProof = { phone: '01700000000', at: Date.now() - 5 * 60 * 1000 - 1 };
    expect(c.restoreOtpProof()).toBe(false);
    expect(c.S.d.otpSentProof).toBeUndefined();
    c.S.d.otpSentProof = { phone: '01800000000', at: Date.now() };
    expect(c.restoreOtpProof()).toBe(false);
  });

  test('unexpired rejection for current payload adopts previous code entry', () => {
    const { c } = ctx(); // no page-memory proof (reload/deploy)
    expect(c.otpProofPhone()).toBe('');
    expect(c.adoptUnexpiredOtp('01700000000')).toBe(true);
    expect(c.otpProofPhone()).toBe('01700000000');
    expect(c.S.d.otpSentProof.at).toBeGreaterThan(0);
    const other = ctx();
    expect(other.c.adoptUnexpiredOtp('01800000000')).toBe(false); // changed number never adopts
    expect(other.c.otpProofPhone()).toBe('');
  });

  test('wiring: draft payload/open carry proof, step6 restores, both acks adopt', () => {
    expect(html).toContain('otpSentProof: S.d.otpSentProof || undefined');
    expect(html).toContain('dr.otpSentProof && dr.otpSentProof.phone');
    expect(html).toContain('function renderStep6() {\n  restoreOtpProof();');
    expect(html.match(/adoptUnexpiredOtp\(/g).length).toBe(4); // def + direct + otpPrepAck + manual ack
    expect(html).toContain("note('📲 আগের কোডটি বসান।', 'ok')");
    expect(html.match(/আগের কোডের সেশন নিশ্চিত করা যায়নি/g).length).toBe(1); // changed-number direct only
  });
});
