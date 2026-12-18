/**
 * officeAddressType / required-file documents block (2026-12-18) — mock only.
 *
 * Live code send after the real-reason fix showed exactly:
 * "⚠️ BDRIS এগোতে দিচ্ছে না — × Error প্রয়োজনীয় ফাইল আপলোড করা হয়নি
 * [officeAddressType]". Code-proven: "[officeAddressType]" was our
 * own spurious label (jq-toast appends to <body>; the parent walk's
 * first non-hidden input is the step-1 basis radio), and the real
 * block — a required file not uploaded — had no recovery on the
 * code-send docs-step replay, and was suppressed in submitS3 when
 * the exposed list claimed both types.
 *
 * The fix: toasts/modals carry no field and the inline walk stops at
 * FORM/BODY; the site's explicit required-file words (both Bengali
 * spellings) outrank row-collapse/list proof and re-upload the exact
 * saved 40/41 once in the same attempt, on both paths; a rejecting
 * message never re-uploads; the basis radio is logged scrubbed and
 * restored only if provably unchecked, from the draft's own basis.
 * Fixture values only; no live contact, no real data, no OTP.
 * Run: node --test engines/bdris-apply/v2/tests/office-address-type-docs.test.js
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { StepHandler } = require('../services/StepHandler');

// The exact live toast (precomposed য়, as the site sent it).
const LIVE_TOAST = '× Error প্রয়োজনীয় ফাইল আপলোড করা হয়নি';
const LIVE_BANNER = '⚠️ BDRIS এগোতে দিচ্ছে না — × Error প্রয়োজনীয় ফাইল আপলোড করা হয়নি [officeAddressType]';

function errEl(text, { field = '', visible = true, parent = null } = {}) {
  return {
    innerText: text, textContent: text, className: '', htmlFor: field, id: '',
    offsetParent: visible ? {} : null,
    getClientRects: () => (visible ? [{}] : []),
    getAttribute: () => null, parentElement: parent,
  };
}
function rowEl(text) {
  return { innerText: text, textContent: text, querySelector: () => null, querySelectorAll: () => [], getAttribute: () => null };
}

function makeState(over = {}) {
  const state = {
    uploads: [], startedTypes: [], nextCalls: 0, contact: false,
    toast: [], label: [], inline: [], modal: [], rows: [], onNext: null,
    currentTypeEl: null, officeClicks: [],
    declaration: {
      checked: false, disabled: false, dispatchEvent: () => {},
      click() { if (!this.disabled) this.checked = !this.checked; },
    },
    applicantName: { value: '', offsetParent: {}, removeAttribute: () => {}, dispatchEvent: () => {} },
    radios: [], officeRadios: null,
    ...over,
  };
  state.radios = ['SELF', 'FATHER'].map((v) => ({
    value: v, checked: false, offsetParent: {}, getClientRects: () => [{}],
    click() { state.radios.forEach((r) => { r.checked = r === this; }); },
  }));
  if (!state.officeRadios) {
    state.officeRadios = ['BIRTHPLACE', 'PERMANENT', 'MISSION'].map((v) => ({
      value: v, name: 'officeAddressType', checked: v === 'BIRTHPLACE', disabled: false,
      dispatchEvent: () => {},
      click() { state.officeClicks.push(v); state.officeRadios.forEach((r) => { r.checked = r === this; }); },
    }));
  }
  return state;
}

function fakePage(state) {
  const doc = {
    body: { innerText: '' },
    querySelector: (sel) => {
      const s = String(sel);
      if (s.includes('relationWithApplicant') && s.includes(':checked')) return state.radios.find((r) => r.checked) || null;
      if (s.includes('declaration')) return state.declaration;
      if (s === '#applicantName') return state.applicantName;
      if (s === '#officeBDMission') return state.officeRadios.find((r) => r.value === 'MISSION') || null;
      if (s === 'form') return {};
      return null;
    },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('.jq-toast-single')) return state.toast;
      if (s === 'label.error') return state.label;
      if (s.includes('.text-danger')) return state.inline;
      if (s.includes('.modal')) return state.modal;
      if (s.includes('officeAddressType')) return state.officeRadios;
      if (s.includes('relationWithApplicant')) return state.radios;
      if (s.includes('input[name="attachments"]')) return state.attachmentsHidden || [];
      if (s.includes('.uploaded-files tr')) return state.rows;
      return [];
    },
  };
  return {
    evaluate: async (fn, arg) => {
      const prev = global.document;
      global.document = doc;
      try { return await fn(arg); } finally { global.document = prev; }
    },
    waitForTimeout: async () => {},
    $: async (sel) => (String(sel).includes('input[type="file"]')
      ? { setInputFiles: async (files) => { state.uploads.push(files[0].name); } }
      : null),
    waitForSelector: async () => {
      const e = { value: '', options: [{ value: '40' }, { value: '41' }], dispatchEvent: () => {} };
      state.currentTypeEl = e;
      return {
        selectOption: async (v) => { e.value = v; },
        evaluate: async (fn, arg) => fn(e, arg),
      };
    },
    locator: () => ({
      first: () => ({
        elementHandle: async () => ({
          click: async () => { state.startedTypes.push(state.currentTypeEl && state.currentTypeEl.value); },
        }),
      }),
    }),
    waitForFunction: async () => true,
  };
}

function makeHandler(state) {
  const h = new StepHandler({ page: fakePage(state) }, { emit: () => {} });
  h._waitVisible = async (sels) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => s.includes('relationWithApplicant'))) return { anchor: true };
    if (list.some((s) => s.includes('#email'))) return state.contact ? { anchor: true } : null;
    return null;
  };
  h._clickNextAndWait = async () => {
    state.nextCalls += 1;
    if (state.onNext) state.onNext(state.nextCalls, state);
    return { ok: true };
  };
  return h;
}

const docs = () => {
  const b64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fixture-image')]).toString('base64');
  return [
    { name: 'a.jpg', mimeType: 'image/jpeg', base64: b64, docType: '40' },
    { name: 'b.jpg', mimeType: 'image/jpeg', base64: b64, docType: '41' },
  ];
};
const data = (over = {}) => ({
  docs: docs(), s0: { addressType: 'BIRTHPLACE' },
  s1: { firstNameEn: 'Demo', lastNameEn: 'Person' }, ...over,
});
const blocked = (out) => out.failed.find((f) => f.code === 'DOCS_NEXT_BLOCKED');

describe('required-file classification', () => {
  const h = new StepHandler({ page: {} }, { emit: () => {} });
  it('exact live banner and mock spelling both classify; success/rejection do not', () => {
    assert.strictEqual(h._docsBlockKind(LIVE_BANNER).requiredFileNotUploaded, true);
    assert.strictEqual(h._docsBlockKind(LIVE_TOAST).requiredFileNotUploaded, true);
    // mock-bdris.html spelling (য + nukta)
    assert.strictEqual(h._docsBlockKind('Error: প্রয়োজনীয় ফাইল আপলোড করা হয়নি').requiredFileNotUploaded, true);
    assert.strictEqual(h._docsBlockKind('ফাইল আপলোড করা হয়েছে').requiredFileNotUploaded, false, 'uploaded is not not-uploaded');
    const rej = h._docsBlockKind('Attachment rejected by server');
    assert.deepStrictEqual([rej.requiredFileNotUploaded, rej.explicitMissing, rej.rejecting], [false, false, true]);
    assert.strictEqual(h._docsBlockKind('ফাইলের আকার বড়').rejecting, true);
    const vague = h._docsBlockKind('Attachment is required');
    assert.deepStrictEqual([vague.requiredFileNotUploaded, vague.explicitMissing], [false, true],
      'vague required keeps the proven-list rule; only not-uploaded outranks proof');
    assert.strictEqual(h._docsBlockKind('Required file has not been uploaded').requiredFileNotUploaded, true);
    assert.strictEqual(h._docsBlockKind('ঘোষণা আবশ্যক').attachment, false);
  });
});

describe('spurious [officeAddressType] label', () => {
  it('a body-level toast carries no field; inline errors keep theirs, form-level get none', async () => {
    const officeRadio = { name: 'officeAddressType', id: 'officeBirthplace' };
    const body = { tagName: 'BODY', parentElement: null, querySelector: () => officeRadio };
    const toastWrap = { tagName: 'DIV', parentElement: body, querySelector: () => null };
    const form = { tagName: 'FORM', parentElement: body, querySelector: () => officeRadio };
    const group = { tagName: 'DIV', parentElement: form, querySelector: () => ({ name: 'declaration', id: '' }) };
    const state = makeState({
      toast: [errEl(LIVE_TOAST, { parent: toastWrap })],
      inline: [errEl('ঘোষণা আবশ্যক', { parent: group }), errEl('সাধারণ ভুল বার্তা', { parent: form })],
    });
    const snap = await makeHandler(state)._snapshotSiteErrors();
    assert.strictEqual(snap.visible.find((e) => e.kind === 'toast').field, '',
      'the toast is attached to no field — never officeAddressType');
    assert.strictEqual(snap.visible.find((e) => e.text.includes('ঘোষণা')).field, 'declaration');
    assert.strictEqual(snap.visible.find((e) => e.text.includes('সাধারণ')).field, '');
  });
});

describe('submitS3: required file outranks proof', () => {
  it('both types "proven" + live toast: exact 40/41 once more, same attempt succeeds', async () => {
    const state = makeState({
      rows: [rowEl('a.jpg ডাক্তারি সনদ'), rowEl('b.jpg ঠিকানার প্রমাণ')],
      onNext: (n, s) => {
        if (n === 1) s.toast.push(errEl(LIVE_TOAST));
        if (n === 2) s.contact = true;
      },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.uploads, ['a.jpg', 'b.jpg', 'a.jpg', 'b.jpg']);
    assert.deepStrictEqual(state.startedTypes, ['40', '41', '40', '41']);
    assert.strictEqual(state.nextCalls, 2);
  });

  it('list names the missing type: only that exact file goes again', async () => {
    const state = makeState({
      rows: [rowEl('a.jpg ডাক্তারি সনদ')],
      onNext: (n, s) => {
        if (n === 1) s.toast.push(errEl(LIVE_TOAST));
        if (n === 2) s.contact = true;
      },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.uploads, ['a.jpg', 'b.jpg', 'b.jpg']);
  });

  it('still blocked after the one re-upload: honest live reason, no field label, no loop', async () => {
    const state = makeState({
      rows: [rowEl('a.jpg ডাক্তারি সনদ'), rowEl('b.jpg ঠিকানার প্রমাণ')],
      onNext: (n, s) => { if (n === 1) s.toast.push(errEl(LIVE_TOAST)); },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.match(blocked(out).reason, /ফাইল আপলোড করা/);
    assert.doesNotMatch(blocked(out).reason, /officeAddressType/);
    assert.strictEqual(state.uploads.length, 4, 'one bounded re-upload, never a loop');
    assert.strictEqual(state.nextCalls, 2);
  });

  it('rejecting toast still re-uploads nothing', async () => {
    const state = makeState({
      onNext: (n, s) => { if (n === 1) s.toast.push(errEl('Attachment rejected: file too large')); },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.strictEqual(state.uploads.length, 2);
  });
});

describe('code-send replay at the docs step (the live path)', () => {
  it('live toast + saved docs: documents step runs in the same attempt, prep can continue', async () => {
    const state = makeState({
      onNext: (n, s) => {
        if (n === 1) s.toast.push(errEl(LIVE_TOAST));
        if (n === 2) s.contact = true;
      },
    });
    const out = await makeHandler(state)._replayToContact(5, data({ relation: 'নিজ', email: 'd@example.invalid', phone: '01000000000' }));
    assert.deepStrictEqual(out, { ok: true, replayed: 'docs-reupload' });
    assert.deepStrictEqual(state.uploads, ['a.jpg', 'b.jpg'], 'exact saved files, once');
    assert.deepStrictEqual(state.startedTypes, ['40', '41']);
    assert.strictEqual(state.declaration.checked, true);
  });

  it('still blocked after re-upload: bounded (S3 recovery once), honest code + reason', async () => {
    const state = makeState({
      onNext: (n, s) => { if (n === 1) s.toast.push(errEl(LIVE_TOAST)); },
    });
    const out = await makeHandler(state)._replayToContact(5, data({ relation: 'নিজ' }));
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.match(out.reason, /ফাইল আপলোড করা/);
    assert.doesNotMatch(out.reason, /\[officeAddressType\]/);
    assert.strictEqual(state.uploads.length, 4, 'S3 upload + its one recovery, never a loop');
    assert.strictEqual(state.nextCalls, 3, 'replay Next + S3 Next + one retry');
  });

  it('no saved docs, or a rejecting message: nothing invented, honest reason', async () => {
    const noDocs = makeState({ onNext: (n, s) => { s.toast.push(errEl(LIVE_TOAST)); } });
    const out1 = await makeHandler(noDocs)._replayToContact(5, { s0: { addressType: 'BIRTHPLACE' } });
    assert.strictEqual(out1.code, 'DOCS_NEXT_BLOCKED');
    assert.strictEqual(noDocs.uploads.length, 0);

    const rej = makeState({ onNext: (n, s) => { s.toast.push(errEl('Attachment rejected by server')); } });
    const out2 = await makeHandler(rej)._replayToContact(5, data({ relation: 'নিজ' }));
    assert.strictEqual(out2.code, 'DOCS_NEXT_BLOCKED');
    assert.strictEqual(rej.uploads.length, 0, 'a rejection is reported, not forced');
  });

  it('silence and success are unchanged: no upload on a clean docs step', async () => {
    const state = makeState({ onNext: (n, s) => { s.contact = true; } });
    const out = await makeHandler(state)._replayToContact(5, data());
    assert.deepStrictEqual(out, { ok: true, replayed: 'docs-next' });
    assert.strictEqual(state.uploads.length, 0);
  });
});

describe('officeAddressType state', () => {
  it('checked radio is never touched, even when the draft says otherwise', async () => {
    const state = makeState();
    const out = await makeHandler(state)._ensureOfficeAddressType({ s0: { addressType: 'PERMANENT' } });
    assert.deepStrictEqual([out.checked, out.restored], ['BIRTHPLACE', false]);
    assert.deepStrictEqual(state.officeClicks, []);
  });

  it('provably unchecked: restored by clicking the draft basis only', async () => {
    const state = makeState();
    state.officeRadios.forEach((r) => { r.checked = false; });
    const out = await makeHandler(state)._ensureOfficeAddressType({ s0: { addressType: 'PERMANENT' } });
    assert.deepStrictEqual([out.checked, out.restored], ['PERMANENT', true]);
    assert.deepStrictEqual(state.officeClicks, ['PERMANENT']);
  });

  it('unchecked with no draft basis: nothing guessed; embassy picks the mission radio', async () => {
    const state = makeState();
    state.officeRadios.forEach((r) => { r.checked = false; });
    const h = makeHandler(state);
    const out = await h._ensureOfficeAddressType({});
    assert.deepStrictEqual([out.checked, out.restored, state.officeClicks.length], [null, false, 0]);
    const out2 = await h._ensureOfficeAddressType({ s0: { addressType: 'BIRTHPLACE', embassy: true } });
    assert.deepStrictEqual([out2.checked, out2.restored], ['MISSION', true]);
  });

  it('legacy BIRTH canonicalises to BIRTHPLACE; absent radios are a quiet no-op', async () => {
    const state = makeState();
    state.officeRadios.forEach((r) => { r.checked = false; });
    const out = await makeHandler(state)._ensureOfficeAddressType({ s0: { addressType: 'BIRTH' } });
    assert.strictEqual(out.checked, 'BIRTHPLACE');
    const empty = makeState({ officeRadios: [] });
    assert.strictEqual((await makeHandler(empty)._ensureOfficeAddressType(data())).present, false);
  });
});
