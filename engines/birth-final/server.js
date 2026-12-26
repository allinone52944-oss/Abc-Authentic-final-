const express = require('express');
const puppeteer = require('puppeteer').default; // only for local PDF rendering
const bodyParser = require('body-parser');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const QRCode = require('qrcode');
const engine = require('./engine');
const store = require('./store');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { runPdfJob, sendPdfBusy, pdfKey, getRecentPdf, rememberPdf, renderTokenScope } = require('../shared/pdf-work');
const { spawn, spawnSync } = require('child_process');
const { fetchAltchaChallenge, buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText, extractPdfTextJs, extractPdfTextPdfjs, ocrFromPng, extractPdfImage, readNativeReportImage, applyParentNationalityDefaults, pdfStructureDiag, mergeMappedRecords } = require('./new-verify');

// AUDIT #5 (2026-11-05): engine-side render check. The backend
// charge gate mints a short-lived render token for every render it
// allows; this engine verifies it before building any certificate,
// so a direct localhost hit on :3000 cannot render free. Standalone
// copies without engines/shared/ fail CLOSED (no verifier -> no
// render), never open.
let verifyRenderToken = null;
let renderTokenSecret = null;
let RENDER_TOKEN_HEADER = 'x-engine-render-token';
try {
    ({ verifyRenderToken, RENDER_TOKEN_HEADER, renderTokenSecret } = require('../shared/render-token'));
} catch (_) { /* no shared module: renders fail closed below */ }
function requireRenderToken(req, res) {
    const tok = req.headers && req.headers[RENDER_TOKEN_HEADER];
    if (!verifyRenderToken || !verifyRenderToken(tok, 'birth')) {
        res.status(402).json({ success: false, error: 'CHARGE_REQUIRED', message: 'এই সনদের জন্য প্রথমে যাচাই ও পেমেন্ট সম্পন্ন করুন, তারপর প্রিভিউ/PDF খুলবে।' });
        return false;
    }
    return true;
}

// Engine shared-secret gate (audit item 1, 2026-11-07): the standalone
// engine listens on 127.0.0.1:3000 with no auth of its own. The ONLY
// legitimate caller is the backend proxy (engines/birth-final/index.js
// getApp()), which sets the x-engine-secret header from the backend's
// env secret (ABC_JWT_SECRET || JWT_SECRET — the same secret the render
// token uses, passed to this spawned child via spawn env). Direct
// localhost calls without the valid secret are rejected with 401.
// Fail CLOSED: no secret configured -> every API call is rejected.
// The render-token check on /api/preview and /generate-pdf is untouched
// (defense in depth). The Studio UI page (GET /) still loads — it serves
// no data; its API calls are rejected like any other direct call.
const ENGINE_SECRET_HEADER = 'x-engine-secret';
function requireEngineSecret(req, res, next) {
    const secret = (typeof renderTokenSecret === 'function') ? renderTokenSecret() : '';
    const got = req.headers && req.headers[ENGINE_SECRET_HEADER];
    let ok = false;
    if (secret && got) {
        try {
            const a = Buffer.from(String(got), 'utf8');
            const b = Buffer.from(String(secret), 'utf8');
            ok = a.length === b.length && crypto.timingSafeEqual(a, b);
        } catch (_) { ok = false; }
    }
    if (!ok) {
        return res.status(401).json({ success: false, error: 'ENGINE_AUTH_REQUIRED', message: 'Engine calls must come through the backend.' });
    }
    next();
}

// Embedded certificate fonts (assets/fonts.css — @font-face + base64 woff2).
// The certificate carries its own fonts: same render on every machine,
// no font install needed. Read once, cache.
let _fontsCss = null;
function fontsCss() {
    if (_fontsCss === null) {
        _fontsCss = fs.readFileSync(path.join(__dirname, '..', 'shared', 'assets', 'fonts.css'), 'utf8');
    }
    return _fontsCss;
}

// TLS fix: everify.bdris.gov.bd-এর TLS 1.3 handshake কিছু network-এ ভাঙে
// ("bad ecpoint" error)। তাই এই app-এর সব HTTPS কল TLS 1.2 দিয়ে হবে।
// (কোডেই বসানো — আলাদা env var/flag লাগবে না।)
require('node:tls').DEFAULT_MAX_VERSION = 'TLSv1.2';

const app = express();
const port = parseInt(process.env.BIRTH_ENGINE_PORT || '3000', 10);

app.use(bodyParser.json({ limit: '10mb' }));

// Engine API calls must come through the backend proxy (shared secret).
// GET / (Studio UI page) stays open — it serves no data.
app.use('/api', requireEngineSecret);
app.use('/generate-pdf', requireEngineSecret);

// Serve the Studio UI
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ---------------------------------------------------------------------------
// Gemini API key MUST come from the environment. Never hardcode it.
// Windows (cmd):         set GEMINI_API_KEY=your_key_here
// Windows (PowerShell):  $env:GEMINI_API_KEY="your_key_here"
// Used ONLY for the optional "Auto Calculate" captcha helper button.
// Without it, you can still type the captcha answer manually.
// ---------------------------------------------------------------------------
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

// ---------------------------------------------------------------------------
// everify.bdris.gov.bd access uses plain HTTP (no browser needed).
// The captcha image, form tokens and cookies are kept in a short-lived
// session between:
//   GET  /api/captcha  -> captcha image
//   POST /api/verify   -> submit BRN + DOB + captcha answer, scrape result
// Sessions expire after 5 minutes.
// ---------------------------------------------------------------------------
const EVERIFY = 'https://everify.bdris.gov.bd';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const sessions = new Map();
const SESSION_TTL_MS = 5 * 60 * 1000;
const CAPTCHA_TIMEOUT_MS = 18000;
const VERIFY_TIMEOUT_MS = 50000;

const _sessionSweep = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
        if (now - s.createdAt > SESSION_TTL_MS) sessions.delete(id);
    }
}, 60 * 1000);
// unref: the sweep must not keep the process alive on its own (the
// listening socket does that in production); without this, requiring
// the app in a test hangs teardown after server.close().
if (typeof _sessionSweep.unref === 'function') _sessionSweep.unref();

