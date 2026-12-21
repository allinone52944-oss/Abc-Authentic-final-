'use strict';
/* BDRIS Next blocked != our site blocked. Synthetic only. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../../../frontend/bdris-apply.html'), 'utf8');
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
  const calls = { go: [], save: [], banner: [], dropped: [], abort: 0 };
  const S = { cur: 3, _passedOps: { SUBMIT_S2: true }, d: {
    s1: { dob: '2020-05-01' }, uiStep: 3,
    s2: {
      father: { brn: '12345678901234567', dob: '1990-01-01', nameBn: 'পরীক্ষা পিতা', nameEn: 'Test Father' },
      mother: { brn: '12345678901234568', dob: '1992-01-01', nameBn: 'পরীক্ষা মাতা', nameEn: 'Test Mother' },
    },
    s2b: { permCopy: true }, docs: [{ docType: '40' }, { docType: '41' }],
  } };
  const ctx = { S, console, Date,
    esc: s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    goStep: n => { S.cur = n; calls.go.push(n); },
    autoSaveDraft: n => calls.save.push(n),
    dropSent: op => calls.dropped.push(op),
    opAbort: () => calls.abort++, busy: () => {}, hideFail: () => {}, hideBanner: () => {},
    showBanner: (cls, htmlText, fn, label) => calls.banner.push({ cls, htmlText, fn, label }),
  };
  vm.createContext(ctx);
  vm.runInContext((html.match(/const FAMILY_180_BN = '[^']+';/)||[''])[0] + '\n' + ['san', 'cleanErrorText', 'isEngineFailure','isParentBrnExemptClient','isOtpCapReason','parentDataComplete','parentSyncPending',
    'isFamily180Client','syncReasonText','markParentSyncBlocked','clearParentSyncPending','parentSyncPendingHtml',
    'continueOwnFlowAfterParentBlock','advanceLocalIfParentPending','handleParentSyncPrepFailure']
    .map(extractFn).join('\n'), ctx);
  return { ctx, S, calls };
}

describe('BDRIS Next blocked, own flow continues', () => {
  for (const [name, reason] of [
    ['duplicate', 'এই জন্ম নিবন্ধন নম্বর দ্বারা একাধিক জন্মের রেকর্ড পাওয়া গেছে'],
    ['mismatch', 'যাচাই মেলেনি'],
    ['unreachable', 'BDRIS সাড়া দেয়নি'],
    ['timeout', 'সময় শেষ'],
  ]) it(`${name}: step 4 opens, exact data, honest pending, no passed op`, () => {
    const { ctx, S, calls } = load(); const before = JSON.stringify(S.d.s2);
    assert.equal(ctx.continueOwnFlowAfterParentBlock({ blocked: true }, [{ field: 'পরবর্তী (ধাপ ৩)', reason }]), true);
    assert.deepEqual(calls.go, [4]); assert.equal(S.d.bdrisSync.parents, 'pending');
    assert.equal(JSON.stringify(S.d.s2), before);
    assert.equal(S._passedOps.SUBMIT_S2, undefined, 'never fake BDRIS advance');
    assert.ok(ctx.parentSyncPendingHtml().includes(reason), 'pending line carries the exact reason alone');
    assert.ok(!ctx.parentSyncPendingHtml().includes('✔'));
  });

  it('address/documents/preview complete locally; docs never claimed uploaded', () => {
    const { ctx, S, calls } = load();
    ctx.continueOwnFlowAfterParentBlock({ blocked: true }, [{ reason: 'duplicate' }]);
    assert.equal(ctx.advanceLocalIfParentPending(5), true);
    assert.equal(ctx.advanceLocalIfParentPending(6), true);
    assert.deepEqual(calls.go, [4, 5, 6]); assert.equal(S.d.docsDone, false);
    assert.equal(S.d.bdrisSync.parents, 'pending');
  });

  it('prep retry still blocked: real replay reason, draft kept, no OTP/submit claim, one retry', () => {
    const { ctx, S, calls } = load(); let retries = 0;
    ctx.continueOwnFlowAfterParentBlock({ blocked: true }, [{ reason: 'old' }]);
    const failed = [
      { reason: 'পেজ পাওয়া যায়নি', code: 'CONTACT_ANCHORS_MISSING' },
      { reason: 'একাধিক জন্মের রেকর্ড পাওয়া গেছে', code: 'S4PREP_REPLAY_FAILED' },
    ];
    assert.equal(ctx.handleParentSyncPrepFailure({ blocked: true }, failed, () => retries++), true);
    assert.match(S.d.bdrisSync.reason, /একাধিক/);
    assert.match(calls.banner[0].htmlText, /একাধিক/);
    assert.doesNotMatch(calls.banner[0].htmlText, /কোড পাঠানো হয়েছে|জমা হয়েছে/, 'exact reason alone, no fake OTP/submit claim');
    calls.banner[0].fn(); assert.equal(retries, 1);
  });

  it('success clearing and contact-reached OTP rules', () => {
    const a = load(); a.ctx.continueOwnFlowAfterParentBlock({ blocked: true }, [{ reason: 'x' }]);
    a.ctx.clearParentSyncPending(); assert.equal(a.S.d.bdrisSync, undefined);
    const b = load(); b.ctx.continueOwnFlowAfterParentBlock({ blocked: true }, [{ reason: 'x' }]);
    assert.equal(b.ctx.handleParentSyncPrepFailure({}, [{ reason: 'ওটিপি-এর মেয়াদ শেষ হয়নি' }], () => {}), false);
    assert.equal(b.S.d.bdrisSync, undefined);
  });

  it('2013 missing BRN, first-child and applicant-DOB conflicts are not sync-pending', () => {
    const a = load(); a.S.d.s2.father.brn = '';
    assert.equal(a.ctx.continueOwnFlowAfterParentBlock({ blocked: true }, [{ reason: 'x' }]), false);
    assert.deepEqual(a.calls.go, []);
    const b = load();
    assert.equal(b.ctx.markParentSyncBlocked({ code: 'BDRIS_FIRST_CHILD_EXISTS' }, [{ reason: 'x' }]), false);
    assert.equal(b.ctx.markParentSyncBlocked({}, [{ field: 'আবেদনকারীর জন্ম তারিখ', reason: 'x' }]), false);
  });

  it('long numbers are scrubbed from pending reason', () => {
    const { ctx, S } = load();
    ctx.markParentSyncBlocked({}, [{ reason: 'record 12345678901234567 blocked' }]);
    assert.ok(!S.d.bdrisSync.reason.includes('1234567890'));
  });
});

describe('wiring', () => {
  it('draft persists and restores pending; steps and preview show it', () => {
    assert.match(extractFn('draftPayload'), /bdrisSync: S\.d\.bdrisSync/);
    assert.match(html, /dr\.bdrisSync && dr\.bdrisSync\.parents === 'pending'/);
    for (const fn of ['renderStep4','renderStep5','renderStep6'])
      assert.match(extractFn(fn), /parentSyncPendingHtml\(\)/, fn);
    const pv = html.indexOf('function renderPreview(');
    assert.match(html.slice(pv, pv + 1800), /parentSyncPendingHtml\(\)/);
  });
  it('local steps emit no bot op; code press uses bot S4Prep replay, not direct', () => {
    assert.ok(extractFn('submitStep4').indexOf('advanceLocalIfParentPending(5)') < extractFn('submitStep4').indexOf('advanceAndSend'));
    assert.ok(extractFn('submitStep5').indexOf('advanceLocalIfParentPending(6)') < extractFn('submitStep5').indexOf('advanceAndSend'));
    assert.match(extractFn('sendOtp'), /!parentSyncPending\(\) && directHttpEnabled\(\)/);
    assert.match(extractFn('sendOtp'), /SUBMIT_S4_PREP/);
  });
  it('manual and auto blocked S2 continue; real success clears', () => {
    assert.match(extractFn('manualStepAck'), /continueOwnFlowAfterParentBlock\(d, failed\)/);
    assert.match(extractFn('manualStepAck'), /handleParentSyncPrepFailure/);
    assert.match(extractFn('chainAck'), /markParentSyncBlocked\(d, failed\)/);
    assert.match(extractFn('chainAck'), /renderPreview/);
    assert.match(html, /op === 'SUBMIT_S4_PREP' && d\.otpSent === true\)\) clearParentSyncPending/);
  });
  it('backend replay already retries parents, address, docs before contact', () => {
    const h = fs.readFileSync(path.join(__dirname, '../services/StepHandler.js'), 'utf8');
    assert.match(h, /3: \['submitS2', 'submitS2B', 'submitS3'\]/);
    assert.match(h, /S4PREP_REPLAY_FAILED/);
  });
});
