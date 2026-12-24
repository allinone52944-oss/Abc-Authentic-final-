'use strict';
/* PREMIUM ERRORS (2026-12-22), synthetic only — no OTP, no submit,
   no login. User's live example: one OTP 400 as a warning box AND an
   error box, wrappers/status/field prefix/next-action and all.
   Wanted: ONE clean card showing only
   "একই মোবাইল নম্বর সর্বোচ্চ ৫ বার ব্যবহার করতে পারবেন।" */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '../../../..');
const html = fs.readFileSync(path.join(root, 'frontend/bdris-apply.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'frontend/css/bdris-application-clean.css'), 'utf8');
const CAP = 'একই মোবাইল নম্বর সর্বোচ্চ ৫ বার ব্যবহার করতে পারবেন।';

function extractFn(name) {
  const start = html.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  const open = html.indexOf('{', start); let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(name);
}
function load() {
  const elsMap = {};
  const mk = (id) => (elsMap[id] = { id, className: '', innerHTML: '', onclick: null });
  ['failBox', 'sysBanner', 'liveNote'].forEach(mk);
  const classes = new Set();
  const c = {
    console, S: {},
    $: (id) => elsMap[id] || (id === 'bnAct' && elsMap.failBox.innerHTML.includes('bnAct') ? mk('bnAct') : null),
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x])),
    document: { body: { classList: { add: (x) => classes.add(x), remove: (x) => classes.delete(x) } } },
  };
  vm.createContext(c);
  vm.runInContext(['san', 'note', 'sanitizeCls', 'noteOff', 'cleanErrorText',
    'cleanErrorLines', 'renderErrorCard', 'clearErrorCard', 'setErrorCard', 'showFail',
    'hideFail', 'showBanner', 'hideBanner', 'isOtpCapReason', 'otpSendFailItem', 'otpErrorText']
    .map(extractFn).join('\n'), c);
  return { c, elsMap, classes };
}
const text = (h) => String(h).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('exact reason alone', () => {
  it('live example, both old boxes clean to the one sentence', () => {
    const { c } = load();
    assert.equal(c.cleanErrorText(
      `⚠️ 6500-এ শেষ হওয়া নম্বরে কোড পাঠানোর চেষ্টা হয়েছে। BDRIS বলছে: সাইটের সেন্ড-জবাব: 400 — ${CAP} ` +
      'পরের কাজ: অন্য fresh নম্বর দিন — এই নম্বরে আর কোড আসবে না, অন্য নম্বর ব্যবহার করুন।'), CAP);
    assert.equal(c.cleanErrorText(`ওটিপি পাঠান — সাইটের সেন্ড-জবাব: 400 — ${CAP}`), CAP);
    assert.equal(c.otpErrorText('6500',
      [{ field: 'ফরম যাচাই', reason: 'validateForm() false' },
       { field: 'ওটিপি পাঠান', code: 'OTP_SEND_REJECTED', reason: `সাইটের সেন্ড-জবাব: 400 — ${CAP}` }]), CAP);
  });
  it('direct path, docs, submit, parents, page-missing, machine text', () => {
    const { c } = load(); const f = c.cleanErrorText;
    assert.equal(f(`OTP send returned status 400: ${CAP}. Number capped, change number.`), CAP);
    assert.equal(f('OTP send returned status 400: ওটিপি-এর মেয়াদ শেষ হয়নি।. Previous code still valid.'),
      'ওটিপি-এর মেয়াদ শেষ হয়নি।');
    assert.equal(f('BDRIS এগোতে দিচ্ছে না — × Error প্রয়োজনীয় ফাইল আপলোড করা হয়নি [officeAddressType]'),
      'প্রয়োজনীয় ফাইল আপলোড করা হয়নি');
    assert.equal(f('চূড়ান্ত সাবমিট — সাইটের বার্তা: কোডটি সঠিক নয়।'), 'কোডটি সঠিক নয়।');
    assert.equal(f('Submit returned status 400: আবেদনটি ইতিমধ্যে আছে।.'), 'আবেদনটি ইতিমধ্যে আছে।');
    assert.equal(f('BDRIS বলছে সন্তানদের বয়সের ব্যবধান অন্তত ১৮০ দিন হতে হবে (Difference of age among children needs to be at least 180 days)'),
      'সন্তানদের বয়সের ব্যবধান অন্তত ১৮০ দিন হতে হবে');
    assert.equal(f('পেজ পাওয়া যায়নি (কোনো ধাপের ঘরই দেখা যাচ্ছে না) — নতুন সংযোগে আবার বসানোর পরও সার্ভার ফর্ম দিচ্ছে না।'),
      'সরকারি সাইটের ফর্ম খোলা যায়নি।');
    assert.equal(f('submitS0 ব্যর্থ'), 'সরকারি সাইটে সমস্যা হয়েছে।');
    assert.equal(f('SESSION_EXPIRED'), 'সেশন শেষ হয়ে গেছে।');
    assert.equal(f('OTP verify returned status 400.'), 'কোডটি গ্রহণ হয়নি।');
    assert.equal(f('Playwright fallback failed at submit'), 'আবেদন জমা হয়নি।');
    assert.equal(f('কোড পাঠানো যাচাই হয়নি (MESSAGE_SENT)'), 'কোড পাঠানো যাচাই হয়নি');
    assert.ok(!/captcha|ক্যাপচা/i.test(f('captcha যাচাই হয়নি।')));
    // A field the reason does not name survives; a repeated one goes.
    assert.equal(f('পিতার জন্ম নিবন্ধন — তথ্য পাওয়া যায়নি।'), 'পিতার জন্ম নিবন্ধন — তথ্য পাওয়া যায়নি।');
    assert.equal(f('লিঙ্গ — লিঙ্গ বেছে নিন'), 'লিঙ্গ বেছে নিন');
    assert.equal(f('Click to select your birth date [personInfoForBirth.father.personBirthDate]'),
      'Click to select your birth date');
  });
  it('gives the duplicate record guidance once, even when formatted twice', () => {
    const { c } = load();
    const reason = 'এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে - ************1234';
    const expected = reason + '। সংশ্লিষ্ট নিবন্ধন কার্যালয়ে তথ্য যাচাই করুন।';
    assert.equal(c.cleanErrorText('× check_circle Error! ' + reason), expected);
    assert.equal(c.cleanErrorText(c.cleanErrorText('! ' + reason)), expected);
  });
  it('joined reasons split, pointers/consequences drop beside a reason', () => {
    const { c } = load();
    assert.deepEqual([...c.cleanErrorLines([
      'যোগাযোগ ধাপ — পেজ পাওয়া যায়নি (খালি/স্টাব পাতা) — নিচের আসল কারণটি দেখুন',
      'পুনঃচেষ্টা — আবেদনের ভিত্তি: সরকারি সাইটের ফর্ম খোলা যায়নি | ডকুমেন্ট — কমপক্ষে ১টি ছবি বাধ্যতামূলক',
      'ঠিকানা — ব্যর্থতার কারণে পাঠানো যায়নি',
      'আপনার তথ্য হারায়নি — এই পর্দাতেই আছে। মিলিয়ে দেখে আবার “পরবর্তী” চাপুন।',
    ])], ['সরকারি সাইটের ফর্ম খোলা যায়নি', 'কমপক্ষে ১টি ছবি বাধ্যতামূলক']);
  });
});

