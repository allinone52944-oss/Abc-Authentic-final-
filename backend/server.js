// ============================================================
// All In One (Abc Authentic) - API Server (Phase 1 foundation)
// Port 3001 | Fresh rebuild, no legacy code
// Security: helmet, rate limits, XSS clean, same-origin check.
// ============================================================
const path = require('path');
const dotenv = require('dotenv');
dotenv.config();

// Production starts in backend/, while the Telegram bot is configured in
// the deployment root. Import just its settings and give the service env priority.
const deploymentEnv = dotenv.config({ path: path.join(__dirname, '..', '.env'), processEnv: {} }).parsed || {};
for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'TELEGRAM_ANIMATED_STICKER_ID']) {
  if (process.env[key] === undefined && deploymentEnv[key] !== undefined) process.env[key] = deploymentEnv[key];
}

const express = require('express');
const cors = require('cors');
const db = require('./db');
const { loadEngines } = require('./engines-loader');
const { requireAuth } = require('./auth');
const {
  secureHeaders,
  authLimiter,
  apiLimiter,
  getClientIp,
  xssClean,
  sameOrigin,
  safeLog,
} = require('./security');

const app = express();
const PORT = process.env.PORT || 3001;
app.set('trust proxy', 1);

// gzip responses >1KB (mobile data). Before static so JS/CSS/JSON all compress.
app.use(require('compression')({ threshold: 1024 }));

app.use(secureHeaders);
// L-3 fix (2026-10-15): CORS restricted to the app origin(s) instead of wide
// open. Same-origin browsers are unaffected; extra origins via CORS_ORIGINS
// env (comma-separated). Bearer-token APIs don't need CORS for the app itself.
const _corsOrigins = (process.env.CORS_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true); // same-origin / non-browser
    try {
      const host = new URL(origin).host;
      if (host === 'abc-authentic.store' || host.endsWith('.abc-authentic.store') ||
          _corsOrigins.includes(origin) || _corsOrigins.includes(host)) {
        return cb(null, true);
      }
    } catch (e) {}
    cb(new Error('CORS_BLOCKED'));
  },
}));
// Before body parsers so multipart and JSON reach the original route unchanged.
app.use(require('./lib/engineWait')({
  authorize: requireAuth,
  abcSession(req) {
    const proof = /(?:^|;\s*)__Secure-abc_engine=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    return proof && require('./lib/abcEngineSession').readEngineSession({'__Secure-abc_engine':proof}) ? proof : null;
  }
}));
app.post(['/api/bdris-apply/draft-save', '/api/bdris-apply/http-chain'],
  requireAuth, express.json({ limit: '20mb' }));
// The engine's auth requests have their own small body limit.
app.use('/abc-engine/', express.json({ limit: '8kb' }));
app.use(express.json({ limit: '10mb' }));
app.use(xssClean);
app.use(sameOrigin);

// Serve frontend + bundled assets (fonts local, no CDN dependency)
// MONEY/PDF (B10): original Form-1 PDFs are gated BEFORE static
// serving — a bare /bdris-original-*.pdf URL no longer downloads
// anonymously; the gate requires a charge token for that file or an
// owned server record with the original flagged available.
app.use(require('./middleware/originalPdfGate').originalPdfGate(db));
// Audit #68 — one cache rule for both mounts (see lib/staticCache.js):
// immutable ONLY when the URL is versioned (?v=); unversioned assets
// get a short cache instead, so a changed file is never stuck stale.
const { cacheControlFor } = require('./lib/staticCache');
function staticCacheHeaders(res, filePath) {
  const cc = cacheControlFor(res.req && res.req.url, filePath);
  if (cc) res.setHeader('Cache-Control', cc);
}
const passportWorkspace = require('./lib/passportWorkspace');
app.get('/api/passport/workspace', passportWorkspace);
app.get('/api/passport/workspace/form', passportWorkspace.form);
app.use(express.static(path.join(__dirname, '..', 'frontend'), {
  setHeaders: staticCacheHeaders,
}));
app.use('/assets', express.static(path.join(__dirname, '..', 'assets'), {
  setHeaders: staticCacheHeaders,
}));

// Load modular engines (NID, BDRIS, ... added later)
const engines = loadEngines();
app.set('engines', engines);

