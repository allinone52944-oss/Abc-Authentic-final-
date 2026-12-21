/**
 * Parent-verify NO-STOP, frontend half (2026-12-18) — extracted-function
 * tests against frontend/bdris-apply.html. Synthetic data only; no
 * browser, no live site, no OTP/login/payment.
 *
 * The user rule: people come to apply easily and our own flow must not
 * trap them. With real BRN+DOB given the engine tries, shows the honest
 * result per parent, and moves on when the site advanced — only a
 * genuine site rejection stops the step, with its real reason.
 *
 * Behavioural here (VM, stubbed DOM): visible progress + stuck-guard
 * refresh, in-place badges (✔ only when true), one-click Step-3 lock
 * (second press sends no second op), lock release on ack/abort but not
 * while queued, _passedOps independent of the verify outcome, 2013
 * required-BRN validation intact, pre-2013 exemption intact.
 * Static where the full page DOM would be needed: the manualStepAck
 * gate removal + stale-data safety, PROGRESS wiring, hint copy.
 * Run: node --test engines/bdris-apply/v2/tests/parent-verify-no-stop-frontend.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const htmlPath = path.join(__dirname, '..', '..', '..', '..', 'frontend', 'bdris-apply.html');
const html = fs.readFileSync(htmlPath, 'utf8');

function extractFn(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in bdris-apply.html`);
  const open = html.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}') { depth -= 1; if (depth === 0) return html.slice(start, i + 1); }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

function el() {
  return {
    innerHTML: '', className: '', textContent: '', value: '', disabled: false,
    dataset: {}, classList: { add() {}, remove() {} },
  };
}

const SYNTH = () => ({
  father: { brn: '12345678901234567', dob: '1990-01-01', nameBn: 'পরীক্ষা পিতা', nameEn: 'Test Father', nationality: 'বাংলাদেশী' },
  mother: { brn: '12345678901234568', dob: '1992-01-01', nameBn: 'পরীক্ষা মাতা', nameEn: 'Test Mother', nationality: 'বাংলাদেশী' },
});

function load() {
  const elsById = {};
  const buttons = [el(), el(), el()];
  const calls = { emit: [], goStep: [], autoSave: [], fail: [], advance: [] };
  const S = {
    verify: { father: null, mother: null },
    verifyReason: { father: null, mother: null },
    d: { s1: { dob: '2020-05-01' }, s2: SYNTH(), uiStep: 3 },
    cur: 3, view: 'flow', _opQ: [], _waitingAck: null, _opBusy: false,
    _passedOps: {}, _sentP: {},
  };
  const ctx = {
    S, console,
    $: (id) => (elsById[id] = elsById[id] || el()),
    els: (sel) => (sel === '#btnRow .btn' ? buttons : []),
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    setInterval: () => 7, clearInterval: () => {},
    setTimeout: () => 8, clearTimeout: () => {},
    OPS: [{ op: 'SUBMIT_S0' }, { op: 'SUBMIT_S1' }, { op: 'SUBMIT_S2' }, { op: 'SUBMIT_S2B' }],
    collectStep3: () => {},
    showFail: (l) => calls.fail.push(l),
    hideFail: () => {}, note: () => {}, noteOff: () => {}, traceQ: () => {},
    pumpOpQ: () => {},
    payloadFor: () => Object.assign({}, S.d.s2, { applicantDob: S.d.s1.dob }),
    stepChanged: () => !!ctx._changed,
    goStep: (n) => calls.goStep.push(n),
    autoSaveDraft: (n) => calls.autoSave.push(n),
    emitStep: (op, p) => { calls.emit.push([op, p]); S._opQ.push({ op, payload: p }); },
    parentBrnWarnings: () => [],
    resendFrom: () => {},
    advanceAndSend: (n, op) => calls.advance.push([n, op]),
  };
  vm.createContext(ctx);
  vm.runInContext(['san', 'cleanErrorText', 'isEngineFailure', 'opProgressTimeText', 'opProgressShow', 'opProgressClear',
    'normVerifyState', 'parentBadgeHtml', 'paintParentBadges', 'applyVerifyMeta',
    'settlePendingVerify', 's2InFlight', 'lockStep3', 'unlockStep3',
    'parentSyncPending', 'beginParentVerifyUi', 'opLockActive', 'armBusyWatchdog', 'refreshOpWatchdog', 'ackMatchesInFlight', 'progressMatchesInFlight', 'handleOpProgress', 'opFinish', 'opAbort',
    'isParentBrnExemptClient', 'bnDigits', 'dobErrorBn', 'submitStep3',
  ].map(extractFn).join('\n'), ctx);
  return { ctx, S, elsById, buttons, calls };
}

describe('visible progress line', () => {
  it('PROGRESS renders on its own line, refreshes the stuck guard, paints the badge in place', () => {
    const { ctx, S, elsById } = load();
    S._opBusy = true; S._waitingAck = 'SUBMIT_S2';
    S._opStartedAt = Date.now() - 100000;
    ctx.$('father_brn').value = 'typed-by-user';
    ctx.handleOpProgress({ status: 'PROGRESS', op: 'SUBMIT_S2', parent: 'father', message: 'পিতার তথ্য যাচাই হচ্ছে' });
    assert.ok(Date.now() - S._opStartedAt < 5000, 'stuck guard measures silence, not total time');
    assert.equal(elsById.opProgress.className, 'opprogress on');
    assert.match(elsById.opProgress.innerHTML, /পিতার তথ্য যাচাই হচ্ছে/);
    assert.match(elsById.opProgress.innerHTML, /সেকেন্ড/, 'elapsed shown');
    assert.match(elsById.father_vbadge.innerHTML, /যাচাই চলছে/);
    assert.equal(elsById.father_brn.value, 'typed-by-user', 'no re-render wiped the input');
  });

  it('a different op ack does not clear the verify line; its own ack does', () => {
    const { ctx, S, elsById } = load();
    ctx.opProgressShow('পিতামাতার তথ্য যাচাই হচ্ছে…', 'SUBMIT_S2');
    ctx.opProgressClear('SUBMIT_S1');
    assert.equal(elsById.opProgress.className, 'opprogress on');
    ctx.opProgressClear('SUBMIT_S2');
    assert.equal(elsById.opProgress.className, 'opprogress');
    assert.equal(S._opProg, null);
  });
});

describe('honest badges — ✔ only when truly verified', () => {
  it('every state renders honestly', () => {
    const { ctx } = load();
    assert.match(ctx.parentBadgeHtml(true), /✔ যাচাই সফল/);
    for (const v of [false, 'inconclusive', 'pending', 'skipped-pre2013', 'skipped-family', null]) {
      assert.ok(!ctx.parentBadgeHtml(v, 'কারণ').includes('✔'), `${v} must never show ✔`);
    }
    assert.match(ctx.parentBadgeHtml(false, 'নম্বর মেলেনি'), /✖ যাচাই মেলেনি/);
    assert.match(ctx.parentBadgeHtml(false, 'নম্বর মেলেনি'), /নম্বর মেলেনি/, 'real reason shown');
    assert.match(ctx.parentBadgeHtml('inconclusive', 'সাইট সাড়া দেয়নি'), /যাচাই নিশ্চিত হয়নি/);
    assert.match(ctx.parentBadgeHtml('pending'), /যাচাই চলছে/);
    assert.ok(!ctx.parentBadgeHtml(false, '<b>x</b>').includes('<b>x</b>'), 'reason escaped');
  });

  it('contract shapes: null is inconclusive, strings and single-parent meta work, unknown changes nothing', () => {
    const { ctx, S } = load();
    ctx.applyVerifyMeta({ verifyStatus: { father: true, mother: null }, verifyReason: { mother: 'সময় শেষ' } });
    assert.equal(S.verify.father, true);
    assert.equal(S.verify.mother, 'inconclusive');
    assert.equal(S.verifyReason.mother, 'সময় শেষ');
    ctx.applyVerifyMeta({ verifyState: { father: 'mismatch', mother: 'skipped-pre2013' } });
    assert.equal(S.verify.father, false);
    assert.equal(S.verify.mother, 'skipped-pre2013');
    ctx.applyVerifyMeta({ parent: 'mother', verifyState: null, reason: 'সাড়া নেই' });
    assert.equal(S.verify.mother, 'inconclusive');
    assert.equal(S.verifyReason.mother, 'সাড়া নেই');
    ctx.applyVerifyMeta({ verifyState: { mother: 'duplicate' }, verifyReason: { mother: 'একাধিক জন্মের রেকর্ড পাওয়া গেছে' } });
    assert.equal(S.verify.mother, 'inconclusive', 'duplicate badge honest, never verified');
    ctx.applyVerifyMeta({ verifyState: { father: 'some-future-value' } });
    assert.equal(S.verify.father, false, 'unknown value never guesses a badge');
    ctx.applyVerifyMeta({ verifyState: { father: { status: 'verified', reason: 'পুরনো' } } });
    assert.equal(S.verify.father, true);
    assert.equal(S.verifyReason.father, null, 'verified clears the old reason');
  });

  it('pending settles to inconclusive when the op ends — never pending forever', () => {
    const { ctx, S } = load();
    S.verify.father = 'pending'; S.verify.mother = true;
    ctx.settlePendingVerify();
    assert.equal(S.verify.father, 'inconclusive');
    assert.equal(S.verify.mother, true);
  });
});

describe('Step 3 — one click, locked, no gate', () => {
  it('one press: draft first, visible line, pending badges, locked buttons, exactly one op', () => {
    const { ctx, S, elsById, buttons, calls } = load();
    buttons[0].dataset.was = '1'; // busy() held it — the op lock must take ownership
    ctx.submitStep3();
    assert.deepEqual(calls.autoSave, [3], 'draft saved before the op');
    assert.equal(calls.emit.length, 1);
    assert.equal(calls.emit[0][0], 'SUBMIT_S2');
    assert.equal(elsById.opProgress.className, 'opprogress on');
    assert.match(elsById.opProgress.innerHTML, /পিতামাতার তথ্য যাচাই হচ্ছে…/);
    assert.match(elsById.father_vbadge.innerHTML, /যাচাই চলছে/);
    assert.ok(buttons.every(b => b.disabled), 'Next/buttons locked');
    assert.equal(buttons[0].dataset.was, undefined, 'busy() watchdog cannot re-open this lock');
    ctx.submitStep3(); // second press, even past the disabled buttons
    assert.equal(calls.emit.length, 1, 'no second op');
    assert.equal(S._s2Locked, true);
  });

  it('the lock has no timer of its own — progress, not a 90s watchdog, decides', () => {
    assert.ok(!extractFn('lockStep3').includes('setTimeout'));
    assert.ok(!extractFn('beginParentVerifyUi').includes('busy('));
  });

  it('lock holds while S2 is queued behind another op, opens on its ack, opens on abort', () => {
    const { ctx, S, buttons } = load();
    ctx.submitStep3();                       // S2 queued
    S._waitingAck = 'SUBMIT_S1'; S._opBusy = true;
    ctx.opFinish();                          // earlier op acks
    assert.equal(S._s2Locked, true, 'still queued — still locked');
    S._opQ = []; S._waitingAck = 'SUBMIT_S2'; S._opBusy = true;
    ctx.opFinish();                          // S2 acks
    assert.equal(S._s2Locked, false);
    assert.ok(buttons.every(b => !b.disabled));

    const b = load();
    b.ctx.submitStep3();
    b.ctx.opAbort();                         // stuck guard / session loss path
    assert.equal(b.S._s2Locked, false);
    assert.equal(b.S.verify.father, 'inconclusive', 'honest badge after abort');
    assert.equal(b.elsById.opProgress.className, 'opprogress');
  });

  it('passed + unchanged goes to step 4 whatever the verify outcome', () => {
    for (const outcome of [true, false, 'inconclusive', null]) {
      const { ctx, S, calls } = load();
      S._passedOps.SUBMIT_S2 = true;
      S.verify.father = outcome; S.verify.mother = outcome;
      ctx._changed = false;
      ctx.submitStep3();
      assert.deepEqual(calls.goStep, [4], `outcome ${outcome} must not re-open the gate`);
      assert.equal(calls.emit.length, 0, 'unchanged passed step is not re-sent');
    }
  });

  it('changed data still re-sends — the site must hold what was typed', () => {
    const { ctx, S, calls } = load();
    S._passedOps.SUBMIT_S2 = true;
    ctx._changed = true;
    ctx.submitStep3();
    assert.equal(calls.emit.length, 1);
    assert.deepEqual(calls.goStep, []);
  });

  it('2013 validation intact: missing/short BRN or missing DOB sends nothing and locks nothing', () => {
    for (const breakIt of [
      (S) => { S.d.s2.father.brn = ''; },
      (S) => { S.d.s2.mother.brn = '123'; },
      (S) => { S.d.s2.father.dob = ''; },
      (S) => { S.d.s2.mother.nameBn = ''; },
    ]) {
      const { ctx, S, calls, buttons } = load();
      breakIt(S);
      ctx.submitStep3();
      assert.equal(calls.emit.length, 0);
      assert.equal(calls.fail.length, 1, 'the missing field is named');
      assert.ok(buttons.every(b => !b.disabled));
      assert.ok(!S._s2Locked);
    }
  });

  it('pre-2013 exemption intact: no BRN still advances the old way', () => {
    const { ctx, S, calls } = load();
    S.d.s1.dob = '2010-01-01'; S.d.uiStep = 3;
    S.d.s2.father.brn = ''; S.d.s2.mother.brn = '';
    S.d.s2.father.dob = ''; S.d.s2.mother.dob = '';
    ctx.submitStep3();
    assert.deepEqual(calls.advance, [[4, 'SUBMIT_S2']]);
    assert.equal(calls.fail.length, 0);
  });
});

describe('static — gate removed, stale safety kept, wiring', () => {
  it('no frontend verify gate anywhere', () => {
    assert.ok(!html.includes("verifyStatus?.father !== true"));
    assert.ok(!html.includes('S.verify.father === true && S.verify.mother === true'));
    assert.ok(!html.includes('দুজনের যাচাই সফল হলে পরের ধাপ খুলবে'));
  });

  it('successful S2 ack: only changed-during-op data stays, otherwise passed + step 4', () => {
    const start = html.indexOf("if (op === 'SUBMIT_S2' && !staleAck && S.cur === 3");
    assert.ok(start >= 0);
    const seg = html.slice(start, html.indexOf('if (op && !staleAck)', start));
    assert.match(seg, /if \(stepChanged\(op, payloadFor\(op\)\)\)/, 'stale-data safety preserved');
    assert.match(seg, /যাচাই চলাকালীন তথ্য বদলেছে/, 'plain reason, typed data kept');
    assert.ok(!/verify(Status|State)?[^\n]*!== true/.test(seg), 'verify outcome is not a condition');
    assert.match(seg, /_passedOps = S\._passedOps \|\| \{\}\)\[op\] = true/);
    assert.match(seg, /goStep\(4\)/);
  });

  it('PROGRESS is visible, OTP_WAITING and the silent-info filter are untouched', () => {
    assert.match(html, /if \(st === 'PROGRESS'\) \{[\s\S]{0,400}handleOpProgress\(d\);/);
    assert.match(html, /if \(st === 'OTP_WAITING'\) \{/);
    assert.match(extractFn('note'), /cls !== 'ok' && cls !== 'warn' && cls !== 'err'/,
      'other info notes stay silent');
    assert.ok(html.includes('id="opProgress"'));
  });

  it('ack meta lands before early returns; failure keeps data and shows the next path', () => {
    const ack = extractFn('manualStepAck');
    assert.ok(ack.indexOf('applyVerifyMeta(d)') < ack.indexOf('SESSION_EXPIRED'),
      'badges update even on session/resumable/failure acks');
    assert.match(ack, /আপনার তথ্য হারায়নি/);
    assert.ok(!ack.includes('collectStep3();\n      renderStep3();\n    }\n    if (_failLines'),
      'failure does not re-render the form');
  });

  it('hint: real BRN+DOB, engine verifies and moves forward, no captcha word, no acceptance promise', () => {
    const start = html.indexOf('পিতামাতা দুজনের আসল');
    assert.ok(start >= 0);
    const hint = html.slice(start, html.indexOf('</p>', start));
    assert.match(hint, /১৭ ডিজিটের/);
    assert.match(hint, /যাচাই করে পরের ধাপে এগিয়ে নেবে/);
    assert.match(hint, /আসল কারণ এখানেই দেখানো হবে/, 'genuine rejection shows its reason');
    assert.ok(!/captcha|ক্যাপচা/i.test(hint));
  });

  it('stable badge ids in the Step-3 render', () => {
    assert.match(extractFn('renderStep3'), /id="' \+ p \+ '_vbadge"/);
    assert.match(extractFn('renderStep3'), /if \(S\._s2Locked\) lockStep3\(\)/);
  });
});