describe('one failure = one card', () => {
  it('live sequence showFail -> note -> banner: one box, exact sentence, button only', () => {
    const { c, elsMap, classes } = load();
    let clicked = 0;
    c.showFail([`ওটিপি পাঠান — সাইটের সেন্ড-জবাব: 400 — ${CAP}`]);
    c.note(`⚠️ BDRIS বলছে: সাইটের সেন্ড-জবাব: 400 — ${CAP} পরের কাজ: অন্য নম্বর দিন।`, 'warn');
    c.showBanner('warn', c.esc(CAP), () => { clicked++; }, 'নম্বর বদলান');
    assert.equal(elsMap.failBox.className, 'failbox on');
    assert.equal(elsMap.sysBanner.innerHTML, '', 'no second banner box');
    assert.equal(elsMap.liveNote.innerHTML, '', 'no duplicate note');
    assert.equal(text(elsMap.failBox.innerHTML), `! ${CAP} নম্বর বদলান`);
    assert.ok(!/400|সেন্ড-জবাব|BDRIS বলছে|পরের কাজ|অনুগ্রহ করে|ওটিপি পাঠান —|সমস্যা হয়েছে|সতর্কতা|<ul/.test(elsMap.failBox.innerHTML));
    assert.equal((elsMap.failBox.innerHTML.match(/errcard/g) || []).length, 1);
    assert.ok(classes.has('errcard-on'), 'sync hints hidden while card is on');
    elsMap.bnAct.onclick(); assert.equal(clicked, 1, 'recovery button still works');
  });
  it('banner-only, note-first, info retry and clear', () => {
    const { c, elsMap } = load();
    c.note('🔄 সংযোগ নতুন — কাগজপত্রের ধাপ থেকে আবার এগোনো দরকার', 'warn');
    c.showBanner('warn', 'সংযোগ নতুন হয়েছে।', () => {}, 'কাগজ আবার পাঠান');
    assert.equal(elsMap.liveNote.innerHTML, '');
    assert.equal(text(elsMap.failBox.innerHTML), '! সংযোগ নতুন হয়েছে। কাগজ আবার পাঠান');
    c.hideBanner();
    assert.equal(elsMap.failBox.innerHTML, '');
    // Outcome-unknown: safety lines kept, retry button joins the card.
    c.showFail(['সাবমিটের ফল জানা যায়নি — আবেদন হয়েছে কিনা যাচাই করে আবার চেষ্টা করুন',
      'কাটা টাকা এখনই ফেরত দেওয়া হয়নি, কারণ আবেদন জমা হয়ে থাকতেও পারে — জমা না হওয়া নিশ্চিত হলে টাকা ওয়ালেটে ফেরত যাবে।']);
    c.showBanner('info', 'আবেদন হয়েছে কিনা যাচাই করে নিন।', () => {}, 'সরাসরি আবার চেষ্টা');
    assert.equal(elsMap.sysBanner.innerHTML, '');
    assert.match(text(elsMap.failBox.innerHTML), /কাটা টাকা/);
    assert.match(text(elsMap.failBox.innerHTML), /সরাসরি আবার চেষ্টা$/);
    c.hideFail(); assert.equal(elsMap.failBox.className, 'failbox');
  });
  it('several real problems: short lines, no heading, escaped once', () => {
    const { c, elsMap } = load();
    c.showFail(['বিভাগ', 'ওয়ার্ড', 'মোবাইল নম্বর (১১ ডিজিট, 01 দিয়ে শুরু)']);
    assert.equal((elsMap.failBox.innerHTML.match(/<li>/g) || []).length, 3);
    assert.ok(!/অনুগ্রহ করে/.test(elsMap.failBox.innerHTML));
    c.showBanner('err', c.esc('নামে < চিহ্ন আছে।'));
    c.hideFail();
    c.showBanner('err', c.esc('নামে < চিহ্ন আছে।'));
    assert.ok(elsMap.failBox.innerHTML.includes('&lt;') && !elsMap.failBox.innerHTML.includes('&amp;lt;'));
  });
  it('waiting/ok notes are not errors; busy note still renders', () => {
    const { c, elsMap } = load();
    c.note('⏳ কোড পাঠানো হচ্ছে…', 'warn', true);
    assert.match(elsMap.liveNote.innerHTML, /কোড পাঠানো হচ্ছে/);
    c.note('📲 কোড পাঠানো হয়েছে', 'ok');
    assert.match(elsMap.liveNote.innerHTML, /কোড পাঠানো হয়েছে/);
  });
});

describe('display only', () => {
  it('engine reasons, logs and logic untouched; heading suppressed in CSS', () => {
    const sh = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');
    assert.match(sh, /সাইটের সেন্ড-জবাব: \$\{bad\.status\}/, 'journal/failure_reason keep status');
    assert.match(sh, /S4OTP-OUTCOME/); assert.match(sh, /OTP-SEND-NET/);
    assert.match(html, /isOtpCapReason\(s\) \{ return \/সর্বোচ্চ ৫ বার/);
    assert.match(css, /\.page-bdris-apply \[data-engine-feedback="error"\]::before/);
    assert.match(css, /content: none/);
    assert.match(css, /@media \(max-width: 600px\)/);
    assert.match(html, /bdris-application-clean\.css\?v=20261222-1/);
    assert.ok(!html.includes('অনুগ্রহ করে নিচের তথ্যগুলো ঠিক করুন:<ul>'));
  });
});