// ---- Health -------------------------------------------------
// Deep check: DB + engines. A shallow "{ok:true}" hides "running but broken".
let engineMountFailed = false;
app.get('/api/health', async (req, res) => {
  if (process.env.ABC_SLOT) res.set('X-ABC-Slot', process.env.ABC_SLOT);
  if (engineMountFailed) return res.status(503).json({ ok:false, error:'ENGINE_MOUNT_FAILED' });
  const out = { ok: true, service: 'abc-authentic', time: new Date().toISOString() };
  try {
    await db.query('SELECT 1');
    out.db = 'up';
  } catch (e) {
    out.ok = false;
    out.db = 'down';
  }
  out.engines = {};
  for (const [name, eng] of Object.entries(engines || {})) {
    try {
      const mod = eng && eng.module;
      out.engines[name] = mod && typeof mod.isReady === 'function'
        ? (mod.isReady() ? 'ready' : 'starting')
        : 'loaded';
    } catch {
      out.engines[name] = 'error';
      out.ok = false;
    }
  }
  if (!out.ok) return res.status(503).json(out);
  res.json(out);
});

// ---- Public settings (registration on/off, maintenance) ----
// C-3 fix (2026-10-15): আগে সব settings key unmasked ফেরত যেত —
// whatsapp access_token-ও public ছিল। এখন শুধু নিরাপদ key-এর whitelist,
// আর object value-তে access_token/secret/password থাকলে সেটা ছেঁটে দেওয়া হয়।
const PUBLIC_SETTINGS_KEYS = ['registration_enabled', 'maintenance_mode', 'voice_greeting'];
function sanitizePublicSetting(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/token|secret|password|api[_-]?key/i.test(k)) continue;
      out[k] = v;
    }
    return out;
  }
  return val;
}
app.get('/api/public/settings', apiLimiter, async (req, res) => {
  try {
    const r = await db.query('SELECT key, value FROM settings WHERE key = ANY($1)', [PUBLIC_SETTINGS_KEYS]);
    const out = {};
    for (const row of r.rows) out[row.key] = sanitizePublicSetting(row.value);
    res.json(out);
  } catch (e) {
    safeLog('[api] settings error:', e.message);
    res.status(500).json({ error: 'DB_ERROR' });
  }
});

// ---- Engine catalog (delegated to loaded engines) -----------
app.get('/api/engines', apiLimiter, (req, res) => {
  const list = Object.values(engines).map(({ manifest }) => ({
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
  }));
  res.json(list);
});

// ---- IP blocklist (M-9 fix, 2026-10-15) ---------------------------
// Admin-managed via settings key `ip_blocklist` ({"ips": [...]}).
// Checked before everything else; /api/health stays open for monitoring.
let _blockCache = { at: 0, ips: new Set() };
async function ipBlocklist(req, res, next) {
  try {
    if (req.path === '/api/health') return next();
    if (Date.now() - _blockCache.at > 30000) {
      const r = await db.query("SELECT value FROM settings WHERE key = 'ip_blocklist' LIMIT 1");
      const v = r.rows[0] && r.rows[0].value;
      const val = typeof v === 'string' ? JSON.parse(v) : v;
      const ips = val && Array.isArray(val.ips) ? val.ips.map((x) => String(x).trim()) : [];
      _blockCache = { at: Date.now(), ips: new Set(ips) };
    }
    if (_blockCache.ips.size && _blockCache.ips.has(getClientIp(req))) {
      return res.status(403).json({ error: 'IP_BLOCKED' });
    }
  } catch (e) { /* fail open on DB error */ }
  next();
}
app.use(ipBlocklist);

// ---- Maintenance mode gate (H-5 fix, 2026-10-15) ----------------
// Server-side enforcement: when maintenance_mode.enabled, all /api calls
// get 503 except login/refresh/health/admin (admins must be able to log in
// and turn it off) and /api/public/settings (login page reads the message).
const MAINTENANCE_ALLOW = new Set([
  '/api/health', '/api/public/settings',
  '/api/auth/login', '/api/auth/refresh', '/api/auth/logout', '/api/auth/logout-all',
]);
let _maintCache = { at: 0, enabled: false, message: '' };
async function maintenanceGate(req, res, next) {
  try {
    if (req.path.startsWith('/api/admin/') || MAINTENANCE_ALLOW.has(req.path)) return next();
    if (Date.now() - _maintCache.at > 15000) {
      const r = await db.query("SELECT value FROM settings WHERE key = 'maintenance_mode' LIMIT 1");
      const v = r.rows[0] && r.rows[0].value;
      const val = typeof v === 'string' ? JSON.parse(v) : v;
      _maintCache = { at: Date.now(), enabled: !!(val && val.enabled), message: (val && val.message) || '' };
    }
    if (_maintCache.enabled) {
      return res.status(503).json({ error: 'MAINTENANCE', message: _maintCache.message || 'সাইট এখন মেনটেনেন্সে আছে' });
    }
  } catch (e) { /* fail open — don't brick the site on DB error */ }
  next();
}
app.use('/api/', maintenanceGate);

