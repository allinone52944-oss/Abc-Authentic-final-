'use strict';
/* New everify design wiring: ALTCHA checkbox ticked by the customer,
   name+mobile entry fields, clean separate manual mode. */
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '../../../frontend/birth-final.html'), 'utf8');

test('entry form carries name and mobile, synced to record', () => {
  expect(page).toContain('id="nameEn"');
  expect(page).toContain('id="mobile"');
  expect(page).toContain("document.getElementById('rec_nameEn')");
  expect(page).toContain('/^01[3-9]\\d{8}$/');
});

test('customer ticks robot checkbox; payload is theirs', () => {
  expect(page).toContain('id="robotCard"');
  expect(page).toContain('আমি রোবট নই');
  expect(page).toContain("API+'/api/altcha-challenge'");
  expect(page).toContain('crypto.subtle.digest');
  expect(page).toContain('altcha:S.altchaPayload');
  expect(page).not.toContain('id="capAns"');
});

test('manual mode is separate and labelled unverified', () => {
  expect(page).toContain('id="manualBanner"');
  expect(page).toContain('BDRIS যাচাই হবে না');
  expect(page).toContain("API+'/api/manual-preview'");
  expect(page).toContain("'/api/manual-pdf'");
  expect(page).toContain('function enterManual()');
  expect(page).toContain('function exitManual()');
});

test('premium motion respects reduced motion', () => {
  expect(page).toContain('.robot-card.verified .robot-box path');
  expect(page).toContain('@media (prefers-reduced-motion: reduce)');
});
