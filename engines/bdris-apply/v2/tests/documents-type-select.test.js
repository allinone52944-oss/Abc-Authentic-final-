/**
 * Documents type select (2026-12-18 live journal) — mock only.
 * Live: "S3-TYPE: selectOption failed, want=40/41", each after
 * Playwright's 30s default. 40/41 are the upload API's
 * attachmentType, not proven DOM option values; the old code
 * selected the literal value blind. Now the real options are
 * read, polled bounded, matched by value / framework token /
 * attribute / label, selected by the site's own value and read
 * back, with one scrubbed S3-TYPE-OPTIONS journal line.
 * Fixtures only. Run: node --test engines/bdris-apply/v2/tests/documents-type-select.test.js
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { StepHandler } = require('../services/StepHandler');

const handler = (page = {}) => new StepHandler(
  { page: { waitForTimeout: async () => {}, ...page } }, { emit: () => {} });

function fakeSelect({ options = [], disabled = false, hidden = false, onInspect = null } = {}) {
  const e = {
    id: '', name: 'fixture.jpg', className: 'attchment-type-upload',
    disabled, value: '', selectedIndex: -1, dataset: {},
    offsetParent: hidden ? null : {},
    getClientRects: () => (hidden ? [] : [{}]),
    options, dispatchEvent: () => {}, focus: () => {},
    parentElement: null,
  };
  let n = 0;
  const sel = {
    el: e,
    selectOption: async (v) => {
      if (e.disabled || hidden) throw new Error('not actionable');
      const i = e.options.findIndex((o) => String(o.value) === String(v));
      if (i < 0) throw new Error('no such option');
      e.value = v; e.selectedIndex = i;
    },
    evaluate: async (fn, arg) => { n += 1; if (onInspect) onInspect(e, n); return fn(e, arg); },
  };
  return sel;
}
const opt = (value, label = '', extra = {}) => ({ value, textContent: label, ...extra });
const SITE = [
  opt('', '---নির্বাচন করুন---'),
  opt('7', 'চিকিৎসক কর্তৃক প্রত্যয়ন পত্র / শিক্ষা সনদ'),
  opt('9', 'ঠিকানার প্রমাণ (কর রসিদ/NID/পাসপোর্ট/দলিল)'),
];

describe('option matching: site value is not assumed', () => {
  const h = handler();
  const m = (opts, want) => h._docTypeOptionMatch(
    opts.map((o) => ({ value: o.value, label: o.textContent || '', disabled: o.disabled, attrs: o.attrs || {} })), want);
  it('exact 40/41 unchanged', () => {
    assert.strictEqual(m([opt('40'), opt('41')], '41').value, '41');
  });
  it('Angular-style framework values', () => {
    assert.strictEqual(m([opt('number:40'), opt('number:41')], '40').value, 'number:40');
    assert.strictEqual(m([opt('type_41')], '41').value, 'type_41');
  });
  it('different site ids matched by known Bengali label only', () => {
    assert.strictEqual(m(SITE, '40').value, '7');
    assert.strictEqual(m(SITE, '41').value, '9');
  });
  it('structured attribute and Bengali type number in label', () => {
    assert.strictEqual(m([opt('x', 'কাগজ', { attrs: { 'data-id': '40' } })], '40').value, 'x');
    assert.strictEqual(m([opt('y', 'ধরন ৪১')], '41').value, 'y');
  });
  it('equals are a guess, never picked; empty/disabled/wrong id never picked', () => {
    assert.strictEqual(m([opt('a', 'শিক্ষা সনদ'), opt('b', 'শিক্ষা সনদ')], '40'), null);
    assert.strictEqual(m([opt('', 'শিক্ষা সনদ'), opt('1040', 'অন্যান্য')], '40'), null);
    assert.strictEqual(m([opt('40', '', { disabled: true })], '40'), null);
  });
});

describe('selecting the real widget, bounded', () => {
  it('options populate late: polled, then selected by site value', async () => {
    const sel = fakeSelect({ options: [opt('', '---')], onInspect: (e, n) => { if (n >= 4) e.options = SITE; } });
    const out = await handler()._selectDocType(sel, '41', 't1');
    assert.strictEqual(out.value, '9');
    assert.strictEqual(sel.el.value, '9');
  });
  it('label-only match uploads under the site id, not literal 40', async () => {
    const sel = fakeSelect({ options: SITE });
    assert.strictEqual((await handler()._selectDocType(sel, '40', 't2')).value, '7');
  });
  it('select2-style hidden select: set with site events, read back', async () => {
    const sel = fakeSelect({ options: SITE, hidden: true });
    const out = await handler()._selectDocType(sel, '40', 't3');
    assert.strictEqual(out.value, '7');
    assert.strictEqual(out.hidden, true);
  });
  it('disabled then enabled', async () => {
    const sel = fakeSelect({ options: SITE, disabled: true, onInspect: (e, n) => { if (n >= 3) e.disabled = false; } });
    assert.strictEqual((await handler()._selectDocType(sel, '41', 't4')).value, '9');
  });
  it('still missing: honest null + one scrubbed options log, no filename', async () => {
    const lines = [];
    const old = console.log; console.log = (...a) => lines.push(a.join(' '));
    try {
      const sel = fakeSelect({ options: [opt('', '---'), opt('3', 'অন্যান্য 12345678901')] });
      assert.strictEqual(await handler()._selectDocType(sel, '40', 't5'), null);
    } finally { console.log = old; }
    const line = lines.find((l) => l.includes('S3-TYPE-OPTIONS'));
    assert.ok(line, lines.join('\n'));
    assert.match(line, /অন্যান্য/);
    assert.doesNotMatch(line, /123456|fixture\.jpg/);
  });
});

describe('several rows: newest row and its own Start', () => {
  it('old failed row is not re-driven for the new file', async () => {
    const state = { contact: true, started: [] };
    const rows = [];
    const makeRow = (tag) => {
      const sel = fakeSelect({ options: SITE });
      sel.el.dataset.tag = tag;
      const btn = { innerText: 'Start', dataset: {}, click: async () => { state.started.push([tag, sel.el.value]); } };
      sel.el.parentElement = { querySelectorAll: () => [btn], parentElement: null };
      rows.push({ sel, btn });
      return sel;
    };
    makeRow('old');
    const declaration = { checked: true, disabled: false, dispatchEvent: () => {}, click() {} };
    const doc = {
      body: { innerText: '' },
      querySelector: (s) => (String(s).includes('declaration') ? declaration
        : String(s) === '#applicantName' ? { value: 'Demo Person', dispatchEvent: () => {} } : null),
      querySelectorAll: () => [],
    };
    const page = {
      waitForTimeout: async () => {},
      evaluate: async (fn, arg) => {
        const prev = global.document; global.document = doc;
        try { return await fn(arg); } finally { global.document = prev; }
      },
      $: async (s) => {
        const x = String(s);
        if (x.includes('input[type="file"]')) return { setInputFiles: async () => { makeRow('new' + rows.length); } };
        if (x.includes('data-abc-start-token')) {
          const tok = x.match(/"([^"]+)"/)[1];
          const r = rows.find((y) => y.btn.dataset.abcStartToken === tok);
          return r ? r.btn : null;
        }
        return null;
      },
      $$: async () => rows.map((r) => r.sel),
      waitForSelector: async () => rows[0].sel,
      locator: () => ({ first: () => ({ elementHandle: async () => ({ click: async () => { state.started.push(['fallback', '']); } }) }) }),
      waitForFunction: async () => true,
    };
    const h = handler(page);
    h._waitVisible = async () => ({ anchor: true });
    h._clickNextAndWait = async () => ({ ok: true });
    const b64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fixture')]).toString('base64');
    const out = await h.submitS3({ docs: [
      { name: 'a.jpg', mimeType: 'image/jpeg', base64: b64, docType: '40' },
      { name: 'b.jpg', mimeType: 'image/jpeg', base64: b64, docType: '41' },
    ], s1: { firstNameEn: 'Demo', lastNameEn: 'Person' } });
    assert.strictEqual(out.ok, true, JSON.stringify(out.failed));
    assert.deepStrictEqual(state.started, [['new1', '7'], ['new2', '9']]);
    assert.strictEqual(rows[0].sel.el.value, '', 'old row untouched');
  });
});