// Serve protected documents and their subresources through the same entry gate.
app.all(/^\/abc-engine(?:\/|$)/, maintenanceGate, apiLimiter, require('./lib/abcEngineSso'));

// ---- Auth routes (strict rate limit: brute-force protection) --
const authRoutes = require('./routes/auth');
app.use('/api/auth', authLimiter, authRoutes);

// ---- Admin routes (auth + admin role required) --
const adminRoutes = require('./routes/admin');
app.use('/api/admin', apiLimiter, adminRoutes);

app.use('/api/telegram', require('./routes/telegram').router);

// ---- SMS routes: webhook (token-guarded) + admin SMS (JWT admin) --
const { webhook: smsWebhook, adminSms } = require('./routes/sms');
app.use('/api/sms', smsWebhook); // webhook has its own strict rate limiter
app.use('/api/admin/sms', apiLimiter, adminSms);

// ---- Cashback routes (authenticated users) --
const cashbackRoutes = require('./routes/cashback');
app.use('/api/cashback', apiLimiter, cashbackRoutes);

// ---- Invite link routes (admin management + public validate) --
const { adminInvites, publicInvites } = require('./routes/invites');
app.use('/api/admin/invites', apiLimiter, adminInvites);
app.use('/api/invite', apiLimiter, publicInvites);

// ---- BDRIS certificate engine (as-is Studio app, auth + strict limit) --
// The engine folder is a byte-identical copy of BuilderEngine-fixed.zip.
// Its own Express app is mounted here so the existing engine API endpoints
// (/api/captcha, /api/verify, /api/preview, /generate-pdf, ...) are used
// as-is. Auth required: captcha/verify hit the live BDRIS portal.
const { rateLimit } = require('express-rate-limit');
// Charge gate for the paid certificate engines (2026-10-30 audit item 3):
// verify is charged on success only, preview/PDF need a charged attempt.
const { chargeGate } = require('./lib/engineChargeGate');
const bdrisEngineLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
let bdrisEngine = null;
try {
  // NOTE: require index.js explicitly — the engine's own package.json
  // points "main" at its Studio server.js; the adapter is index.js.
  bdrisEngine = require('../engines/birth-final/index.js');
  bdrisEngine.init({});
  app.use('/api/bdris-engine', requireAuth, bdrisEngineLimiter,
    chargeGate('birth-final', 'birth', '/api/bdris-engine'), require('./lib/bdrisSanad').handle, bdrisEngine.getApp());
  safeLog('[engines] mounted birth-final at /api/bdris-engine');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] birth-final not mounted:', e.message);
}

// ---- Death verify engine (as-is DRN tool, auth + strict limit) ------
// The engine folder is an as-is copy of Death-Verify-Engine.zip.
// death-verify-server.js is a raw Node http server (not Express); the
// adapter (engines/death-final/index.js) spawns it as a subprocess on
// 127.0.0.1:3104 and reverse-proxies /api/death-engine/* to it, so the
// existing engine API endpoints are used as-is:
//   GET  /api/captcha → POST /api/solve-captcha → POST /api/verify
//   {sessionId, drn, dod DD/MM/YYYY, captcha} → POST /api/preview | /api/pdf
// Auth required: captcha/verify hit the live BDRIS portal.
// Python + opencv + ddddocr are optional (offline captcha solver);
// without them the engine still works with manual captcha entry.
const deathEngineLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
let deathEngine = null;
try {
  deathEngine = require('../engines/death-final/index.js');
  deathEngine.init({});
  app.use('/api/death-engine', requireAuth, deathEngineLimiter,
    chargeGate('death-final', 'death', '/api/death-engine'), deathEngine.getApp());
  safeLog('[engines] mounted death-final at /api/death-engine');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] death-final not mounted:', e.message);
}

