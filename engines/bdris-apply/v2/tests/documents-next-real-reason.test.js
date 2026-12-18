/**
 * Documents-Next real reason (2026-12-18) — mock only.
 *
 * Live: both documents uploaded (row collapse), documents Next
 * clicked, contact step never came, customer got only the generic
 * "ক্লিকের পর পরের ধাপ আসেনি". _detectValidationBlock read only
 * visible .text-danger/.invalid-feedback ~15s late (toast gone,
 * label.error never read); the attachment type select was
 * fire-and-forget; the declaration tick was never read back; the
 * uploaded list was never checked.
 *
 * The fix: snapshot before the click, skip _clickNextAndWait's
 * post-click waits for S3 only, poll toast/label/inline/modal +
 * contact anchors promptly, report the site's own fresh words
 * (long numbers scrubbed, hidden errors by field name only,
 * docs-relevant validateForm lines as fallback), read back the
 * type select (one exact correction, wrong type never uploaded),
 * prove declaration/relation/applicantName, and allow exactly one
 * bounded recovery (only unproven/missing exact files, exact
 * attestation refill, or a longer wait) before one Next retry.
 * Fixture values only; no live contact, no real data.
 * Run: node --test engines/bdris-apply/v2/tests/documents-next-real-reason.test.js
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { StepHandler } = require('../services/StepHandler');

function errEl(text, { field = '', visible = true, className = '' } = {}) {
  return {
    innerText: text, textContent: text, className, htmlFor: field, id: '',
    offsetParent: visible ? {} : null,
    getClientRects: () => (visible ? [{}] : []),
    getAttribute: () => null, parentElement: null,
  };
}
function rowEl(text) {
  return { innerText: text, textContent: text, querySelector: () => null, querySelectorAll: () => [], getAttribute: () => null };
}

function makeState(over = {}) {
  const state = {
    uploads: [], startedTypes: [], startClicks: 0, nextCalls: 0, nextOpts: [],
    contact: false, contactOnLongWait: false, selectBehavior: 'ok',
    toast: [], label: [], inline: [], modal: [], probeErrors: [], rows: [],
    onNext: null, currentTypeEl: null, declarationAtNext: [],
    declaration: {
      checked: false, disabled: false, dispatchEvent: () => {},
      click() { if (!this.disabled) this.checked = !this.checked; },
    },
    applicantName: { value: '', offsetParent: {}, removeAttribute: () => {}, dispatchEvent: () => {} },
    radios: [],
    ...over,
  };
  state.radios = ['SELF', 'FATHER'].map((v) => ({
    value: v, checked: false, offsetParent: {}, getClientRects: () => [{}],
    click() { state.radios.forEach((r) => { r.checked = r === this; }); },
  }));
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
      if (s === 'form') return {};
      return null;
    },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('form-to-be-validated')) return state.probeErrors;
      if (s.includes('.jq-toast-single')) return state.toast;
      if (s === 'label.error') return state.label;
      if (s.includes('.text-danger')) return state.inline;
      if (s.includes('.modal')) return state.modal;
      if (s.includes('relationWithApplicant')) return state.radios;
      if (s.includes('.uploaded-files tr')) return state.rows;
      return [];
    },
  };
  return {
    evaluate: async (fn, arg) => {
      const prev = global.document;
      global.document = doc;
      if (state.validateForm) global.validateForm = state.validateForm;
      try { return await fn(arg); } finally { global.document = prev; delete global.validateForm; }
    },
    waitForTimeout: async () => {},
    $: async (sel) => (String(sel).includes('input[type="file"]')
      ? { setInputFiles: async (files) => { state.uploads.push(files[0].name); } }
      : null),
    waitForSelector: async () => {
      const e = {
        value: '',
        options: state.selectBehavior === 'unfixable' ? [{ value: '99' }] : [{ value: '40' }, { value: '41' }],
        dispatchEvent: () => {},
      };
      state.currentTypeEl = e;
      return {
        selectOption: async (v) => {
          if (state.selectBehavior === 'fail' || state.selectBehavior === 'unfixable') throw new Error('no such option');
          if (state.selectBehavior === 'wrong') { e.value = ''; return; }
          e.value = v;
        },
        evaluate: async (fn, arg) => fn(e, arg),
      };
    },
    locator: () => ({
      first: () => ({
        elementHandle: async () => ({
          click: async () => { state.startClicks += 1; state.startedTypes.push(state.currentTypeEl && state.currentTypeEl.value); },
        }),
      }),
    }),
    waitForFunction: async () => true,
  };
}

function makeHandler(state) {
  const h = new StepHandler({ page: fakePage(state) }, { emit: () => {} });
  h._waitVisible = async (sels, timeout) => {
    const list = Array.isArray(sels) ? sels : [sels];
    if (list.some((s) => s.includes('relationWithApplicant'))) return { anchor: true };
    if (list.some((s) => s.includes('#email'))) {
      if (state.contact) return { anchor: true };
      if (timeout >= 10000 && state.contactOnLongWait) { state.contact = true; return { anchor: true }; }
      return null;
    }
    return null;
  };
  h._clickNextAndWait = async (label, opts) => {
    state.nextCalls += 1;
    state.nextOpts.push(opts);
    state.declarationAtNext.push(state.declaration.checked);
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
const data = (over = {}) => ({ docs: docs(), s1: { firstNameEn: 'Demo', lastNameEn: 'Person' }, ...over });
const blocked = (out) => out.failed.find((f) => f.code === 'DOCS_NEXT_BLOCKED');

describe('documents Next: real reason', () => {
  it('success unchanged: one quick Next, both types proven, no recovery', async () => {
    const state = makeState({ onNext: (n, s) => { s.contact = true; } });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(state.nextCalls, 1);
    assert.deepStrictEqual(state.nextOpts[0], { skipPostClickWaits: true });
    assert.deepStrictEqual(state.uploads, ['a.jpg', 'b.jpg']);
    assert.deepStrictEqual(state.startedTypes, ['40', '41']);
  });

  it('fresh toast is the reason (stale toast ignored), long numbers scrubbed, still blocked with code', async () => {
    const state = makeState({
      toast: [errEl('Old unrelated notice')],
      onNext: (n, s) => {
        if (n === 1) s.toast.push(errEl('Attachment rejected by server 1234567890123 / ০১৭১২৩৪৫৬৭৮'));
      },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.blocked, true);
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.match(blocked(out).reason, /Attachment rejected by server •••/);
    assert.doesNotMatch(blocked(out).reason, /123456|০১৭১|Old unrelated/);
    assert.strictEqual(state.uploads.length, 2, 'a rejecting (not missing) message never re-uploads');
    assert.strictEqual(state.nextCalls, 2, 'exactly one recovery retry');
  });

  it('label.error with its field is the reason', async () => {
    const state = makeState({
      onNext: (n, s) => { if (n === 1) s.label.push(errEl('ঘোষণা আবশ্যক', { field: 'declaration' })); },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.match(blocked(out).reason, /ঘোষণা আবশ্যক \[declaration\]/);
    assert.strictEqual(state.uploads.length, 2);
  });

  it('hidden error contributes its field name only, never hidden text', async () => {
    const state = makeState({
      onNext: (n, s) => { if (n === 1) s.label.push(errEl('secret hidden wording 123456789', { field: 'files', visible: false })); },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.match(blocked(out).reason, /লুকানো ঘরে ভুল আছে: files/);
    assert.doesNotMatch(blocked(out).reason, /secret hidden/);
  });

  it('docs-relevant validateForm line is the fallback reason', async () => {
    const state = makeState({
      validateForm: () => false,
      probeErrors: [
        errEl('মোবাইল নম্বর আবশ্যক', { field: 'phone' }),
        errEl('ঘোষণা দরকার', { field: 'declaration' }),
      ],
    });
    const out = await makeHandler(state).submitS3(data());
    assert.match(blocked(out).reason, /ঘোষণা দরকার \[declaration\]/);
    assert.doesNotMatch(blocked(out).reason, /মোবাইল/, 'a later-step phone line is not the docs reason');
  });

  it('no site words at all: honest no-reason text, not the old generic', async () => {
    const state = makeState();
    const out = await makeHandler(state).submitS3(data());
    assert.match(blocked(out).reason, /কোনো ভুল-বার্তাও দেখায়নি/);
    assert.strictEqual(state.nextCalls, 2);
  });
});

describe('documents Next: bounded recovery once', () => {
  it('missing type in the exposed list: only that exact file re-uploaded, then success', async () => {
    const state = makeState({
      rows: [rowEl('a.jpg ডাক্তারি সনদ')],
      onNext: (n, s) => {
        if (n === 1) s.toast.push(errEl('Attachment is required'));
        if (n === 2) s.contact = true;
      },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.uploads, ['a.jpg', 'b.jpg', 'b.jpg'], 'only unproven 41, never proven 40');
    assert.deepStrictEqual(state.startedTypes, ['40', '41', '41']);
  });

  it('both types proven in the list: generic attachment block duplicates nothing', async () => {
    const state = makeState({
      rows: [rowEl('a.jpg ডাক্তারি সনদ'), rowEl('b.jpg ঠিকানার প্রমাণ')],
      onNext: (n, s) => { if (n === 1) s.toast.push(errEl('Attachment is required')); },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.match(blocked(out).reason, /Attachment is required/);
    assert.strictEqual(state.uploads.length, 2, 'proven uploads are never duplicated');
    assert.strictEqual(state.nextCalls, 2);
  });

  it('list unexposed + explicit missing: exact files once, no loop when still blocked', async () => {
    const state = makeState({
      onNext: (n, s) => { if (n === 1) s.toast.push(errEl('Please upload attachment')); },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.deepStrictEqual(state.uploads, ['a.jpg', 'b.jpg', 'a.jpg', 'b.jpg']);
    assert.strictEqual(state.nextCalls, 2, 'one recovery, one retry, never a loop');
  });

  it('declaration reset by the site is re-ticked before the retry', async () => {
    const state = makeState({
      onNext: (n, s) => {
        if (n === 1) { s.declaration.checked = false; s.label.push(errEl('ঘোষণা আবশ্যক', { field: 'declaration' })); }
        if (n === 2) s.contact = true;
      },
    });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.declarationAtNext, [true, true], 'ticked before both clicks, read back');
  });

  it('no reason: longer wait finds the contact step, no second click', async () => {
    const state = makeState({ contactOnLongWait: true });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(state.nextCalls, 1);
  });

  it('no reason and slow: one Next retry succeeds so S4Prep can continue', async () => {
    const state = makeState({ onNext: (n, s) => { if (n === 2) s.contact = true; } });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(state.nextCalls, 2);
    assert.strictEqual(state.uploads.length, 2, 'no reason never re-uploads');
  });
});

describe('type select + attestation proof', () => {
  it('selectOption failure is corrected exactly once and read back', async () => {
    const state = makeState({ selectBehavior: 'fail', onNext: (n, s) => { s.contact = true; } });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.startedTypes, ['40', '41']);
  });

  it('empty value after selectOption is corrected too', async () => {
    const state = makeState({ selectBehavior: 'wrong', onNext: (n, s) => { s.contact = true; } });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.startedTypes, ['40', '41']);
  });

  it('unfixable type: Start never clicked, upload not counted, honest reason', async () => {
    const state = makeState({ selectBehavior: 'unfixable' });
    const out = await makeHandler(state).submitS3(data());
    assert.strictEqual(out.ok, false);
    assert.strictEqual(state.startClicks, 0, 'never upload under a wrong/empty type');
    assert.ok(out.failed.some((f) => /কাগজের ধরন 40 সাইটে ঠিকমতো বসেনি/.test(f.reason)), JSON.stringify(out.failed));
    assert.strictEqual(state.nextCalls, 0);
  });

  it('declaration ticked, relation exact, applicantName refilled from the draft name', async () => {
    const state = makeState({ onNext: (n, s) => { s.contact = true; } });
    const out = await makeHandler(state).submitS3(data({ relation: 'নিজ' }));
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.strictEqual(state.declaration.checked, true);
    assert.strictEqual(state.radios.find((r) => r.checked).value, 'SELF');
    assert.strictEqual(state.applicantName.value, 'Demo Person');
  });
});

describe('_clickNextAndWait quick mode is S3-only', () => {
  function nextPage(state) {
    const btn = {
      isVisible: async () => true, isEnabled: async () => true,
      boundingBox: async () => ({ y: 100 }),
      evaluate: async (fn) => fn({ innerText: 'পরবর্তী', parentElement: null, id: 'docs', querySelector: () => ({}) }),
      click: async () => { state.clicks += 1; },
      waitFor: async () => { state.hiddenWaits += 1; },
    };
    return {
      url: () => 'https://example.invalid/br/application',
      locator: (sel) => (String(sel).includes('পরবর্তী')
        ? { count: async () => 1, nth: () => btn }
        : { count: async () => 0, nth: () => btn }),
      waitForFunction: async () => { state.urlWaits += 1; },
      waitForTimeout: async (ms) => { state.timeouts.push(ms); },
    };
  }
  it('skipPostClickWaits returns right after the click; default waits unchanged', async () => {
    const quick = { clicks: 0, urlWaits: 0, hiddenWaits: 0, timeouts: [] };
    const h1 = new StepHandler({ page: nextPage(quick) }, { emit: () => {} });
    assert.strictEqual((await h1._clickNextAndWait('পরবর্তী (ধাপ ৪)', { skipPostClickWaits: true })).ok, true);
    assert.deepStrictEqual([quick.clicks, quick.urlWaits, quick.hiddenWaits, quick.timeouts], [1, 0, 0, []]);

    const slow = { clicks: 0, urlWaits: 0, hiddenWaits: 0, timeouts: [] };
    const h2 = new StepHandler({ page: nextPage(slow) }, { emit: () => {} });
    assert.strictEqual((await h2._clickNextAndWait('পরবর্তী')).ok, true);
    assert.deepStrictEqual([slow.clicks, slow.urlWaits, slow.hiddenWaits, slow.timeouts], [1, 1, 1, [900]]);
  });

  it('scrub keeps short reason numbers, masks 6+ digits in both scripts', () => {
    const h = new StepHandler({ page: {} }, { emit: () => {} });
    assert.strictEqual(h._scrubSiteReason('type 40 and 41, 2MB, 180 days'), 'type 40 and 41, 2MB, 180 days');
    assert.strictEqual(h._scrubSiteReason('BRN 12345678901234567 phone ০১৭১২৩৪৫৬৭৮'), 'BRN ••• phone •••');
  });
});

describe('code-send replay docs Next', () => {
  it('fresh toast fails honestly with the real reason, nothing re-uploaded', async () => {
    const state = makeState({
      onNext: (n, s) => { s.toast.push(errEl('Attachment is required 1234567890123')); },
    });
    const out = await makeHandler(state)._replayToContact(5, {});
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.code, 'DOCS_NEXT_BLOCKED');
    assert.match(out.reason, /Attachment is required •••/);
    assert.strictEqual(state.uploads.length, 0);
    assert.strictEqual(state.declaration.checked, true, 'declaration re-ticked before the replay Next');
  });
  it('silence still lets the caller longer wait decide', async () => {
    const state = makeState();
    const out = await makeHandler(state)._replayToContact(5, {});
    assert.deepStrictEqual(out, { ok: true, replayed: 'docs-next' });
  });
});