// --- minimal cookie jar -----------------------------------------------------
function storeCookies(setCookieHeaders, jar) {
    if (!setCookieHeaders) return;
    for (const h of setCookieHeaders) {
        const pair = h.split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
}
function jarHeader(jar) {
    return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function isBdrisConnectionError(error) {
    return error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.message === 'fetch failed';
}

function sendBdrisConnectionError(res) {
    // The public proxy can replace 504 bodies. Keep upstream BDRIS failures
    // in the engine's application response, as with other BDRIS error pages.
    return res.set('Cache-Control', 'no-store').json({
        success: false,
        code: 'BDRIS_CONNECTION_FAILED',
        error: 'আমাদের সার্ভার থেকে BDRIS-এর সাথে সংযোগ পাওয়া যাচ্ছে না। তাই ক্যাপচা বা যাচাই এগোচ্ছে না।'
    });
}

function sendCaptchaExpired(res) {
    return res.status(400).json({ success: false, error: 'ক্যাপচার মেয়াদ শেষ হয়েছে।', code: 'CAPTCHA_EXPIRED' });
}

async function eGet(path, jar, signal, extraHeaders) {
    // Manual redirects: Node fetch only exposes the final response's
    // Set-Cookie, so a session cookie set on a 302 hop (BDRIS does
    // this) was silently lost and the form page came back without a
    // usable captcha. Follow hops ourselves, storing cookies each hop.
    let url = /^https?:\/\//i.test(path) ? path : EVERIFY + path;
    for (let hop = 0; hop <= 5; hop++) {
        const r = await fetch(url, {
            signal,
            redirect: 'manual',
            headers: {
                'User-Agent': UA,
                'Cookie': jarHeader(jar),
                'Accept': 'text/html,image/avif,image/webp,image/apng,image/*,*/*',
                'Accept-Language': 'en-US,en;q=0.9,bn;q=0.8',
                'Cache-Control': 'no-cache',
                ...(extraHeaders || {})
            }
        });
        storeCookies(r.headers.getSetCookie ? r.headers.getSetCookie() : [], jar);
        const loc = r.headers.get ? r.headers.get('location') : null;
        if (r.status >= 300 && r.status < 400 && loc && hop < 5) {
            url = new URL(loc, url).toString();
            continue;
        }
        return r;
    }
    throw new Error('BDRIS যাচাই পেজ বারবার ঘুরিয়ে দিচ্ছে — আবার চেষ্টা করুন।');
}

function decodeHtmlEntities(s) {
    return String(s || '')
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
        .replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
        .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&');
}

// Attribute value from a tag, any order, double/single/unquoted.
function tagAttr(tag, name) {
    const m = tag.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
    if (!m) return null;
    return decodeHtmlEntities(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
}

function hiddenFieldValue(html, fieldName) {
    const tags = html.match(/<input\b[^>]*>/gi) || [];
    for (const tag of tags) {
        const name = tagAttr(tag, 'name') || tagAttr(tag, 'id');
        if (name && name.toLowerCase() === fieldName.toLowerCase()) {
            const v = tagAttr(tag, 'value');
            if (v !== null) return v;
        }
    }
    return null;
}

function captchaImgUrl(html) {
    // Any attribute (src/data-src/srcset), absolute, protocol-relative
    // or relative, entity-encoded or plain, any query shape.
    const decoded = decodeHtmlEntities(html).replace(/\\\//g, '/');
    const m = decoded.match(/(?:https?:)?(?:\/\/everify\.bdris\.gov\.bd)?\/?DefaultCaptcha\/Generate(?:\?[^\s"'<>\\)]*)?/i);
    if (!m) return null;
    let u = m[0].replace(/^(?:https?:)?\/\/everify\.bdris\.gov\.bd/i, '');
    if (u[0] !== '/') u = '/' + u;
    return u;
}

function parseFormPage(html) {
    const text = String(html || '');
    const token = hiddenFieldValue(text, '__RequestVerificationToken');
    const captchaDeText = hiddenFieldValue(text, 'CaptchaDeText');
    const imgUrl = captchaImgUrl(text);
    const missing = [];
    if (!token) missing.push('যাচাই টোকেন');
    if (captchaDeText === null || captchaDeText === '') missing.push('ক্যাপচা ঘর');
    if (!imgUrl) missing.push('ক্যাপচা ছবি');
    if (missing.length) {
        throw new Error('BDRIS যাচাই পেজে ' + missing.join(', ') + ' পাওয়া যায়নি — আবার চেষ্টা করুন।');
    }
    return { token, captchaDeText, imgUrl };
}

// --- captcha auto-solve (optional helper) ------------------------------------
async function solveCaptchaWithGemini(captchaB64, mimeType) {
    if (!genAI) throw new Error('GEMINI_API_KEY is not set.');
    const imageParts = [{ inlineData: { data: captchaB64, mimeType: mimeType || 'image/png' } }];
    const modelsToTry = ['gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-flash-latest'];
    const prompt = "Solve the math problem shown in this image. If it's a math problem like '92-48=?', return only the final calculated number (e.g. 44). If it is just a string of random letters and numbers, return those exactly. ONLY return the final answer without any explanation or extra text. Make sure you calculate correctly.";
    let lastErr = null;
    const withTimeout = (p, ms, msg) => Promise.race([
        p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))
    ]);
    for (let attempt = 1; attempt <= 3; attempt++) {
        for (const modelName of modelsToTry) {
            try {
                const model = genAI.getGenerativeModel({ model: modelName });
                const result = await withTimeout(model.generateContent([prompt, ...imageParts]), 45000, 'Gemini timeout');
                return result.response.text().trim();
            } catch (e) {
                lastErr = e;
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }
    throw lastErr || new Error('Captcha auto-solve failed.');
}

// --- Step 1: fetch fresh captcha + form tokens --------------------------------
// Birth search only (UBRNVerification on the home page). The token+captcha
// must come from the SAME form page that will receive the search POST.
app.get('/api/captcha', async (req, res) => {
    const pagePath = '/';
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        // Fresh session (new cookie jar) and fresh timeout per attempt:
        // a shared signal let attempt 1 eat the whole budget, so the
        // fresh-session retry never really ran.
        const signal = AbortSignal.timeout(CAPTCHA_TIMEOUT_MS);
        try {
            const jar = {};
            const pageRes = await eGet(pagePath, jar, signal);
            if (!pageRes.ok) throw new Error('BDRIS যাচাই পেজ থেকে HTTP ' + pageRes.status + ' এসেছে।');
            const html = await pageRes.text();
            const { token, captchaDeText, imgUrl } = parseFormPage(html);

            const imgRes = await eGet(imgUrl, jar, signal, {
                'Referer': EVERIFY + pagePath,
                'Sec-Fetch-Dest': 'image',
                'Sec-Fetch-Mode': 'no-cors',
                'Sec-Fetch-Site': 'same-origin'
            });
            if (!imgRes.ok) throw new Error('BDRIS থেকে ক্যাপচা ছবির জবাব আসেনি।');
            const buf = Buffer.from(await imgRes.arrayBuffer());
            if (!buf.length) throw new Error('ক্যাপচা ছবি খালি এসেছে — আবার চেষ্টা করুন।');
            if (buf.slice(0, 6).toString('ascii').indexOf('GIF') !== 0)
                throw new Error('ছবি ঠিকমতো আসেনি — আবার চেষ্টা করুন।');
            // BDRIS-এর লাল-X placeholder (bot-block) ধরা পড়লে retry
            const bhash = crypto.createHash('sha256').update(buf).digest('hex');
            if (bhash === '7021ec2d5a98f5d470fd25303948246c1603ebe65a6c2bf07d58a644a8974536')
                throw new Error('BDRIS captcha দেয়নি (লাল X) — আবার চেষ্টা করুন।');

            const id = crypto.randomBytes(16).toString('hex');
            sessions.set(id, {
                jar, token, captchaDeText,
                captchaB64: buf.toString('base64'),
                captchaMime: imgRes.headers.get('content-type') || 'image/png',
                createdAt: Date.now()
            });
            // unref so a stale session timer never keeps the process alive
            // (matters for tests; in production the server runs forever,
            // so the timer still fires on schedule).
            setTimeout(() => sessions.delete(id), SESSION_TTL_MS).unref();

            const mime = (imgRes.headers.get('content-type') || 'image/png').split(';')[0];
            return res.json({
                success: true,
                sessionId: id,
                image: `data:${mime};base64,${buf.toString('base64')}`,
                diag: `HTTP ${imgRes.status} · ${mime} · ${buf.length} bytes · GIF ok`
            });
        } catch (e) {
            lastErr = e;
            if (signal.aborted || isBdrisConnectionError(e)) return sendBdrisConnectionError(res);
            if (attempt < 3) await new Promise(r => setTimeout(r, 1200));
        }
    }
    // One clean line, the real reason only — no English wrapper.
    res.status(500).json({ success: false, error: (lastErr && lastErr.message) || 'ক্যাপচা ছবি আসেনি — আবার চেষ্টা করুন।' });
});

// --- offline captcha solver (solve_local.py: opencv + ddddocr, zero API) ----
// 1st choice — Gemini lagbe na, net lagbe na (BDRIS captcha image chara).
let _pyCmd; // undefined = not tried, null = none found
function findPython() {
    if (_pyCmd !== undefined) return _pyCmd;
    const cands = [];
    if (process.env.PYTHON_PATH) cands.push([process.env.PYTHON_PATH]);
    cands.push(['python'], ['python3'], ['py', '-3']);
    try {
        const dirs = [];
        const lp = process.env.LOCALAPPDATA;
        if (lp && fs.existsSync(path.join(lp, 'Programs', 'Python'))) {
            for (const d of fs.readdirSync(path.join(lp, 'Programs', 'Python'))) dirs.push(path.join(lp, 'Programs', 'Python', d, 'python.exe'));
        }
        const pf = process.env.ProgramFiles;
        if (pf && fs.existsSync(pf)) {
            for (const d of fs.readdirSync(pf)) if (/^Python/i.test(d)) dirs.push(path.join(pf, d, 'python.exe'));
        }
        if (fs.existsSync('C:\\')) {
            for (const d of fs.readdirSync('C:\\')) if (/^Python/i.test(d)) dirs.push(path.join('C:\\', d, 'python.exe'));
        }
        for (const d of dirs) cands.push([d]);
    } catch (e) {}
    for (const c of cands) {
        try {
            const r = spawnSync(c[0], c.slice(1).concat(['-c', 'import cv2, ddddocr']), { windowsHide: true, timeout: 25000 });
            if (r.status === 0) { _pyCmd = c; return _pyCmd; }
        } catch (e) {}
    }
    _pyCmd = null;
    return null;
}

async function solveCaptchaLocal(captchaB64, mimeType) {
    const sharedScript = path.join(__dirname, '..', 'shared', 'solve_local.py');
    const script = fs.existsSync(sharedScript) ? sharedScript : path.join(__dirname, 'solve_local.py');
    if (!fs.existsSync(script)) return null;
    const pyCmd = findPython();
    if (!pyCmd) return null;
    const ext = (mimeType || '').indexOf('png') >= 0 ? '.png' : '.gif';
    const tmp = path.join(os.tmpdir(), 'beng_cap_' + crypto.randomBytes(6).toString('hex') + ext);
    try {
        fs.writeFileSync(tmp, Buffer.from(captchaB64, 'base64'));
        const out = await new Promise((resolve) => {
            let buf = '';
            let done = false;
            const finish = (v) => { if (!done) { done = true; resolve(v); } };
            let py;
            try {
                py = spawn(pyCmd[0], pyCmd.slice(1).concat([script, tmp]), { windowsHide: true });
            } catch (e) { return finish(null); }
            const killer = setTimeout(() => { try { py.kill(); } catch (_) {} finish(null); }, 120000);
            py.stdout.on('data', d => { buf += d; });
            py.stderr.on('data', () => {});
            py.on('error', () => { clearTimeout(killer); finish(null); });
            py.on('close', code => {
                clearTimeout(killer);
                if (code !== 0) return finish(null);
                try {
                    const j = JSON.parse(buf.trim().split('\n').pop());
                    if (j && j.answer != null && String(j.answer).length) finish(String(j.answer));
                    else finish(null);
                } catch (e) { finish(null); }
            });
        });
        return out;
    } catch (e) {
        return null;
    } finally {
        try { fs.unlinkSync(tmp); } catch (_) {}
    }
}

// --- Optional helper: "Auto Calculate" button ---------------------------------
// Chain: 1) LOCAL offline solver -> 2) Gemini (key thakle) -> 3) manual input.
app.post('/api/solve-captcha', async (req, res) => {
    const s = sessions.get((req.body || {}).sessionId);
    if (!s) return sendCaptchaExpired(res);
    const local = await solveCaptchaLocal(s.captchaB64, s.captchaMime);
    if (local) return res.json({ success: true, answer: local, method: 'local' });
    if (!GEMINI_API_KEY || GEMINI_API_KEY === 'PASTE_YOUR_KEY_HERE')
        return res.status(400).json({ success: false, error: 'Auto-solve failed (local + no key) — captcha manually likhun. (start.bat-এ Gemini key thakle auto try hobe.)' });
    try {
        const answer = await solveCaptchaWithGemini(s.captchaB64, s.captchaMime);
        res.json({ success: true, answer, method: 'gemini' });
    } catch (e) {
        res.status(500).json({ success: false, error: 'Auto-solve failed: ' + (e.message || 'unknown error') });
    }
});

// --- Step 2: submit + scrape ---------------------------------------------------
function stripNonContent(html) {
    return String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ');
}

function extractTdTexts(html, rows) {
    const raw = stripNonContent(html);
    const unesc = (s) => decodeHtmlEntities(String(s).replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();

    // (a) table cells — <td> AND <th>, document-order-e (label <th>-e holeo nay;
    //     purano shudhu-<td> code-e eta-i 100% data haranor karon chhilo).
    const cells = [];
    const re = /<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = re.exec(raw)) !== null) cells.push(unesc(m[2]));
    if (rows) {
        for (const row of raw.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
            const values = Array.from(row[1].matchAll(new RegExp(re.source, 'gi')), cell => unesc(cell[2]));
            if (values.length) rows.push(values);
        }
    }

    // (b) kono table na thakle (div/span/label layout) — tag-boundary diye tokenize
    if (!cells.length) {
        const SEP = '\u0001';
        return raw
            .replace(/<\/(?:div|p|tr|li|h[1-6]|span|section|label|dt|dd)>/gi, SEP)
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .split(SEP)
            .map(s => decodeHtmlEntities(s).replace(/\s+/g, ' ').trim())
            .filter(Boolean);
    }
    return cells;
}

// PERMANENT (2026-10-27): BDRIS theke asa SOB lekhar ekmatro entity decoder.
// Age decoder chhilo chhorano (cell path-e chhilo, div path-e ar footer
// fallback-e chhilo na) — tai notun record-e notun kore entity dekha dito.
// Ekhon theke sob entry point ei ektai function byabohar kore.
function decodeHtmlEntities(s) {
    return String(s || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;/gi, "'")
        .replace(/&#39;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

// NB footer (<p>/<div>-e, table-r baire) theke office location cell.
// Age handler-e inline regex chhilo; ekhon namkora function, jate sthayi
// test-e sorasori chalano jay. Capture-e entity age thekei decode hoy.
// 2026-10-27: [^.] broke locations starting with a dotted abbreviation
// (e.g. "P.M. KHALI, ...") — capture up to the footer boilerplate marker
// instead; normalizeBdrisData already splits there and strips trailing dots.
function extractNbFooterLocation(html) {
    const m = String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .match(/location of the register office\s*:?\s*((?:(?!\.\s*(?:everify|https?:|www\.)).){2,300})/i);
    if (!m) return null;
    return 'Location of the Register office: ' + decodeHtmlEntities(m[1]).trim();
}

// Tolerant label normalize: markup/space/case/punctuation drift jeneo match koro.
function nlab(s) {
    return String(s == null ? '' : s)
        .normalize('NFC')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
        .replace(/[‘’]/g, "'")
        .replace(/[\s]*[:：.,ঃ]+$/, '')
        .trim();
}

// Field -> label aliases (EN + BN). Edit korlei notun label support hobe.
const RESULT_LABELS = {
    registrationDate: ['registration date', 'date of registration', 'reg date', 'reg. date',
        'registration date of', 'নিবন্ধনের তারিখ', 'নিবন্ধন তারিখ'],
    issuanceDate: ['issuance date', 'date of issuance', 'issue date', 'date of issue',
        'issued date', 'issue date of', 'ইস্যুর তারিখ', 'প্রদানের তারিখ'],
    registrationOffice: ['registration office', 'register office', 'office of the registrar',
        'registration place', 'reg office', 'নিবন্ধন কার্যালয়', 'নিবন্ধনকার্যালয়'],
    dob: ['date of birth', 'birth date', 'date of brith', 'dob', 'জন্ম তারিখ'],
    brn: ['birth registration number', 'birth registration no', 'birth reg. no', 'birth reg no',
        'ubrn', 'registration number', 'registration no', 'জন্ম নিবন্ধন নম্বর', 'নিবন্ধন নম্বর'],
    sex: ['sex', 'gender', 'লিঙ্গ', 'লিঙग'],
};

// Value validation (bhul cell-e jawa rokhte) — jodi value na mile, porer offset try hoy.
const FIELD_VALID = {
    registrationDate: v => /\d/.test(v) && /\d{4}/.test(v),
    issuanceDate: v => /\d/.test(v) && /\d{4}/.test(v),
    dob: v => /\d/.test(v) && /\d{4}/.test(v),
    brn: v => /\d{8,}/.test(v),
    sex: v => /^(male|female|other|others|m|f)\b/i.test(String(v).trim()) || /পুরুষ|নারী|অন্যান্য/.test(v),
    registrationOffice: v => String(v).replace(/\s/g, '').length > 3
        && !/\d{4}/.test(v)                                   // date na
        && !/^(date|number|no|sex|dob|brn|birth registration)\b/i.test(String(v).trim()),
};

// Niyom: i+1 (pair layout) age try, tarpor i+3 (grid layout), tarpor baki offset.
// Kintu label cell ba validator-fail value kabar hobe na.
const BILINGUAL_LABELS = [
    ['name', ['registered person name', 'name'], ['নিবন্ধিত ব্যক্তির নাম', 'নাম']],
    ['placeOfBirth', ['place of birth', 'birth place', 'birthplace'], ['জন্মস্থান', 'জন্ম স্থান']],
    ['motherName', ["mother's name", 'mothers name', 'mother name', 'mother'], ['মাতার নাম', 'মায়ের নাম', 'মাতা']],
    ['motherNationality', ["mother's nationality", 'mothers nationality', 'mother nationality'], ['মাতার জাতীয়তা', 'মায়ের জাতীয়তা']],
    ['fatherName', ["father's name", 'fathers name', 'father name', 'father'], ['পিতার নাম', 'বাবার নাম', 'পিতা']],
    ['fatherNationality', ["father's nationality", 'fathers nationality', 'father nationality'], ['পিতার জাতীয়তা', 'বাবার জাতীয়তা']],
    ['permanentAddress', ['permanent address'], ['স্থায়ী ঠিকানা']],
];

function mapBilingualFields(rows, data) {
    const fields = new Map();
    for (const [name, english, bangla] of BILINGUAL_LABELS) {
        for (const label of english) fields.set(nlab(label), [name, 'En']);
        for (const label of bangla) fields.set(nlab(label), [name, 'Bn']);
    }
    const isLabel = text => fields.has(nlab(text))
        || Object.values(RESULT_LABELS).some(aliases => aliases.includes(nlab(text)));
    const assign = (key, value) => {
        if (value && !isLabel(value) && !data[key]) data[key] = value;
    };
    for (const [rowIndex, row] of rows.entries()) {
        const labelRow = row.length > 1 && row.every(isLabel);
        for (const [index, text] of row.entries()) {
            const inline = text.match(/^([^:：]+)[:：]\s*(\S.*)$/);
            const match = fields.get(nlab(inline ? inline[1] : text));
            if (!match) continue;
            const [name, language] = match;
            const value = inline ? inline[2] : labelRow ? rows[rowIndex + 1]?.[index] : row[index + 1];
            assign(name + language, value);
            // The older bilingual layout puts the unlabeled Bengali value
            // immediately before its English label, within the same row.
            const preceding = row[index - 1];
            if (!labelRow && !inline && language === 'En' && /[\u0980-\u09ff]/.test(preceding || '')) {
                assign(name + 'Bn', preceding);
            }
        }
    }
}

function mapResultData(tds, rows = []) {
    const data = {};
    const cells = (tds || []).map(t => String(t == null ? '' : t).replace(/\s+/g, ' ').trim());
    const N = cells.map(nlab);

    const LABEL_SET = new Set();
    for (const k of Object.keys(RESULT_LABELS)) for (const a of RESULT_LABELS[k]) LABEL_SET.add(a);
    // Ei cell gulo kokhono value na — value candidate hisebe skip hobe.
    for (const [, english, bangla] of BILINGUAL_LABELS) {
        for (const label of [...english, ...bangla]) LABEL_SET.add(nlab(label));
    }
    ['present address',
     'smart card info', 'license documents', 'verify by nid', 'no documents available'
    ].forEach(x => LABEL_SET.add(x));
    const isLabel = i => i >= 0 && i < N.length && LABEL_SET.has(N[i]);

    const used = new Set();
    const setField = (field, val) => {
        if (!val || data[field]) return;
        const ok = FIELD_VALID[field];
        if (ok && !ok(val)) return;   // validator fail -> dhoro na (fallback porobortiye bhorte parbe)
        data[field] = val;
        used.add(val);                // ek-i value dui field-e jabe na
    };

    // ---- PASS A: layout-agnostic RUN detection -----------------------------
    // Kono BDRIS table dui rkom hoy:
    //   grid : [L1 L2 L3][V1 V2 V3]  (label-run porer runLen ta cell = value)
    //   pair : [L1 V1][L2 V2]        (runLen=1, porer taich = value)
    // Label-run dhor (majhkhan-e khaali cell thakleo) — run-er niye STRRICT
    // positional: runLen-ta porer cell-i value (khaali value hole position
    // na-sarate rakhbe, na hole porer row-er value ageye jabe).
    const nextNonEmpty = (from) => { for (let j = from; j < cells.length; j++) if (cells[j]) return j; return -1; };
    for (let i = 0; i < cells.length;) {
        if (!isLabel(i)) { i++; continue; }
        const runIdx = [i];
        let last = i;
        let j = nextNonEmpty(i + 1);
        while (j >= 0 && isLabel(j)) { runIdx.push(j); last = j; j = nextNonEmpty(j + 1); }
        for (let k = 0; k < runIdx.length; k++) {
            const lab = N[runIdx[k]];
            const v = cells[last + 1 + k] || '';   // strict positional (empties included)
            for (const field of Object.keys(RESULT_LABELS)) {
                if (data[field]) continue;
                if (RESULT_LABELS[field].includes(lab)) setField(field, v);
            }
        }
        i = last + 1;
    }

    // ---- PASS B: forward-scan fallback (run/positional miss hole) ----------
    // Nije theke age, already-berokto value skip, validator milate hobe.
    const nearestValid = (i, field) => {
        const valid = FIELD_VALID[field] || (() => true);
        for (let j = i + 1; j < cells.length; j++) {
            const v = cells[j];
            if (!v || isLabel(j) || used.has(v)) continue;
            if (valid(v)) return v;
        }
        return '';
    };

    for (let i = 0; i < cells.length; i++) {
        const text = cells[i];
        const lab = N[i];

        // 1) fallback: ei label er field ekhono khali hole nearest-valid value
        for (const field of Object.keys(RESULT_LABELS)) {
            if (data[field]) continue;
            if (RESULT_LABELS[field].includes(lab)) setField(field, nearestValid(i, field));
        }

        // 2) single-cell "Label: value" pattern
        const m = text.match(/^([^:：]{3,48})\s*[:：]\s*(.+)$/);
        if (m) {
            const klab = nlab(m[1]);
            for (const field of Object.keys(RESULT_LABELS)) {
                if (data[field]) continue;
                if (RESULT_LABELS[field].includes(klab)) setField(field, m[2].trim());
            }
        }

        // 3) NB footer: "Location of the Register office : A, B, C. everify..."
        // Robustness layers (2026-10-27): the live HTML sometimes splits
        // the label and the value into separate cells. A label-only cell
        // ("Location of the Register office :") would otherwise leave
        // office2 empty even though the value sits in the next cell, so
        // append the next non-empty, non-label cell when the label cell
        // itself carries no location value.
        if (/location of the register office/i.test(text) && !data.officeLocationRaw) {
            data.officeLocationRaw = text;
            const afterLabel = String(text).replace(/^.*location of the register office\s*:?\s*/i, '').replace(/[^A-Za-z0-9,\s]/g, '').trim();
            if (!afterLabel) {
                for (let j = i + 1; j < cells.length; j++) {
                    const v = String(cells[j] || '').trim();
                    if (!v || isLabel(j)) continue;
                    data.officeLocationRaw = text + ' ' + v;
                    break;
                }
            }
        }

    }
    mapBilingualFields(rows.length ? rows : [cells], data);

    // 5) safety net: kono layout-e label/labeler porer cell theke date/office khujo
    if (!data.registrationDate || !data.issuanceDate || !data.registrationOffice || !data.brn) {
        const near = (labPat, valid) => {
            const k = cells.findIndex((c, idx) => labPat.test(N[idx] || c));
            if (k < 0) return '';
            for (let j = k + 1; j < Math.min(k + 5, cells.length); j++) {
                const v = cells[j];
                if (!v || isLabel(j)) continue;
                if (!valid || valid(v)) return v;
            }
            return '';
        };
        if (!data.registrationDate) setField('registrationDate', near(/^registration date$|^date of registration$/i, FIELD_VALID.registrationDate));
        if (!data.issuanceDate) setField('issuanceDate', near(/^issuance date$|^issue date$|^date of issuance$/i, FIELD_VALID.issuanceDate));
        if (!data.registrationOffice) setField('registrationOffice', near(/^registration office$|^register office$|^office of the registrar$/i, FIELD_VALID.registrationOffice));
        if (!data.brn) {
            const k = cells.findIndex(c => /birth registration number/i.test(c));
            if (k >= 0) {
                for (let j = k + 1; j < Math.min(k + 5, cells.length); j++) {
                    const mm = cells[j].match(/\d{10,20}/);
                    if (mm) { setField('brn', mm[0]); break; }
                }
            }
        }
    }
    return data;
}

// English Title Case shared by the BDRIS path (normalizeBdrisData) and the
// form/render path (toTemplateFields): "MANSURA AKHTER" -> "Mansura Akhter".
const titleCaseEn = (s) => String(s || '').toLowerCase()
    .split(/(\s+)/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('');

// --- Place of Birth: foreign-country detection (2026-11-19) ---
// BDRIS returns only the place/country name in the birthplace cells —
// there is no separate country field. A birthplace that IS a country
// other than Bangladesh must print SINGLE — just that country's name
// alone, the city/place part is dropped ("London, United Kingdom" ->
// "United Kingdom"); Bangladeshi places keep the existing suffix.
// Match the whole value or its last comma-part.
// A bare foreign CITY with no country (e.g. "London") cannot be detected —
// no live BDRIS sample exists for a foreign birth, so only country names
// are matched. Lists are curated (common countries + Bengali names).
const FOREIGN_COUNTRIES_EN = new Set([
    'afghanistan','albania','algeria','andorra','angola','argentina','armenia','australia','austria','azerbaijan','bahamas','bahrain','barbados','belarus','belgium','belize','benin','bhutan','bolivia','bosnia and herzegovina','botswana','brazil','brunei','bulgaria','burkina faso','burma','burundi','cambodia','cameroon','canada','chad','chile','china','colombia','congo','costa rica','croatia','cuba','cyprus','czech republic','czechia','denmark','djibouti','dominican republic','ecuador','egypt','el salvador','england','eritrea','estonia','ethiopia','fiji','finland','france','gabon','georgia','germany','ghana','great britain','greece','guatemala','guinea','guyana','haiti','holland','honduras','hong kong','hungary','iceland','india','indonesia','iran','iraq','ireland','israel','italy','ivory coast',"cote d'ivoire",'jamaica','japan','jordan','kazakhstan','kenya','kiribati','korea','kuwait','kyrgyzstan','laos','latvia','lebanon','liberia','libya','liechtenstein','lithuania','luxembourg','macau','madagascar','malawi','malaysia','maldives','mali','malta','marshall islands','mauritania','mauritius','mexico','micronesia','moldova','monaco','mongolia','morocco','mozambique','myanmar','namibia','nauru','nepal','netherlands','new zealand','nicaragua','niger','nigeria','north korea','northern ireland','norway','oman','pakistan','palau','palestine','panama','papua new guinea','paraguay','peru','philippines','poland','portugal','puerto rico','qatar','romania','russia','rwanda','samoa','san marino','saudi arabia','scotland','senegal','serbia','seychelles','sierra leone','singapore','slovakia','slovenia','solomon islands','somalia','south africa','south korea','south sudan','spain','sri lanka','sudan','suriname','sweden','switzerland','syria','taiwan','tajikistan','tanzania','thailand','timor-leste','east timor','togo','tonga','trinidad and tobago','tunisia','turkey','turkiye','turkmenistan','tuvalu','uae','uganda','uk','ukraine','united arab emirates','united kingdom','united kingdom of great britain and northern ireland','united states','united states of america','america','uruguay','usa','u.s.a.','uzbekistan','vanuatu','vatican city','venezuela','vietnam','viet nam','wales','yemen','zambia','zimbabwe',
]);
const FOREIGN_COUNTRIES_BN = new Set([
    'আফগানিস্তান','আলবেনিয়া','আলজেরিয়া','অ্যাঙ্গোলা','আর্জেন্টিনা','আর্মেনিয়া','অস্ট্রেলিয়া','অস্ট্রিয়া','আজারবাইজান','বাহামা','বাহরাইন','বার্বাডোস','বেলারুশ','বেলজিয়াম','বেলিজ','বেনিন','ভুটান','বলিভিয়া','বসনিয়া ও হার্জেগোভিনা','বতসোয়ানা','ব্রাজিল','ব্রুনাই','বুলগেরিয়া','বুর্কিনা ফাসো','মিয়ানমার','বার্মা','বুরুন্ডি','কম্বোডিয়া','ক্যামেরুন','কানাডা','চাদ','চিলি','চীন','কলম্বিয়া','কঙ্গো','কোস্টা রিকা','ক্রোয়েশিয়া','কিউবা','সাইপ্রাস','চেক প্রজাতন্ত্র','ডেনমার্ক','জিবুতি','ডোমিনিকান প্রজাতন্ত্র','ইকুয়েডর','মিশর','এল সালভাদর','ইংল্যান্ড','ইরিত্রিয়া','এস্তোনিয়া','ইথিওপিয়া','ফিজি','ফিনল্যান্ড','ফ্রান্স','গ্যাবন','জর্জিয়া','জার্মানি','ঘানা','গ্রেট ব্রিটেন','গ্রিস','গুয়াতেমালা','গিনি','গায়ানা','হাইতি','হল্যান্ড','হন্ডুরাস','হংকং','হাঙ্গেরি','আইসল্যান্ড','ভারত','ইন্দোনেশিয়া','ইরান','ইরাক','আয়ারল্যান্ড','ইসরায়েল','ইতালি','ইটালি','আইভরি কোস্ট','জ্যামাইকা','জাপান','জর্ডান','কাজাখস্তান','কেনিয়া','কিরিবাতি','কোরিয়া','কুয়েত','কিরগিজস্তান','লাওস','লাটভিয়া','লেবানন','লাইবেরিয়া','লিবিয়া','লিথুয়ানিয়া','লুক্সেমবার্গ','ম্যাকাও','মাদাগাস্কার','মালাউই','মালয়েশিয়া','মালদ্বীপ','মালি','মাল্টা','মরিশাস','মেক্সিকো','মলদোভা','মোনাকো','মঙ্গোলিয়া','মরক্কো','মোজাম্বিক','নামিবিয়া','নাউরু','নেপাল','নেদারল্যান্ডস','নিউজিল্যান্ড','নিকারাগুয়া','নাইজার','নাইজেরিয়া','উত্তর কোরিয়া','নরওয়ে','ওমান','পাকিস্তান','পালাউ','ফিলিস্তিন','পানামা','পাপুয়া নিউ গিনি','প্যারাগুয়ে','পেরু','ফিলিপাইন','পোল্যান্ড','পর্তুগাল','পুয়ের্তো রিকো','কাতার','রোমানিয়া','রাশিয়া','রুয়ান্ডা','সামোয়া','সান মারিনো','সৌদি আরব','স্কটল্যান্ড','সেনেগাল','সার্বিয়া','সেশেলস','সিয়েরা লিওন','সিঙ্গাপুর','স্লোভাকিয়া','স্লোভেনিয়া','সোমালিয়া','দক্ষিণ আফ্রিকা','দক্ষিণ কোরিয়া','দক্ষিণ সুদান','স্পেন','শ্রীলঙ্কা','সুদান','সুরিনাম','সুইডেন','সুইজারল্যান্ড','সিরিয়া','তাইওয়ান','তাজিকিস্তান','তানজানিয়া','থাইল্যান্ড','পূর্ব তিমুর','তিমুর-লেস্তে','টোগো','টোঙ্গা','ত্রিনিদাদ ও টোবাগো','তিউনিসিয়া','তুরস্ক','তুর্কমেনিস্তান','টুভালু','সংযুক্ত আরব আমিরাত','আমিরাত','উগান্ডা','ইউক্রেন','যুক্তরাজ্য','যুক্তরাষ্ট্র','আমেরিকা','উরুগুয়ে','উজবেকিস্তান','ভানুয়াতু','ভ্যাটিকান সিটি','ভেনেজুয়েলা','ভিয়েতনাম','ওয়েলস','ইয়েমেন','জাম্বিয়া','জিম্বাবুয়ে',
].map(country => country.normalize('NFC')));
const lastCommaPart = (s) => {
    const parts = String(s || '').split(',').map(x => x.trim()).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
};
// Shared place-of-birth normaliser (BDRIS path + form/render path):
// Title Case (En) + the country rule. Bangladeshi places keep the
// existing ", Bangladesh" / ", বাংলাদেশ" suffix; a foreign country
// prints SINGLE — just that country's name alone, the city/place part
// is dropped ("London, United Kingdom" -> "United Kingdom").
function normalizePlaceOfBirthEn(s) {
    const v = titleCaseEn(s).trim();
    if (!v) return v;
    const last = lastCommaPart(v.replace(/,\s*Bangladesh$/i, ''));
    if (FOREIGN_COUNTRIES_EN.has(last.toLowerCase())) return last;
    return /bangladesh/i.test(v) ? v : v + ', Bangladesh';
}
function normalizePlaceOfBirthBn(s) {
    const v = String(s || '').replace(/\s+/g, ' ').trim();
    if (!v) return v;
    const last = lastCommaPart(v.replace(/,\s*বাংলাদেশ$/, ''));
    const country = last.normalize('NFC');
    if (country === 'কুয়েত'.normalize('NFC') || /^kuwait$/i.test(country)) return 'কুয়েত';
    if (FOREIGN_COUNTRIES_BN.has(country)) return last;
    return /বাংলাদেশ/.test(v) ? v : v + ', বাংলাদেশ';
}

// BDRIS API-র raw data-কে genuine certificate format-এ normalize করো
function normalizeBdrisData(data) {
    const out = { ...data };

    // Strip stray artifacts: backticks, quotes from API data
    // Apostrophes inside a word are genuine (Cox's Bazar) — strip only
    // stray quotes/backticks and apostrophes NOT between two letters.
    const clean = (s) => String(s || '').replace(/[`"‘’“”]/g, '').replace(/(?<![A-Za-z])'|'(?![A-Za-z])/g, '').trim();
    for (const k of Object.keys(out)) {
        if (typeof out[k] === 'string') out[k] = clean(out[k]);
    }
    // Title Case lives at module level (titleCaseEn) so the BDRIS path
    // and the form/render path use the identical function.

    // PERMANENT: decode ekhon shudhu top-level decodeHtmlEntities-e;
    // normalize-e alada copy rakha hoy na.

    // --- Date: "29 September 2026" -> "29/09/2026" ---
    const months = { january: '01', february: '02', march: '03', april: '04', may: '05', june: '06', july: '07', august: '08', september: '09', october: '10', november: '11', december: '12' };
    const toDDMMYYYY = (s) => {
        s = String(s || '').trim();
        if (!s) return s;
        // already DD/MM/YYYY
        let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
        // "29 September 2026"
        m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
        if (m && months[m[2].toLowerCase()]) return `${m[1].padStart(2, '0')}/${months[m[2].toLowerCase()]}/${m[3]}`;
        // "2026-09-29" or "2026/09/29"
        m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
        if (m) return `${m[3].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[1]}`;
        return s;
    };

    out.registrationDate = toDDMMYYYY(out.registrationDate);
    out.issuanceDate = toDDMMYYYY(out.issuanceDate);
    out.dob = toDDMMYYYY(out.dob);

    // --- English names/places: Title Case ---
    for (const k of ['nameEn', 'motherNameEn', 'fatherNameEn', 'placeOfBirthEn', 'permanentAddressEn', 'registrationOffice']) {
        if (out[k]) out[k] = titleCaseEn(out[k]);
    }
    // Nationality: "BANGLADESHI" -> "Bangladeshi"
    for (const k of ['motherNationalityEn', 'fatherNationalityEn']) {
        if (out[k]) out[k] = titleCaseEn(out[k]);
    }

    // Registration office: drop any "NB: ... Database. Location of the
    // Register office:" preamble, keep the FULL address, split line1 / rest.
    // (tolerates the BDRIS "retrived" typo, spacing/punctuation variants,
    //  or a bare "NB: <first sentence>. <address>" shape)
    if (out.registrationOffice) {
        let cleaned = String(out.registrationOffice).trim();
        const loc = cleaned.search(/location of the register office/i);
        if (loc >= 0) {
            cleaned = cleaned.slice(loc).replace(/^location of the register office\s*:?/i, '').trim();
        } else {
            const fullNB = cleaned.match(/^NB:?\s*this record is retrie?ved from birth and death registration database\s*\.\s*(location of the register office\s*:?)?/i);
            if (fullNB) {
                cleaned = cleaned.slice(fullNB[0].length).trim();
            } else {
                const anyNB = cleaned.match(/^NB:?\s*.*?\.\s+/i);
                if (anyNB) cleaned = cleaned.slice(anyNB[0].length).trim();
            }
        }
        out.registrationOffice = cleaned;
        // a sentence-final period is punctuation, never part of the address
        cleaned = cleaned.replace(/[.。]+$/, '').trim();
        const parts = cleaned.split(',').map(x => x.trim()).filter(Boolean);
        // PERMANENT office rule: office1 is the FULL table office name, never
        // truncated to the first comma part (e.g. "Zone - 8, Dhaka South City
        // Corporation", not just "Zone - 8"). office2 is the location, set
        // below from the NB location when present, else from the table rest.
        out.office1 = cleaned;
        out.office2 = parts.length > 1 ? parts.slice(1).join(', ') : '';
    }

    // Separate NB/location cell: office2 is the NB location. Drop the NB
    // first token if it repeats office1: exact match, or (3+ tokens and)
    // office1's first part starts with it (e.g. NB
    // "Zone - 8, Dhaka South City Corporation, Dhaka" with office1
    // "Zone - 8, Dhaka South City Corporation" -> "Dhaka South City
    // Corporation, Dhaka"). Otherwise keep the full NB location.
    // NB sets office2 when it is empty, or when it extends the table
    // office2; a wholly different NB location never overrides the table.
    // Single-token location + no office1 -> office1 (kokhono data harabe na).
    if (out.officeLocationRaw) {
        const lm = String(out.officeLocationRaw).match(/location of the register office\s*:?\s*([\s\S]+)$/i);
        if (lm) {
            let loc = String(lm[1]).split(/[.。]\s*(https?:|everify|www\.)/i)[0].replace(/[.。]+$/, '').trim();
            loc = decodeHtmlEntities(loc);
            // Footer junk that can trail the location when no everify
            // marker precedes it (e.g. "© 2026 - Developed and maintained
            // by ...") — a real location never contains these, so strip
            // from the first such marker onward instead of showing junk
            // as part of office2.
            loc = loc.split(/©/)[0].replace(/developed and maintained.*$/i, '').replace(/is the official website.*$/i, '').trim().replace(/[.。]+$/, '').trim();
            const lp = loc.split(',').map(x => x.trim()).filter(Boolean);
            if (lp.length > 1) {
                if (out.office1) {
                    const firstPart = String(out.office1).split(',')[0].trim().toLowerCase();
                    const firstTok = lp[0].toLowerCase();
                    // Drop the NB first token when it repeats office1: exact match,
                    // or (NB has 3+ tokens and) office1's first part starts with it
                    // (e.g. office1 "Bagoan Union Parishad" + NB "Bagoan, Raozan,
                    // Chattogram" -> "Raozan, Chattogram"). The 3+ guard keeps a
                    // 2-token NB intact (e.g. office1 "Raozan Union Parishad" +
                    // NB "Raozan, Chattogram" stays "Raozan, Chattogram").
                    const looseKey = (t) => String(t || '').toLowerCase().replace(/[\.\-\u2010-\u2015,\u0964]/g, '').replace(/\s+/g, '');
                    const dropFirst = firstPart === firstTok ||
                        looseKey(firstPart) === looseKey(firstTok) ||
                        (lp.length > 2 && (firstPart.startsWith(firstTok + ' ') || looseKey(firstPart).startsWith(looseKey(firstTok))));
                    const locParts = dropFirst ? lp.slice(1) : lp;
                    const cand = titleCaseEn(locParts.join(', '));
                    if (!out.office2 || cand.toLowerCase() === String(out.office2).toLowerCase() || cand.toLowerCase().startsWith(String(out.office2).toLowerCase() + ', ')) {
                        out.office2 = cand;
                    }
                } else if (!out.office2) {
                    out.office2 = titleCaseEn(lp.slice(1).join(', '));
                    out.office1 = titleCaseEn(lp[0]);
                }
            } else if (lp.length === 1 && !out.office1) {
                out.office1 = titleCaseEn(lp[0]);
            }
        }
        delete out.officeLocationRaw;
    }

    // --- office name EKBAR (sample-certificate layout): header line1 = office1,
    // line2 = office2. registrationOffice = split er ager copy — output-e duplicate
    // (office name 2 bar dekhato). office1/office2 thakle registrationOffice sorao.
    // (parse/validation level-e registrationOffice still kaj kore — shudhu response theke bad.)
    if (out.registrationOffice && out.office1) {
        delete out.registrationOffice;
    }

    // --- Place of Birth: ", Bangladesh" / ", বাংলাদেশ" যোগ করো ---
    // (BDRIS দেয় bare "SIRAJGANJ"/"সিরাজগঞ্জ", replica-তে country suffix থাকে)
    // Foreign country (Bangladesh chara onno desh) hole suffix jog hobe na —
    // just oi desher nametai thakbe (2026-11-19, normalizePlaceOfBirthEn/Bn).
    if (out.placeOfBirthEn) out.placeOfBirthEn = normalizePlaceOfBirthEn(out.placeOfBirthEn);
    if (out.placeOfBirthBn) out.placeOfBirthBn = normalizePlaceOfBirthBn(out.placeOfBirthBn);

    // --- Sex: "MALE" -> "Male" ---
    if (out.sex) out.sex = titleCaseEn(out.sex);

    return out;
}

// --- New everify design (2026-12-24): ALTCHA checkbox + JSON search ---
// The customer ticks "I'm not a robot" in OUR dialog; their browser
// solves the ALTCHA proof-of-work challenge (fetched untouched from
// everify through /api/altcha-challenge) and the payload THEY produced
// is submitted here. The server never solves or fakes the checkbox.
app.get('/api/altcha-challenge', async (req, res) => {
    const out = await fetchAltchaChallenge({ base: EVERIFY, ua: UA, timeoutMs: CAPTCHA_TIMEOUT_MS });
    if (!out.ok) return res.status(502).json({ success: false, code: out.code, error: out.error });
    res.set('Cache-Control', 'no-store').json({ success: true, challenge: out.challenge });
});

// Report PDF -> text via PyMuPDF when present (same python the NID
// engines use). Best-effort: a miss keeps entry values, never blocks.
let _pdfPyCmd;
function findPdfPython() {
    if (_pdfPyCmd !== undefined) return _pdfPyCmd;
    const cands = [];
    if (process.env.PYTHON_PATH) cands.push([process.env.PYTHON_PATH]);
    cands.push(['python3'], ['python'], ['py', '-3']);
    for (const c of cands) {
        try {
            const r = spawnSync(c[0], c.slice(1).concat(['-c', 'import importlib; importlib.import_module("pymupdf") if importlib.util.find_spec("pymupdf") else importlib.import_module("fitz")']), { windowsHide: true, timeout: 15000 });
            if (r.status === 0) { _pdfPyCmd = c; return _pdfPyCmd; }
        } catch (e) {}
    }
    _pdfPyCmd = null;
    return null;
}
function extractPdfText(buf) {
    return new Promise((resolve) => {
        const pyCmd = findPdfPython();
        if (!pyCmd) return resolve('');
        let out = '';
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        let py;
        try {
            py = spawn(pyCmd[0], pyCmd.slice(1).concat(['-c',
                'import sys;\ntry:\n import pymupdf\nexcept ImportError:\n import fitz as pymupdf\nd=pymupdf.open(stream=sys.stdin.buffer.read(), filetype="pdf"); print("\\n".join(p.get_text(sort=True) for p in d))']),
                { windowsHide: true });
        } catch (e) { return finish(''); }
        const killer = setTimeout(() => { try { py.kill(); } catch (_) {} finish(''); }, 20000);
        py.stdout.on('data', d => { out += d; });
        py.stderr.on('data', () => {});
        py.on('error', () => { clearTimeout(killer); finish(''); });
        py.on('close', code => { clearTimeout(killer); finish(code === 0 ? out : ''); });
        py.stdin.on('error', () => {});
        py.stdin.end(buf);
    });
}


// Image-only report fallback (live 2026-12-26: one FlateDecode
// image XObject, Chrome-render OCR textLen=0): extract the image
// directly and OCR it; Chrome screenshot only if no image decodes.
// Returns {text, diag} — diag counts/stages only, never values.
async function extractPdfTextViaOcr(buf) {
    const diag = {};
    try {
        const img = extractPdfImage(buf, diag);
        if (img) {
            diag.ocrSource = 'image-xobject';
            const text = await ocrFromPng(img.buf, diag);
            if (text && text.trim().length >= 40) return { text, diag };
            diag.ocrSource = 'image-xobject+chrome';
        } else diag.ocrSource = 'chrome';
    } catch (e) { diag.ocrErr = 'image-extract-failed'; diag.ocrSource = 'chrome'; }
    const tmp = path.join(os.tmpdir(), 'birth-verify-' + crypto.randomBytes(6).toString('hex') + '.pdf');
    let page;
    try {
        fs.writeFileSync(tmp, buf);
        const browser = await getPdfBrowser();
        page = await browser.newPage();
        await page.setViewport({ width: 1240, height: 1754 });
        await page.goto('file://' + tmp + '#toolbar=0&navpanes=0&scrollbar=0', { waitUntil: 'networkidle0', timeout: 20000 }).catch(() => {});
        await new Promise(r => setTimeout(r, 2500));
        const shot = await page.screenshot({ type: 'png' });
        diag.shotBytes = shot.length;
        const text = await ocrFromPng(Buffer.from(shot), diag);
        return { text, diag };
    } catch (e) {
        if (!diag.ocrErr) diag.ocrErr = 'chrome-render-failed';
        return { text: '', diag };
    } finally {
        try { if (page) await page.close(); } catch (_) {}
        try { fs.unlinkSync(tmp); } catch (_) {}
    }
}

app.post('/api/verify', async (req, res) => {
    const { brn, dob, nameEn, mobileNo, altcha } = req.body || {};
    if (!brn || !dob || !nameEn || !mobileNo) {
        return res.status(400).json({ success: false, error: 'নম্বর, জন্ম তারিখ, ইংরেজি নাম ও মোবাইল নম্বর দিন।' });
    }
    if (!altcha) {
        return res.status(400).json({ success: false, code: 'ALTCHA_REQUIRED', error: '“আমি রোবট নই” ঘরে টিক দিয়ে যাচাই করুন।' });
    }
    try {
        const r = await fetch(EVERIFY + '/birth-death-verification-service/api/verification', {
            method: 'POST',
            signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
            headers: {
                'User-Agent': UA,
                'Content-Type': 'application/json',
                'Accept': 'application/pdf, application/json',
                'Referer': EVERIFY + '/'
            },
            body: JSON.stringify(buildVerificationBody({ brn, dob, nameEn, mobileNo, altcha }))
        });
        const buf = Buffer.from(await r.arrayBuffer());
        if (!r.ok || !isPdfBuffer(buf)) {
            let j = null;
            try { j = JSON.parse(buf.toString('utf8')); } catch (_) {}
            const clean = cleanVerifyError(r.status, j);
            return res.json({ success: false, code: clean.code, error: clean.error });
        }
        // Success: BDRIS returned the Birth Verification Report PDF.
        // It lives only in this request's memory; fields are mapped
        // from its text, entry values as the floor.
        const parseStarted = performance.now();
        const dg = pdfStructureDiag(buf);
        const entry = {
            brn: String(brn).trim(),
            dob: String(dob).trim(),
            nameEn: String(nameEn).trim()
        };
        const parsedFields = ['registrationDate', 'office1', 'sex', 'fatherNameBn',
            'fatherNameEn', 'motherNameBn', 'motherNameEn', 'placeOfBirthEn',
            'placeOfBirthBn', 'permanentAddressEn', 'permanentAddressBn'];
        const countFields = record => parsedFields.filter(key => record[key]).length;
        let text = '';
        let via = 'pdfjs';
        let ocrDiag = null;
        let candidate;
        // Single-image scans without font resources cannot supply selectable
        // text. Read the embedded image first and keep the text fallbacks
        // available if OCR fails.
        const imageOnly = dg.images === 1 && !dg.objStm && !dg.encrypted &&
            !/\/Font\b/.test(buf.toString('latin1'));
        if (imageOnly) {
            const nativeDiag = {};
            const image = extractPdfImage(buf, nativeDiag);
            if (image) {
                const nativeText = await readNativeReportImage(image.buf);
                candidate = mapReportText(nativeText, entry);
                if (countFields(candidate) === parsedFields.length) {
                    text = nativeText;
                    via = 'native-ocr';
                    ocrDiag = { ...nativeDiag, ocrSource: 'image-xobject', ocrLangs: 'eng+ben' };
                }
            }
            if (via !== 'native-ocr') {
                const ocr = await extractPdfTextViaOcr(buf);
                ocrDiag = ocr.diag;
                candidate = mapReportText(ocr.text, entry);
                const merged = mergeMappedRecords(candidate, mapReportText(ocr.text, entry));
                if (countFields(merged) > 0) {
                    candidate = merged;
                    text = ocr.text;
                    via = 'ocr';
                }
            }
        }
        let mapped = candidate;
        if (via === 'pdfjs') {
            text = await extractPdfTextPdfjs(buf);
            if (!text || text.trim().length < 40) { text = await extractPdfText(buf); via = 'pymupdf'; }
            if (!text || text.trim().length < 40) { text = extractPdfTextJs(buf); via = 'js'; }
            mapped = mapReportText(text, entry);
            const visibleFields = countFields(mapped);
            if (!imageOnly && visibleFields < parsedFields.length && dg.images) {
                const ocr = await extractPdfTextViaOcr(buf);
                ocrDiag = ocr.diag;
                candidate = mapReportText(ocr.text, entry);
                const merged = mergeMappedRecords(mapped, candidate);
                if (countFields(merged) > visibleFields) {
                    text = ocr.text;
                    via = 'ocr';
                    mapped = merged;
                }
            }
        }
        const data = normalizeBdrisData(mapped);
        // QR fallback: untouched existing logic (result page carries
        // no extractable QR key in the new design either).
        const qrFallbackList = [
            { code: 'DZIH', url: 'https://bdris.gov.bd/certificate/verify?key=Y2p7chu0b0iI8aWymonnhfkpKoOKE3J5kRsiGb0ZVOe0SqgyoCnMtFT+wx+Ikn/O' },
            { code: 'DMIQ', url: 'https://bdris.gov.bd/certificate/verify?key=5gsdKUqk6MwdcGXYQrJJ3oFDeWtXYcK8sjPw9HTPyimw/CAb4Mia41mwDYBdwU/z' },
            { code: 'AEMA', url: 'https://bdris.gov.bd/certificate/verify?key=NstWvr0h0rOGf84T/VVLyG/k4N0SH4MULThJN9NKQzrcZXdnNjfrHy3f6R3cKkcP' },
            { code: 'RQHQ', url: 'https://bdris.gov.bd/certificate/verify?key=KU32mvimW7KmtS/jr0hNN1VZHRwISZmcLnrzJYmadhEkpmcxFDEqLIy0exp3OVbG' },
            { code: 'IRIA', url: 'https://bdris.gov.bd/certificate/verify?key=znKwFj1Z1NAmN1Pgt4f/wcjTogYsu7aOytY8p2pk3OvTRDJkegjZjefRlv1GgJ+u' },
            { code: 'ERRD', url: 'https://bdris.gov.bd/certificate/verify?key=S/m6tkNVXq24lDXol5XRdF6zC/FRDZq327Fk7Ur9UJX94kJHLkB5tA2nX83QsVYF' }
        ];
        const randomQr = qrFallbackList[Math.floor(Math.random() * qrFallbackList.length)];
        data.verificationCode = randomQr.code;
        data.verificationUrl = randomQr.url;
        data.recordType = 'birth';
        const miss = ['registrationDate', 'office1', 'office2',
            ...BILINGUAL_LABELS.flatMap(([name]) => [name + 'Bn', name + 'En'])]
            .filter(k => !data[k]);
        if (miss.length) data.missingFields = miss;
        applyParentNationalityDefaults(data);
        console.log('[birth-verify-map] pdfBytes=' + buf.length + ' textLen=' + String(text || '').length + ' missing=' + miss.length + ' via=' + via +
            ' parseMs=' + Math.round(performance.now() - parseStarted) +
            ' streams=' + dg.streams + ' inflated=' + dg.inflated + ' tj=' + dg.tj + ' images=' + dg.images + ' objStm=' + dg.objStm +
            ' type0=' + dg.type0 + ' cid=' + dg.cidFont + ' tt=' + dg.trueType + ' t1=' + dg.type1 + ' t3=' + dg.type3 +
            ' toUni=' + dg.toUnicode + ' enc=' + dg.encrypted + ' filters=' + dg.filters +
            (ocrDiag ? ' ocrSource=' + (ocrDiag.ocrSource || '-') + ' img=' + (ocrDiag.imgW || 0) + 'x' + (ocrDiag.imgH || 0) +
              ' imgKind=' + (ocrDiag.imgKind || '-') + ' imgBytes=' + (ocrDiag.imgBytes || 0) +
              ' imgFilter=' + (ocrDiag.imgFilter || '-') + ' imgCs=' + (ocrDiag.imgCs || '-') +
              ' ocrStage=' + (ocrDiag.ocrStage || '-') + ' ocrLangs=' + (ocrDiag.ocrLangs || '-') +
              ' ocrTextLen=' + (ocrDiag.ocrTextLen || 0) + ' ocrErr=' + (ocrDiag.ocrErr || '-') +
              ' imgErr=' + (ocrDiag.imgErr || '-') : ''));
        res.json({ success: true, data });
    } catch (e) {
        if (isBdrisConnectionError(e)) return sendBdrisConnectionError(res);
        res.status(500).json({ success: false, error: 'যাচাই ব্যর্থ — আবার চেষ্টা করুন।' });
    }
});

// ---------------------------------------------------------------------------
// Code engine API: number -> key -> verify URL -> QR + CODE128 barcode
// plus a record store (Oracle if ORACLE_* env set, otherwise local JSON file)
// ---------------------------------------------------------------------------
app.post('/api/engine', async (req, res) => {
    try {
        const body = req.body || {};
        const number = body.number || req.query.number;
        const url = body.url || req.query.url;
        if (!number) return res.status(400).json({ success: false, error: 'number is required' });
        res.json({ success: true, engine: await engine.build({ number, url }) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/records', async (req, res) => {
    try {
        const body = req.body || {};
        const number = String(body.number || '').trim();
        if (!number) return res.status(400).json({ success: false, error: 'number is required' });
        const built = await engine.build({ number, url: body.url });
        const saved = await store.saveRecord({
            number,
            name: body.name || null,
            key: built.key,
            verifyUrl: built.verifyUrl,
            keySource: built.keySource,
            payload: body.data || body.payload || {}
        });
        // saveRecord already returns the real destination; store.mode is only
        // the configured mode, so it lies when Oracle degraded to file.
        res.json({ success: true, number, key: built.key, keySource: built.keySource,
                   code: built.code, verifyUrl: built.verifyUrl, savedTo: saved.savedTo });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/records', async (req, res) => {
    try {
        res.json({ success: true, mode: store.effectiveMode(), records: await store.listRecords(req.query.limit) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/records/:number', async (req, res) => {
    try {
        const rec = await store.getRecord(req.params.number);
        if (!rec) return res.status(404).json({ success: false, error: 'record not found' });
        const built = await engine.build({ number: rec.number, url: rec.verifyUrl || undefined });
        res.json({ success: true, record: rec, engine: built });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/store/health', async (req, res) => {
    try {
        res.json(Object.assign({ success: true }, await store.health()));
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ---------------------------------------------------------------------------
// Certificate rendering
// ---------------------------------------------------------------------------
const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// English thikana user jemon-i likhuk (all small / ALL CAPS / mixed) —
// certificate-e TITLE CASE diye print hoy:
//   "amal chy bari,middle mohara"  -> "Amal Chy Bari, Middle Mohara"
//   "AMAL CHY BARI, MIDDLE MOHARA" -> "Amal Chy Bari, Middle Mohara"
// (position/font rules age-er motoi; kono font size badol na.)
const titleCaseAddr = (s) => String(s == null ? '' : s)
    .replace(/\s*,\s*/g, ', ')   // comma spacing uniform: "bari,middle" -> "bari, middle"
    .replace(/\s+/g, ' ')        // double space / tab clean
    .trim()
    .split(' ')
    .map(w => w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w)
    .join(' ');

// Replica layout (same look as birth-certificate/index.html), driven by record data.
// Positions/fonts are the scan-measured replica values; QR + barcode come from
// the shared engine (cert-engine.js) via buildAssets. No client JS needed:
// everything (codes included) is baked into this HTML server-side.
function buildCertificateHtml(d, assets, { manual = false } = {}) {
    // collapse-proof spaces (replica uses &nbsp; for the double space in dobWords)
    const N = (s) => esc(s).replace(/ {2,}/g, (m) => '&nbsp;'.repeat(m.length));
    const bnL = String(d.permBn == null ? '' : d.permBn).split('\n');
    const enL = String(d.permEn == null ? '' : d.permEn).split(/\r?\n/).map(titleCaseAddr);
    const brnText = String(d.brn == null ? '' : d.brn);

    return `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="utf-8">
<title>Birth Registration Certificate - ${esc(brnText)}</title>
<style>
  @page { size: A4; margin: 0; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    background: #777;
    font-family: "Nirmala UI", "SolaimanLipi", "Nikosh", "Noto Sans Bengali", Arial, sans-serif;
    color: #000;
  }
  .sheet {
    position: relative;
    width: 210mm; height: 297mm;
    margin: 0 auto;
    background: #fff;
    overflow: hidden;
  }
  .sheet .el { position: absolute; white-space: nowrap; line-height: 1.15; }
  .seal { position: absolute; left: 26.9mm; top: 84.95mm; width: 149.8mm; z-index: 0; }
  .sheet .txt { z-index: 1; }
  .qr   { position: absolute; left: 17.7mm; top: 20.4mm; width: 29.3mm; height: 29.3mm; z-index: 1; }
  .qhhi { position: absolute; left: 14.5mm; top: 52.1mm; width: 29.0mm; z-index: 1; line-height: 1;
           text-align: center; font-size: 11.2pt; color: #787373; letter-spacing: 0.15px;
           font-family: Arial, sans-serif; font-weight: normal; }
  .logo { position: absolute; left: 86.7mm; top: 10.0mm; width: 22.1mm; z-index: 1; }
  .bar  { position: absolute; left: 134.2mm; top: 21.1mm; width: 48.5mm; height: 7.8mm; z-index: 1; }
  .hc { position: absolute; left: 0; width: 210mm; text-align: center; z-index: 1; white-space: nowrap; line-height: 1.15; }
  .f11 { font-size: 11pt; } .f115 { font-size: 11.5pt; } .f105 { font-size: 10.5pt; }
  .b { font-weight: bold; } .it { font-style: italic; }
  @media print {
    body { background: #fff; }
    .sheet { margin: 0; }
  }
</style>
<style>${fontsCss()}</style>
</head>
<body>
<div class="sheet">

  <img class="seal" src="${assets.seal}" alt="">
  <img class="qr" src="${assets.qr}" alt="">
  <div class="qhhi">${esc(assets.code)}</div>
  <img class="logo" src="${assets.logo}" alt="">
  <img class="bar" src="${assets.barcode}" alt="">

  <!-- header -->
  <div class="hc f11 txt" style="top:34.1mm; font-family:Verdana, sans-serif; font-size:13.11pt; letter-spacing:0.15px; padding-left:11.34mm; transform:scaleX(0.984);">Government of the People&#8217;s Republic of Bangladesh</div>
  <div class="hc f115 txt" style="top:41.9mm; padding-left:11.07mm; font-family:Verdana, sans-serif; font-size:10.81pt; letter-spacing:0.30px; transform:scaleX(0.989);">Office of the Registrar, Birth and Death Registration</div>
  <div class="hc f115 txt" style="top:47.8mm; padding-left:11.06mm; font-family:Calibri, sans-serif; font-size:13.40pt; letter-spacing:0.15px;">${esc(d.office1)}</div>
  <div class="hc f115 txt" style="top:54.57mm; padding-left:10.80mm; font-family:Calibri, sans-serif; font-size:13.34pt; letter-spacing:0.45px;">${esc(d.office2)}</div>
  <div class="hc f105 txt" style="top:60.76mm; padding-left:11.06mm; font-family:Verdana, sans-serif; font-size:8.75pt; letter-spacing:0.2px;">(Rule 9, 10)</div>
  <div class="el txt b" style="left:53.3mm; top:66.3mm; font-size:15pt; line-height:1; font-family:'SutonnyOMJ'; transform:scaleX(1.011); transform-origin:left bottom">জন্ম নিবন্ধন সনদ</div>
  <div class="el txt b" style="left:82.6mm; top:65.3mm; font-size:16.8pt; line-height:1; font-family:Constantia, 'Times New Roman', serif;">/ Birth Registration Certificate</div>

  <!-- meta -->
  <div class="el txt f11" style="left:23.0mm; top:78.6mm; font-family:Candara, sans-serif; font-size:10.74pt; letter-spacing:0.15px;">Date of Registration</div>
  <div class="el txt f11" style="left:23.0mm; top:84.18mm; font-family:Arial, sans-serif; font-size:9.15pt; letter-spacing:1.05px;">${esc(d.regDate)}</div>
  <div class="el txt f11" style="left:1.82mm; width:204.2mm; text-align:center; top:78.87mm; font-family:Verdana, sans-serif; font-size:10.89pt; letter-spacing:0.60px;">Birth Registration Number</div>
  <div class="el txt b" style="left:0mm; width:207.6mm; text-align:center; top:83.7mm; font-size:12.5pt; font-family:'Trebuchet MS', sans-serif; transform:scaleX(1.016);">${esc(brnText)}</div>
  <div class="el txt f11" style="left:152.0mm; top:78.6mm; font-size:10.56pt; letter-spacing:0.15px;">Date of Issuance</div>
  <div class="el txt f11" style="left:152.3mm; top:84.18mm; font-family:Arial, sans-serif; font-size:9.15pt; letter-spacing:1.05px;">${esc(d.issueDate)}</div>

  <!-- dob -->
  <div class="el txt f11" style="left:22.8mm; top:98.2mm; font-family:Verdana, sans-serif; font-size:11pt;">Date of Birth</div>
  <div class="el txt f11" style="left:53.4mm; top:98.2mm;">:</div>
  <div class="el txt f11" style="left:56.06mm; top:98.35mm; font-family:Arial, sans-serif; font-weight:normal; font-size:12.04pt; letter-spacing:0.60px;">${esc(d.dob)}</div>
  <div class="el txt f11" style="left:131.3mm; top:98.2mm; font-family:Verdana, sans-serif;">Sex</div>
  <div class="el txt f11" style="left:139.9mm; top:98.2mm;">:</div>
  <div class="el txt f11" style="left:142.5mm; top:98.2mm; font-family:Verdana, sans-serif;">${esc(d.sex)}</div>
  <div class="el txt f11" style="left:22.6mm; top:104.8mm; font-size:12.7pt;">In Word</div>
  <div class="el txt f11" style="left:53.4mm; top:104.8mm;">:</div>
  <div class="el txt f11 it" style="left:55.47mm; top:104.8mm; transform:scaleX(1.159); transform-origin:left center;">${N(d.dobWords)}</div>

  <!-- column standard (forensic-locked, do NOT drift):
       BN label ~23.0 | BN ':' 53.40 | BN value ~56.3 || EN label 101.55 | EN ':' 128.10 | EN value 131.10.
       DOB/Sex + address rows have own traced geometry. Khali value = blank thake. -->
  <!-- row 1 -->
  <div class="el txt f11" style="left:23.1mm; top:118.7mm; font-family:'SutonnyOMJ'; transform:scaleX(0.990); transform-origin:left bottom">নাম</div>
  <div class="el txt f11" style="left:53.4mm; top:117.8mm;">:</div>
  <div class="el txt f11" style="left:56.59mm; top:118.75mm; font-family:'SutonnyOMJ'; transform:scaleX(1.069); transform-origin:left bottom">${esc(d.nameBn)}</div>
  <div class="el txt f11" style="left:101.55mm; top:118.1mm; font-family:Verdana, sans-serif; transform:scaleX(1.047); transform-origin:left center;">Name</div>
  <div class="el txt f11" style="left:128.1mm; top:118.1mm;">:</div>
  <div class="el txt f11" style="left:131.1mm; top:118.1mm; font-family:Tahoma, sans-serif; letter-spacing:0.92px; transform:scaleX(1.008); transform-origin:left center;">${esc(d.nameEn)}</div>

  <!-- row 2 -->
  <div class="el txt f11" style="left:22.9mm; top:128.15mm; font-family:'SutonnyOMJ'; transform:scaleX(1.096); transform-origin:left bottom">মাতা</div>
  <div class="el txt f11" style="left:53.4mm; top:127.8mm;">:</div>
  <div class="el txt f11" style="left:56.31mm; top:128.4mm; font-family:'SutonnyOMJ'; transform:scaleX(1.061); transform-origin:left bottom">${esc(d.motherBn)}</div>
  <div class="el txt f11" style="left:101.55mm; top:127.8mm; font-family:Verdana, sans-serif;">Mother</div>
  <div class="el txt f11" style="left:128.1mm; top:127.8mm;">:</div>
  <div class="el txt f11" style="left:131.1mm; top:127.8mm; font-family:Tahoma, sans-serif; letter-spacing:1.06px; transform:scaleX(1.006); transform-origin:left center;">${esc(d.motherEn)}</div>

  <!-- row 3 -->
  <div class="el txt f11" style="left:22.7mm; top:138.35mm; font-family:'SutonnyOMJ'; transform:scaleX(1.046); transform-origin:left bottom">মাতার জাতীয়তা</div>
  <div class="el txt f11" style="left:53.4mm; top:137.4mm;">:</div>
  <div class="el txt f11" style="left:55.90mm; top:138.4mm; font-family:'SutonnyOMJ'; transform:scaleX(1.067); transform-origin:left bottom">${esc(d.motherNatBn)}</div>
  <div class="el txt f11" style="left:101.55mm; top:137.7mm; font-family:Verdana, sans-serif; transform:scaleX(1.03); transform-origin:left center;">Nationality</div>
  <div class="el txt f11" style="left:128.1mm; top:137.7mm;">:</div>
  <div class="el txt f11" style="left:131.1mm; top:137.7mm; font-family:Tahoma, sans-serif; letter-spacing:1.10px; transform:scaleX(1.022); transform-origin:left center;">${esc(d.motherNatEn)}</div>

  <!-- row 4 -->
  <div class="el txt f11" style="left:23.0mm; top:148.25mm; font-family:'SutonnyOMJ'; transform:scaleX(1.059); transform-origin:left bottom">পিতা</div>
  <div class="el txt f11" style="left:53.4mm; top:147.4mm;">:</div>
  <div class="el txt f11" style="left:56.49mm; top:148.1mm; font-family:'SutonnyOMJ'; transform:scaleX(1.036); transform-origin:left bottom">${esc(d.fatherBn)}</div>
  <div class="el txt f11" style="left:101.55mm; top:147.7mm; font-family:Verdana, sans-serif; transform:scaleX(1.128); transform-origin:left center;">Father</div>
  <div class="el txt f11" style="left:128.1mm; top:147.7mm;">:</div>
  <div class="el txt f11" style="left:131.1mm; top:147.7mm; font-family:Tahoma, sans-serif; letter-spacing:1.07px; transform:scaleX(1.019); transform-origin:left center;">${esc(d.fatherEn)}</div>

  <!-- row 5 -->
  <div class="el txt f11" style="left:23.0mm; top:158.05mm; font-family:'SutonnyOMJ'; transform:scaleX(1.038); transform-origin:left bottom">পিতার জাতীয়তা</div>
  <div class="el txt f11" style="left:53.4mm; top:157.0mm;">:</div>
  <div class="el txt f11" style="left:55.90mm; top:158.0mm; font-family:'SutonnyOMJ'; transform:scaleX(1.067); transform-origin:left bottom">${esc(d.fatherNatBn)}</div>
  <div class="el txt f11" style="left:101.55mm; top:157.3mm; font-family:Verdana, sans-serif; transform:scaleX(1.03); transform-origin:left center;">Nationality</div>
  <div class="el txt f11" style="left:128.1mm; top:157.3mm;">:</div>
  <div class="el txt f11" style="left:131.1mm; top:157.3mm; font-family:Tahoma, sans-serif; letter-spacing:1.10px; transform:scaleX(1.022); transform-origin:left center;">${esc(d.fatherNatEn)}</div>

  <!-- row 6 -->
  <div class="el txt f11" style="left:22.5mm; top:167.6mm; font-family:'SutonnyOMJ'; transform:scaleX(1.122); transform-origin:left bottom">জন্মস্থান</div>
  <div class="el txt f11" style="left:53.4mm; top:167.0mm;">:</div>
  <div class="el txt f11" style="left:56.57mm; top:168.1mm; font-family:'SutonnyOMJ'; transform:scaleX(1.041); transform-origin:left bottom">${esc(d.pobBn)}</div>
  <div class="el txt f11" style="left:101.55mm; top:167.3mm; font-family:Verdana, sans-serif; transform:scaleX(1.012); transform-origin:left center;">Place of Birth</div>
  <div class="el txt f11" style="left:128.1mm; top:167.3mm;">:</div>
  <div class="el txt f11" style="left:131.43mm; top:167.3mm; font-family:Tahoma, sans-serif; letter-spacing:1.10px; transform:scaleX(0.9856); transform-origin:left center;">${esc(d.pobEn)}</div>

  <!-- row 7 address: wrap boxes (same font/size; long text flows DOWN, never restyles)
       FIT LOGIC (permanent): fixed width = horizontal BOUND (word-break for unbroken
       tokens), max-height 43mm = vertical BOUND (never reaches the signature block),
       inline script auto-shrinks font/line-height until it fits -> layout intact. -->
  <div class="el txt f11" style="left:22.7mm; top:180.8mm; font-family:'SutonnyOMJ'; transform:scaleX(1.089); transform-origin:left bottom">স্থায়ী ঠিকানা</div>
  <div class="el txt f11" style="left:53.9mm; top:179.9mm;">:</div>
  <div id="addrBn" class="el txt f11" style="left:56.1mm; top:180.8mm; width:40mm; max-height:43mm; overflow:hidden; font-family:'SutonnyOMJ'; transform:scaleX(1.018); transform-origin:left bottom; line-height:4.3mm; white-space:normal; overflow-wrap:anywhere; word-break:break-word;">${bnL.map(esc).join('<br>')}</div>
  <div class="el txt f11" style="left:101.55mm; top:179.9mm; font-family:Verdana, sans-serif; transform:scaleX(1.024); transform-origin:left center;">Permanent</div>
  <div class="el txt f11" style="left:128.1mm; top:179.9mm;">:</div>
  <div id="addrEn" class="el txt f11" style="left:131.1mm; top:180.43mm; width:56.4mm; max-height:43mm; overflow:hidden; white-space:normal; overflow-wrap:anywhere; word-break:break-word; line-height:4.27mm;"><div style="font-family:Tahoma, sans-serif; letter-spacing:0.96px; transform:scaleX(1.002); transform-origin:left center;">${esc(enL[0] || '')}</div>${enL.length > 1 ? `<div style="font-family:Tahoma, sans-serif; letter-spacing:1.07px; transform:scaleX(1.002); transform-origin:left center;">${enL.slice(1).map(esc).join('<br>')}</div>` : ''}</div>
  <div class="el txt f11" style="left:101.55mm; top:184.7mm; font-family:Verdana, sans-serif; transform:scaleX(1.047); transform-origin:left center;">Address</div>

  <!-- signatures -->
  <div class="el txt f11" style="left:-1.10mm; width:90mm; text-align:center; top:228.6mm; font-family:Verdana, sans-serif; font-size:11pt; letter-spacing:0px;">Seal &amp; Signature</div>
  <div class="el txt f11 b" style="left:-0.90mm; width:90mm; text-align:center; top:234.1mm; letter-spacing:0.4px; transform:scale(0.985,0.94);">Assistant to Registrar</div>
  <div class="el txt f105" style="left:-1.05mm; width:90mm; text-align:center; top:239.75mm; letter-spacing:0px; font-family:Arial, sans-serif; font-size:9.8pt; font-weight:bold;">(Preparation, Verification)</div>
  <div class="el txt f11" style="left:125.8mm; width:75mm; text-align:center; top:228.6mm; font-family:Verdana, sans-serif; font-size:11pt; letter-spacing:0px;">Seal &amp; Signature</div>
  <div class="el txt f11 b" style="left:126.15mm; width:75mm; text-align:center; top:234.6mm; letter-spacing:0px; font-family:Arial, sans-serif;">Registrar</div>

  <!-- footer -->
${manual ? '' : `  <div class="el txt" style="left:1.1mm; width:208.6mm; text-align:center; padding-right:4.4mm; top:260.9mm; font-size:8.32pt; letter-spacing:0.15px;">This certificate is generated from bdris.gov.bd, and to verify this certificate, please scan the above QR Code &amp; Bar Code.</div>`}

</div>

<!-- AUTO-FIT (permanent): thikana jotoi boro/hok — addrBn/addrEn box-er FIXED
     width ar max-height BOUND cheye ber jabe NA (pixel area-r baire jabena).
     addrEn RIGHT bound = uporer barcode-er right edge line (134.2+48.5=182.7mm),
     niche oi vertical line porjanto — thikana oi line-er daye thakbe.
     Long text = font/line-height otikrompe choto hoye nijei fit hoy (position
     adjust), final fallback = clip — kakhono signature/layout bhenge na.
     Run hoy: preview iframe-eo, PDF (puppeteer)-eo. -->
<script>
(function () {
  function fitOne(id, maxMm) {
    var el = document.getElementById(id);
    if (!el) return;
    var maxPx = maxMm * 96 / 25.4;
    var fs0, lh0;
    if (el.dataset.fitFs) { fs0 = parseFloat(el.dataset.fitFs); lh0 = parseFloat(el.dataset.fitLh); }
    else {
      var cs = getComputedStyle(el);
      fs0 = parseFloat(cs.fontSize) || 14.67;
      lh0 = parseFloat(cs.lineHeight);
      if (!isFinite(lh0) || lh0 <= 0) lh0 = fs0 * 1.2;
      el.dataset.fitFs = fs0; el.dataset.fitLh = lh0;
    }
    el.style.fontSize = ''; el.style.lineHeight = '';
    var fs = fs0, lh = lh0;
    while (el.scrollHeight > maxPx && fs > 6.5) {
      fs -= 0.25;
      lh = Math.max(lh0 * (fs / fs0), fs * 1.02);
      el.style.fontSize = fs + 'px';
      el.style.lineHeight = lh + 'px';
    }
    while (el.scrollHeight > maxPx && lh > fs * 0.95) {
      lh -= 0.5;
      el.style.lineHeight = lh + 'px';
    }
    el.style.overflow = 'hidden';
  }
  function fitAll() { fitOne('addrBn', 43); fitOne('addrEn', 43); window.__fitDone = true; }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fitAll);
  else fitAll();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitAll);
})();
</script>
</body>
</html>`;
}


let certificateImages;
async function buildAssets(d) {
    if (!certificateImages) {
        const seal = fs.readFileSync(path.join(__dirname, '..', 'shared', 'assets', 'seal.jpg')).toString('base64');
        const logo = fs.readFileSync(path.join(__dirname, '..', 'shared', 'assets', 'logo.png')).toString('base64');
        certificateImages = { seal: `data:image/jpeg;base64,${seal}`, logo: `data:image/png;base64,${logo}` };
    }
    const brnText = String(d.brn || '').trim();
    let qrDataUrl;
    let barcodeDataUrl = '';
    let code = String(d.verificationCode || '').trim();
    if (brnText) {
        // engine: number -> key -> verify URL -> QR (scan geometry) + CODE128 barcode
        const built = await engine.build({ number: brnText, url: d.verificationUrl || undefined });
        qrDataUrl = built.qr.dataUrl;
        barcodeDataUrl = built.barcode.dataUrl;
        if (!code) code = built.code; // deterministic 4-char fallback, never empty
    } else {
        qrDataUrl = await QRCode.toDataURL(' ', { width: 400, margin: 0, errorCorrectionLevel: 'M' });
    }
    return {
        ...certificateImages,
        qr: qrDataUrl,
        barcode: barcodeDataUrl,
        code
    };
}

// Live preview for the editor (returns the exact certificate HTML).
/* ---- field mapping: long API names -> short template names + dobWords ----
   BIRTH_OUTPUT.json / BDRIS API use motherNameEn, registrationDate etc.
   buildCertificateHtml expects motherEn, regDate, dobWords, permBn/permEn. */
function toTemplateFields(d) {
    const t = Object.assign({}, d);
    const pick = (dst, src) => { if (!t[dst] && t[src]) t[dst] = t[src]; };
    // Form value wins over its verify-time alias, even when cleared:
    // pick() alone resurrects the old alias for an emptied field, and
    // an edited vcode never reached verificationCode. Presence of the
    // form key (not truthiness) is the signal.
    const formWins = (dst, src) => { if (Object.prototype.hasOwnProperty.call(t, src)) t[dst] = t[src]; };
    formWins('fatherBn', 'fatherNameBn'); formWins('fatherEn', 'fatherNameEn');
    formWins('motherBn', 'motherNameBn'); formWins('motherEn', 'motherNameEn');
    formWins('verificationCode', 'vcode');
    // Where the form key IS the template key, it wins over its alias;
    // the alias only fills a form key that is absent (legacy payloads,
    // incl. legacy pob handled below). A present-but-cleared form key
    // stays cleared.
    const syncPair = (formKey, alias) => {
        if (Object.prototype.hasOwnProperty.call(t, formKey)) t[alias] = t[formKey];
        else if (Object.prototype.hasOwnProperty.call(t, alias)) t[formKey] = t[alias];
    };
    syncPair('fatherNatBn', 'fatherNationalityBn'); syncPair('fatherNatEn', 'fatherNationalityEn');
    syncPair('motherNatBn', 'motherNationalityBn'); syncPair('motherNatEn', 'motherNationalityEn');
    syncPair('permBn', 'permanentAddressBn'); syncPair('permEn', 'permanentAddressEn');
    syncPair('regDate', 'registrationDate'); syncPair('issueDate', 'issuanceDate');
    // Form dates may arrive dd-mm-yyyy; output/dobWords use dd/mm/yyyy.
    for (const k of ['dob', 'regDate', 'issueDate']) {
        const m = String(t[k] || '').trim().match(/^(\d{1,2})[-.](\d{1,2})[-.](\d{4})$/);
        if (m) t[k] = `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
    }
    pick('regDate', 'registrationDate');
    pick('issueDate', 'issuanceDate');
    pick('motherEn', 'motherNameEn');
    pick('motherBn', 'motherNameBn');
    pick('fatherEn', 'fatherNameEn');
    pick('fatherBn', 'fatherNameBn');
    pick('motherNatEn', 'motherNationalityEn');
    pick('motherNatBn', 'motherNationalityBn');
    pick('fatherNatEn', 'fatherNationalityEn');
    pick('fatherNatBn', 'fatherNationalityBn');
    // Production form-er purono ek-field 'pob' (English janmosthan): age
    // server eta ignore korto, tai form-e bodlano janmosthan output-e
    // ashto na. pobEn na thakle pob-i English janmosthan (2026-11-19).
    if (t.pob && !t.pobEn) t.pobEn = t.pob;
    pick('pobEn', 'placeOfBirthEn');
    pick('pobBn', 'placeOfBirthBn');
    if (Object.prototype.hasOwnProperty.call(t, 'pobEn')) t.placeOfBirthEn = t.pobEn;
    if (Object.prototype.hasOwnProperty.call(t, 'pobBn')) t.placeOfBirthBn = t.pobBn;
    pick('permEn', 'permanentAddressEn');
    pick('permBn', 'permanentAddressBn');
    // --- Form/render path normalize (2026-11-19) ---
    // Form-e bodlano man age ekhane raw jeto — BDRIS path-er
    // normalizeBdrisData (titleCase + country rule) shudhu /api/verify-te
    // cholto. Tai form-e chhoto akkhore lekha nam chhotoi chhapto, ar
    // bodlano janmosthan-er country suffix thik hoto na. Ekhon duita
    // path-i eki helper use kore. (permEn age thekei
    // buildCertificateHtml-e titleCaseAddr pay — okhanei thak.)
    for (const k of ['nameEn', 'motherEn', 'fatherEn', 'motherNatEn', 'fatherNatEn']) {
        if (t[k]) t[k] = titleCaseEn(t[k]);
    }
    if (t.sex) t.sex = titleCaseEn(t.sex);
    if (t.pobEn) t.pobEn = normalizePlaceOfBirthEn(t.pobEn);
    if (t.pobBn) t.pobBn = normalizePlaceOfBirthBn(t.pobBn);
    // auto compute dobWords from dob (In Word row) — always, so a
    // form-edited dob never prints the verify-time date in words.
    if (t.dob) {
        const months = { '01':'January','02':'February','03':'March','04':'April','05':'May','06':'June','07':'July','08':'August','09':'September','10':'October','11':'November','12':'December' };
        const days = ['','First','Second','Third','Fourth','Fifth','Sixth','Seventh','Eighth','Ninth','Tenth','Eleventh','Twelfth','Thirteenth','Fourteenth','Fifteenth','Sixteenth','Seventeenth','Eighteenth','Nineteenth','Twentieth','Twenty First','Twenty Second','Twenty Third','Twenty Fourth','Twenty Fifth','Twenty Sixth','Twenty Seventh','Twenty Eighth','Twenty Ninth','Thirtieth','Thirty First'];
        const ones = ['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
        const tens = ['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];
        const m = String(t.dob).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) {
            const day = parseInt(m[1], 10), mn = m[2].padStart(2, '0'), yr = parseInt(m[3], 10);
            let ys = 'Two Thousand';
            if (yr >= 2000) { const r = yr - 2000; if (r > 0 && r < 20) ys += ' ' + ones[r]; else if (r >= 20) ys += ' ' + tens[Math.floor(r / 10)] + (r % 10 ? ' ' + ones[r % 10] : ''); }
            else { const r = yr - 1900; ys = r < 10 ? 'Nineteen Hundred' : 'Nineteen'; if (r > 0 && r < 20) ys += ' ' + ones[r]; else if (r >= 20) ys += ' ' + tens[Math.floor(r / 10)] + (r % 10 ? ' ' + ones[r % 10] : ''); }
            t.dobWords = days[day] + ' of ' + (months[mn] || 'January') + '  ' + ys;
        }
    }
    return t;
}

async function previewHandler(req, res, manual) {
    if (!requireRenderToken(req, res)) return;
    try {
        const d = toTemplateFields(req.body || {});
        const html = buildCertificateHtml(d, await buildAssets(d), { manual });
        res.json({ success: true, html, manual: Boolean(manual) });
    } catch (e) {
        res.status(500).json({ success: false, error: 'Preview failed.' });
    }
}
app.post('/api/preview', (req, res) => previewHandler(req, res, false));
app.post('/api/manual-preview', (req, res) => previewHandler(req, res, true));

let pdfBrowser;
let pdfBrowserLaunch;

async function launchPdfBrowser() {
    const options = {
        timeout: 25000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu',
               '--disable-dev-shm-usage', '--disable-lcd-text', '--force-color-profile=srgb']
    };
    const shellPath = process.env.BIRTH_PDF_CHROME_SHELL;
    if (shellPath) {
        try {
            return await puppeteer.launch({ ...options, headless: 'shell', executablePath: shellPath });
        } catch (error) {
            console.warn('[birth-pdf] headless shell launch failed; using system Chrome:', error.name);
        }
    }
    return puppeteer.launch({
        ...options,
        headless: true,
        executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome'
    });
}

async function getPdfBrowser() {
    if (pdfBrowser?.connected) return pdfBrowser;
    if (!pdfBrowserLaunch) {
        pdfBrowserLaunch = launchPdfBrowser().then(browser => {
            pdfBrowser = browser;
            return browser;
        }).finally(() => {
            pdfBrowserLaunch = undefined;
        });
    }
    return pdfBrowserLaunch;
}

async function pdfHandler(req, res, manual) {
    if (!requireRenderToken(req, res)) return;
    const d = toTemplateFields(req.body || {});
    const { owner, attempt } = renderTokenScope(req.headers[RENDER_TOKEN_HEADER]);
    const key = pdfKey(manual ? 'birth-manual' : 'birth', owner, attempt, d);
    const started = performance.now();
    let phaseStarted = started;
    const timings = [];
    const mark = name => {
        const now = performance.now();
        timings.push(`${name};dur=${(now - phaseStarted).toFixed(1)}`);
        phaseStarted = now;
    };

    try {
        let pdfBuffer = getRecentPdf(key);
        if (!pdfBuffer) pdfBuffer = await runPdfJob(res, async () => {
            mark('queue');
            const cached = getRecentPdf(key);
            if (cached) return cached;
            let context;
            try {
                const html = buildCertificateHtml(d, await buildAssets(d), { manual });
                mark('assets');
                const browser = await getPdfBrowser();
                mark('chrome');
                context = await browser.createBrowserContext();
                const page = await context.newPage();
                mark('page');
                await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });
                mark('html');
                // address auto-fit script sesh hote dao (preview-e jothajoth dekha jay,
                // PDF-eo same layout) — fit na holeo PDF generation ruk hobe na.
                try { await page.waitForFunction('window.__fitDone === true', { timeout: 1000 }); } catch (_) {}
                await page.evaluate(async () => {
                    await document.fonts.ready;
                    await Promise.all([...document.images].map(img => img.decode().catch(() => {})));
                });
                mark('layout');
                // VECTOR PDF (preferCSSPageSize honours @page A4, margin 0) — same as
                // the audited deliverable birth-certificate.pdf (486 KB). Text stays
                // selectable + file stays small; the old 300 DPI raster embed made
                // 3 MB PDFs.
                const bytes = await page.pdf({
                    printBackground: true,
                    preferCSSPageSize: true,
                    margin: { top: 0, right: 0, bottom: 0, left: 0 }
                });
                mark('pdf');
                const output = Buffer.from(bytes);
                rememberPdf(key, output);
                return output;
            } finally {
                if (context) await context.close().catch(() => {});
            }
        });
        if (res.destroyed) return;
        if (!timings.length) mark('cache');
        const brnText = String(d.brn || '').trim();
        if (performance.now() - started > 5000) {
            console.warn('[birth-pdf] slow render', timings.join(', '));
        }
        res.setHeader('Server-Timing', timings.join(', '));
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=Certificate_${brnText || 'output'}.pdf`);
        res.send(pdfBuffer);
    } catch (err) {
        if (sendPdfBusy(res, err)) return;
        console.error('PDF generation error:', err);
        if (!res.destroyed) res.status(500).json({ success: false, error: 'Failed to generate PDF' });
    }
}
app.post('/generate-pdf', (req, res) => pdfHandler(req, res, false));
app.post('/api/manual-pdf', (req, res) => pdfHandler(req, res, true));

if (require.main === module) {
    const srv = app.listen(port, '127.0.0.1', () => {
        console.log(`Server running on port ${port}`);
    });
    srv.on('error', (e) => {
        if (e && e.code === 'EADDRINUSE') {
            const msg = `Port ${port} busy — arekta instance cholche? (exit 2)`;
            console.error(msg);
            logLine('EADDRINUSE: ' + msg);
            process.exit(2);
        }
        logLine('SERVER ERROR: ' + (e && e.stack || e));
    });
}

function logLine(s) {
    try { fs.appendFileSync(path.join(__dirname, 'server.log'), new Date().toISOString() + ' ' + s + '\n'); } catch (_) {}
}
process.on('uncaughtException', (e) => { logLine('UNCAUGHT: ' + (e && e.stack || e)); });
process.on('unhandledRejection', (e) => { logLine('UNHANDLED: ' + (e && e.stack || e)); });

module.exports = { app, buildCertificateHtml, buildAssets, normalizeBdrisData, normalizePlaceOfBirthEn, normalizePlaceOfBirthBn, toTemplateFields, verifyRenderToken, RENDER_TOKEN_HEADER, parseFormPage };