// ---- NID replica engine (as-is kit, auth + strict limit) -------------
// The engine folder is an as-is copy of NID-Engine-Fixed.zip (Python kit:
// extract_input.py → extract_template.py → make_fields.py → build_output.py).
// The adapter (engines/nid-replica/adapter.js) runs the scripts with a
// per-job CWD (work/jobs/<uuid>/) so concurrent users are isolated.
// No engine Python logic is modified.
//   POST /api/nid-engine/extract (multipart pdf) → { jobId, fields, images }
//   POST /api/nid-engine/build   ({ jobId, fields }) → application/pdf
// Python deps (VM): pip3 install pymupdf Pillow pdf417gen
const nidEngineLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const nidAdapter = require('../engines/nid-replica/adapter.js');
  nidAdapter.init({});
  const nidRoutes = require('./routes/nid');
  app.use('/api/nid-engine', requireAuth, nidEngineLimiter, nidRoutes);
  safeLog('[engines] mounted nid-replica at /api/nid-engine');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] nid-replica not mounted:', e.message);
}

// ---- QR + Photo verification (gateway-backed, auth + strict limit) ---
// The adapter (engines/qr-photo-verify/adapter.js) calls the NID
// Secure Gateway (my-api.top) directly — no separate process.
// Wallet is charged ONLY on a verified match (gateway success).
//   GET  /api/qr-verify/price
//   POST /api/qr-verify/verify (multipart photo + qr_image + subject_ref)
const qrVerifyLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const qrVerifyRoutes = require('./routes/qr-verify');
  app.use('/api/qr-verify', requireAuth, qrVerifyLimiter, qrVerifyRoutes);
  safeLog('[engines] mounted qr-photo-verify at /api/qr-verify');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] qr-photo-verify not mounted:', e.message);
}

// ---- Land services (DLRMS public channel, auth + limit) -------------
// engines/land-core/client.js reads the official land record
// through the portal's guest channel — no subprocess, no login.
// Wallet is charged ONLY when a record is found.
//   GET  /api/land/geo/* · GET /api/land/price?mode=
//   POST /api/land/search · /api/land/scan · /api/land/verify
const landLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const landRoutes = require('./routes/land');
  app.use('/api/land', requireAuth, landLimiter, landRoutes);
  safeLog('[engines] mounted land services at /api/land');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] land services not mounted:', e.message);
}

// ---- Land khatian search (SPEC Phase 1: login-free search +
// summary only; engines/land-khatian/adapter.js over the
// DLRMS public channel). Cascade comes from the EXISTING
// /api/land/geo/* endpoints — no geo routes duplicated here.
// Wallet charged ONLY when >= 1 record is found; summary
// PDF lands on the order → History, like /api/land.
//   GET  /api/land-khatian/price
//   POST /api/land-khatian/search
const landKhatianLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const landKhatianRoutes = require('./routes/land-khatian');
  app.use('/api/land-khatian', requireAuth, landKhatianLimiter, landKhatianRoutes);
  safeLog('[engines] mounted land-khatian at /api/land-khatian');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] land-khatian not mounted:', e.message);
}

// ---- Passport engine (integrated service, 2026-11-13) -------------
// The page was a standalone offline tool (CSP connect-src 'none',
// no backend, Create → download as a local blob, free for anyone
// with the URL). It now calls this route before Create → download.
//   GET  /api/passport/price
//   POST /api/passport/create  { passport_no, idempotency_key? }
// Wallet charged ONLY on a successful Create (price from the
// services table, serial 13; price 0 → free, order still
// recorded). A failure (402/500) blocks the download, so no
// passport is produced unpaid.
const passportLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const passportRoutes = require('./routes/passport');
  app.use('/api/passport', requireAuth, passportLimiter, passportRoutes);
  safeLog('[engines] mounted passport at /api/passport');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] passport not mounted:', e.message);
}

