/**
 * bdris-apply.html regression tests — permanent fixes (2026-10-15).
 *
 * The bdris-apply frontend is a single HTML file with inline scripts.
 * These are static regression tests: they load the real HTML and verify
 * the fix patterns are present, so the fixes can't be silently reverted.
 *
 * Covers:
 *  1. Draft auto-save before submit (submitAuto -> saveDraft before runChain)
 *  2. S.starting deadlock fix (timeout clears flag; reconnect re-emits)
 *  3. No [DEBUG] in user-visible note() calls
 *  4. Submit handler idempotency (single binding, no double-fire)
 */

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const HTML_PATH = path.join(__dirname, '..', '..', '..', 'frontend', 'bdris-apply.html');

let html;
beforeAll(() => {
  html = fs.readFileSync(HTML_PATH, 'utf8').replace(/\r\n/g, '\n');
  expect(html.length).toBeGreaterThan(10000);
});

describe('draft persistence (fix #1)', () => {
  test('submitAuto saves draft before running the chain', () => {
    // submitAuto must call saveDraft(6, proceed) where proceed() runs the chain —
    // i.e. draft is saved (or 3s timeout elapses) BEFORE runChain fires.
    // Pattern: saveDraft(6, proceed) ... const proceed = () => { ... runChain( ... }
    expect(html).toMatch(/saveDraft\(6,\s*proceed\)/);
    expect(html).toMatch(/const proceed\s*=\s*\(\)\s*=>\s*\{[^}]*runChain\(/);
  });

  test('draft save has timeout fallback so submit never blocks', () => {
    expect(html).toMatch(/setTimeout\(proceed,\s*3000\)/);
  });
});

describe('S.starting deadlock (fix #2)', () => {
  test('startSession sets a timeout that clears S.starting', () => {
    expect(html).toMatch(/S\._startT\s*=\s*setTimeout\(\(\)\s*=>\s*\{[\s\S]*?S\.starting\s*=\s*false/);
  });

  test('READY handler clears the session timeout', () => {
    // The BOT_STATUS READY branch must clear S._startT
    const readyBranch = html.match(/if\s*\(st\s*===\s*'READY'\)\s*\{([\s\S]*?)\n\s*\}\n\s*if\s*\(st\s*===\s*'LOADING'\)/);
    expect(readyBranch).not.toBeNull();
    expect(readyBranch[1]).toMatch(/clearTimeout\(S\._startT\)/);
  });

  test('reconnect re-emits session start when callbacks are queued', () => {
    expect(html).toMatch(/socket\.on\('connect'[\s\S]*?S\._readyQ[\s\S]*?startSession\(\)/);
  });

  test('disconnect clears the session timeout', () => {
    expect(html).toMatch(/socket\.on\('disconnect'[\s\S]*?clearTimeout\(S\._startT\)/);
  });
});

describe('no [DEBUG] in user-visible UI (fix #3)', () => {
  test("no note() call contains [DEBUG]", () => {
    const debugNotes = html.match(/note\('[^\n]*\[DEBUG\][^\n]*'\)/g) || [];
    expect(debugNotes).toEqual([]);
  });

  test('debug logging uses console.log, not note()', () => {
    expect(html).toMatch(/console\.log\('\[bdris\] submitAuto/);
  });
});

describe('submit handler idempotency (fix #4)', () => {
  test('submit buttons use single fn binding (no addEventListener + onclick double)', () => {
    // Buttons are defined with { html, fn } descriptors — fn assigned once
    const submitBtns = html.match(/\{\s*html:\s*'[^']*আবেদন জমা দিন[^']*',\s*fn:/g) || [];
    expect(submitBtns.length).toBeGreaterThan(0);
    // No direct addEventListener('click') on submit buttons
    expect(html).not.toMatch(/addEventListener\('click',\s*submitAuto\)/);
  });
});

describe('address copy flags (fix #6, 2026-10-15, superseded off-screen by FINAL-PACK prescopy 2026-10-29)', () => {
  test('collectStep4 reads the live checkbox on-screen, preserves the recorded flag off-screen', () => {
    // 2026-10-15 rule kept on-screen: element present -> its checked value.
    // Off-screen the 2026-10-15 default-FALSE destroyed a ticked copy on
    // the live 2026-10-28 run (preview '—', Step 4 return empty), so the
    // FINAL-PACK prescopy rule preserves the recorded flag instead.
    // The old "defaults to FALSE when missing" assertion is therefore
    // intentionally replaced; final-pack.test.js executes both cases.
    expect(html).toMatch(/spEl \? spEl\.checked : !!prev\.permCopy/);
    expect(html).toMatch(/rpEl \? rpEl\.checked : !!prev\.presCopy/);
    expect(html).not.toMatch(/\$\('sp_same'\)\s*\?\s*\$\('sp_same'\)\.checked\s*:\s*true/);
  });

  test('auto collectAuto is null-safe on copy checkboxes', () => {
    // Was: $('sp_same').checked — throws if element missing, leaving s2b empty
    // which made the engine check all copy boxes. Null-safety is kept;
    // the missing-element value is now the preserved flag (FINAL-PACK
    // prescopy), not a hard FALSE — see final-pack.test.js execution tests.
    const autoSrc = html.slice(html.indexOf('function collectAuto'));
    expect(autoSrc).toMatch(/const permCopyA = spElA \? spElA\.checked : !!prevB\.permCopy;/);
    const m = autoSrc.match(/S\.d\.s2b\s*=\s*\{([\s\S]*?)\n\s*\};/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/permCopy: permCopyA/);
  });
});

describe('instant step transitions (fix #7, 2026-10-15)', () => {
  test('advanceAndSend does not block on guardOpBusy', () => {
    // Was: "এক মুহূর্ত পরে আবার চাপুন" block — now UI advances instantly,
    // engine sync queues in background
    const m = html.match(/function advanceAndSend\(n, op, payload\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    // No actual guardOpBusy() CALL (comments may mention the name)
    expect(m[1]).not.toMatch(/guardOpBusy\(\)/);
    expect(m[1]).toMatch(/goStep\(n\)/);
  });

  test('emitStep queues instead of blocking', () => {
    const m = html.match(/function emitStep\(op, payload, onAckExtra\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    expect(m[1]).not.toMatch(/guardOpBusy\(\)/);
    expect(m[1]).toMatch(/_opQ/);
    expect(m[1]).toMatch(/pumpOpQ\(\)/);
  });
});

describe('recent applications delete (2026-10-15)', () => {
  test('delAck removes entry from localStorage by id', () => {
    const m = html.match(/function delAck\(id\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/saveAckHistory\(getAcks\(key\)\.filter/);
  });

  test('ack card has delete button wired to delAck', () => {
    expect(html).toMatch(/data-ackdel/);
    expect(html).toMatch(/delAck\(b\.dataset\.ackdel\)/);
    expect(html).toMatch(/data-ackdel[^\n]+মুছুন/);
  });
});

describe('static address geo data (2026-10-15)', () => {
  const path = require('path');
  const GEO_PATH = path.join(__dirname, '..', '..', '..', 'frontend', 'bd-geo.json');

  test('bd-geo.json exists with full hierarchy', () => {
    const geo = JSON.parse(fs.readFileSync(GEO_PATH, 'utf8'));
    const divs = Object.keys(geo);
    expect(divs.length).toBe(8);
    let districts = 0, upazilas = 0, unions = 0;
    Object.values(geo).forEach(d1 => Object.values(d1).forEach(d2 => {
      districts++;
      Object.values(d2).forEach(u => { upazilas++; unions += (u.u || []).length + (u.p || []).length; });
    }));
    expect(districts).toBe(64);
    expect(upazilas).toBeGreaterThan(490);
    expect(unions).toBeGreaterThan(4500);
  });

  test('geoLoad tries static data before engine', () => {
    const m = html.match(/async function geoLoad\(k, Ls, data, wantOv\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/staticGeoOpts\(k, data\)/);
    // static hit skips the engine retry loop
    expect(m[1]).toMatch(/if\s*\(!opts\.length\)\s*\{/);
  });

  test('engine fallback loop is shortened (not 45s)', () => {
    const m = html.match(/async function geoLoad\(k, Ls, data, wantOv\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    expect(m[1]).not.toMatch(/Date\.now\(\) - t0 < 45000/);
    expect(m[1]).toMatch(/Date\.now\(\) - t0 < 15000/);
  });

  test('staticGeoOpts covers division/district/upazila/union levels', () => {
    expect(html).toMatch(/function staticGeoOpts\(k, data\)/);
    expect(html).toMatch(/k === 'division'/);
    expect(html).toMatch(/k === 'district'/);
    expect(html).toMatch(/k === 'cityCorpUpazila'/);
    expect(html).toMatch(/k === 'paurasavaUnion'/);
  });

  test('geo data preloads on page open', () => {
    expect(html).toMatch(/loadGeoData\(\);/);
    expect(html).toMatch(/fetch\('bd-geo\.json(\?[^']*)?'/);
  });
});

describe('address book dropdowns (2026-10-15)', () => {
  test('address book uses dropdown HTML not text inputs for geo levels', () => {
    expect(html).toMatch(/function addrBookGeoHtml\(d\)/);
    // dropdowns for division/district/upazila/union
    expect(html).toMatch(/sel\('ab_division'/);
    expect(html).toMatch(/sel\('ab_district'/);
    expect(html).toMatch(/sel\('ab_cityCorpUpazila'/);
    expect(html).toMatch(/sel\('ab_paurasavaUnion'/);
  });

  test('address book cascade is pure JS from static data (no engine)', () => {
    const m = html.match(/function addrBookWire\(d\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/GEO_DATA/);
    expect(m[1]).not.toMatch(/fetchOpts|socket\.emit/);
  });

  test('renderAddrBook wires dropdowns after geo load', () => {
    expect(html).toMatch(/addrBookGeoHtml\(\)/);
    expect(html).toMatch(/loadGeoData\(\).then\(\(g\) => \{\s*if \(!bookIsCurrent\(\)\) return;\s*if \(g\) \{ addrBookWire\(\); return; \}/);
  });

  test('SAVE_ADDRESS has timeout feedback so silent hang is impossible', () => {
    const m = html.match(/const btn = \$\('abSave'\);[\s\S]*?btn\.onclick = \(\) => \{([\s\S]*?)\n  \};/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/setTimeout\(\(\) =>/);
    expect(m[1]).toMatch(/সেভ হচ্ছে না/);
  });
});

describe('double-charge fix (2026-10-25)', () => {
  test('charge() sends a client idempotency_key instead of an empty body', () => {
    expect(html).toMatch(/async function charge\(kind, idempotencyKey\)/);
    expect(html).toMatch(/idempotency_key: idempotencyKey/);
  });

  test('submit charge key is stable per flow: draftId, else a sessionStorage key', () => {
    expect(html).toMatch(/function submitChargeKey\(\)/);
    expect(html).toMatch(/if \(S\.draftId\) return 'draft-' \+ S\.draftId \+ '-submit'/);
    expect(html).toMatch(/sessionStorage\.getItem\('bdris_submit_key'\)/);
  });

  test('OTP submit reuses a fresh cached token instead of charging again', () => {
    expect(html).toMatch(/function cachedSubmitToken\(\)/);
    expect(html).toMatch(/25 \* 60 \* 1000/);
    expect(html).toMatch(/var tok = cachedSubmitToken\(\);/);
    expect(html).toMatch(/S\._submitTok = tok; S\._submitTokAt = Date\.now\(\)/);
  });

  test('PDF charging uses a canonical key and caches the receipt per application', () => {
    expect(html).toContain('const key = pdfChargeKey(canon);');
    expect(html).toContain('S._pdfTok[key] = { tok: token, at: Date.now() };');
  });

  test('FETCH_ORIGINAL carries the server-issued preparation token', () => {
    expect(html).toContain("socket.emit('FETCH_ORIGINAL', { ack: canon, _chargeToken: preparation.prepareToken });");
  });

  test('draft save remembers the submit key and draft open restores it', () => {
    expect(html).toMatch(/bdris_submit_key_for_' \+ r\.draftId/);
    expect(html).toMatch(/bdris_submit_key_for_' \+ S\.draftId/);
  });
});

describe('header back button must not use browser history (2026-10-25)', () => {
  test('header "← ফিরে যান" button does not call history.back()', () => {
    // Live-verified 2026-10-25 (deploy d069316): history.back() landed
    // on login.html, because after the login redirect the previous
    // history entry IS login.html — and login.html's doLogin() success
    // path leaves its submit button disabled with "⏳ যাচাই করা হচ্ছে..."
    // text, so the restored page looked stuck on verifying. The session
    // itself was never lost (direct return to bdris-apply.html worked).
    expect(html).not.toMatch(/history\.back\(\)/);
  });

  test('header back button returns to the entry page, not login, not history', () => {
    // Corrected 2026-10-25 to the user's logic ("back = where you came
    // from"): the button is wired to goBackToEntry(), which navigates
    // to the entry page recorded on load, falling back to the in-app
    // start screen only when no entry page is known. It never leaves
    // via history and never targets login.html.
    expect(html).toMatch(/<button[^>]+id="topBackBtn"[^>]+aria-label="ফিরে যান"/);
    expect(html).toMatch(/\$\('topBackBtn'\)\.onclick = \(\) => goBackToEntry\(\);/);
    expect(html).toMatch(/function goBackToEntry\(\)/);
    expect(html).toMatch(/sessionStorage\.getItem\('bdris_apply_entry'\)/);
    expect(html).toMatch(/rememberEntry\(\)/);
  });

  test('no inline history.back handler remains anywhere on the page', () => {
    expect(html).not.toMatch(/onclick="history\.back\(\)"/);
  });
});

describe('entry-page logic for the back button (2026-10-25, real run)', () => {
  // Extract the pure helper from the real page and run it — not just
  // a regex presence check.
  let entryUrlFromReferrer;
  beforeAll(() => {
    const m = html.match(/function entryUrlFromReferrer\(referrer, currentHref\) \{[\s\S]*?\n\}/);
    expect(m).not.toBeNull();
    entryUrlFromReferrer = eval('(' + m[0].replace(/^function entryUrlFromReferrer/, 'function') + ')');
  });

  test('dashboard entry is accepted', () => {
    expect(entryUrlFromReferrer('https://abc-authentic.store/dashboard.html', 'https://abc-authentic.store/bdris-apply.html'))
      .toBe('https://abc-authentic.store/dashboard.html');
  });

  test('service-detail entry (with query) is accepted', () => {
    expect(entryUrlFromReferrer('https://abc-authentic.store/service-detail.html?id=x', 'https://abc-authentic.store/bdris-apply.html'))
      .toBe('https://abc-authentic.store/service-detail.html?id=x');
  });

  test('login.html entry is rejected (login redirect must not become "back")', () => {
    expect(entryUrlFromReferrer('https://abc-authentic.store/login.html?next=%2Fbdris-apply.html', 'https://abc-authentic.store/bdris-apply.html'))
      .toBeNull();
  });

  test('cross-origin referrer is rejected', () => {
    expect(entryUrlFromReferrer('https://example.com/page.html', 'https://abc-authentic.store/bdris-apply.html'))
      .toBeNull();
  });

  test('same-page referrer (reload) is rejected, so a reload cannot overwrite the entry', () => {
    expect(entryUrlFromReferrer('https://abc-authentic.store/bdris-apply.html', 'https://abc-authentic.store/bdris-apply.html'))
      .toBeNull();
  });

  test('empty referrer is rejected', () => {
    expect(entryUrlFromReferrer('', 'https://abc-authentic.store/bdris-apply.html')).toBeNull();
  });
});

describe('session-start speed fix (2026-10-25)', () => {
  test('startSession timeout is 60s, not 30s (production START→READY measured 35–41s)', () => {
    const m = html.match(/S\._startT = setTimeout\(\(\) => \{[\s\S]*?\}, (\d+)\)/);
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBeGreaterThanOrEqual(60000);
  });

  test('startSession shows an honest load-time expectation, not a generic wait', () => {
    expect(html).toMatch(/BDRIS ফর্ম লোড হচ্ছে/);
    // Live-verified 2026-10-25: pool session ready at the first 5s
    // check (<=5s), so the start message must not claim 35-40s (or
    // the 30-50s wording seen live) any more — "a few seconds" only.
    expect(html).toMatch(/কয়েক সেকেন্ড লাগতে পারে/);
    expect(html).not.toMatch(/৩৫–৪০ সেকেন্ড লাগতে পারে/);
    expect(html).not.toMatch(/৩০–৫০ সেকেন্ড লাগতে পারে/);
  });
});

describe('header back button no-op on home with unknown entry (2026-10-25, proven cause)', () => {
  // Proven chain (code, not guesswork):
  //  bdris-apply.html head guard: no token -> /login.html?next=<pathname>
  //  login.html: explicit ?next= wins -> back to /bdris-apply.html, so
  //  the return load's document.referrer IS login.html
  //  entryUrlFromReferrer: pathname '/login.html' -> null, so
  //  rememberEntry() stores nothing -> goBackToEntry() fell back to
  //  renderHome() -> on the start screen (the init renderHome() view)
  //  that re-renders the identical screen: the press visibly goes
  //  nowhere. These tests execute the real goBackToEntry() with stubs.
  let goBackToEntry;
  beforeAll(() => {
    const m = html.match(/function goBackToEntry\(\) \{[\s\S]*?\n\}/);
    expect(m).not.toBeNull();
    goBackToEntry = m[0];
  });

  function runGoBack({ storedEntry, view }) {
    const store = { v: storedEntry === undefined ? null : storedEntry };
    const sessionStorage = { getItem: () => store.v, setItem: (k, v) => { store.v = v; } };
    const location = { href: 'https://abc-authentic.store/bdris-apply.html' };
    const S = { view };
    let homeCalls = 0;
    const renderHome = () => { homeCalls++; };
    // eslint-disable-next-line no-eval
    const fn = eval('(' + goBackToEntry.replace(/^function goBackToEntry/, 'function') + ')');
    fn();
    return { href: location.href, homeCalls };
  }

  test('stored entry wins: navigates to the entry page, home not re-rendered', () => {
    const r = runGoBack({ storedEntry: 'https://abc-authentic.store/dashboard.html', view: 'home' });
    expect(r.href).toBe('https://abc-authentic.store/dashboard.html');
    expect(r.homeCalls).toBe(0);
  });

  test('no entry + already on home: leaves to /dashboard.html, does NOT re-render home', () => {
    const r = runGoBack({ storedEntry: null, view: 'home' });
    expect(r.href).toBe('/dashboard.html');
    expect(r.homeCalls).toBe(0);
  });

  test('no entry + mid-flow view: existing renderHome() fallback is unchanged', () => {
    const r = runGoBack({ storedEntry: null, view: 'flow' });
    expect(r.href).toBe('https://abc-authentic.store/bdris-apply.html');
    expect(r.homeCalls).toBe(1);
  });

  test('no-entry fallback never targets login.html', () => {
    const r = runGoBack({ storedEntry: null, view: 'home' });
    expect(r.href).not.toMatch(/login\.html/);
  });
});

describe('login redirect must not destroy the back entry (2026-10-25)', () => {
  // The head guard runs BEFORE the redirect to login.html, while
  // document.referrer is still the true origin page, and login.html
  // never clears sessionStorage — so a preserved entry survives the
  // round-trip, and rememberEntry() must not overwrite it with the
  // login.html referrer of the return load.
  test('head guard preserves a same-origin non-login referrer before redirecting', () => {
    const head = html.slice(0, 4000);
    expect(head).toContain("location.replace('/login.html?next=' + encodeURIComponent(location.pathname + location.search))");
    expect(head).toContain("!token && !localStorage.getItem('abc_refresh_token')");
    expect(head).toMatch(/sessionStorage\.setItem\('bdris_apply_entry', r\)/);
    expect(head).toMatch(/ru\.origin === cu\.origin/);
    expect(head).toMatch(/ru\.pathname !== '\/login\.html'/);
    expect(head).toMatch(/ru\.pathname !== cu\.pathname/);
  });

  test('rememberEntry keeps a preserved entry when the return referrer is login.html', () => {
    const entryFn = html.match(/function entryUrlFromReferrer\(referrer, currentHref\) \{[\s\S]*?\n\}/);
    const remFn = html.match(/function rememberEntry\(\) \{[\s\S]*?\n\}/);
    expect(entryFn).not.toBeNull();
    expect(remFn).not.toBeNull();
    const store = { v: 'https://abc-authentic.store/service-detail.html?id=x' };
    const sessionStorage = { getItem: () => store.v, setItem: (k, v) => { store.v = v; } };
    const location = { search: '', href: 'https://abc-authentic.store/bdris-apply.html' };
    const document = { referrer: 'https://abc-authentic.store/login.html?next=%2Fbdris-apply.html' };
    // eslint-disable-next-line no-eval
    eval(entryFn[0] + '\n' + remFn[0] + '\nrememberEntry();');
    expect(store.v).toBe('https://abc-authentic.store/service-detail.html?id=x');
  });
});

describe('zone/ward failure visibility (2026-10-25 zone fix)', () => {
  test('restores padded city zones and bare union wards from official-style options', () => {
    const fields = Object.fromEntries(['g', 'sp', 'rp', 'ab'].flatMap(prefix => [
      [prefix + '_ward', { tagName: 'SELECT', options: [{ value: '4', text: 'ওয়ার্ড নং - ৪' }, { value: '71', text: 'ওয়ার্ড - ৭১' }] }],
      [prefix + '_zone', { tagName: 'SELECT', options: [{ value: '7', text: 'অঞ্চল - ৭' }] }],
      [prefix + '_union', { tagName: 'SELECT', options: [{ value: '1988', text: 'পি, এম, খালী' }] }],
    ]));
    const read = name => html.slice(html.indexOf('function ' + name), html.indexOf('\n}', html.indexOf('function ' + name)) + 2);
    const ctx = { $: id => fields[id] };
    vm.runInNewContext(read('exactGeoMatchIndex') + read('setSelByText'), ctx);
    for (const prefix of ['g', 'sp', 'rp', 'ab']) {
      expect(ctx.setSelByText(prefix + '_zone', 'Zone-07')).toBe(true);
      expect(ctx.setSelByText(prefix + '_ward', '৭১')).toBe(true);
      expect(fields[prefix + '_ward'].value).toBe('71');
      expect(ctx.setSelByText(prefix + '_ward', '০৪')).toBe(true);
      expect(fields[prefix + '_ward'].value).toBe('4');
      expect(ctx.setSelByText(prefix + '_union', 'পিএমখালী')).toBe(true);
      expect(fields[prefix + '_union'].value).toBe('1988');
    }
  });

  test('preserves a loading address but never restores a field the user cleared', () => {
    const fields = { sp_ward: { tagName: 'SELECT', value: '' }, sp_houseBn: { tagName: 'INPUT', value: '' } };
    const ctx = { $: id => fields[id], GEO_STATE: { sp_ward: 'loading' } };
    const start = html.indexOf('function collectAddressField');
    vm.runInNewContext(html.slice(start, html.indexOf('\n}', start) + 2), ctx);
    const previous = { ward: '৭১', wardId: 'old-id', houseBn: 'old text' };
    const loading = {};
    ctx.collectAddressField(loading, 'ward', 'sp_ward', previous);
    expect(loading).toEqual({ ward: '৭১', wardId: 'old-id' });
    ctx.GEO_STATE.sp_ward = 'idle';
    const cleared = {};
    ctx.collectAddressField(cleared, 'ward', 'sp_ward', previous);
    ctx.collectAddressField(cleared, 'houseBn', 'sp_houseBn', previous);
    expect(cleared).toEqual({ ward: '', houseBn: '' });
  });
  test('reuses successful address options per form and retries a failed lookup', async () => {
    const emit = jest.fn()
      .mockImplementationOnce((event, query, reply) => reply({ options: [{ id: '1', name: 'Sample' }] }))
      .mockImplementationOnce((event, query, reply) => reply({ ok: false, error: 'busy' }))
      .mockImplementationOnce((event, query, reply) => reply({ options: [{ id: '2', name: 'Sample' }] }));
    const code = html.slice(html.indexOf('const addressOptionsCache'), html.indexOf('function mirrorSelect'));
    const context = { setTimeout, clearTimeout, socket: { emit } };
    vm.runInNewContext(code, context);
    const lookup = context.fetchAddrOpts;
    const parents = { division: 'Sample', district: 'Sample' };
    const first = lookup('ward', parents, 100, 'birth');
    expect(lookup('ward', { district: 'Sample', division: 'Sample' }, 100, 'birth')).toBe(first);
    expect((await first).options[0].id).toBe('1');
    expect((await lookup('ward', parents, 100, 'birth')).options[0].id).toBe('1');
    expect((await lookup('ward', parents, 100, 'perm')).error).toBe('busy');
    expect((await lookup('ward', parents, 100, 'perm')).options[0].id).toBe('2');
    expect(emit).toHaveBeenCalledTimes(3);
  });
  test('fetchAddrOpts returns {options, error} instead of collapsing failures to []', () => {
    expect(html).toMatch(/function fetchAddrOpts\(level, parents, tmo, form\)/);
    expect(html).toMatch(/res\(\{ options: \[\], error: 'timeout' \}\)/);
    expect(html).toMatch(/r\.ok === false/);
  });

  test('fetchAddrOpts timeout is longer than the backend executor timeout (40000 > 30000)', () => {
    expect(html).toMatch(/fetchAddrOpts\(lvl, parents, 40000, form\)/);
    expect(html).not.toMatch(/fetchAddrOpts\(lvl, parents, 25000, form\)/);
  });

  test('geoLoad does NOT degrade paurasavaUnion/ward to a text input on empty, it shows an error banner and keeps the select', () => {
    const m = html.match(/async function geoLoad\(k, Ls, data, wantOv\) \{([\s\S]*?)\nasync function geoMirror/);
    expect(m).not.toBeNull();
    // FINAL-SOLUTION (2026-10-30, #8): the banner is now branched —
    // SESSION_EXPIRED names the session refresh, other errors keep
    // the original "list did not arrive" wording. Both are error
    // banners on the kept select, never a degrade to text.
    expect(m[1]).toMatch(/\/SESSION_EXPIRED\/\.test\(zoneErr\)/);
    expect(m[1]).toContain("showBanner('err', zoneBn");
    expect(m[1]).toContain("L.lbl + ' তালিকা আসেনি।'"); // premium errors: no raw code in parens
    expect(m[1]).toContain('geoLoad(k, Ls, data, wantOv).catch(warmFailNote)');
    expect(m[1]).toMatch(/setGeoState\(k, Ls, 'error'\)/);
    // The degradeToText call must not be on the zone/ward empty path:
    // geoLoad's only remaining degradeToText is for other levels, after the zone/ward early return.
    const zoneBranch = m[1].split("if (k === 'paurasavaUnion' || k === 'ward')")[1].split('} else {')[0];
    expect(zoneBranch).not.toMatch(/degradeToText/);
  });

  test('geoLoad hides the zone error banner on a successful zone/ward load', () => {
    expect(html).toMatch(/if \(k === 'paurasavaUnion' \|\| k === 'ward'\) hideBanner\(\)/);
  });
});

describe('Bengali-digit mobile numbers (live error 2026-10-26)', () => {
  test('collectStep6, collectAuto and status login normalize Bengali digits before the 01 rule', () => {
    // bnDigits() already existed in the same file but was never
    // applied to phone fields: [^\\d] stripped Bengali digits
    // entirely, so a Bengali-typed number failed as "".
    expect(html).toMatch(/normalizePhoneBd\(\$\('c_phone'\)/);
    expect(html).toMatch(/normalizePhoneBd\(\$\('a_phone'\)/);
    expect(html).toMatch(/normalizePhoneBd\(\$\('st_mobile'\)/);
  });

  test('the 11-digit / 01-start rule itself is unchanged', () => {
    expect(html).toMatch(/\/\^01\\d\{9\}\$\//);
  });
});

describe('Debug-2 (2026-10-26): original-PDF record type, chain uiStep, charge-failure recovery', () => {
  test('showDone treats COMPLETED.original as a URL only when it is a string (v2 sends a record object, v1 sent a URL)', () => {
    expect(html).toMatch(/const origUrl = \(typeof d\.original === 'string'/);
    expect(html).toMatch(/paintOriginalButton\(pendingOriginalButton, origUrl \? 'ready' : 'pending'\)/);
    expect(html).not.toMatch(/downloadOriginal\(d\.original, no\)/);
  });

  test('chainAck uses the OPS screen step for uiStep, not the engine site-step number', () => {
    // Engine S0 -> step 1 and S1 -> step 2, but uiStep is a screen
    // number (S0 done -> screen 2, S1 done -> screen 3); manualStepAck
    // already used the OPS step. The old engine-step preference made
    // auto-chain drafts resume one screen too early.
    expect(html).toMatch(/if \(o\.step\) S\.d\.uiStep = Math\.max\(S\.d\.uiStep \|\| 0, o\.step\)/);
    expect(html).not.toMatch(/S\.d\.uiStep = parseInt\(d\.step, 10\)/);
  });

  test('charge shim recovers itself on a failed submit charge (callers cannot see an async false)', () => {
    // wrapEmitStep is async: `emitStep(...) === false` at the call
    // sites is always false-negative (a Promise). On !tok the wrapper
    // must release the buttons and reset otpStage itself, or the UI
    // sat on "জমা হচ্ছে…" until the 90s busy watchdog.
    expect(html).toMatch(/if \(!tok\) \{ busy\(false\); if \(S\.otpStage === 'submitting'\) S\.otpStage = 'code'; return false; \}/);
  });
});

describe('ALL-BUGS cycle (2026-10-30): OTP view, real errors, PDF path, step-1, address book, OTP-step gate, storage', () => {
  test('(a) OTP view never renders in "sending" state without a send — no renderOtpCode(false) anywhere', () => {
    // The old sendOtp/resend/direct-fallback paths pre-rendered the
    // OTP view before any send succeeded, so a FAILED send (400)
    // still showed "code being sent". The view now renders only
    // on otpSent proof (manualStepAck/otpPrepAck, sent-state).
    expect(html).not.toMatch(/renderOtpCode\(false\)/);
    expect(html).toMatch(/renderOtpCode\(true\)/);
  });

  test('(b) retry banner carries the first real failure reason, not a generic sentence', () => {
    expect(html).toMatch(/const _firstReason = \(failed\[0\] && \(failed\[0\]\.reason \|\| ''\)\) \|\| ''/);
    // OTP prep: the coded OTP item + submitted tail (never failed[0]
    // noise); other ops keep the first real reason.
    expect(html).toMatch(/otpErrorText\(d\.phoneTail \|\| _prepPhone, failed\)/);
    expect(html).toMatch(/cleanErrorText\(_firstReason \|\| 'সমস্যা হয়েছে।'\)/);
  });

  test('(b) S4_PREP 400-cap shows the real reason + number-change recovery, never a resend trap', () => {
    expect(html).toMatch(/সর্বোচ্চ ৫ বার\|maximum 5 times/);
    // Premium errors (2026-12-22): exact cap reason alone; the
    // number-change recovery is the card's button, never a resend.
    expect(html).toMatch(/'নম্বর বদলান'\)/);
    expect(html).not.toMatch(/পরের কাজ: অন্য fresh নম্বর/);
  });

  test('(d) original-PDF retries wait for a connection and surface server failures', () => {
    expect(html).toContain("if (!socket.connected)");
    expect(html).toContain('armHomeOrigWatch(canon, request)');
    expect(html).toContain("JOB_TIMEOUT: 'সরকারি সাইট থেকে সময়ের মধ্যে আসল PDF পাওয়া যায়নি।'");
  });

  test('(e) submitStep1 never throws on the absent embassy checkbox (btnRow outlives stepBody)', () => {
    expect(html).toMatch(/const _emb = \$\('s1emb'\);/);
    expect(html).toMatch(/embassy: _emb \? !!_emb\.checked :/);
  });

  test('(g) address book has a zone field and normalises saves by name only', () => {
    expect(html).toMatch(/txt\('ab_zone', 'অঞ্চল \(তালিকা না এলে লিখুন/);
    expect(html).toMatch(/function addrBookSaveRecord\(a\)/);
    expect(html).toMatch(/const a = addrBookSaveRecord\(Object\.assign\(/);
  });

  test('(g) addrBookSaveRecord: city-corp zone becomes paurasavaUnion; display-name *Id fields are stripped', () => {
    const m = html.match(/function addrBookSaveRecord\(a\) \{[\s\S]*?\n\}/);
    expect(m).not.toBeNull();
    const fn = new Function('return ' + m[0])();
    const out = fn({
      name: 'বাসা', division: 'ঢাকা বিভাগ', divisionId: 'ঢাকা বিভাগ',
      cityCorpUpazila: 'ঢাকা দক্ষিণ সিটি কর্পোরেশন',
      paurasavaUnion: '', paurasavaUnionId: '',
      zone: 'অঞ্চল - ৭', ward: '১২',
    });
    expect(out.paurasavaUnion).toBe('অঞ্চল - ৭');
    expect(out.zone).toBe('অঞ্চল - ৭');
    expect(out.divisionId).toBeUndefined();
    expect(out.paurasavaUnionId).toBeUndefined();
    expect(out.division).toBe('ঢাকা বিভাগ');
  });

  test('(g) addrBookSaveRecord: a real union value is never overwritten by zone', () => {
    const m = html.match(/function addrBookSaveRecord\(a\) \{[\s\S]*?\n\}/);
    const fn = new Function('return ' + m[0])();
    expect(fn({ paurasavaUnion: 'সাভার ইউনিয়ন', zone: 'অঞ্চল - ৭' }).paurasavaUnion).toBe('সাভার ইউনিয়ন');
  });

  test('(h) S4_OTP failure branches on the machine-readable OTP-step code with true bot-path recovery', () => {
    expect(html).toMatch(/d\.code === 'BOT_PAGE_NOT_ON_OTP_STEP'/);
    expect(html).toMatch(/সরকারি সাইট কোডের ধাপে নেই/);
  });

  test('(i) submitted record links its original PDF; pending reports flush; draft delete survives a dead socket', () => {
    expect(html).toMatch(/function reportOriginalAvailable\(ackNo\)/);
    expect(html).toMatch(/bdris_acks_pending/);
    expect(html).toMatch(/fetch\('\/api\/bdris-apply\/draft-delete'/);
    expect(html).toMatch(/localStorage\.setItem\(key, JSON\.stringify\(meta\)\)/);
  });
});

describe('HOME-LIST cycle (2026-10-31): duplicate cards, silent server-fetch failure, generic charge note', () => {
  const extract = (name, args) => {
    const m = html.match(new RegExp('function ' + name + '\\(' + args + '\\) \\{[\\s\\S]*?\\n\\}'));
    expect(m).not.toBeNull();
    return new Function('return ' + m[0])();
  };

  test('(1) dedupeAcks: same number collapses to one (first wins, order kept); numberless entries pass through', () => {
    // MONEY/PDF (B9): dedupeAcks now keys on canonicalAck — extract
    // that helper too so the evaluated function resolves it.
    const srcOf = (name, args) => {
      const m = html.match(new RegExp('function ' + name + '\\(' + args + '\\) \\{[\\s\\S]*?\\n\\}'));
      expect(m).not.toBeNull();
      return m[0];
    };
    const dedupeAcks = new Function(srcOf('canonicalAck', 'v') + ';' + srcOf('dedupeAcks', 'list') + '; return dedupeAcks;')();
    const out = dedupeAcks([
      { no: '111111111', name: 'First' },
      { no: '111111111', name: 'Second' },
      { no: '222222222', name: 'Third' },
      { name: 'NoNumberA' },
      { name: 'NoNumberB' },
      { no: '222222222', name: 'Fourth' },
    ]);
    expect(out.map(x => x.name)).toEqual(['First', 'Third', 'NoNumberA', 'NoNumberB']);
    expect(dedupeAcks([])).toEqual([]);
    expect(dedupeAcks(null)).toEqual([]);
  });

  test('(1) addAck drops the same number before unshift; getAcks reads through dedupeAcks (render can never show a dup)', () => {
    expect(html).toMatch(/l = l\.filter\(x => canonicalAck\(x\.no\) !== ack\)/);
    expect(html).toMatch(/try \{ return key \? dedupeAcks\(/);
    expect(html).toMatch(/const acks = getAcks\(accountKey\);/);
  });

  test('(2) classifyServerAcksFailure: missing/expired session -> login; everything else -> retry with the real reason', () => {
    const classify = extract('classifyServerAcksFailure', 'f');
    expect(classify({ tokenPresent: false }).kind).toBe('login');
    expect(classify({ status: 401, tokenPresent: true }).kind).toBe('login');
    expect(classify({ status: 403, tokenPresent: true }).kind).toBe('login');
    expect(classify({ tokenPresent: true, error: 'NO_TOKEN' }).kind).toBe('login');
    const s500 = classify({ status: 500, tokenPresent: true });
    expect(s500.kind).toBe('retry');
    expect(s500.text).toMatch(/500/);
    expect(classify({ networkError: true, tokenPresent: true }).kind).toBe('retry');
    expect(classify({ networkError: true, tokenPresent: true }).text).toMatch(/নেটওয়ার্ক/);
    expect(classify({ tokenPresent: true }).kind).toBe('retry');
  });

  test('(2) server-fetch failure renders a status line (never silent): token-empty, !ok, and network paths all show it; success clears it', () => {
    expect(html).toMatch(/if \(!accessToken\) \{ renderServerAcksStatus\(classifyServerAcksFailure\(\{ tokenPresent: false \}\)\)/);
    expect(html).toMatch(/renderServerAcksStatus\(classifyServerAcksFailure\(\{ networkError: true, tokenPresent: true \}\)\)/);
    expect(html).toMatch(/if \(fail\) renderServerAcksStatus\(fail\); else clearServerAcksStatus\(\);/);
    expect(html).toMatch(/id="srvAckRetry"/);
    expect(html).toMatch(/id="srvAckLogin"/);
    expect(html).toMatch(/location\.href = '\/login\.html'/);
  });

  test('(3) chargeErrorText carries the server reason in Bengali, never a raw code/status (audit #73)', () => {
    const chargeErrorText = extract('chargeErrorText', 'status, d');
    expect(chargeErrorText(400, { message: 'ব্যালেন্স অপর্যাপ্ত' })).toMatch(/ব্যালেন্স অপর্যাপ্ত/);
    expect(chargeErrorText(402, { error: 'INSUFFICIENT_BALANCE' })).toMatch(/ব্যালেন্স অপর্যাপ্ত/);
    expect(chargeErrorText(500, { error: 'CHARGE_FAILED' })).toMatch(/চার্জ ব্যর্থ হয়েছে — আবার চেষ্টা করুন/);
    // An unknown code or a bare status never reaches the user.
    expect(chargeErrorText(500, { error: 'DB_DOWN' })).not.toMatch(/DB_DOWN/);
    expect(chargeErrorText(500, { error: 'DB_DOWN' })).toMatch(/সার্ভারে সমস্যা/);
    expect(chargeErrorText(503, {})).not.toMatch(/503/);
    expect(chargeErrorText(503, {})).toMatch(/সার্ভারে সমস্যা/);
    expect(chargeErrorText(0, {})).toMatch(/অজানা কারণ/);
  });

  test('(3) charge() is reachable from home handlers, and no generic charge/send note remains', () => {
    expect(html).toMatch(/window\.charge = charge;/);
    expect(html).toMatch(/chargeErrorText\(r\.status, d\)/);
    expect(html).toMatch(/chargeCatchReason\(e\)/);
    expect(html).not.toMatch(/চার্জ\/পাঠাতে সমস্যা — আবার চেষ্টা করুন/);
  });

  test('(3) chargeCatchReason prefers the recorded charge reason, then the thrown message', () => {
    const chargeCatchReason = extract('chargeCatchReason', 'e');
    expect(chargeCatchReason({ message: 'charge is not defined' })).toBe('charge is not defined');
    expect(chargeCatchReason(null)).toBe('অজানা কারণ');
  });
});

describe('PARENT-VERIFY cycle (2026-10-31): real verify outcome reaches the step-3 badges', () => {
  // NO-STOP (2026-12-18): the same guarantees, now through the shared
  // applyVerifyMeta/parentBadgeHtml helpers (progress + ack, in-place
  // badges, inconclusive distinct from mismatch). Behaviour is proven
  // in engines/bdris-apply/v2/tests/parent-verify-no-stop-frontend.test.js.
  test('S carries verifyReason next to verify, and applyVerifyMeta mirrors d.verifyReason into it', () => {
    expect(html).toMatch(/verify: \{ father: null, mother: null \}/);
    expect(html).toMatch(/verifyReason: \{ father: null, mother: null \}/);
    expect(html).toMatch(/function applyVerifyMeta\(d\)/);
    expect(html).toMatch(/if \(d\.verifyReason && typeof d\.verifyReason === 'object'\)/);
    expect(html).toMatch(/S\.verifyReason\[p\] = d\.verifyReason\[p\] \|\| null/);
  });

  test('a failed badge renders the site reason verbatim (escaped), never a bare pending badge after an attempt', () => {
    expect(html).toMatch(/function parentBadgeHtml\(v, r\)/);
    expect(html).toMatch(/if \(v === false\) return '<span class="vbadge warn">✖ যাচাই মেলেনি<\/span>' \+ reason;/);
    expect(html).toMatch(/const reason = r \? '<div class="vreason">' \+ esc\(cleanErrorText\(r\)\) \+ '<\/div>' : '';/);
    expect(html).toMatch(/person\('father', f, vf, rf\) \+ person\('mother', m, vm, rm\)/);
    expect(html).toMatch(/\.vreason\{font-size:12px; color:var\(--status-warn\)/);
  });

  test('the deliberately-skipped family advance has its own badge case (not pending)', () => {
    expect(html).toMatch(/if \(v === 'skipped-family'\) return '<span class="vbadge warn">পরিবার — BRN ছাড়া এগোনো<\/span>';/);
  });
});

describe('OTP-TRAP cycle 2 (2026-10-31): A5 sent-phone match-or-resend, A6 shared cap classifier', () => {
  test('A5: renderOtpCode requires proof before showing a sent code', () => {
    expect(html).toMatch(/const _proof = otpProofPhone\(\);\s*if \(sent && !_proof\) sent = false;/);
  });

  test('A5: step-6 return renders only for a matching phone, diverged phone gets a resend button', () => {
    expect(html).toMatch(/if \(otpProofPhone\(\) && S\.d\.phone === otpProofPhone\(\)\)/);
    expect(html).toMatch(/কোড জমা দেওয়ার পর্দায় ফিরুন/);
    expect(html).toMatch(/else if \(S\._otpSessionLive && S\._sentPhone && S\.d\.phone !== S\._sentPhone\)/);
    expect(html).toMatch(/নতুন নম্বরে কোড পাঠান/);
  });

  test('A5: return click re-checks the phone and resends on divergence instead of returning to dead code', () => {
    expect(html).toMatch(/if \(otpProofPhone\(\) !== S\.d\.phone\) \{ note\([^\n]+sendOtp\(\); \}/);
  });

  test('A5: the OTP-session flag is cleared on draft open and on fresh session, with the sent phone', () => {
    expect(html).toMatch(/S\._otpSessionLive = false; S\._sentPhone = null;/);
  });

  test('A5: editing the phone away from the sent number retains the proof but live-updates the input', () => {
    expect(html).toMatch(/cp\.oninput = \(\) => \{ S\.d\.phone = normalizePhoneBd\(cp\.value \|\| ''\); paintContactPhone\(\);/);
  });

  test('A6: one shared cap classifier exists and both handlers use it', () => {
    expect(html).toMatch(/function isOtpCapReason\(s\) \{ return \/সর্বোচ্চ ৫ বার\|maximum 5 times\/i\.test\(s \|\| ''\); \}/);
    expect(html).toMatch(/failed\.some\(x => isOtpCapReason\(x\.reason \|\| ''\)\)/);
    expect(html).toMatch(/if \(op === 'SUBMIT_S4_PREP' && isOtpCapReason\(_allReasons\)\)/);
  });

  test('A6: auto otpPrepAck cap branch builds its banner from the cap reason, never a retry', () => {
    expect(html).toMatch(/if \(failed\.some\(x => isOtpCapReason[\s\S]{0,275}?otpErrorText[\s\S]{0,220}?'নম্বর বদলান'\);\s*return;/);
  });

  test('A7: direct send ack routes a capped number to change-number before any bot fallback', () => {
    expect(html).toMatch(/if \(r && r\.otpCapped === true\)/);
  });

  test('C1: direct send ack shows the honest replay hint instead of a fresh sent claim', () => {
    expect(html).toMatch(/r\.replayed === true/);
    expect(html).toMatch(/নতুন SMS আসেনি, আগের কোডটাই বসান/);
  });

  test('C3: direct submit ack surfaces the code-expired resend message before any bot fallback', () => {
    expect(html).toMatch(/if \(r\.otpVerifyFailed === true\)/);
    expect(html).toMatch(/কোডের মেয়াদ শেষ হয়েছে বা কোডটি ভুল/);
  });
});

describe('DRAFTS/AUTH cycle 3 (2026-10-31): A8 draftId persistence, A10 timeouts, B14 auto save, B16 awaited delete, C2 session honesty, C5 tri-state refresh', () => {
  test('A8: every draftId assignment goes through setDraftId, which mirrors to sessionStorage', () => {
    expect(html).toMatch(/function setDraftId\(id\)/);
    expect(html).toMatch(/sessionStorage\.setItem\(LS_DRAFT_ID, id\)/);
    expect(html).toMatch(/sessionStorage\.getItem\(LS_DRAFT_ID\)/);
    expect(html).toMatch(/setDraftId\(r\.draftId\)/);
    expect(html).toMatch(/setDraftId\(dr\.draftId \|\| draftId\)/);
    expect(html).toMatch(/setDraftId\(null\)/);
    expect(html).not.toMatch(/S\.draftId = r\.draftId/);
    expect(html).not.toMatch(/S\.draftId = dr\.draftId/);
  });

  test('A10: draft ops go through a timeout wrapper; the io-absent stub calls back with an error', () => {
    expect(html).toMatch(/function emitDraftOp\(event, data, cb, ms\)/);
    expect(html).toMatch(/SOCKET_TIMEOUT/);
    expect(html).toMatch(/SOCKET_UNAVAILABLE/);
    expect(html).toMatch(/emitDraftOp\(listing \? 'LIST_DRAFTS' : 'LOAD_DRAFT'/);
    expect(html).toContain("fetch('/api/bdris-apply/draft-read'");
    expect(html).toMatch(/emitDraftOp\('SAVE_DRAFT'/);
  });

  test('A10: a failed draft list shows a failure + retry, never a permanent loading card', () => {
    expect(html).toMatch(/খসড়া তালিকা আনা যায়নি/);
    expect(html).toMatch(/dlRetry/);
  });

  test('A10: draft deletes go through the reliable path and report failure instead of fake success', () => {
    expect(html).toMatch(/function deleteDraftReliable\(draftId, cb\)/);
    expect(html).toMatch(/deleteDraftReliable\(b\.dataset\.del/);
    expect(html).toMatch(/খসড়া মোছা যায়নি/);
    expect(html).not.toMatch(/socket\.emit\('DELETE_DRAFT', b\.dataset\.del, \(\) => \{ updDraftsCnt/);
  });

  test('A10: explicit save buttons report failure honestly instead of claiming success', () => {
    expect(html).toMatch(/saveDraft\(0, \(r\) => \{ if \(r && r\.ok\) note\('✔ খসড়ায় রাখা হয়েছে/);
    expect(html).toMatch(/খসড়া সেভ হয়নি — সংযোগ ফিরলে আবার চাপুন/);
  });

  test('B14: auto-form progress saves progressively — collect, picks, paste, docs, typing, back', () => {
    expect(html).toMatch(/if \(typeof autoSaveDraft === 'function'\) autoSaveDraft\(0\);\n  return S\.d;/);
    expect(html).toMatch(/renderAuto\(\); autoSaveDraft\(S\.d\.uiStep \|\| 0\)/);
    expect(html).toMatch(/S\._autoInputSaveBound/);
    expect(html).toMatch(/setTimeout\(\(\) => \{ try \{ collectAuto\(\); autoSaveDraft\(0\); \} catch \(e\) \{\} \}, 4000\)/);
    expect(html).toMatch(/try \{ collectAuto\(\); \} catch \(e\) \{\} autoSaveDraft\(0\); renderHome\(\)/);
  });

  test('B16: DONE delete is awaited with retry + failure note; the count refreshes only after it settles', () => {
    expect(html).toMatch(/deleteDraftReliable\(_did, \(ok\) => \{/);
    expect(html).toMatch(/জমা দেওয়া খসড়াটি মোছা যায়নি/);
    expect(html).not.toMatch(/socket\.emit\('DELETE_DRAFT', _did, \(\) => \{\}\)/);
  });

  test('C2: SESSION_EXPIRED has a real listener and a single honest handler; acks route to it, never to generic retry', () => {
    expect(html).toMatch(/function onSessionExpired\(reason\)/);
    expect(html).toMatch(/socket\.on\('SESSION_EXPIRED'/);
    expect(html).toMatch(/d\.error === 'SESSION_EXPIRED' \|\| d\.code === 'SESSION_EXPIRED'/);
    expect(html).toMatch(/onSessionExpired\('সেশন শেষ হয়ে গেছে — আবার লগইন করুন'\)/);
  });

  test('C2: fresh-READY preserves the final step and shows a reconnection warning', () => {
    expect(html).toMatch(/if \(wasOtpView\) returnToSubmitReview\(\)/);
    expect(html).toContain('সংযোগ নতুন হয়েছে — ফোন নম্বর মিলিয়ে কোড পাঠান।');
    expect(html).toMatch(/if \(failedOps\.length\) showFail\(failedOps\.map\(op => opLabel\(op\)/);
  });

  test('C5: refresh returns ok/expired/transient; only expired shows session-over, transient warns', () => {
    expect(html).toMatch(/if \(!rt\) return 'expired'/);
    expect(html).toMatch(/if \(!r\.ok\) return 'transient'/);
    expect(html).toMatch(/return 'ok';/);
    expect(html).toMatch(/refreshAccessToken\(\)\.then\(\(st\) => \{/);
    expect(html).toMatch(/st === 'expired'/);
  });
});

describe('address book (2026-10-31)', () => {
  test('book city-corp selection yields zones from the engine endpoint, not a silent empty list', () => {
    // onUp: static u/p first; only when static is empty does it ask
    // the engine's zone endpoint (the same one geoLoad uses).
    expect(html).toMatch(/const onUp = async \(want\) => \{/);
    expect(html).toMatch(/if \(arr\.length\) \{ addrBookFill\('ab_paurasavaUnion', arr, want\); return; \}/);
    expect(html).toMatch(/fetchAddrOpts\('zone', \{ division: dv, district: ds, upazila: up, zone: '' \}, 40000, 'birth'\)/);
    expect(html).toMatch(/addrBookFill\('ab_paurasavaUnion', names, want\)/);
  });

  test('book upazila selection still yields static unions; endpoint failure falls back to the zone text field with a visible note', () => {
    expect(html).toMatch(/const u = GEO_DATA\[dv\]\[ds\]\[up\];/);
    expect(html).toMatch(/if \(u\) arr = \[\.\.\.\(u\.u \|\| \[\]\), \.\.\.\(u\.p \|\| \[\]\)\];/);
    expect(html).toMatch(/অঞ্চলের তালিকা আসেনি — অঞ্চল ঘরে লিখে দিন/);
    // The ab_zone text field is still read on save and mapped to
    // paurasavaUnion (all-bugs fix (g)) — the fallback path.
    expect(html).toMatch(/const zoneEl = \$\('ab_zone'\);/);
    expect(html).toMatch(/if \(!out\.paurasavaUnion && out\.zone\) out\.paurasavaUnion = out\.zone;/);
  });

  test('book cascade passes the saved zone through the async onUp so it survives the endpoint fill', () => {
    expect(html).toMatch(/\$?\('ab_cityCorpUpazila'\)\.onchange = \(\) => \{ clearWard\(\); onUp\(\); \};/);
    expect(html).toMatch(/onUp\(d\.paurasavaUnion\)/);
  });

  test('book ward is a list loaded from the union/zone, falling back to text on failure', () => {
    expect(html).toMatch(/fetchAddrOpts\('ward', \{ division: dv, district: ds, upazila: up, zone: un \}/);
    expect(html).toMatch(/\$\('ab_paurasavaUnion'\)\.onchange = \(\) => onUnion\(\);/);
    expect(html).toMatch(/ওয়ার্ডের তালিকা আসেনি — ওয়ার্ড ঘরে লিখে দিন/);
    expect(html).toMatch(/await onUnion\(d\.ward\)/);
  });

  test('auto birthplace book pick lands in S.d.s1 before re-render, so it survives renderAuto', () => {
    // The old pick wrote DOM geo_* inputs (absent in the book view)
    // and then renderAuto() rebuilt from pre-pick S.d — pick wiped,
    // note lied. The pick must write S.d.s1, then re-render.
    expect(html).toMatch(/S\.d\.s1 = S\.d\.s1 \|\| \{\};\s*A_KEYS\.forEach\(\(\[k\]\) => \{ const v = rec\[k\]; if \(v !== undefined && String\(v\)\.trim\(\) !== ''\) S\.d\.s1\[k\] = v; \}\);/);
    expect(html).not.toMatch(/f\.forEach\(k => \{ const el = \$\('geo_' \+ k\); if \(el && rec\[k\] !== undefined\) el\.value = rec\[k\]; \}\);/);
  });

  test('auto birthplace book pick auto-saves the draft like the perm/pres picks', () => {
    expect(html).toMatch(/A_KEYS\.forEach\(\(\[k\]\) => \{ const v = rec\[k\]; if \(v !== undefined && String\(v\)\.trim\(\) !== ''\) S\.d\.s1\[k\] = v; \}\);\s*renderAuto\(\); autoSaveDraft\(S\.d\.uiStep \|\| 0\); note\('✔ ঠিকানা বসানো হয়েছে', 'ok'\);/);
  });
});

describe('OTHERS-FILL cycle (2026-11-01): Others/Guardian person fields end to end', () => {
  test('section helper gates on Others/Guardian only, with BRN + DOB + English-name inputs', () => {
    expect(html).toMatch(/function isOtherRelation\(rel\) \{ return rel === 'অন্যান্য' \|\| rel === 'অভিভাবক'; \}/);
    expect(html).toMatch(/function otherPersonSection\(\)/);
    expect(html).toMatch(/id="other_brn"/);
    expect(html).toMatch(/dobFieldHtml\('other_dob'/);
    expect(html).toMatch(/id="other_en"/);
    // Hidden unless the relation is Others/Guardian; never shown for Self/Father/Mother.
    expect(html).toMatch(/const show = isOtherRelation\(S\.d\.relation\);/);
    expect(html).toMatch(/style="display:none"/);
  });

  test('section renders in both manual step 5 and the auto form, and both card handlers toggle it', () => {
    const calls = html.match(/otherPersonSection\(\) \+/g) || [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const toggles = html.match(/toggleOtherSec\(\);/g) || [];
    expect(toggles.length).toBeGreaterThanOrEqual(2);
    expect(html).toMatch(/function toggleOtherSec\(\)/);
    expect(html).toMatch(/function wireOtherSec\(\)/);
    expect(html).toMatch(/function syncOtherFromDom\(\)/);
  });

  test('otherPersonErrors requires a 17-digit BRN, a parseable DOB and a 2+ char English name, only for Others/Guardian', () => {
    expect(html).toMatch(/function otherPersonErrors\(\)/);
    expect(html).toMatch(/if \(!isOtherRelation\(S\.d\.relation\)\) return \[\];/);
    expect(html).toMatch(/const digits = normalizeBrnField\(o\.brn\);\s*if \(!\/\^\\d\{17\}\$\/\.test\(digits\)\)/);
    expect(html).toMatch(/if \(!o\.dob\)/);
    expect(html).toMatch(/if \(enLetters\.length < 2\) errs\.push/);
  });

  test('manual submitStep5 and auto validateAuto both block on Others errors', () => {
    expect(html).toMatch(/syncOtherFromDom\(\);\s*const otherErrors = otherPersonErrors\(\);\s*otherErrors\.forEach\(e => bad\.push\(e\.msg\)\);/);
    expect(html).toMatch(/syncOtherFromDom\(\);\s*otherPersonErrors\(\)\.forEach\(e => \{ bad\.push\(e\.msg\); mark\(e\.id\); \}\);/);
  });

  test('S3, S4_PREP and auto resend use payloads carrying the other person', () => {
    expect(html).toMatch(/if \(op === 'SUBMIT_S3_DOCS'\) return \{ relation: S\.d\.relation \|\| '', other: S\.d\.other \|\| \{\}, docs: S\.d\.docs \|\| \[\] \};/);
    expect(html).toMatch(/if \(op === 'SUBMIT_S4_PREP'\) return \{ email: S\.d\.email \|\| '', phone: S\.d\.phone \|\| '', docs: S\.d\.docs \|\| \[\], relation: S\.d\.relation \|\| '', other: S\.d\.other \|\| \{\} \};/);
    expect(html.match(/function resend\(message\) \{[\s\S]*?\n  \}/)?.[0]).toContain("emitStep('SUBMIT_S4_PREP', payloadFor('SUBMIT_S4_PREP'))");
    expect(html).toMatch(/s3: \{ relation: S\.d\.relation \|\| '', other: S\.d\.other \|\| \{\} \},/);
    expect(html).toMatch(/relation: S\.d\.relation \|\| '',\s*other: S\.d\.other \|\| \{\},/);
  });

  test('draft payload saves other and openDraft restores it; the send-phase strip stays relation-only', () => {
    expect(html).toMatch(/relation: S\.d\.relation \|\| '', other: S\.d\.other \|\| \{\}, docs: docsMetaOf\(S\.d\.docs\),/);
    expect(html).toMatch(/relation: dr\.relation \|\| '',\s*other: dr\.other \|\| \{\},/);
    expect(html).toMatch(/id === 'other_dob'/);
    // Send phase never uploads and never needs the Others fields —
    // the strip stays relation-only by design, untouched by this fix.
    expect(html).toMatch(/if \(payload\.s3\) payload\.s3 = \{ relation: payload\.s3\.relation \};/);
  });
});

describe('CASCADE-RELATION cycle (2026-11-01): cascade survives resume/re-render, relation never silently substituted', () => {
  test('warmFromData queues a re-warm instead of dropping it mid-run', () => {
    expect(html).toMatch(/let _warmQueued = false;/);
    expect(html).toMatch(/if \(_warmRunning\) \{ _warmQueued = true; return; \}/);
    expect(html).toMatch(/if \(_warmQueued\) \{ _warmQueued = false; warmFromData\(\)\.catch\(warmFailNote\); \}/);
  });

  test('warmFromData finally shows unfilled saved levels with a working retry button', () => {
    expect(html).toMatch(/const unfilled = GEO_LEVELS\.filter\(L => \{/);
    expect(html).toMatch(/showBanner\('err', 'ঠিকানার তালিকা আসেনি: '/);
    expect(html).toMatch(/unfilled\.map\(L => L\.lbl\)/);
    expect(html).toMatch(/'আবার চেষ্টা করুন'\)/);
  });

  test('geoChanged error-state retry re-runs the cascade instead of wiping the saved value', () => {
    expect(html).toMatch(/if \(!label && getGeoState\(k, Ls\) === 'error'\) \{/);
    expect(html).toMatch(/if \(Ls === GEO_LEVELS\) \{ warmFromData\(\)\.catch\(warmFailNote\); \}/);
  });

  test('no render site silently resets relation to the first list item', () => {
    expect(html).not.toMatch(/S\.d\.relation = relList\[0\]/);
    expect(html).not.toMatch(/S\.d\.relation = rl\[0\]/);
  });

  test('normalizeRelation maps both saved forms; both renders use relationRenderState', () => {
    expect(html).toMatch(/function normalizeRelation\(v\)/);
    expect(html).toMatch(/OTHERS: 'অন্যান্য'/);
    expect(html).toMatch(/function relationRenderState\(saved\)/);
    expect((html.match(/relationRenderState\(S\.d\.relation\)/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  test('a dropped saved relation shows a visible note, cleared on pick', () => {
    expect(html).toMatch(/id="relNote"/);
    expect(html).toMatch(/সংরক্ষিত সম্পর্ক \(' \+ esc\(S\._relDropped\)/);
  });

  test('submit gates require an explicit relation in manual step 5 and auto validation', () => {
    expect((html.match(/আবেদনকারী কে তা বেছে নিন \(সম্পর্ক\)/g) || []).length).toBe(2);
  });
});

// Audit #12 — the Stage A diagnostic probe must NOT be in the
// customer UI (removal decided 2026-10-30). The panel, its buttons
// and its socket emit are all gone. The filing flow's own
// HTTP-path status probe (probeHttpPath / HTTP_PATH_STATUS) is a
// different thing and must stay — this test does NOT forbid the
// word "probe" itself.
describe('Stage A probe removed from the customer UI (audit #12)', () => {
  test('no probe panel, buttons, output or office input', () => {
    expect(html).not.toContain('Stage A প্রোব');
    expect(html).not.toContain('probeBtn');
    expect(html).not.toContain('probeOut');
    expect(html).not.toContain('probeOfficeGeoId');
    expect(html).not.toContain('scriptProbeBtn');
  });

  test('no Stage A socket emit or probe-only helpers', () => {
    expect(html).not.toContain('HTTP_PROBE_STAGE_A');
    expect(html).not.toContain('runStageAProbeBtn');
    expect(html).not.toContain('runScriptProbeBtn');
    expect(html).not.toContain('probeChainFromBirthplace');
    expect(html).not.toContain('emitProbeOnce');
  });

  test('the filing flow HTTP-path probe is untouched', () => {
    expect(html).toContain('probeHttpPath');
    expect(html).toContain('HTTP_PATH_STATUS');
  });
});

// Audit #16 — the OTP view must never claim a send is in flight
// without otpSent:true proof. The code view opens only on proof
// (or the still-valid unexpired code); resume lands on the step-6
// REVIEW (send) screen, never on the code view.
describe('OTP view send-proof (audit #16)', () => {
  test('the no-proof hint never says "sending"', () => {
    expect(html).not.toContain('কোড পাঠানো হচ্ছে… কোড এলে নিচের ঘরে বসান');
    expect(html).toContain('কোড এখনো পাঠানো হয়নি');
  });

  test('showPvOtp fallback renders the sent view (it runs only post-send)', () => {
    expect(html).toMatch(/if \(!sec\) \{ renderOtpCode\(true\); return; \}/);
  });


  test('no bare renderOtpCode() fallback remains', () => {
    expect(html).not.toMatch(/renderOtpCode\(\); return;/);
  });
});

describe('bdris-apply.html — global navigation (audit #54)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'frontend', 'bdris-apply.html'), 'utf8');

  test('the header has a Home button to the site dashboard', () => {
    expect(html).toContain("location.href='/dashboard.html'");
    expect(html).toContain('🏠 হোম');
  });

  test('the button sits in the header actions (reachable on mobile, where .hacts wraps full-width)', () => {
    const start = html.indexOf('<nav class="hacts"');
    const hacts = html.slice(start, html.indexOf('</nav>', start));
    expect(hacts).toContain("location.href='/dashboard.html'");
  });

  test('the brand still goes to the in-page filing home (unchanged)', () => {
    expect(html).toContain("('brandHome').onclick = () => renderHome();");
  });
});

describe('bdris-apply.html — 381–760px band (audit #59)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'frontend', 'bdris-apply.html'), 'utf8');

  test('the form is 1-column at ≤760px (not 2-column)', () => {
    const mq = html.slice(html.indexOf('@media (max-width:760px){'));
    expect(mq).toContain('.row2,.row3{grid-template-columns:1fr;');
    expect(mq).not.toContain('.row2,.row3{grid-template-columns:1fr 1fr;');
  });

  test('the stepper wraps instead of hiding in a horizontal scroll', () => {
    const mq = html.slice(html.indexOf('@media (max-width:760px){'));
    expect(mq).toContain('.stepper:not(.hidden){display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); overflow-x:visible}');
    expect(mq).toContain('.stp{min-width:0; white-space:normal}');
    expect(mq).not.toContain('.stp{flex:none; min-width:118px}');
    // the base stepper still scrolls on desktop widths where all six steps fit
    expect(html).toContain('.stepper{display:flex; gap:8px; margin-bottom:20px; overflow-x:auto;');
  });
});

describe('audit #65 — no blocking head script, geo loads lazily', () => {
  test('socket.io is NOT in <head> (it blocked parsing/paint)', () => {
    const head = html.slice(0, html.indexOf('</head>'));
    expect(head).not.toContain('socket.io.min.js');
    // Audit #68 — the moved script is versioned (?v=1) so the
    // immutable cache rule applies to it.
    expect(html).toContain('<script src="/js/socket.io.min.js?v=1"></script>');
  });

  test('socket.io still loads BEFORE the main script reads io synchronously', () => {
    // A bare `defer` would break the live socket: the main script reads
    // `typeof io` at parse time and registers handlers on that one object,
    // so a deferred io would leave the page on the stub socket forever.
    // The tag sits just before the main script instead — same order, head unblocked.
    expect(html.indexOf('socket.io.min.js')).toBeLessThan(html.indexOf('const socket ='));
    expect(html).toContain("const socket = (typeof io !== 'undefined')");
  });

  test('bd-geo.json is NOT preloaded at page load', () => {
    // No bare top-level loadGeoData() call remains; the fetch starts on
    // first use (warmFromData / geoLoad await it before staticGeoOpts).
    const bare = html.split('\n').some((l) => /^\s*loadGeoData\(\);\s*$/.test(l));
    expect(bare).toBe(false);
    expect(html).not.toContain('পেজ খুলতেই ব্যাকগ্রাউন্ডে preload');
  });

  test('the address step still awaits the geo load before using it', () => {
    expect(html).toContain('await loadGeoData()');
    expect(html).toContain('let opts = staticGeoOpts(k, data)');
  });
});

describe('audit #72 — manual-mode banner shows the step + real reason', () => {
  test('the banner carries opLabel(diedOp) and the server message, not a generic line', () => {
    expect(html).toContain("esc(opLabel(diedOp) + ' — ' + cleanErrorText(msg))");
    expect(html).not.toContain('একটি ধাপ শেষ হয়নি — ঠিক করা দরকার।');
  });

  test('opLabel exists and maps the manual-mode ops to Bengali step names', () => {
    expect(html).toContain('function opLabel(op)');
    expect(html).toContain("if (op === 'SUBMIT_S4_PREP') return 'কোড পাঠানো';");
    expect(html).toContain("if (op === 'SUBMIT_S4_OTP') return 'কোড জমা দেওয়া';");
  });
});

describe('audit #75 — footer states the real charge rule', () => {
  test('the "no extra fee" claim is gone; the footer states when the fee is cut', () => {
    expect(html).not.toContain('কোনো অতিরিক্ত ফি নেই');
    expect(html).toContain('ফি জমা/আসল পিডিএফ-এর আগে একবারই কাটে — চার্জ ব্যর্থ হলে ৳০, একই কাজে দুবার নয়');
  });
});

describe('audit #78 — DONE page: one driven path for the original PDF', () => {
  test('no auto-download promise text anywhere on the page', () => {
    expect(html).not.toContain('হয়ে গেলেই নেমে যাবে');
  });

  test('the DONE PDF button follows server status without emitting an automatic fetch', () => {
    const start = html.indexOf("const pendingOriginalButton = $('akOrigPend');");
    const view = html.slice(start, html.indexOf('setBtns([', start));
    expect(view).toContain("paintOriginalButton(pendingOriginalButton, origUrl ? 'ready' : 'pending')");
    expect(view).toContain('pollOriginalStatuses();');
    expect(view).not.toContain('socket.emit');
    expect(view).not.toContain("charge('pdf'");
  });
});

describe('audit #79 — message-less errors name the type, time and support line', () => {
  test('both fallbacks go through noMsgError with their event type', () => {
    expect(html).toContain("noMsgError('STATUS_ERROR', 'সাময়িক সমস্যা — আবার চেষ্টা করুন')");
    expect(html).toContain("noMsgError('ERROR', 'সাময়িক সমস্যা হয়েছে')");
  });

  test('noMsgError appends the kind + fmtTime + the support line', () => {
    expect(html).toMatch(/noMsgError = \(kind, fallback\) => fallback \+ ' \(' \+ kind \+ ' • ' \+ fmtTime\(new Date\(\)\.toISOString\(\)\) \+ ' — সাপোর্টে এই লাইনটি জানান\)'/);
  });

  test('a server message still wins untouched (no enrichment when a message exists)', () => {
    expect(html).toContain('d.message || noMsgError');
  });
});

describe('audit #80 — filing page speaks the premium token vocabulary', () => {
  const PREMIUM = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'frontend', 'css', 'premium.css'), 'utf8');

  function rootBlock(text) {
    const m = text.match(/:root\s*\{([\s\S]*?)\}/);
    expect(m).toBeTruthy();
    return m[1];
  }

  function tokenValue(root, name) {
    const m = root.match(new RegExp(name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '\\s*:\\s*([^;]+);'));
    return m ? m[1].trim() : null;
  }

  test('no old token names are used or defined (var(--gold) was blue, not gold)', () => {
    for (const old of ['--gold-deep', '--gold', '--brand', '--line2', '--line', '--card2', '--paper', '--card', '--bg', '--ink', '--muted', '--ok', '--warn', '--err', '--info', '--r']) {
      expect(html).not.toContain('var(' + old + ')');
      expect(rootBlock(html)).not.toContain(old + ':');
    }
  });

  test('the page :root values equal premium.css values for every shared token', () => {
    const pageRoot = rootBlock(html);
    const premiumRoot = rootBlock(PREMIUM);
    for (const name of ['--bg-page', '--bg-surface', '--bg-subtle', '--primary-100', '--primary-500', '--primary-600', '--primary-700', '--primary-800', '--primary-900', '--text-main', '--text-muted', '--text-dim', '--text-light', '--border-light', '--status-success', '--status-warn', '--status-danger', '--status-info', '--r-lg']) {
      expect(tokenValue(pageRoot, name)).toBe(tokenValue(premiumRoot, name));
    }
  });

  test('no brand hex lives outside :root (values belong to the tokens)', () => {
    const withoutRoot = html.replace(/:root\{[\s\S]*?\}/, '');
    for (const hex of ['#2563eb', '#1d4ed8', '#1e3a8a', '#1e40af', '#3b82f6', '#f8fafc', '#f1f5f9', '#ffffff', '#0f172a', '#475569', '#e2e8f0', '#10b981', '#f59e0b', '#ef4444', '#0284c7', '#94a3b8', '#dbeafe']) {
      expect(withoutRoot).not.toContain(hex);
    }
    // #0f2a5c is the one exception: the hero gradient navy has no
    // premium token, so it stays hardcoded (flagged in the commit).
    expect(withoutRoot).toContain('#0f2a5c');
  });

  test('--rlg stays 22px (premium --r-xl is 20px — renaming would change the radius)', () => {
    expect(tokenValue(rootBlock(html), '--rlg')).toBe('22px');
  });
});

describe('audit #83 — WhatsApp help on the filing page', () => {
  test('the filing page has the same WhatsApp help FAB as wallet / order-status', () => {
    const page = html;
    expect(page).toContain('id="waFab"');
    expect(page).toContain('class="wa-fab"');
    expect(page).toContain('/icons/whatsapp.svg');
    expect(page).toContain('wa.me/8801835414122');
    expect(page).toContain('function setupWhatsApp()');
  });

  test('the FAB opens with a page-context message and is wired in init', () => {
    const page = html;
    // No name is invented: this page never calls /auth/me and the
    // typed BDRIS username is not sent to support — the message
    // names the page, like order-status names the order.
    expect(page).toContain('জন্ম নিবন্ধন আবেদন পাতা থেকে সাহায্য চাই');
    const init = page.slice(page.lastIndexOf('wrapEmitStep();'));
    expect(init.indexOf('setupWhatsApp();')).toBeLessThan(init.indexOf('showPrices();'));
  });

  test('the FAB keeps bottom 24px — no tabbar lift on this tabbar-less page', () => {
    const page = html;
    expect(page).toContain('.wa-fab{position:fixed;bottom:24px;right:24px');
    expect(page).not.toMatch(/\.wa-fab\s*\{[^}]*bottom:\s*78px/);
  });
});

describe('audit #85 — silent warm/geo catches say something', () => {
  test('a failed address warm warns the user instead of swallowing the rejection', () => {
    // warmFromData / addrWarm can reject (try/finally, no catch),
    // so a throw before the unfilled-levels banner check left
    // empty cascades with no message at all.
    expect(html).toContain('function warmFailNote()');
    expect(html).toContain("note('⚠️ ঠিকানার তালিকা আসেনি — আবার চেষ্টা করুন', 'warn')");
    expect(html).toContain('warmFromData().catch(warmFailNote)');
    expect(html).toContain('addrWarm(prefix, rec).catch(warmFailNote)');
    expect(html).toContain('if (bookIsCurrent()) warmFailNote(e);');
  });

  test('no silent catch remains on any warm/geo call', () => {
    expect(html).not.toContain('warmFromData().catch(() => {})');
    expect(html).not.toMatch(/addrWarm\([^;]*\)\.catch\(\(\) => \{\}\)/);
    expect(html).not.toContain('loadGeoData().then(() => addrBookWire()).catch(() => {})');
  });

  test('the deliberately silent catches stay silent (documented, not leftovers)', () => {
    // Token refresh retries on the next interval/focus — a note
    // every 12 minutes would spam, and the next API call surfaces
    // a real auth problem. Ack/failure reporting is best-effort
    // telemetry the user cannot act on. gwPollOnce's silent catch
    // is the audit's own named exception (retries next tick).
    expect(html).toContain('refreshAccessToken().catch(() => {})');
    expect(html).toContain("body: JSON.stringify({ ack_no: String(ackNo), name: '', original_pdf_available: true })");
  });
});

describe('bug-hunt F3 — record calls carry the submit-charge key', () => {
  test('applications + failure reports send charge_key so the order is priced from the ledger', () => {
    expect(html).toContain('charge_key: submitChargeKeyForRecord()');
    expect(html).toContain('charge_key: a.chargeKey');
    expect(html).toContain('function submitChargeKeyForRecord()');
    // Draft flows use the deterministic draft key; other flows the
    // session key kept in S._submitKey.
    expect(html).toContain("if (S.draftId) return 'draft-' + S.draftId + '-submit';");
  });
});

describe('audit #71 — submit progress visible (2026-11-05)', () => {
  test("busy() shows its waiting message: reclassified from info (dropped) to warn", () => {
    // note() drops every 'info' message (silent mode), and busy() used to
    // pass its message as 'info' — so login, OTP-send, photo-add and
    // submit all waited behind a disabled button with no message at all.
    // 'warn' (amber) is the waiting state; 'ok' would claim success.
    expect(html).toContain("if (on && msg) note(msg, 'warn', true);");
    expect(html).not.toContain("if (on && msg) note(msg, 'info');");
  });

  test('30s submit tick is warn so a long submit does not look frozen', () => {
    // directSubmit ticks elapsed time every 30s; as 'info' it never
    // displayed and a 200s submit showed only a disabled button.
    const tick = html.match(/S\._submitProgressTimer = setInterval\(\(\) => \{([\s\S]*?)\}, 30000\)/);
    expect(tick).not.toBeNull();
    expect(tick[1]).toContain("আবেদন জমা হচ্ছে…");
    // Assert on the note() call's class, not the raw block (the fix's own
    // comment mentions 'info' as the dropped class).
    expect(tick[1]).toMatch(/note\('⏳ আবেদন জমা হচ্ছে…[\s\S]*?', 'warn'\)/);
    expect(tick[1]).not.toMatch(/note\('⏳ আবেদন জমা হচ্ছে…[\s\S]*?', 'info'\)/);
  });

  test('submit busy() calls pass the submitting message (direct + bot paths)', () => {
    expect(html).toContain("busy(true, '⏳ আবেদন জমা হচ্ছে… একটু অপেক্ষা করুন', DIRECT_HTTP_SUBMIT_TIMEOUT_MS)");
    const botBusy = (html.match(/busy\(true, '⏳ আবেদন জমা হচ্ছে… একটু অপেক্ষা করুন'\)/g) || []).length;
    expect(botBusy).toBeGreaterThanOrEqual(2);
  });

  test("note() still drops info — silent mode stays for other messages", () => {
    expect(html).toContain("if (cls !== 'ok' && cls !== 'warn' && cls !== 'err') return;");
    expect(html).toContain("note('⏳ সরকারি সাইটে লগইন করে আপনার কোড পাঠানো হচ্ছে…', 'info')");
  });
});