// ---- E-Passport engine (branch of the passport engine,
// 2026-11-17): entering the passport engine offers an MRP /
// e-passport choice; the e-passport branch uses the
// document-data engine logic (user-provided file), integrated
// the same way as MRP: site shell, login gate, charge/order
// via backend, form -> Create -> real PDF.
//   GET  /api/epassport/price
//   POST /api/epassport/create  { passport_no, idempotency_key? }
//   POST /api/epassport/pdf     ?passport_no=&idempotency_key=  (text/html body)
const epassportLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const epassportRoutes = require('./routes/epassport');
  app.use('/api/epassport', requireAuth, epassportLimiter, epassportRoutes);
  safeLog('[engines] mounted epassport at /api/epassport');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] epassport not mounted:', e.message);
}

// ---- Mouza map (SEPARATE engine from land-khatian, 2026-11-04:
// own page, own services row, own fee; preview images served
// only against the completed order that the search created).
//   GET  /api/land-mouza-map/price
//   POST /api/land-mouza-map/search
//   GET  /api/land-mouza-map/preview/:id?order_id=
const landMouzaMapLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const landMouzaMapRoutes = require('./routes/land-mouza-map');
  app.use('/api/land-mouza-map', requireAuth, landMouzaMapLimiter, landMouzaMapRoutes);
  safeLog('[engines] mounted land-mouza-map at /api/land-mouza-map');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] land-mouza-map not mounted:', e.message);
}

// ---- NID Server Copy (portal login + captcha relay, auth + limit) ---
// A completely separate engine from nid-replica: the customer logs
// in with their OWN NID portal (services.nidw.gov.bd/nid-pub) ID +
// password, solves the portal captcha through a relay, and the
// engine builds the NID card PDF from the portal profile + photo
// with the same output logic as the NID card engine. The portal
// password is never stored. Wallet charged ONLY after the card
// PDF has been built.
//   GET  /api/nid-server-copy/price
//   POST /api/nid-server-copy/start   { username, password }
//   POST /api/nid-server-copy/captcha { sessionId, captcha } → jobId
//   POST /api/nid-server-copy/deliver { jobId, kind } → PDF (charged)
const nidServerCopyLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const nidServerCopyEngine = require('../engines/nid-server-copy/index.js');
  nidServerCopyEngine.init({});
  const nidServerCopyRoutes = require('./routes/nid-server-copy');
  app.use('/api/nid-server-copy', requireAuth, nidServerCopyLimiter, nidServerCopyRoutes);
  safeLog('[engines] mounted nid-server-copy at /api/nid-server-copy');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] nid-server-copy not mounted:', e.message);
}

// ---- Auto NID Server Copy (BD-X, separate from portal login) ----
const autoNidLookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: req => String(req.user.id),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
app.use('/api/nid-auto-server-copy', requireAuth, apiLimiter,
  (req, res, next) => req.method === 'POST' ? autoNidLookupLimiter(req, res, next) : next(),
  require('./routes/nid-auto-server-copy'));

const autoTinLookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: req => String(req.user.id),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
app.use('/api/auto-tin', requireAuth, apiLimiter,
  (req, res, next) => req.method === 'POST' ? autoTinLookupLimiter(req, res, next) : next(),
  require('./routes/auto-tin'));

// ---- NID Server Copy Report (upload PDF -> v1+v2 reports, auth + limit) ---
// A separate engine from nid-replica (card) and nid-server-copy
// (portal login -> card): the customer uploads an NID form PDF (or
// an old v1/v2 report); the engine extracts the fields, the customer
// reviews/edits them, and Create builds v1 + v2 server-copy report
// PDFs for ONE charge.
//   GET  /api/nid-server-report/price
//   POST /api/nid-server-report/extract (multipart pdf) → jobId
//   POST /api/nid-server-report/create  { jobId, fields } → charge + order
//   POST /api/nid-server-report/pdf     ?kind=v1|v2&idempotency_key= → PDF
const nidServerReportLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const nidServerReportAdapter = require('../engines/nid-server-report/adapter.js');
  nidServerReportAdapter.init({});
  const nidServerReportRoutes = require('./routes/nid-server-report');
  app.use('/api/nid-server-report', requireAuth, nidServerReportLimiter, nidServerReportRoutes);
  safeLog('[engines] mounted nid-server-report at /api/nid-server-report');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] nid-server-report not mounted:', e.message);
}

// ---- NID Smart Card (upload PDF -> smart card, auth + limit) --------
// A separate engine from nid-replica (old card) and nid-server-report
// (v1/v2 reports): the customer uploads an NID form PDF; the engine
// extracts the fields, the customer reviews/edits them, and Create
// builds the new smart card (front+back, one Letter page, MRZ +
// PDF417 barcode) for ONE charge. v2 template only.
//   GET  /api/nid-smart-card/price
//   POST /api/nid-smart-card/extract (multipart pdf) → jobId
//   POST /api/nid-smart-card/build   { jobId, fields, images } → PDF
//        (single step like nid-replica: build first, charge after
//        a successful build, order + server delivery copy)
const nidSmartCardLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
try {
  const nidSmartCardAdapter = require('../engines/nid-smart-card/adapter.js');
  nidSmartCardAdapter.init({});
  const nidSmartCardRoutes = require('./routes/nid-smart-card');
  app.use('/api/nid-smart-card', requireAuth, nidSmartCardLimiter, nidSmartCardRoutes);
  safeLog('[engines] mounted nid-smart-card at /api/nid-smart-card');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] nid-smart-card not mounted:', e.message);
}

// ---- BDRIS Apply engine (as-is bot, auth + strict limit) -------------
// The engine folder is an as-is copy of Bdris-apply-v2-CLEAN-v23.zip
// (BDRIS Auto-fill Bot v6: Express + Socket.IO + Playwright).
// The adapter (engines/bdris-apply/index.js) spawns it as a subprocess
// on 127.0.0.1:3102 and reverse-proxies /api/bdris-apply/* to it
// (HTTP + WebSocket for Socket.IO). No engine logic is modified.
// Wallet charging (both admin-configurable):
//   POST /api/bdris-apply/charge/submit → service price (services table)
//   POST /api/bdris-apply/charge/pdf    → settings 'bdris_apply.pdf_price'
// Engine deps (VM): cd engines/bdris-apply && npm install
//   (playwright downloads ~170MB browser on first run)
const bdrisApplyLimiter = rateLimit({
  validate: { xForwardedForHeader: false },
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED' },
});
let bdrisApplyAdapter = null;
try {
  bdrisApplyAdapter = require('../engines/bdris-apply/index.js');
  bdrisApplyAdapter.init();
  const bdrisApplyRoutes = require('./routes/bdris-apply');
  // Charge endpoints first (Express tries these before the proxy fallback).
  //   POST /api/bdris-apply/charge/submit, POST /api/bdris-apply/charge/pdf,
  //   GET  /api/bdris-apply/prices
  // Everything else falls through to the engine subprocess proxy.
  // Socket.IO auth is enforced by the engine itself (io.use handshake check in
  // engines/bdris-apply/v2/server.js) — the client sends its JWT in handshake.auth.
  // MUST come before the authenticated routes (Express matches in order)
  app.use('/api/bdris-apply/socket.io', bdrisApplyAdapter.getApp());
  // Signed one-tap original-PDF links (signature = auth; see lib/originalLink).
  app.use('/api/bdris-original-dl', bdrisApplyLimiter, require('./routes/bdris-original-dl'));
  app.use('/api/bdris-apply', requireAuth, bdrisApplyLimiter, bdrisApplyRoutes);
  app.use('/api/bdris-apply', requireAuth, bdrisApplyLimiter, bdrisApplyAdapter.getApp());
  safeLog('[engines] mounted bdris-apply at /api/bdris-apply');
} catch (e) {
  engineMountFailed = true;
  safeLog('[engines] bdris-apply not mounted:', e.message);
}

// ---- User routes (authenticated users) --
const userRoutes = require('./routes/user');
app.use('/api', apiLimiter, userRoutes);

// ---- Web Push routes (subscriptions + VAPID public key) --
const pushRoutes = require('./routes/push');
app.use('/api/push', apiLimiter, pushRoutes);

// ---- Manual service submissions (standalone module) --
const { customerManual, adminManual } = require('./routes/manual');
app.use('/api/manual', apiLimiter, customerManual);
app.use('/api/admin/manual', apiLimiter, adminManual);

// ---- Stored engine delivery copies (certificate / death-final PDFs) --
const { customerEngineJobs, adminEngineJobs } = require('./routes/engine-jobs');
app.use('/api/engine-jobs', apiLimiter, customerEngineJobs);
app.use('/api/admin/engine-jobs', apiLimiter, adminEngineJobs);

// ---- Fallback: branded 404 (API -> JSON, pages -> 404.html) ----
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'NOT_FOUND' });
});
app.get('*', (req, res) => {
  res.status(404).sendFile(path.join(__dirname, '..', 'frontend', '404.html'));
});

// ---- Error handler (never leak internals) --------------------
app.use((err, req, res, next) => {
  safeLog('[api] error:', err.message);
  res.status(500).json({ error: 'INTERNAL_ERROR' });
});

const _httpServer = app.listen(PORT, ...(process.env.ABC_SLOT ? ['127.0.0.1'] : []), () => {
  safeLog(`[abc-authentic] listening on port ${PORT}`);
  // L-5 fix (2026-10-15): hourly purge of dead refresh tokens
  // (expired >7d ago, or revoked >7d ago) — they used to accumulate forever.
  const purgeTokens = async () => {
    try {
      const r = await db.query(
        `DELETE FROM refresh_tokens
         WHERE expires_at < NOW() - INTERVAL '7 days'
            OR (revoked = TRUE AND created_at < NOW() - INTERVAL '7 days')`
      );
      if (r.rowCount) safeLog(`[abc-authentic] purged ${r.rowCount} dead refresh tokens`);
    } catch (e) { safeLog('[abc-authentic] token purge skipped:', e.message); }
  };
  purgeTokens();
  setInterval(purgeTokens, 60 * 60 * 1000).unref();
});
// WebSocket upgrade for bdris-apply engine (Socket.IO)
_httpServer.on('upgrade', (req, socket, head) => {
  try {
    if (bdrisApplyAdapter && bdrisApplyAdapter.handleUpgrade(req, socket, head)) return;
  } catch (e) { /* fall through */ }
  socket.destroy();
});

// ---- Graceful shutdown (#13 service timeout loop, 2026-10-30) ----
// Proven cause: systemd STOP timeouts (TimeoutStopSec was 5s) SIGKILLed
// the cgroup because processes did not exit in 5s. This backend is the
// systemd main process and previously had NO signal handler at all:
// default SIGTERM killed it instantly while adapter children and their
// Playwright browsers were left to the cgroup signal. Now a signal:
// stops accepting work, destroys open sockets, stops both engine
// adapters' children (SIGTERM then SIGKILL, bounded), ends the DB
// pool, and exits — all inside a 20s hard cap (live unit is now
// TimeoutStopSec=30s). A second signal forces immediate exit.
const _openSockets = new Set();
_httpServer.on('connection', (socket) => {
  _openSockets.add(socket);
  socket.on('close', () => _openSockets.delete(socket));
});
let _backendShuttingDown = false;
let _backendHardTimer = null;
async function gracefulShutdown() {
  if (_backendShuttingDown) return;
  _backendShuttingDown = true;
  safeLog('[abc-authentic] shutting down: stop accepting new work');
  try { _httpServer.close(); } catch (e) {}
  try { if (typeof _httpServer.closeAllConnections === 'function') _httpServer.closeAllConnections(); } catch (e) {}
  for (const s of _openSockets) { try { s.destroy(); } catch (e) {} }
  const stops = [];
  if (bdrisApplyAdapter && typeof bdrisApplyAdapter.stop === 'function') stops.push(bdrisApplyAdapter.stop().catch(() => {}));
  if (deathEngine && typeof deathEngine.stop === 'function') stops.push(deathEngine.stop().catch(() => {}));
  if (bdrisEngine && typeof bdrisEngine.stop === 'function') stops.push(bdrisEngine.stop().catch(() => {}));
  await Promise.race([
    Promise.all(stops),
    new Promise((r) => setTimeout(r, 10000)),
  ]);
  try {
    if (db && db.pool && typeof db.pool.end === 'function') {
      await Promise.race([db.pool.end(), new Promise((r) => setTimeout(r, 3000))]);
    }
  } catch (e) {}
  safeLog('[abc-authentic] shutdown complete, exiting');
  process.exit(0);
}
function onBackendSignal() {
  if (_backendHardTimer) { process.exit(0); return; } // second signal: exit now
  _backendHardTimer = setTimeout(() => {
    safeLog('[abc-authentic] shutdown hard timeout, forcing exit');
    process.exit(0);
  }, 20000);
  gracefulShutdown();
}
process.on('SIGTERM', onBackendSignal);
process.on('SIGINT', onBackendSignal);
