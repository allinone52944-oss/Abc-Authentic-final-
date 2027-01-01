const promotions = require('../lib/promotions');
const { validateRates } = require('../../frontend/js/manual-birth-order');
const manualBirthOrder = require('../lib/manualBirthOrder');
const manualSignOrder = require('../../frontend/js/manual-sign-order');
const manualNidCardOrder = require('../../frontend/js/manual-nid-card-order');
// ============================================================
// All In One (Abc Authentic) - Admin routes (Phase 2)
// Mounted at /api/admin with requireAuth + requireAdmin.
// Self-protection: admin CANNOT delete self, CANNOT change own
// role. All sensitive actions logged to activity_log.
// ============================================================
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const db = require('../db');
const { requireAuth, requireAdmin, hashPassword, verifyPassword } = require('../auth');
const { safeLog, orderDocUpload, safeJsonArray } = require('../security');
const wa = require('../utils/whatsapp');
const push = require('../utils/push');
const serviceCredits = require('../lib/serviceCredits');
const { isManualOrderService, serviceAcceptsNewWork, manualDocumentCount } = require('../lib/serviceAvailability');
const { approveRechargeTx } = require('./sms');

// Delivery document uploads: settings-driven via orderDocUpload(db, 'delivery') (H-12).
// Filenames stay random (C-2: never embed req.params.id).

const router = express.Router();
router.use(requireAuth, requireAdmin);

// ---- activity log helper --------------------------------------
async function logActivity(adminId, action, details) {
  try {
    await db.query(
      'INSERT INTO activity_log (admin_id, action, details) VALUES ($1, $2, $3)',
      [adminId, action, JSON.stringify(details || {})]
    );
  } catch (e) { safeLog('[admin] log failed:', e.message); }
}

function pageParams(req) {
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  return { page, limit, offset: (page - 1) * limit };
}

// ============================================================
// USERS
// ============================================================

// GET /api/admin/users?q=&status=&page=
router.get('/users', async (req, res) => {
  try {
    const { page, limit, offset } = pageParams(req);
    const q = (req.query.q || '').trim();
    const status = req.query.status;
    const conds = [];
    const params = [];
    let i = 1;
    if (q) {
      conds.push(`(name ILIKE $${i} OR phone ILIKE $${i} OR email ILIKE $${i})`);
      params.push('%' + q + '%'); i++;
    }
    if (status && ['active', 'disabled', 'blocked', 'pending'].includes(status)) {
      conds.push(`status = $${i++}`); params.push(status);
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const total = await db.query(`SELECT COUNT(*) FROM users ${where}`, params);
    const rows = await db.query(
      `SELECT id, name, phone, whatsapp, email, religion, gender, role,
              balance, status, login_enabled, email_verified, created_at
       FROM users ${where} ORDER BY created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
      [...params, limit, offset]
    );
    res.json({ users: rows.rows, total: parseInt(total.rows[0].count, 10), page, limit });
  } catch (e) {
    safeLog('[admin] users list error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/users/:id (admin fetches single user)
router.get('/users/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const r = await db.query(
      `SELECT id, name, phone, whatsapp, email, religion, gender, role,
              balance, status, login_enabled, email_verified, failed_attempts,
              locked_until, created_at, updated_at
       FROM users WHERE id = $1`, [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    res.json({ user: r.rows[0] });
  } catch (e) {
    safeLog('[admin] user get error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// POST /api/admin/users (admin creates user)
router.post('/users', async (req, res) => {
  try {
    const { name, phone, whatsapp, email, password, religion, role } = req.body || {};
    if (!name || !/^01[3-9]\d{8}$/.test(String(phone || '').trim())) {
      return res.status(400).json({ error: 'INVALID_INPUT' });
    }
    if (!/^01[3-9]\d{8}$/.test(String(whatsapp || '').trim())) {
      return res.status(400).json({ error: 'INVALID_WHATSAPP' });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: 'WEAK_PASSWORD' });
    }
    const r = await db.query('SELECT id FROM users WHERE phone = $1 LIMIT 1', [String(phone).trim()]);
    if (r.rows.length) return res.status(409).json({ error: 'PHONE_TAKEN' });
    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    if (cleanEmail) {
      const er = await db.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [cleanEmail]);
      if (er.rows.length) return res.status(409).json({ error: 'EMAIL_TAKEN' });
    }

    const password_hash = await hashPassword(String(password));
    const ins = await db.query(
      `INSERT INTO users (name, phone, whatsapp, email, password_hash, religion, role, status, email_verified)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'active',TRUE)
       RETURNING id, name, phone, whatsapp, email, religion, role, balance, status, created_at`,
      [String(name).trim(), String(phone).trim(), String(whatsapp).trim(),
       cleanEmail,
       password_hash, religion || 'other', role === 'admin' ? 'admin' : 'user']
    );
    await logActivity(req.user.id, 'user.create', { user_id: ins.rows[0].id, phone });
    res.status(201).json({ user: ins.rows[0] });
  } catch (e) {
    safeLog('[admin] user create error:', e.message);
    // Password strength failure from hashPassword
    if (e.message === 'WEAK_PASSWORD') {
      return res.status(400).json({ error: 'WEAK_PASSWORD' });
    }
    // Return specific error for unique violations
    if (e.code === '23505') {
      if (e.constraint && e.constraint.includes('phone')) return res.status(409).json({ error: 'PHONE_TAKEN' });
      if (e.constraint && e.constraint.includes('email')) return res.status(409).json({ error: 'EMAIL_TAKEN' });
      return res.status(409).json({ error: 'DUPLICATE' });
    }
    res.status(500).json({ error: 'CREATE_FAILED' });
  }
});

// PUT /api/admin/users/:id
router.put('/users/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const { name, phone, email, religion, role, status, login_enabled, balance_adjust, admin_note, balance_note } = req.body || {};
    const noteToLog = admin_note || balance_note || '';

    const cur = await db.query('SELECT * FROM users WHERE id = $1', [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    const target = cur.rows[0];
    const isSelf = target.id === req.user.id;

    // Self-protection: cannot change own role
    if (isSelf && role && role !== target.role) {
      return res.status(403).json({ error: 'ERR_CANNOT_CHANGE_OWN_ROLE' });
    }
    // Self-protection: cannot disable own account
    if (isSelf && (status === 'disabled' || status === 'blocked' || login_enabled === false)) {
      return res.status(403).json({ error: 'ERR_CANNOT_DISABLE_SELF' });
    }
    // H-9 fix (2026-10-15): last-admin guard — অন্য admin-কে demote/disable/delete
    // করলে যদি কোনো সক্রিয় admin না থাকে, action block হবে।
    if (!isSelf && target.role === 'admin') {
      const removesAdmin = (role === 'user') ||
        (status === 'disabled' || status === 'blocked') || (login_enabled === false);
      if (removesAdmin) {
        const c = await db.query(
          `SELECT COUNT(*) AS c FROM users
           WHERE role = 'admin' AND status = 'active' AND login_enabled IS NOT FALSE AND id != $1`,
          [id]
        );
        if (!parseInt(c.rows[0].c, 10)) {
          return res.status(403).json({ error: 'LAST_ADMIN' });
        }
      }
    }

    const sets = [];
    const params = [];
    let i = 1;
    const changes = {};

    if (name !== undefined) { sets.push(`name = $${i++}`); params.push(String(name).trim()); changes.name = name; }
    // L-14 fix (2026-10-15): admin can change a user's phone (login ID),
    // with BD format + uniqueness checks.
    if (phone !== undefined) {
      const ph = String(phone).trim();
      if (!/^01[0-9]{9}$/.test(ph)) return res.status(400).json({ error: 'INVALID_PHONE' });
      const ex = await db.query('SELECT id FROM users WHERE phone = $1 AND id != $2', [ph, id]);
      if (ex.rows.length) return res.status(400).json({ error: 'PHONE_EXISTS' });
      sets.push(`phone = $${i++}`); params.push(ph); changes.phone = ph;
    }
    if (email !== undefined) {
      const em = String(email).trim().toLowerCase();
      // Check email not used by another user
      if (em) {
        const ex = await db.query('SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2', [em, id]);
        if (ex.rows.length) return res.status(400).json({ error: 'EMAIL_EXISTS' });
      }
      sets.push(`email = $${i++}`); params.push(em || null); changes.email = em;
      // Reset verification ONLY when the address actually changes.
      // The edit form always submits the email field, so resetting
      // on mere presence silently un-verified users on any later
      // save — e.g. an admin one-click verify followed by a form
      // save left the user unverified (bug found 2026-10-21,
      // production activity log: verify at 13:18 UTC, flag still
      // false minutes later).
      const curEm = (target.email || '').trim().toLowerCase();
      if (em !== curEm) {
        sets.push(`email_verified = $${i++}`); params.push(false);
        changes.email_verified = false;
      }
    }
    if (religion !== undefined) { sets.push(`religion = $${i++}`); params.push(religion); changes.religion = religion; }
    if (role !== undefined && ['admin', 'user'].includes(role)) {
      sets.push(`role = $${i++}`); params.push(role); changes.role = role;
    }
    if (status !== undefined && ['active', 'disabled', 'blocked', 'pending'].includes(status)) {
      sets.push(`status = $${i++}`); params.push(status); changes.status = status;
    }
    if (login_enabled !== undefined) {
      sets.push(`login_enabled = $${i++}`); params.push(!!login_enabled); changes.login_enabled = !!login_enabled;
    }

    // Balance adjustment (atomic, logged)
    if (balance_adjust !== undefined && Number(balance_adjust) !== 0) {
      const amt = Number(balance_adjust);
      const w = await db.query('SELECT * FROM wallet_apply($1, $2, $3, $4)', [
        id, amt, amt > 0 ? 'bonus' : 'debit', 'admin-adjust-' + Date.now(),
      ]).catch((e) => ({ error: e }));
      if (w.error) {
        return res.status(400).json({ error: w.error.message || 'BALANCE_FAILED' });
      }
      changes.balance_adjust = amt;
    }

    // Per-service price / access overrides
    if (req.body.service_overrides && typeof req.body.service_overrides === 'object') {
      for (const [serviceId, ov] of Object.entries(req.body.service_overrides)) {
        // L-15 fix (2026-10-15): custom_price must be null or >= 0
        let cp = null;
        if (ov.custom_price !== null && ov.custom_price !== undefined) {
          cp = Number(ov.custom_price);
          if (!Number.isFinite(cp) || cp < 0) {
            return res.status(400).json({ error: 'INVALID_CUSTOM_PRICE' });
          }
        }
        await db.query(
          `INSERT INTO user_services (user_id, service_id, custom_price, access_enabled)
           VALUES ($1, $2, $3, COALESCE($4::boolean, (
             SELECT engine_id IS DISTINCT FROM 'abc-engine' FROM services WHERE id = $2
           ), TRUE))
           ON CONFLICT (user_id, service_id)
           DO UPDATE SET custom_price = EXCLUDED.custom_price,
                         access_enabled = COALESCE($4::boolean, user_services.access_enabled)`,
          [id, serviceId, cp, typeof ov.access_enabled === 'boolean' ? ov.access_enabled : null]
        );
        if (ov.access_enabled === false) revokeAccess(id, serviceId);
      }
      changes.service_overrides = Object.keys(req.body.service_overrides).length;
    }

    // Per-user notice
    if (req.body.notice) {
      await db.query('INSERT INTO notices (user_id, title, message) VALUES ($1, $2, $3)',
        [id, req.body.notice.title || 'নোটিশ', req.body.notice.message || '']);
      changes.notice = true;
    }

    if (sets.length) {
      params.push(id);
      await db.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${i}`, params);
    }

    // M-7 fix (2026-10-15): role change → bump token_version + revoke all
    // refresh tokens, so the old role can't be used via refresh anymore
    // (access tokens only live 15 min).
    if (changes.role && changes.role !== target.role) {
      await db.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [id]);
      await db.query('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1', [id]);
    }

    await logActivity(req.user.id, 'user.update', { user_id: id, changes, note: noteToLog || undefined });
    const fresh = await db.query(
      `SELECT id, name, phone, whatsapp, email, religion, role, balance, status,
              login_enabled, created_at FROM users WHERE id = $1`, [id]);
    res.json({ user: fresh.rows[0] });
  } catch (e) {
    safeLog('[admin] user update error:', e.message);
    res.status(500).json({ error: 'UPDATE_FAILED' });
  }
});

// POST /api/admin/users/:id/unblock (admin unblocks login-locked user)
router.post('/users/:id/unblock', async (req, res) => {
  try {
    await db.query(
      'UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = $1',
      [req.params.id]
    );
    await logActivity(req.user.id, 'user.unblock', { user_id: req.params.id });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] unblock error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// POST /api/admin/users/:id/verify-email — admin manually marks email as verified
// (for customers registered by phone where email verification is impractical).
router.post('/users/:id/verify-email', async (req, res) => {
  try {
    const r = await db.query(
      `UPDATE users SET email_verified = TRUE, updated_at = NOW()
       WHERE id = $1 RETURNING id, email_verified`,
      [req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'user.verify_email', { user_id: req.params.id });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] verify-email error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/users/:id/service-overrides — per-service pricing + access
router.get('/users/:id/service-overrides', async (req, res) => {
  try {
    const r = await db.query(
      'SELECT service_id, custom_price, access_enabled FROM user_services WHERE user_id = $1',
      [req.params.id]
    );
    const overrides = {};
    r.rows.forEach(x => { overrides[x.service_id] = x; });
    res.json({ overrides });
  } catch (e) {
    safeLog('[admin] service-overrides error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

const { revokeAccess } = require('../lib/abcEngineAccess');

// PUT /api/admin/users/:id/service-access { service_id, enabled }
router.put('/users/:id/service-access', async (req, res) => {
  try {
    const { service_id, enabled } = req.body || {};
    if (!service_id) return res.status(400).json({ error: 'MISSING_SERVICE' });
    await db.query(
      `INSERT INTO user_services (user_id, service_id, access_enabled)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, service_id)
       DO UPDATE SET access_enabled = EXCLUDED.access_enabled`,
      [req.params.id, service_id, enabled !== false]
    );
    if (enabled === false) revokeAccess(req.params.id, service_id);
    await logActivity(req.user.id, 'user.service_access', { user_id: req.params.id, service_id, enabled });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] service-access error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// PUT /api/admin/users/:id/service-pricing { service_id, custom_price }
router.put('/users/:id/service-pricing', async (req, res) => {
  try {
    const { service_id, custom_price } = req.body || {};
    if (!service_id) return res.status(400).json({ error: 'MISSING_SERVICE' });
    const cp = custom_price === null || custom_price === '' ? null : Number(custom_price);
    if (cp !== null && (isNaN(cp) || cp < 0)) return res.status(400).json({ error: 'INVALID_PRICE' });
    await db.query(
      `INSERT INTO user_services (user_id, service_id, custom_price, access_enabled)
       VALUES ($1, $2, $3, COALESCE((
         SELECT COALESCE(engine_id NOT IN ('nid-auto-server-copy', 'abc-engine'), TRUE) FROM services WHERE id = $2
       ), TRUE))
       ON CONFLICT (user_id, service_id)
       DO UPDATE SET custom_price = EXCLUDED.custom_price`,
      [req.params.id, service_id, cp]
    );
    await logActivity(req.user.id, 'user.service_pricing', { user_id: req.params.id, service_id, custom_price: cp });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] service-pricing error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// POST /api/admin/users/:id/reset-password — generates new random password
router.post('/users/:id/reset-password', async (req, res) => {
  try {
    const crypto = require('crypto');
    const newPw = crypto.randomBytes(4).toString('hex');
    const bcrypt = require('bcryptjs');
    const hash = await bcrypt.hash(newPw, 12);
    await db.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [hash, req.params.id]);
    await logActivity(req.user.id, 'user.reset_password', { user_id: req.params.id });
    res.json({ ok: true, new_password: newPw });
  } catch (e) {
    safeLog('[admin] reset-password error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/users/:id/data — user stats summary
router.get('/users/:id/data', async (req, res) => {
  try {
    const id = req.params.id;
    const [u, o, t] = await Promise.all([
      db.query('SELECT balance FROM users WHERE id = $1', [id]),
      db.query('SELECT COUNT(*) AS c FROM orders WHERE user_id = $1', [id]),
      db.query('SELECT COUNT(*) AS c FROM transactions WHERE user_id = $1', [id]),
    ]);
    res.json({
      balance: u.rows[0] ? Number(u.rows[0].balance) : 0,
      orders: Number(o.rows[0].c), transactions: Number(t.rows[0].c),
    });
  } catch (e) {
    safeLog('[admin] user-data error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// DELETE /api/admin/users/:id?confirm=yes — deletes user + ALL data
router.delete('/users/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (id === req.user.id) {
      return res.status(403).json({ error: 'ERR_CANNOT_DELETE_SELF' });
    }
    if (req.query.confirm !== 'yes') {
      return res.status(400).json({ error: 'CONFIRM_REQUIRED' });
    }
    const cur = await db.query('SELECT id, phone, name, role FROM users WHERE id = $1', [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });

    // H-9 fix (2026-10-15): last-admin guard — শেষ সক্রিয় admin-কে delete করা যাবে না।
    if (cur.rows[0].role === 'admin') {
      const c = await db.query(
        `SELECT COUNT(*) AS c FROM users
         WHERE role = 'admin' AND status = 'active' AND login_enabled IS NOT FALSE AND id != $1`,
        [id]
      );
      if (!parseInt(c.rows[0].c, 10)) {
        return res.status(403).json({ error: 'LAST_ADMIN' });
      }
    }

    // Count what will be deleted (for the log)
    const counts = await db.query(
      `SELECT (SELECT COUNT(*) FROM orders WHERE user_id = $1) AS orders,
              (SELECT COUNT(*) FROM transactions WHERE user_id = $1) AS transactions,
              (SELECT COUNT(*) FROM coupons WHERE user_id = $1) AS coupons,
              (SELECT COUNT(*) FROM notices WHERE user_id = $1) AS notices,
              (SELECT COUNT(*) FROM chat_messages WHERE user_id = $1) AS chat`,
      [id]
    );

    // M-13 fix (2026-10-15): collect uploaded document files BEFORE the DB
    // cascade deletes the rows — then remove them from disk too.
    let docFiles = [];
    try {
      const dr = await db.query('SELECT documents FROM orders WHERE user_id = $1', [id]);
      for (const row of dr.rows) {
        const docs = safeJsonArray(row.documents);
        for (const d of docs) {
          if (d && (d.path || d.filename)) docFiles.push(d.path || d.filename);
        }
      }
    } catch (e) { safeLog('[admin] doc list skipped:', e.message); }

    // ON DELETE CASCADE handles: user_services, orders, transactions
    // (user_id), notices(user_id), chat_messages, refresh_tokens.
    // But three columns reference users WITHOUT any ON DELETE action
    // in schema.sql, so a plain DELETE fails with an FK violation
    // (surfaced only as generic DELETE_FAILED) whenever any of them
    // points at this user — clear them first:
    //  - transactions.admin_id: user approved a transaction → NULL
    //    (the transaction itself stays; same SET NULL pattern as
    //    order_status_history.admin_id elsewhere).
    //  - activity_log.admin_id: user did admin work → NULL (log stays).
    //  - coupons.user_id: a personal coupon must NOT become NULL,
    //    because NULL means "any user" — delete the personal coupon
    //    with the user instead (its count was taken above for the log).
    await db.query('UPDATE transactions SET admin_id = NULL WHERE admin_id = $1', [id]);
    await db.query('UPDATE activity_log SET admin_id = NULL WHERE admin_id = $1', [id]);
    await db.query('DELETE FROM coupons WHERE user_id = $1', [id]);
    await db.query('DELETE FROM users WHERE id = $1', [id]);

    // Delete the collected files from disk (uploads dir only — safety).
    let filesDeleted = 0;
    try {
      const path = require('path');
      const UP = '/opt/all-in-one-abc-authentic/uploads/orders';
      for (const f of docFiles) {
        const abs = path.resolve(UP, path.basename(String(f)));
        if (abs.startsWith(UP + path.sep) && fs.existsSync(abs)) {
          fs.unlinkSync(abs);
          filesDeleted++;
        }
      }
    } catch (e) { safeLog('[admin] doc file cleanup skipped:', e.message); }

    await logActivity(req.user.id, 'user.delete', {
      user_id: id, phone: cur.rows[0].phone, name: cur.rows[0].name,
      deleted: counts.rows[0], files_deleted: filesDeleted,
    });
    res.json({ ok: true, deleted: counts.rows[0] });
  } catch (e) {
    safeLog('[admin] user delete error:', e.message);
    res.status(500).json({ error: 'DELETE_FAILED' });
  }
});

// ============================================================
// ORDERS
// ============================================================

// GET /api/admin/orders?status=&q=&page=
router.get('/orders', async (req, res) => {
  try {
    const { page, limit, offset } = pageParams(req);
    const conds = [];
    const params = [];
    let i = 1;
    if (req.query.status) { conds.push(`o.status = $${i++}`); params.push(req.query.status); }
    if (req.query.q) {
      // Admin-order fix (2026-11-03): the list shows "#<first 8 of id>"
      // but search never matched it. CAST to text so an order number
      // (full id or its first 8 chars) finds the order.
      // P2 (2026-11-03): phone search is digit-only + 01/880
      // equivalent — spaces/dashes never block it, and a 01… query
      // matches a stored 8801… number (and vice versa), because the
      // stored digits always contain the local form as a substring
      // (880 + 171… contains 0171… from index 2).
      const qRaw = req.query.q.trim();
      const qDigits = qRaw.replace(/\D/g, '');
      let phoneClause = '';
      if (qDigits) {
        phoneClause = ` OR regexp_replace(u.phone, '[^0-9]', '', 'g') LIKE $${i}`;
        params.push('%' + qDigits + '%'); i++;
      }
      conds.push(`(u.name ILIKE $${i} OR u.phone ILIKE $${i} OR s.name ILIKE $${i} OR s.name_bn ILIKE $${i} OR CAST(o.id AS TEXT) ILIKE $${i}${phoneClause})`);
      params.push('%' + qRaw + '%'); i++;
    }
    if (req.query.type) {
      if (req.query.type === 'manual') {
        conds.push(`(s.type = 'manual' OR (o.data::text LIKE '%_manual_form%'))`);
      } else if (req.query.type === 'auto') {
        conds.push(`(s.type != 'manual' AND NOT (o.data::text LIKE '%_manual_form%'))`);
      }
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const total = await db.query(
      `SELECT COUNT(*) FROM orders o JOIN users u ON u.id = o.user_id
       JOIN services s ON s.id = o.service_id ${where}`, params);
    const rows = await db.query(
      `SELECT o.*, u.name AS user_name, u.phone AS user_phone,
              s.name AS service_name, ${manualBirthOrder.displayNameSql} AS service_name_bn,
              s.type AS service_type, s.engine_id AS service_engine,
              (SELECT amount FROM transactions
                WHERE user_id = o.user_id AND trxid = 'refund-' || o.id::text
                  AND status = 'approved' LIMIT 1) AS refund_balance,
              (SELECT created_at FROM transactions
                WHERE user_id = o.user_id AND trxid = 'refund-' || o.id::text
                  AND status = 'approved' LIMIT 1) AS refund_at
       FROM orders o JOIN users u ON u.id = o.user_id
       JOIN services s ON s.id = o.service_id
       ${where} ORDER BY o.created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
      [...params, limit, offset]);
    res.json({ orders: rows.rows, total: parseInt(total.rows[0].count, 10), page, limit });
  } catch (e) {
    safeLog('[admin] orders list error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// ============================================================
// UNIFIED SERVICES (sidebar-unified-orders)
// ============================================================
// GET /api/admin/unified-services?type=&status=&q=&page=&limit=
// The single order section: one date-DESC list merging three
// sources — orders rows, engine_jobs instant-delivery records,
// and bdris_applications application rows. Auth + pagination
// style mirror GET /api/admin/orders above (pageParams).
//
// kind: 'order' | 'delivery' | 'application', plus the Bengali
// kind_label ('অর্ডার' | 'ডেলিভারি' | 'আবেদন') for display.
// NO dedupe is ever applied: a verification may legitimately
// appear as both an order row and a delivery row — the kind
// labels make that clear instead of hiding rows.
//
// Type rule is the orders list's rule, verbatim:
//   manual: service type 'manual' OR order data contains
//           '_manual_form' — orders only; delivery and
//           application rows are excluded from this view.
//   auto:   service type != 'manual' AND order data does NOT
//           contain '_manual_form' — plus ALL delivery and
//           application rows (they are instant-delivery /
//           application records, not manual submissions).
//   absent / '' / anything else: all three sources, no type
//   condition (same as the orders list ignoring unknown types).
//
// Status applies to ORDER rows only. In সব/অটো views, delivery
// and application rows always show regardless of ?status= — no
// status mapping is invented for them (they carry status null).
//
// User search (q) mirrors the orders list: user name / phone
// ILIKE, plus the digit-only phone equivalence (a 01… query
// matches a stored 8801… number and vice versa, because the
// stored digits contain the local form as a substring), plus
// service names. Per source the search also covers that
// source's own identifiers (order id, delivery ref_no /
// subject name, application ack_no / applicant name), the
// same coverage its standalone admin tab already had.
//
// userTotal: only when q is non-empty and resolves to a user
// (name / phone match in the users table; a service-name-only
// match yields null). Kept-money definition, extended from
// the per-user manual summary to all types: COUNT + SUM(price)
// over that user's orders with status completed/delivered
// ONLY. Delivery and application rows have no price column
// and contribute 0, so a row appearing twice (order +
// delivery) is never double-counted. When the user has no
// completed/delivered order, the object still returns with
// service_count 0 and total_money 0. A name that matches
// several users resolves to the full-phone match first
// (stored digits equal the query digits, or equal to them
// with the 880 prefix), else the first name in alphabetical
// order.
//
// Response: { rows, total, page, pages, userTotal }
//   rows: [{ kind, kind_label, id, service_label, user_name,
//            user_phone, created_at (ISO), price, status }]
//   price: order price for order rows, 0 otherwise.
//   status: order status for order rows, null otherwise.
//   Order rows also carry service_type, service_engine,
//   is_manual, refund_balance and refund_at (same columns as
//   GET /api/admin/orders) for the list badge + refund line.
//   Delivery/application rows carry none of those.
//   total: sum of the per-source counts (before pagination,
//          after filters). Rows are merged in JS and sliced
//          for the page, so the page boundary is exact
//          across sources. This reads the full filtered set
//          per source (no per-source LIMIT) — correct for a
//          merged page, at the cost of a wider read on very
//          large tables; acceptable for an admin list, and
//          noted here rather than hidden behind a cap that
//          would silently break total/pages.
//   service_label: Bengali service name where available, else
//          the engine/service id. Orders: s.name_bn, else
//          s.name, else engine_id, else service id. Delivery
//          rows: the engine's Bengali label (same map as
//          routes/engine-jobs.js SERVICE_LABELS), else the
//          engine_id. Application rows: 'জন্ম নিবন্ধন আবেদন'
//          (the label the bdris-apply engine itself uses
//          when it notifies the customer).
// This endpoint is READ-ONLY. It touches no notification,
// charge, refund, or delete logic, and GET /api/admin/orders
// stays completely untouched.
const UNIFIED_DELIVERY_LABELS = { 'birth-final': 'জন্ম সনদ যাচাই', 'death-final': 'মৃত্যু সনদ যাচাই', 'passport': 'পাসপোর্ট ইঞ্জিন', 'epassport': 'ই-পাসপোর্ট ইঞ্জিন' };
const UNIFIED_APPLICATION_LABEL = 'জন্ম নিবন্ধন আবেদন';

function unifiedIso(v) {
  try {
    if (v === null || v === undefined || v === '') return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  } catch (_) { return null; }
}

router.get('/unified-services', async (req, res) => {
  try {
    const { page, limit, offset } = pageParams(req);
    const type = (req.query.type || '').trim();
    const status = (req.query.status || '').trim();
    const qRaw = (req.query.q || '').trim();
    const qDigits = qRaw.replace(/\D/g, '');
    const isManual = type === 'manual';
    const isAuto = type === 'auto';

    // ---- shared user-search fragment (orders-list approach) ----
    // Returns { clause, params } for one source's WHERE, using
    // param indexes starting at `i`. `textCols` are the ILIKE
    // columns for this source; the digit-only phone clause is
    // appended for the user-phone column `phoneCol`.
    function userSearch(i, textCols, phoneCol) {
      if (!qRaw) return { clause: '', params: [], next: i };
      const params = ['%' + qRaw + '%'];
      // NOTE: textCols are interpolated column names from this
      // file only, never from the request — values stay params.
      let clause = '(' + textCols.map((c) => `${c} ILIKE $${i}`).join(' OR ') + ')';
      if (qDigits) {
        clause += ` OR regexp_replace(${phoneCol}, '[^0-9]', '', 'g') LIKE $${i + 1}`;
        params.push('%' + qDigits + '%');
        return { clause, params, next: i + 2 };
      }
      return { clause, params, next: i + 1 };
    }

    // ---- orders source ----
    // Audit #67 — each source below is capped at offset+limit rows.
    // The merge takes the newest offset+limit rows across sources,
    // and a row outside its own source's top offset+limit can never
    // be inside the merged top offset+limit (offset+limit newer rows
    // of its own source stand ahead of it) — so the page is
    // identical, without pulling whole tables into memory.
    let orderRows = [];
    let orderCount = 0;
    {
      const conds = [];
      const params = [];
      let i = 1;
      if (status) { conds.push(`o.status = $${i++}`); params.push(status); }
      if (qRaw) {
        const s = userSearch(i,
          ['u.name', 'u.phone', 's.name', 's.name_bn', 'CAST(o.id AS TEXT)'], 'u.phone');
        conds.push(s.clause); params.push(...s.params); i = s.next;
      }
      if (isManual) conds.push(`(s.type = 'manual' OR (o.data::text LIKE '%_manual_form%'))`);
      else if (isAuto) conds.push(`(s.type != 'manual' AND NOT (o.data::text LIKE '%_manual_form%'))`);
      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      const totalR = await db.query(
        `SELECT COUNT(*) FROM orders o JOIN users u ON u.id = o.user_id
         JOIN services s ON s.id = o.service_id ${where}`, params);
      orderCount = parseInt(totalR.rows[0] && totalR.rows[0].count, 10) || 0;
// Audit #67 — cap the source at offset+limit rows (see note above).
      params.push(offset + limit);
      const r = await db.query(
        `SELECT o.id, o.created_at, o.price, o.status,
                u.name AS user_name, u.phone AS user_phone,
                s.id AS service_id, s.engine_id AS service_engine,
                s.name AS service_name, ${manualBirthOrder.displayNameSql} AS service_name_bn,
                s.type AS service_type,
                (s.type = 'manual' OR o.data::text LIKE '%_manual_form%') AS is_manual,
                (SELECT amount FROM transactions
                  WHERE user_id = o.user_id AND trxid = 'refund-' || o.id::text
                    AND status = 'approved' LIMIT 1) AS refund_balance,
                (SELECT created_at FROM transactions
                  WHERE user_id = o.user_id AND trxid = 'refund-' || o.id::text
                    AND status = 'approved' LIMIT 1) AS refund_at
         FROM orders o JOIN users u ON u.id = o.user_id
         JOIN services s ON s.id = o.service_id
         ${where} ORDER BY o.created_at DESC LIMIT $${params.length}`, params);
      orderRows = (r.rows || []).map((row) => ({
        kind: 'order',
        kind_label: 'অর্ডার',
        id: row.id,
        service_label: row.service_name_bn || row.service_name || row.service_engine || row.service_id || '',
        user_name: row.user_name,
        user_phone: row.user_phone,
        created_at: unifiedIso(row.created_at),
        price: Number(row.price) || 0,
        status: row.status || null,
        // List-display fields restored from GET /api/admin/orders
        // (manual/auto badge + refund line). Order rows only —
        // delivery/application rows carry no such fields.
        service_type: row.service_type || null,
        service_engine: row.service_engine || null,
        is_manual: row.is_manual === true,
        refund_balance: (row.refund_balance === null || row.refund_balance === undefined)
          ? null : Number(row.refund_balance),
        refund_at: unifiedIso(row.refund_at),
      }));
    }

    // ---- instant-delivery source (engine_jobs) ----
    // Skipped entirely in the manual view. No status filter
    // is applied here, whatever ?status= says.
    let deliveryRows = [];
    let deliveryCount = 0;
    if (!isManual) {
      const conds = [];
      const params = [];
      let i = 1;
      if (qRaw) {
        const s = userSearch(i,
          ['u.name', 'u.phone', 'j.subject_name', 'j.ref_no', 'j.engine_id', 'CAST(j.id AS TEXT)'], 'u.phone');
        conds.push(s.clause); params.push(...s.params); i = s.next;
      }
      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      const totalR = await db.query(
        `SELECT COUNT(*) FROM engine_jobs j JOIN users u ON u.id = j.user_id ${where}`, params);
      deliveryCount = parseInt(totalR.rows[0] && totalR.rows[0].count, 10) || 0;
// Audit #67 — cap the source at offset+limit rows (see note above).
      params.push(offset + limit);
      const r = await db.query(
        `SELECT j.id, j.created_at, j.engine_id, j.outcome,
                u.name AS user_name, u.phone AS user_phone
         FROM engine_jobs j JOIN users u ON u.id = j.user_id
         ${where} ORDER BY j.created_at DESC LIMIT $${params.length}`, params);
      deliveryRows = (r.rows || []).map((row) => ({
        kind: 'delivery',
        kind_label: 'ডেলিভারি',
        id: row.id,
        service_label: UNIFIED_DELIVERY_LABELS[row.engine_id] || row.engine_id || '',
        user_name: row.user_name,
        user_phone: row.user_phone,
        created_at: unifiedIso(row.created_at),
        price: 0,
        status: null,
        // Order processing: an engine result is an auto-completed
        // order — no admin step. Same stored file the customer got.
        auto_status: row.outcome === 'failed' ? 'failed' : 'completed',
        file_url: '/api/admin/engine-jobs/' + row.id + '/file',
      }));
    }

    // ---- application source (bdris_applications) ----
    // Skipped entirely in the manual view. No status filter
    // is applied here, whatever ?status= says.
    let applicationRows = [];
    let applicationCount = 0;
    if (!isManual) {
      const conds = [];
      const params = [];
      let i = 1;
      if (qRaw) {
        const s = userSearch(i,
          ['u.name', 'u.phone', 'a.applicant_name', 'a.ack_no', 'CAST(a.id AS TEXT)'], 'u.phone');
        conds.push(s.clause); params.push(...s.params); i = s.next;
      }
      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      const totalR = await db.query(
        `SELECT COUNT(*) FROM bdris_applications a JOIN users u ON u.id = a.user_id ${where}`, params);
      applicationCount = parseInt(totalR.rows[0] && totalR.rows[0].count, 10) || 0;
// Audit #67 — cap the source at offset+limit rows (see note above).
      params.push(offset + limit);
      const r = await db.query(
        `SELECT a.id, a.created_at, a.ack_no, a.applicant_name,
                u.name AS user_name, u.phone AS user_phone
         FROM bdris_applications a JOIN users u ON u.id = a.user_id
         ${where} ORDER BY a.created_at DESC LIMIT $${params.length}`, params);
      applicationRows = (r.rows || []).map((row) => ({
        kind: 'application',
        kind_label: 'আবেদন',
        id: row.id,
        service_label: UNIFIED_APPLICATION_LABEL,
        user_name: row.user_name,
        user_phone: row.user_phone,
        created_at: unifiedIso(row.created_at),
        price: 0,
        status: null,
      }));
    }

    // ---- merge, date DESC (stable: ties keep source order
    // orders, then deliveries, then applications), paginate ----
    const total = orderCount + deliveryCount + applicationCount;
    const merged = [...orderRows, ...deliveryRows, ...applicationRows]
      .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    const pages = Math.ceil(total / limit);
    const rows = merged.slice(offset, offset + limit);

    // ---- per-user kept-money summary (q only) ----
    let userTotal = null;
    if (qRaw) {
      const uParams = ['%' + qRaw + '%'];
      let uWhere = `(u.name ILIKE $1 OR u.phone ILIKE $1)`;
      let uOrder = 'u.name ASC';
      if (qDigits) {
        // $2 = LIKE pattern for substring digit match,
        // $3 = bare digits for exact-phone-first ranking.
        uWhere += ` OR regexp_replace(u.phone, '[^0-9]', '', 'g') LIKE $2`;
        uParams.push('%' + qDigits + '%', qDigits);
        uOrder = `CASE WHEN regexp_replace(u.phone, '[^0-9]', '', 'g') IN ($3, '880' || $3) THEN 0 ELSE 1 END, u.name ASC`;
      }
      const cand = await db.query(
        `SELECT u.id, u.name, u.phone FROM users u WHERE ${uWhere} ORDER BY ${uOrder} LIMIT 1`, uParams);
      if (cand.rows && cand.rows.length) {
        const user = cand.rows[0];
        const sum = await db.query(
          `SELECT COUNT(*) AS service_count, COALESCE(SUM(o.price), 0) AS total_money
           FROM orders o WHERE o.user_id = $1 AND o.status IN ('completed', 'delivered')`,
          [user.id]);
        const s = (sum.rows && sum.rows[0]) || {};
        userTotal = {
          user_name: user.name,
          user_phone: user.phone,
          service_count: parseInt(s.service_count, 10) || 0,
          total_money: Number(s.total_money) || 0,
        };
      }
    }

    res.json({ rows, total, page, pages, userTotal });
  } catch (e) {
    safeLog('[admin] unified services error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/manual-user-summary — read-only per-user manual
// summary for the manual-centric orders tab (P3 redesign). No
// charge, transaction or order logic lives here: it only counts.
// Definition: ONLY completed/delivered manual orders count, both
// for the order count and the money sum. Refunded orders are out
// (a refunded order has left completed/delivered status), as are
// new/pending/processing/failed/cancelled orders. "Manual" is the
// same rule as ?type=manual on the orders list (service type
// manual, or a submitted manual form in the order data). Top 50
// by total money; total_users + has_more stay honest about
// users beyond the list.
router.get('/manual-user-summary', async (req, res) => {
  try {
    const manualWhere = `(s.type = 'manual' OR (o.data::text LIKE '%_manual_form%')) AND o.status IN ('completed', 'delivered')`;
    const totalR = await db.query(
      `SELECT COUNT(*) AS total_users FROM (SELECT u.id FROM orders o JOIN users u ON u.id = o.user_id JOIN services s ON s.id = o.service_id WHERE ${manualWhere} GROUP BY u.id) t`);
    const r = await db.query(
      `SELECT u.id AS user_id, u.name AS user_name, u.phone AS user_phone,
              COUNT(*) AS manual_order_count, COALESCE(SUM(o.price), 0) AS manual_total
         FROM orders o JOIN users u ON u.id = o.user_id
         JOIN services s ON s.id = o.service_id
        WHERE ${manualWhere}
        GROUP BY u.id, u.name, u.phone
        ORDER BY manual_total DESC, manual_order_count DESC
        LIMIT 50`);
    const totalUsers = parseInt(totalR.rows[0] && totalR.rows[0].total_users, 10) || 0;
    const summary = (r.rows || []).map(row => ({
      user_id: row.user_id,
      user_name: row.user_name,
      user_phone: row.user_phone,
      manual_order_count: Number(row.manual_order_count) || 0,
      manual_total: Number(row.manual_total) || 0
    }));
    res.json({ summary, total_users: totalUsers, shown: summary.length, has_more: totalUsers > summary.length });
  } catch (e) { safeLog('[admin] manual user summary error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// PUT /api/admin/orders/:id/status
const ORDER_STATUSES = ['new', 'pending', 'processing', 'completed', 'delivered', 'failed', 'cancelled', 'refunded'];
// H-1 fix (2026-10-15): allowed status transitions — any→any no longer permitted.
// Terminal states: cancelled, refunded. failed → pending allows retry.
const ORDER_TRANSITIONS = {
  new: ['pending', 'processing', 'cancelled'],
  pending: ['processing', 'cancelled', 'failed'],
  processing: ['completed', 'failed', 'cancelled'],
  completed: ['delivered', 'refunded'],
  delivered: ['refunded'],
  // Auto-refund policy (2026-11-03, revised same night):
  // cancelling or failing an order refunds it AT ONCE, inside the
  // same transaction — no separate refund step, no delete needed.
  // The map below is KEPT for old rows only: pre-auto-refund
  // cancelled/failed rows (no refund tx) can still be refunded by
  // hand, and pre-auto-refund failed rows can still retry via
  // pending. The REAL control is the hasPriorRefund guard in the
  // status endpoint: once an approved refund-<id> transaction
  // exists, NO path credits the order again, and a refunded
  // failed order can no longer retry (a new order is needed).
  // NO backfill: old cancelled/failed rows are NOT batch-refunded;
  // auto-refund fires only on a NEW transition, exactly once.
  failed: ['pending', 'refunded'],
  cancelled: ['refunded'],
  refunded: [],
};

// Admin-order fix (2026-11-03): has this order an admin-uploaded
// delivery file? Only then may a "download the file" sentence be
// sent to the customer. orders.documents is JSONB in production
// (parsed array) or a JSON string in older rows/mocks.
function orderHasDeliveryFile(order) {
  const docs = safeJsonArray(order && order.documents);
  return docs.some((d) => d && d.uploaded_by === 'admin');
}

// Strict auto-refund guard (2026-11-03): has this order ALREADY
// been refunded? Every refund at price > 0 leaves an approved
// refund-<id> transaction row — including credit-only refunds,
// whose balance leg is a 0-amount wallet_apply marker (see
// lib/serviceCredits refundOrderPrice). Price-0 orders never get
// a marker, but they also never moved money, so nothing needs
// guarding there. Callers: status endpoint (manual refund +
// failed→pending + auto-refund credit skip) and order delete.
async function hasPriorRefund(client, order) {
  const r = await client.query(
    `SELECT 1 FROM transactions
      WHERE user_id = $1 AND trxid = $2 AND status = 'approved' LIMIT 1`,
    [order.user_id, 'refund-' + order.id]
  );
  return r.rows.length > 0;
}

// P1 premium gaps (2026-11-03): read-only refund display. The
// approved refund-<id> transaction row proves money came back and
// carries the balance part + time; the credit part is rebuilt from
// the SAME charge ledger refundOrderPrice used (reconstructChargeSplit
// — no new calculation, no write). Returns null when no refund row
// exists, so callers never invent a refund.
async function refundInfoForOrder(client, order) {
  const tx = await client.query(
    `SELECT amount, created_at FROM transactions
      WHERE user_id = $1 AND trxid = $2 AND status = 'approved' LIMIT 1`,
    [order.user_id, 'refund-' + order.id]
  );
  if (!tx.rows.length) return null;
  const balancePart = Number(tx.rows[0].amount) || 0;
  let creditPart = 0;
  try {
    const split = await serviceCredits.reconstructChargeSplit(client, order.user_id, order);
    if (split) creditPart = Number(split.creditPart) || 0;
  } catch (_) { /* display only: balance part + time still stand */ }
  return {
    refunded: true,
    balancePart,
    creditPart,
    total: Math.round((balancePart + creditPart) * 100) / 100,
    refundedAt: tx.rows[0].created_at,
  };
}

// GET /api/admin/orders/:id — single order + refund summary (additive;
// the list endpoint stays the source for tables, this is for detail).
router.get('/orders/:id', async (req, res) => {
  try {
    const r = await db.query(
      `SELECT o.*, u.name AS user_name, u.phone AS user_phone,
              s.name AS service_name, ${manualBirthOrder.displayNameSql} AS service_name_bn,
              s.type AS service_type, s.engine_id AS service_engine,
              s.fields_required AS service_fields, s.manual_birth_gender, s.manual_order_kind
       FROM orders o JOIN users u ON u.id = o.user_id
       JOIN services s ON s.id = o.service_id
       WHERE o.id = $1`,
      [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    const order = r.rows[0];
    if (order.manual_birth_gender) order.service_fields = manualBirthOrder.fields;
    if (order.manual_order_kind === 'nid_sign_copy') {
      order.service_fields = [...manualSignOrder.fields, ...manualSignOrder.addressFields];
    }
    if (order.manual_order_kind === 'nid_card') {
      order.service_fields = [...manualNidCardOrder.fields, ...manualNidCardOrder.legacyFields];
    }
    let refund = null;
    try { refund = await refundInfoForOrder(db, order); } catch (_) { refund = null; }
    res.json({ order, refund });
  } catch (e) {
    safeLog('[admin] order detail error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/orders/:id/refund-preview — READ-ONLY cancel/fail/
// refund preview. Reuses reconstructChargeSplit (the refund's own
// split logic) with the same whole-price-to-balance fallback as
// refundOrderPrice; it writes nothing and moves no money.
router.get('/orders/:id/refund-preview', async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    const order = r.rows[0];
    const price = Math.round((Number(order.price) || 0) * 100) / 100;
    if (!(price > 0)) {
      return res.json({ order_id: order.id, price, refundable: false, alreadyRefunded: false, balancePart: 0, creditPart: 0, total: 0 });
    }
    if (await hasPriorRefund(db, order)) {
      let refund = null;
      try { refund = await refundInfoForOrder(db, order); } catch (_) { refund = null; }
      return res.json({ order_id: order.id, price, refundable: false, alreadyRefunded: true, balancePart: refund ? refund.balancePart : 0, creditPart: refund ? refund.creditPart : 0, total: refund ? refund.total : 0, refundedAt: refund ? refund.refundedAt : null });
    }
    let balancePart = price;
    let creditPart = 0;
    try {
      const split = await serviceCredits.reconstructChargeSplit(db, order.user_id, order);
      if (split) { creditPart = Number(split.creditPart) || 0; balancePart = Number(split.balancePart); }
    } catch (_) { /* fallback: whole price to balance, as refundOrderPrice does */ }
    res.json({ order_id: order.id, price, refundable: true, alreadyRefunded: false, balancePart, creditPart, total: Math.round((balancePart + creditPart) * 100) / 100 });
  } catch (e) {
    safeLog('[admin] refund preview error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// One-line refund sentence for failed/cancelled push notices
// (WhatsApp builds the same line from opts in utils/whatsapp.js).
// Only parts that actually moved are named; price 0 → ''.
function autoRefundSentence(split, price) {
  if (!split || !split.refunded || !(Number(price) > 0)) return '';
  const credit = Number(split.creditPart) || 0;
  const balance = (split.balancePart !== undefined && split.balancePart !== null)
    ? Number(split.balancePart) : Number(price);
  if (credit > 0 && balance > 0) return `৳${balance} আপনার ওয়ালেটে এবং ৳${credit} ওই সেবার ক্রেডিটে ফেরত দেওয়া হয়েছে।`;
  if (credit > 0) return `৳${credit} ওই সেবার ক্রেডিটে ফেরত দেওয়া হয়েছে।`;
  if (balance > 0) return `৳${balance} আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।`;
  return '';
}
router.put('/orders/:id/status', async (req, res) => {
  try {
    // P2 (2026-11-03): cancel_reason is the customer-facing cancel
    // reason, sent explicitly by the admin UI's cancel prompt. It is
    // deliberately separate from admin_note (internal only): the
    // notification carries the reason, never the internal note.
    const { status, admin_note, cancel_reason } = req.body || {};
    const reason = (cancel_reason !== undefined && cancel_reason !== null &&
      String(cancel_reason).trim() !== '')
      ? String(cancel_reason).trim().slice(0, 500) : null;
    if (!ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'INVALID_STATUS' });
    }
    // Admin note length cap mirrors the manual PUT (manual.js:281).
    const note = (admin_note === undefined || admin_note === null || admin_note === '')
      ? null : String(admin_note).slice(0, 2000);

    // Admin-order fix (2026-11-03): the whole transition runs inside
    // ONE transaction, on a row locked with SELECT ... FOR UPDATE.
    // The old code read-then-wrote in separate queries with no status
    // guard, so two admins racing could write a backwards transition
    // (e.g. completed → failed), and a failed refund was swallowed
    // while the order still flipped to refunded. Now: the transition
    // is validated against the LOCKED row, the UPDATE repeats the
    // guard (WHERE id AND status = from, rowCount checked), and the
    // history row + refund share the transaction. A refund failure
    // (other than DUPLICATE_TRANSACTION, which means the money
    // already landed once) rolls everything back: no status change,
    // no 200 + refunded lie — the admin gets a 500 and can retry.
    let result;
    try {
      result = await db.withTransaction(async (client) => {
        const cur = await client.query(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (!cur.rows.length) {
          const e = new Error('NOT_FOUND'); e.statusCode = 404; throw e;
        }
        const from = cur.rows[0].status;
        if (from === status) {
          // Same status: a note edit may change admin_note, but
          // nothing else moves — no UPDATE at all when there is no
          // new note (updated_at must not creep), no history row,
          // and NO notification (a note save must never re-notify).
          if (note === null || note === cur.rows[0].admin_note) {
            return { order: cur.rows[0], from, changed: false, noteChanged: false, refunded: false };
          }
          const upd = await client.query(
            'UPDATE orders SET admin_note = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
            [note, req.params.id]
          );
          return { order: upd.rows[0], from, changed: false, noteChanged: true, refunded: false };
        }
        // Strict guard: an already-refunded order must NEVER be
        // credited again, and a refunded failed order must NOT
        // retry (its money is already back — a new order is
        // needed). This runs BEFORE the transition check so the
        // admin gets ALREADY_REFUNDED, not a misleading
        // INVALID_TRANSITION, and before any UPDATE so nothing
        // moves on a blocked request.
        if (status === 'refunded' || (from === 'failed' && status === 'pending')) {
          if (await hasPriorRefund(client, cur.rows[0])) {
            const e = new Error('ALREADY_REFUNDED'); e.statusCode = 400; throw e;
          }
        }
        if (!(ORDER_TRANSITIONS[from] || []).includes(status)) {
          const e = new Error('INVALID_TRANSITION');
          e.statusCode = 400; e.from = from; e.allowed = ORDER_TRANSITIONS[from] || [];
          throw e;
        }
        const r = await client.query(
          // Audit #28 — the cancel reason is STORED now, not just
          // notified: the old UPDATE dropped it, so after the
          // notification the reason was gone. Only a cancelled /
          // failed transition stores one (a reason on any other
          // transition is ignored); COALESCE keeps an earlier
          // reason when a later transition carries none.
          `UPDATE orders SET status = $1, admin_note = COALESCE($2, admin_note),
           cancel_reason = COALESCE($3, cancel_reason), updated_at = NOW()
           WHERE id = $4 AND status = $5 RETURNING *`,
          [status, note, (status === 'cancelled' || status === 'failed') ? reason : null, req.params.id, from]
        );
        if (r.rows.length !== 1) {
          const e = new Error('STALE_WRITE'); e.statusCode = 409; throw e;
        }
        // Refund: proportional (locked credit back to service_credits,
        // balance part back to the wallet) via lib/serviceCredits.
        // Throws on real failure → whole transaction rolls back.
        // Auto-refund (2026-11-03): cancelling/failing refunds IN
        // THIS transaction — price 0 is a no-op inside
        // refundOrderPrice (no refund writes). If a prior refund
        // tx exists (legacy/manual edge: money already back), the
        // CREDIT IS SKIPPED, never doubled — but the status change
        // itself still goes through (the admin's cancel/fail action
        // is legitimate even when the money already moved).
        let refundSplit = null;
        let autoRefunded = false;
        let priorRefund = false;
        if (status === 'refunded') {
          refundSplit = await serviceCredits.refundOrderPrice(client, r.rows[0], 'refund');
        } else if (status === 'cancelled' || status === 'failed') {
          if (await hasPriorRefund(client, r.rows[0])) {
            refundSplit = null;
            priorRefund = true;
          } else {
            refundSplit = await serviceCredits.refundOrderPrice(client, r.rows[0], 'refund');
            autoRefunded = !!(refundSplit && refundSplit.refunded);
          }
        }
        // Audit #28 — store the actual refund split on the order,
        // so the status page can show the wallet/credit breakdown
        // instead of claiming the full price went to the wallet.
        // (A prior refund leaves the stored split untouched: the
        // money already moved under the old rows.)
        if (refundSplit && refundSplit.refunded) {
          await client.query(
            'UPDATE orders SET refund_balance = $1, refund_credit = $2 WHERE id = $3',
            [refundSplit.balancePart || 0, refundSplit.creditPart || 0, req.params.id]
          );
        }
        // Status history (H-1) — inside the transaction now, so a
        // status change can never exist without its timeline row.
        // P2 (2026-11-03): the history note is NEVER the admin's
        // free-text note. Code inspection found no separate
        // "system message" string is written anywhere — the only
        // value ever inserted here was admin_note itself — so the
        // history row now carries just the transition (from/to,
        // admin, time), which IS the system record. The admin's
        // free text stays only in orders.admin_note (admin eyes
        // only); the customer history endpoint no longer returns a
        // note column at all, so even old rows cannot leak.
        await client.query(
          `INSERT INTO order_status_history (order_id, from_status, to_status, admin_id, note)
           VALUES ($1, $2, $3, $4, NULL)`,
          [req.params.id, from, status, req.user.id]
        );
        return { order: r.rows[0], from, changed: true,
          noteChanged: r.rows[0].admin_note !== cur.rows[0].admin_note,
          refunded: status === 'refunded', refundSplit, autoRefunded, priorRefund };
      });
    } catch (e) {
      if (e.statusCode) {
        const body = { error: e.message };
        if (e.from !== undefined) { body.from = e.from; body.allowed = e.allowed; }
        return res.status(e.statusCode).json(body);
      }
      throw e;
    }

    await logActivity(req.user.id, 'order.status', {
      order_id: req.params.id, from: result.from, status, admin_note: note,
    });

    // Customer notifications AFTER commit, and ONLY on a real
    // transition (changed === true). WhatsApp + a web push to the
    // customer's own devices (async, non-blocking, never breaks
    // the response). The push matters while WhatsApp templates
    // are pending: it is free, instant and window-independent.
    if (result.changed) {
      const order = result.order;
      const hasFile = orderHasDeliveryFile(order);
      if (status === 'completed') {
        wa.notifyOrderCompleted(db, order, { hasDeliveryFile: hasFile }).catch(() => {});
        push.notifyUser(db, order.user_id, '✅ অর্ডার সম্পন্ন!',
          hasFile
            ? 'আপনার অর্ডারটি সম্পন্ন হয়েছে — ডেলিভারি ফাইলটি ইতিহাস থেকে ডাউনলোড করতে পারবেন।'
            : 'আপনার অর্ডারটি সম্পন্ন হয়েছে।',
          '/orders.html').catch(() => {});
      } else if (status === 'delivered') {
        // Delivered has its OWN message now — completed's text must
        // not be reused here, or one delivery notifies "completed"
        // twice (once per step of the smart transition).
        wa.notifyOrderDelivered(db, order, { hasDeliveryFile: hasFile }).catch(() => {});
        push.notifyUser(db, order.user_id, '📦 অর্ডার ডেলিভার্ড!',
          hasFile
            ? 'আপনার অর্ডারটি ডেলিভার্ড হয়েছে — ডেলিভারি ফাইলটি ইতিহাস থেকে ডাউনলোড করতে পারবেন।'
            : 'আপনার অর্ডারটি ডেলিভার্ড হয়েছে।',
          '/orders.html').catch(() => {});
      } else if (status === 'failed') {
        // ONE message, not two: the failed notice itself carries
        // the auto-refund line (no separate refund notice).
        const split = result.refundSplit || {};
        const sentence = autoRefundSentence(result.refundSplit, order.price);
        wa.notifyOrderFailed(db, order, {
          creditPart: split.creditPart || 0, balancePart: split.balancePart,
          refunded: result.autoRefunded,
        }).catch(() => {});
        push.notifyUser(db, order.user_id, '❌ অর্ডার সম্পন্ন হয়নি',
          'দুঃখিত — আপনার অর্ডারটি সম্পন্ন করা যায়নি।' + (sentence ? ' ' + sentence : ''),
          '/orders.html').catch(() => {});
      } else if (status === 'cancelled') {
        const split = result.refundSplit || {};
        const sentence = autoRefundSentence(result.refundSplit, order.price);
        wa.notifyOrderCancelled(db, order, {
          creditPart: split.creditPart || 0, balancePart: split.balancePart,
          refunded: result.autoRefunded,
          cancelReason: reason,
        }).catch(() => {});
        push.notifyUser(db, order.user_id, 'অর্ডার বাতিল হয়েছে',
          'আপনার অর্ডারটি বাতিল করা হয়েছে।' +
            (reason ? ' কারণ: ' + reason : '') +
            (sentence ? ' ' + sentence : ''),
          '/orders.html').catch(() => {});
      } else if (status === 'refunded') {
        const split = result.refundSplit || {};
        wa.notifyOrderRefunded(db, order, {
          creditPart: split.creditPart || 0, balancePart: split.balancePart,
        }).catch(() => {});
        let refundText;
        if ((split.creditPart || 0) > 0 && (split.balancePart || 0) > 0) {
          refundText = `৳${split.balancePart} আপনার ওয়ালেটে এবং ৳${split.creditPart} ওই সেবার ক্রেডিটে ফেরত দেওয়া হয়েছে।`;
        } else if ((split.creditPart || 0) > 0) {
          refundText = `৳${split.creditPart} ওই সেবার ক্রেডিটে ফেরত দেওয়া হয়েছে।`;
        } else {
          refundText = `৳${Number(order.price) || 0} আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।`;
        }
        push.notifyUser(db, order.user_id, '↩️ অর্ডার রিফান্ড হয়েছে',
          refundText, '/orders.html').catch(() => {});
      }
    }

    // P1 premium gaps: additive refund fields only — the money math
    // above is untouched; the UI shows the ACTUAL split, not a guess.
    const rs = result.refundSplit;
    const refundOut = rs
      ? { refunded: !!rs.refunded, balancePart: Number(rs.balancePart) || 0, creditPart: Number(rs.creditPart) || 0, total: Math.round(((Number(rs.balancePart) || 0) + (Number(rs.creditPart) || 0)) * 100) / 100 }
      : (result.priorRefund ? { alreadyRefunded: true } : null);
    // P2 (2026-11-03): the UI must not claim a note save succeeded
    // when nothing changed (e.g. an empty save, which under the
    // long-standing null-means-absent rule writes nothing). changed
    // = a real status transition; noteChanged = admin_note moved.
    res.json({ order: result.order, refunded: result.refunded, refund: refundOut, refundedAlready: !!result.priorRefund,
      changed: result.changed, noteChanged: result.noteChanged });
  } catch (e) {
    safeLog('[admin] order status error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// NOTE (merge P1+P2): the second GET /admin/orders/:id defined by P2
// was removed — the P1 route above is a superset (same list-row
// shape + additive refund summary), so P2's single-order fallback
// (saveAdminNote / toast-open) works unchanged against it.

// ---- BDRIS applications (auto service) ---------------------------
// Submitted birth-registration applications from ALL customers
// (recorded by POST /api/bdris-apply/applications). The owner asked
// that everything a customer does — auto or manual — reaches the
// admin, and that the admin can delete it.
router.get('/bdris-applications', async (req, res) => {
  try {
    // Orders-page split (2026-11-03): optional q filter (name/phone/ack)
    // for the standalone BDRIS tab. LIMIT 200 and delete unchanged.
    const q = (req.query.q || '').trim();
    const where = q ? `WHERE (a.applicant_name ILIKE $1 OR u.name ILIKE $1 OR u.phone ILIKE $1 OR a.ack_no ILIKE $1)` : '';
    const params = q ? ['%' + q + '%'] : [];
    const r = await db.query(
      `SELECT a.id, a.ack_no, a.applicant_name, a.created_at,
              a.status, a.failure_reason,
              u.name AS user_name, u.phone AS user_phone
         FROM bdris_applications a
         JOIN users u ON u.id = a.user_id
        ${where}
        ORDER BY a.created_at DESC LIMIT 200`, params);
    res.json({ ok: true, applications: r.rows });
  } catch (e) { safeLog('[admin] bdris applications error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.delete('/bdris-applications/:id', async (req, res) => {
  try {
    const r = await db.query('DELETE FROM bdris_applications WHERE id = $1 RETURNING ack_no', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'bdris_application.delete', { ack_no: r.rows[0].ack_no });
    res.json({ ok: true });
  } catch (e) { safeLog('[admin] bdris application delete error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// DELETE /api/admin/orders/:id?confirm=yes&refund=yes|no — permanently
// delete order (with optional refund). confirm=yes is REQUIRED, like
// user delete (?confirm=yes → 400 CONFIRM_REQUIRED): the API itself
// must not let a bare DELETE wipe a paid order, whatever the UI does.
router.delete('/orders/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (req.query.confirm !== 'yes') {
      return res.status(400).json({ error: 'CONFIRM_REQUIRED' });
    }
    const refundRequested = req.query.refund === 'yes';

    // Admin-order fix (2026-11-03): refund + delete share ONE
    // transaction on the locked row. The old code credited the
    // refund (or silently failed to) and then deleted the row
    // anyway — a failed refund left no order to retry against.
    // Now a real refund failure (DUPLICATE excepted: the money
    // already landed once) aborts the whole thing: the row survives
    // and the admin gets a 500, so the refund can be retried.
    let result;
    try {
      result = await db.withTransaction(async (client) => {
        const cur = await client.query(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
        if (!cur.rows.length) {
          const e = new Error('NOT_FOUND'); e.statusCode = 404; throw e;
        }
        const order = cur.rows[0];
        let refunded = false;
        let refundAlready = false;
        let refundSplit = null;
        let refundMessage = null;
        // B5 (2026-11-03): an ALREADY-refunded order deleted with
        // refund=yes must not report a bare "refunded: false" —
        // that reads as "no refund happened" with no reason. Two
        // already-refunded shapes exist: status 'refunded' (the
        // old code skipped the refund block entirely for these
        // rows, so refunded came back false with no explanation)
        // and a prior refund-<id> transaction (cancel/fail
        // auto-refund or hand refund, on a still-open status).
        // Both delete the row, credit NOTHING twice, and answer
        // refundedAlready: true plus an understandable message —
        // the cancelled auto-refund branch's shape. No second
        // notification fires for these rows (see below).
        if (refundRequested && order.status === 'refunded') {
          refunded = true;
          refundAlready = true;
          refundMessage = 'এই অর্ডারটি আগেই রিফান্ড করা হয়েছে — নতুন করে কোনো টাকা ফেরত দেওয়া হয়নি।';
        } else if (refundRequested && Number(order.price) > 0) {
          // Strict guard (2026-11-03): an order with an approved
          // refund-<id> transaction — auto-refunded on cancel/fail
          // or refunded by hand — is NEVER credited again, not
          // even by delete-with-refund. The row is still deleted,
          // and the response says the money was ALREADY refunded
          // (refundedAlready) instead of pretending a fresh refund
          // just happened. No backfill is involved: this only
          // guards the single row being deleted.
          if (await hasPriorRefund(client, order)) {
            refunded = true;
            refundAlready = true;
            refundMessage = 'এই অর্ডারের টাকা আগেই ফেরত দেওয়া হয়েছে — নতুন করে কোনো টাকা ফেরত দেওয়া হয়নি।';
          } else {
            const r = await serviceCredits.refundOrderPrice(client, order, 'refund-del');
            refunded = r.refunded;
            refundSplit = r;
          }
        }
        // Collect uploaded documents before deleting order row
        const docFiles = [];
        for (const d of safeJsonArray(order.documents)) {
          if (d && (d.filename || d.path)) docFiles.push(d.filename || d.path);
        }
        // Delete order row (cascades order_status_history, chat_messages, support_messages)
        await client.query('DELETE FROM orders WHERE id = $1', [id]);
        return {
          user_id: order.user_id, price: order.price, status: order.status,
          refunded, refundAlready, refundSplit, refundMessage, docFiles,
        };
      });
    } catch (e) {
      if (e.statusCode) return res.status(e.statusCode).json({ error: e.message });
      throw e;
    }

    // Clean up physical uploaded files from disk safely (after commit)
    try {
      const path = require('path');
      const UP = '/opt/all-in-one-abc-authentic/uploads/orders';
      for (const f of result.docFiles) {
        const full = path.resolve(UP, path.basename(f));
        if (full.startsWith(UP) && fs.existsSync(full)) {
          fs.unlinkSync(full);
        }
      }
    } catch (e) {
      safeLog('[admin] order file delete skipped:', e.message);
    }

    // Refund notification BEFORE the record is gone from the admin's
    // view — the customer must hear about money that just moved.
    // NOT for already-refunded rows: that customer was already
    // told at auto-refund/manual-refund time; a second notice
    // would claim money that did not move now.
    if (result.refunded && !result.refundAlready) {
      const split = result.refundSplit || {};
      wa.notifyOrderRefunded(db,
        { id, user_id: result.user_id, price: result.price },
        { creditPart: split.creditPart || 0, balancePart: split.balancePart }).catch(() => {});
      // C4 (2026-11-03): delete-with-refund push carries the
      // wallet/credit split like the status-refund push does —
      // the old flat "৳X ফেরত দেওয়া হয়েছে" hid where the
      // money went. Same sentence builder as the status path,
      // with the old flat text only as a fallback when no split
      // was recorded (split-less refund must never push empty).
      const refundSentence = autoRefundSentence(result.refundSplit, result.price)
        || `৳${Number(result.price) || 0} ফেরত দেওয়া হয়েছে।`;
      push.notifyUser(db, result.user_id, '↩️ অর্ডার রিফান্ড হয়েছে',
        refundSentence, '/orders.html').catch(() => {});
    }

    await logActivity(req.user.id, 'order.delete', {
      order_id: id,
      user_id: result.user_id,
      price: result.price,
      status: result.status,
      refunded: result.refunded,
      refundedAlready: result.refundAlready,
    });

    const ds = result.refundSplit;
    res.json({ ok: true, deleted_id: id, refunded: result.refunded, refundedAlready: result.refundAlready,
      ...(result.refundMessage ? { refundMessage: result.refundMessage } : {}),
      refund: ds ? { refunded: !!ds.refunded, balancePart: Number(ds.balancePart) || 0, creditPart: Number(ds.creditPart) || 0, total: Math.round(((Number(ds.balancePart) || 0) + (Number(ds.creditPart) || 0)) * 100) / 100 } : (result.refundAlready ? { alreadyRefunded: true } : null) });
  } catch (e) {
    safeLog('[admin] order delete error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/orders/:id/history — status transition timeline (H-1)
router.get('/orders/:id/history', async (req, res) => {
  try {
    const r = await db.query(
      `SELECT h.*, u.name AS admin_name FROM order_status_history h
       LEFT JOIN users u ON u.id = h.admin_id
       WHERE h.order_id = $1 ORDER BY h.created_at ASC`,
      [req.params.id]
    );
    res.json({ history: r.rows });
  } catch (e) {
    safeLog('[admin] order history error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/storage - List uploaded files by user
router.get('/storage', async (req, res) => {
  try {
    const dir = '/opt/all-in-one-abc-authentic/uploads/orders';
    if (!fs.existsSync(dir)) return res.json({ files: [] });
    const files = fs.readdirSync(dir);
    const out = [];
    for (const f of files) {
      const fp = path.join(dir, f);
      const st = fs.statSync(fp);
      // Parse orderId from filename: delivery-<orderId>-<timestamp>.<ext>
      const m = f.match(/^delivery-(.+?)-\d+\./);
      let userPhone = '', orderId = '';
      if (m) {
        orderId = m[1];
        const or = await db.query('SELECT user_id FROM orders WHERE id=$1', [orderId]).catch(() => ({ rows: [] }));
        if (or.rows.length) {
          const ur = await db.query('SELECT phone FROM users WHERE id=$1', [or.rows[0].user_id]).catch(() => ({ rows: [] }));
          if (ur.rows.length) userPhone = ur.rows[0].phone;
        }
      }
      out.push({ filename: f, size: st.size, size_kb: Math.round(st.size / 1024), mtime: st.mtime, user_phone: userPhone, order_id: orderId });
    }
    out.sort((a, b) => b.size - a.size);
    res.json({ files: out });
  } catch (e) { safeLog('[admin] storage list error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// DELETE /api/admin/storage/:filename - Delete uploaded file
router.delete('/storage/:filename', async (req, res) => {
  try {
    const fn = path.basename(req.params.filename);
    const fp = path.join('/opt/all-in-one-abc-authentic/uploads/orders', fn);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: 'NOT_FOUND' });
    fs.unlinkSync(fp);
    await logActivity(req.user.id, 'storage.delete', { filename: fn });
    res.json({ ok: true });
  } catch (e) { safeLog('[admin] storage delete error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// GET /api/admin/storage/:filename/download - Download uploaded file
router.get('/storage/:filename/download', async (req, res) => {
  try {
    const fn = path.basename(req.params.filename);
    const fp = path.join('/opt/all-in-one-abc-authentic/uploads/orders', fn);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: 'NOT_FOUND' });
    res.download(fp, fn);
  } catch (e) { safeLog('[admin] storage download error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// DELETE /api/admin/storage - Delete ALL uploaded files
router.delete('/storage', async (req, res) => {
  try {
    const dir = '/opt/all-in-one-abc-authentic/uploads/orders';
    if (!fs.existsSync(dir)) return res.json({ ok: true, deleted: 0 });
    const files = fs.readdirSync(dir);
    let count = 0;
    files.forEach(f => {
      try { fs.unlinkSync(path.join(dir, f)); count++; } catch (e) {}
    });
    await logActivity(req.user.id, 'storage.delete_all', { count });
    res.json({ ok: true, deleted: count });
  } catch (e) { safeLog('[admin] storage delete-all error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// ---- Order support messages (Phase 3) --------------------------
// POST /api/admin/orders/:id/support-message { message, template_key? }
const SUPPORT_TEMPLATES = [
  { key: 'network',   emoji: '🌐', bn: 'নেটওয়ার্ক সমস্যার কারণে একটু দেরি হচ্ছে, অনুগ্রহ করে অপেক্ষা করুন' },
  { key: 'processing', emoji: '⏰', bn: 'আপনার অর্ডারটি প্রসেসিং-এ আছে, আরো ৩০ মিনিট সময় লাগতে পারে' },
  { key: 'verifying',  emoji: '📄', bn: 'ডকুমেন্ট যাচাই চলছে, শীঘ্রই আপডেট পাবেন' },
  { key: 'done',       emoji: '✅', bn: 'আপনার অর্ডার সম্পন্ন! ডাউনলোড করুন' },
  { key: 'failed',     emoji: '❌', bn: 'দুঃখিত, এই অর্ডারে সমস্যা হয়েছে। সাপোর্টে যোগাযোগ করুন' },
  { key: 'paid',       emoji: '💰', bn: 'পেমেন্ট পেয়েছি, অর্ডার প্রসেসিং শুরু হয়েছে' },
];

router.get('/support-templates', async (req, res) => {
  res.json({ templates: SUPPORT_TEMPLATES });
});

// Admin upload delivery document
router.post('/orders/:id/delivery-docs', orderDocUpload(db, 'delivery'), async (req, res) => {
  // The multer middleware already wrote the file to disk before this
  // handler runs — every rejection below must unlink it again, or
  // rejected uploads pile up as orphans (the manual delivery handler
  // already does this on 404; the order handler did not).
  const unlinkUpload = () => {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
  };
  try {
    const orderId = req.params.id;
    if (!req.file) return res.status(400).json({ error: 'NO_FILE' });
    // Lost-update fix: read-modify-write of orders.documents now runs on
    // the row locked FOR UPDATE, so two uploads at once (double click,
    // two admins) both land instead of the later one erasing the earlier.
    const outcome = await db.withTransaction(async (client) => {
      const ord = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!ord.rows.length) return { code: 404, error: 'NOT_FOUND' };
      const cur = ord.rows[0];
      // A cancelled/refunded/failed order must not receive new delivery
      // files — the customer could download a "delivery" after the money
      // came back. Checked on the locked row, so a concurrent cancel wins.
      if (['cancelled', 'refunded', 'failed'].includes(cur.status)) {
        return { code: 400, error: 'INVALID_STATUS', status: cur.status };
      }
      const list = safeJsonArray(cur.documents);
      list.push({
        type: req.body.doc_type || 'delivery',
        filename: req.file.filename,
        originalname: req.file.originalname,
        path: req.file.path,
        uploaded_at: new Date().toISOString(),
        uploaded_by: 'admin'
      });
      await client.query('UPDATE orders SET documents=$1 WHERE id=$2', [JSON.stringify(list), orderId]);
      return { order: cur };
    });
    if (outcome.error) {
      unlinkUpload();
      const body = { error: outcome.error };
      if (outcome.status) body.status = outcome.status;
      return res.status(outcome.code).json(body);
    }
    const order = outcome.order;
    // P2 (2026-11-03) + B4 (2026-11-03): a file added to an
    // ALREADY-completed or ALREADY-delivered order must tell the
    // customer — otherwise they never look again. This cannot
    // double with the first-delivery message: the first-delivery
    // path uploads while the order is still processing (or
    // completed, before the delivered step) and notifies via the
    // delivered transition afterwards; this branch fires only
    // when the order is already completed/delivered at upload
    // time. Notify failures never fail the upload itself.
    if (order.status === 'completed' || order.status === 'delivered') {
      wa.notifyDeliveryFileAdded(db, order).catch(() => {});
      push.notifyUser(db, order.user_id, '📎 নতুন ডেলিভারি ফাইল যোগ হয়েছে',
        order.status === 'completed'
          ? 'আপনার সম্পন্ন অর্ডারে একটি নতুন ফাইল যোগ করা হয়েছে — ইতিহাস থেকে ডাউনলোড করতে পারবেন।'
          : 'আপনার ডেলিভার্ড অর্ডারে একটি নতুন ফাইল যোগ করা হয়েছে — ইতিহাস থেকে ডাউনলোড করতে পারবেন।',
        '/history.html').catch(() => {});
    }
    res.json({ ok: true, filename: req.file.filename });
  } catch (e) {
    unlinkUpload();
    res.status(500).json({ error: e.message });
  }
});

// GET /api/admin/orders/:id/documents/:filename — admin download (no owner check)
router.get('/orders/:id/documents/:filename', async (req, res) => {
  try {
    const orderId = req.params.id;
    const fn = require('path').basename(req.params.filename);
    const ord = await db.query('SELECT documents FROM orders WHERE id=$1', [orderId]);
    if (!ord.rows.length) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
    const docs = safeJsonArray(ord.rows[0].documents);
    const doc = docs.find(d => typeof d?.filename === 'string' && require('path').basename(d.filename) === fn);
    if (!doc) return res.status(404).json({ error: 'DOCUMENT_NOT_FOUND' });
    if (doc.storage === 'auto-nid-report') return res.status(403).json({ error: 'PRIVATE_CUSTOMER_REPORT' });
    const fp = require('path').join('/opt/all-in-one-abc-authentic/uploads/orders', fn);
    const fs = require('fs');
    if (!fs.existsSync(fp)) return res.status(404).json({ error: 'FILE_MISSING' });
    res.download(fp, doc.originalname || fn);
  } catch (e) {
    safeLog('[admin] order document download error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/sms/secret — get SMS webhook secret (admin only)
// L-1 fix (2026-10-15): masked by default (last 4 chars). Full reveal needs
// POST with the admin's current password. Rotation via SMS_WEBHOOK_SECRET env.
router.get('/sms/secret', async (req, res) => {
  try {
    const secret = process.env.SMS_WEBHOOK_SECRET || '';
    const masked = secret.length > 4 ? '••••' + secret.slice(-4) : (secret ? '••••' : '');
    res.json({ ok: true, secret: masked, configured: !!secret });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
router.post('/sms/secret/reveal', async (req, res) => {
  try {
    const pw = req.body && req.body.admin_password;
    if (!pw) return res.status(403).json({ error: 'WRONG_PASSWORD' });
    const ur = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!ur.rows.length || !(await verifyPassword(String(pw), ur.rows[0].password_hash))) {
      return res.status(403).json({ error: 'WRONG_PASSWORD' });
    }
    await logActivity(req.user.id, 'sms.secret_reveal', {});
    res.json({ ok: true, secret: process.env.SMS_WEBHOOK_SECRET || '' });
  } catch (e) {
    safeLog('[admin] sms secret reveal error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.post('/orders/:id/support-message', async (req, res) => {
  try {
    const { message, template_key } = req.body || {};
    const msg = String(message || '').trim();
    if (!msg || msg.length > 500) {
      return res.status(400).json({ error: 'INVALID_MESSAGE' });
    }
    const o = await db.query('SELECT id FROM orders WHERE id = $1', [req.params.id]);
    if (!o.rows.length) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });

    const r = await db.query(
      `INSERT INTO order_support_messages (order_id, admin_id, template_key, message)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, req.user.id, template_key || null, msg]
    );
    await logActivity(req.user.id, 'order.support_message', {
      order_id: req.params.id, message: msg.slice(0, 100),
    });
    try {
      const uq = await db.query('SELECT user_id FROM orders WHERE id = $1', [req.params.id]);
      if (uq.rows.length && uq.rows[0].user_id) {
        push.notifyUser(db, uq.rows[0].user_id, '💬 সাপোর্ট থেকে নতুন মেসেজ!', msg, '/orders.html').catch(() => {});
      }
    } catch (e) { /* fire-and-forget safe */ }
    res.status(201).json({ message: r.rows[0] });
  } catch (e) {
    safeLog('[admin] support message error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

router.get('/orders/:id/support-messages', async (req, res) => {
  try {
    const rows = await db.query(
      `SELECT m.*, u.name AS admin_name FROM order_support_messages m
       LEFT JOIN users u ON u.id = m.admin_id
       WHERE m.order_id = $1 ORDER BY m.created_at DESC LIMIT 20`,
      [req.params.id]
    );
    res.json({ messages: rows.rows });
  } catch (e) {
    safeLog('[admin] support messages list error:', e.message);
    return res.status(500).json({ error: 'FAILED' });
  }
});

// ============================================================
// SERVICES
// ============================================================

router.get('/services', async (req, res) => {
  try {
    const rows = await db.query(
      `SELECT s.*, sc.name AS category_name, sc.name_bn AS category_name_bn, sc.icon AS category_icon
       FROM services s LEFT JOIN service_categories sc ON sc.id = s.category_id
       WHERE COALESCE(s.engine_id, '') NOT IN ('cell-location', 'cid-location', 'land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map', 'nid-server-copy')
       ORDER BY s.serial ASC, s.created_at ASC`);
    const services = rows.rows.map(service => isManualOrderService(service)
      ? { ...service, orders_open: service.status === 'active' && serviceAcceptsNewWork(service) }
      : service);
    const male = services.find(service => manualBirthOrder.applies(service) && service.manual_birth_gender === 'male');
    const female = services.find(service => manualBirthOrder.applies(service) && service.manual_birth_gender === 'female');
    res.json({ services: req.query.view === 'catalog' && male && female
      ? services.filter(service => service.id !== female.id).map(service => service.id === male.id
        ? { ...service, name: manualBirthOrder.catalogName, name_bn: manualBirthOrder.catalogName,
            birth_options: { male, female } }
        : service)
      : services });
  } catch (e) {
    safeLog('[admin] services list error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.post('/services', async (req, res) => {
  try {
    const { name, name_bn, type, price, documents_required, fields_required, schedule, rules_text, engine_id, category_id, manual_instructions, manual_sample, manual_doc_count } = req.body || {};
    if (['cell-location', 'cid-location', 'land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map', 'nid-server-copy'].includes(engine_id)) return res.status(400).json({ error: 'SERVICE_RETIRED' });
    if (!name || String(name).trim().length < 2) return res.status(400).json({ error: 'INVALID_NAME' });
    if (!['manual', 'automated'].includes(type)) return res.status(400).json({ error: 'INVALID_TYPE' });
    const catId = await resolveCategoryId(category_id);
    if (catId === false) return res.status(400).json({ error: 'INVALID_CATEGORY' });
    const docCount = manualDocumentCount(manual_doc_count);
    const maxSerial = await db.query('SELECT COALESCE(MAX(serial), -1) + 1 AS s FROM services');
    const r = await db.query(
      `INSERT INTO services (name, name_bn, category_id, type, price, serial, documents_required,
                             fields_required, schedule, rules_text, engine_id,
                             manual_instructions, manual_sample, manual_doc_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [String(name).trim(), name_bn || null, catId, type, Number(price) || 0,
       Number(maxSerial.rows[0].s),
       JSON.stringify(documents_required || []),
       JSON.stringify(fields_required || []),
       JSON.stringify(schedule || {}),
       rules_text || null, engine_id || null,
       manual_instructions || null, manual_sample || null, docCount]
    );
    await logActivity(req.user.id, 'service.create', { service_id: r.rows[0].id, name });
    res.status(201).json({ service: r.rows[0] });
  } catch (e) {
    safeLog('[admin] service create error:', e.message);
    res.status(500).json({ error: 'CREATE_FAILED' });
  }
});

// PUT /api/admin/services/reorder { order: [id1, id2, ...] }
// NOTE: must be registered BEFORE '/services/:id', otherwise Express
// matches 'reorder' as :id and this handler becomes dead code.
router.put('/services/reorder', async (req, res) => {
  try {
    const { order } = req.body || {};
    if (!Array.isArray(order)) return res.status(400).json({ error: 'INVALID_ORDER' });
    await db.withTransaction(async (client) => {
      for (let idx = 0; idx < order.length; idx++) {
        await client.query('UPDATE services SET serial = $1 WHERE id = $2', [idx, order[idx]]);
      }
    });
    await logActivity(req.user.id, 'service.reorder', { count: order.length });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] reorder error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// PUT /api/admin/services/:id/display { featured?, show_on_dashboard? }
// Dashboard presentation only — never touches price, access or status.
router.put('/services/:id/display', async (req, res) => {
  try {
    const b = req.body || {};
    const f = typeof b.featured === 'boolean' ? b.featured : null;
    const d = typeof b.show_on_dashboard === 'boolean' ? b.show_on_dashboard : null;
    if (f === null && d === null) return res.status(400).json({ error: 'NOTHING_TO_UPDATE' });
    const r = await db.query(
      `UPDATE services SET featured = COALESCE($1, featured),
              show_on_dashboard = COALESCE($2, show_on_dashboard), updated_at = NOW()
        WHERE id = $3 RETURNING id, featured, show_on_dashboard`, [f, d, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'service.display', { service_id: req.params.id, featured: f, show_on_dashboard: d });
    res.json({ service: r.rows[0] });
  } catch (e) {
    safeLog('[admin] service display error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.put('/services/:id/order-availability', async (req, res) => {
  const open = req.body?.open;
  if (typeof open !== 'boolean') return res.status(400).json({ error: 'INVALID_ORDER_AVAILABILITY' });
  try {
    const r = await db.query(
      `UPDATE services
          SET schedule = jsonb_set(
                CASE WHEN jsonb_typeof(schedule) = 'object' THEN schedule ELSE '{}'::jsonb END,
                '{order_intake_open}', to_jsonb($1::boolean)),
              status = CASE WHEN $1::boolean THEN 'active' ELSE status END,
              updated_at = NOW()
        WHERE id = $2 AND type = 'manual' AND NULLIF(BTRIM(engine_id), '') IS NULL
          AND (status = 'active' OR ($1::boolean AND status = 'disabled'))
        RETURNING id, status, schedule`, [open, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'MANUAL_SERVICE_NOT_FOUND' });
    await logActivity(req.user.id, 'service.order_availability', { service_id: req.params.id, open });
    res.json({ service: r.rows[0] });
  } catch (e) {
    safeLog('[admin] order availability error:', e.message);
    res.status(500).json({ error: 'UPDATE_FAILED' });
  }
});

router.put('/services/:id/birth-options', async (req, res) => {
  try {
    const options = req.body?.options;
    const rates = validateRates(options?.female?.rates);
    const validOption = option => option && typeof option.price === 'number'
      && validateRates({ range: option.price })
      && (option.open === null || typeof option.open === 'boolean')
      && Number.isInteger(option.doc_count) && option.doc_count >= 0 && option.doc_count <= 6
      && Array.isArray(option.documents);
    if (!rates || !validOption(options?.male) || !validOption(options?.female)) {
      return res.status(400).json({ error: 'INVALID_BIRTH_OPTIONS' });
    }
    const found = await db.withTransaction(async client => {
      const { rows } = await client.query(
        "SELECT id, manual_birth_gender FROM services WHERE manual_birth_gender IN ('male','female') AND type='manual' AND NULLIF(BTRIM(engine_id), '') IS NULL ORDER BY id FOR UPDATE"
      );
      if (rows.length !== 2 || !rows.some(row => row.id === req.params.id && row.manual_birth_gender === 'male')) return false;
      for (const row of rows) {
        const option = options[row.manual_birth_gender];
        await client.query(
          `UPDATE services SET price=$1, documents_required=$2, manual_doc_count=$3,
             schedule=CASE WHEN $4::boolean IS NULL THEN schedule ELSE
               jsonb_set(CASE WHEN jsonb_typeof(schedule)='object' THEN schedule ELSE '{}'::jsonb END,
                 '{order_intake_open}', to_jsonb($4::boolean)) END,
             status=CASE WHEN $4::boolean THEN 'active' ELSE status END,
             manual_birth_rates=COALESCE($5::jsonb, manual_birth_rates), updated_at=NOW()
           WHERE id=$6`,
          [option.price, JSON.stringify(option.documents), option.doc_count, option.open,
            row.manual_birth_gender === 'female' ? JSON.stringify(rates) : null, row.id]
        );
      }
      return true;
    });
    if (!found) return res.status(404).json({ error: 'BIRTH_OPTIONS_NOT_FOUND' });
    await logActivity(req.user.id, 'service.birth_options', { service_id:req.params.id });
    res.json({ ok:true });
  } catch (e) {
    safeLog('[admin] birth order options error:', e.message);
    res.status(500).json({ error:'UPDATE_FAILED' });
  }
});

router.put('/services/:id', async (req, res) => {
  try {
    const { name, name_bn, type, price, status, documents_required, fields_required, schedule, rules_text, engine_id, category_id, manual_instructions, manual_sample, manual_doc_count, manual_birth_rates } = req.body || {};
    if (['cell-location', 'cid-location', 'land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map', 'nid-server-copy'].includes(engine_id)) return res.status(400).json({ error: 'SERVICE_RETIRED' });
    const sets = []; const params = []; let i = 1;
    const put = (col, val) => { sets.push(`${col} = $${i++}`); params.push(val); };
    if (name !== undefined) {
      if (String(name).trim().length < 2) return res.status(400).json({ error: 'INVALID_NAME' });
      put('name', String(name).trim());
    }
    if (name_bn !== undefined) put('name_bn', name_bn || null);
    if (type !== undefined && ['manual', 'automated'].includes(type)) put('type', type);
    if (price !== undefined) put('price', Number(price) || 0);
    if (req.body.sanad_price !== undefined) {
      const rate = req.body.sanad_price;
      if (rate !== null && (typeof rate !== 'number' || !(rate > 0) || !/^[0-9]{1,8}(?:[.][0-9]{1,2})?$/.test(String(rate))))
        return res.status(400).json({ error: 'INVALID_SANAD_PRICE' });
      put('sanad_price', rate);
    }
    if (status !== undefined && ['active', 'disabled'].includes(status)) put('status', status);
    if (documents_required !== undefined) put('documents_required', JSON.stringify(documents_required));
    if (fields_required !== undefined) put('fields_required', JSON.stringify(fields_required));
    if (schedule !== undefined) put('schedule', JSON.stringify(schedule));
    if (rules_text !== undefined) put('rules_text', rules_text || null);
    if (engine_id !== undefined) put('engine_id', engine_id || null);
    if (manual_instructions !== undefined) put('manual_instructions', manual_instructions || null);
    if (manual_sample !== undefined) put('manual_sample', manual_sample || null);
    if (manual_doc_count !== undefined) put('manual_doc_count', manualDocumentCount(manual_doc_count));
    if (manual_birth_rates !== undefined) {
      const rates = validateRates(manual_birth_rates);
      if (!rates) return res.status(400).json({ error: 'INVALID_BIRTH_RATES' });
      put('manual_birth_rates', JSON.stringify(rates));
    }
    if (category_id !== undefined) {
      const catId = await resolveCategoryId(category_id);
      if (catId === false) return res.status(400).json({ error: 'INVALID_CATEGORY' });
      put('category_id', catId);
    }
    if (!sets.length) return res.status(400).json({ error: 'NOTHING_TO_UPDATE' });
    params.push(req.params.id);
    const r = await db.query(`UPDATE services SET ${sets.join(', ')} WHERE id = $${i} AND COALESCE(engine_id, '') NOT IN ('cell-location', 'cid-location', 'land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map', 'nid-server-copy') RETURNING *`, params);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'service.update', { service_id: req.params.id });
    res.json({ service: r.rows[0] });
  } catch (e) {
    safeLog('[admin] service update error:', e.message);
    res.status(500).json({ error: 'UPDATE_FAILED' });
  }
});

// POST /api/admin/services/:id/duplicate — clone an existing service
router.post('/services/:id/duplicate', async (req, res) => {
  try {
    const sRes = await db.query("SELECT * FROM services WHERE id = $1 AND COALESCE(engine_id, '') NOT IN ('cell-location', 'cid-location', 'land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map', 'nid-server-copy')", [req.params.id]);
    if (!sRes.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    const orig = sRes.rows[0];
    const maxSerial = await db.query('SELECT COALESCE(MAX(serial), -1) + 1 AS s FROM services');
    const newName = (orig.name || '') + ' (Copy)';
    const newNameBn = (orig.name_bn || orig.name) + ' (কপি)';
    const r = await db.query(
      `INSERT INTO services (name, name_bn, category_id, type, price, serial, documents_required,
                             fields_required, schedule, rules_text, engine_id,
                             manual_instructions, manual_sample, manual_doc_count, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'disabled') RETURNING *`,
      [newName, newNameBn, orig.category_id, orig.type, Number(orig.price) || 0,
       Number(maxSerial.rows[0].s),
       typeof orig.documents_required === 'string' ? orig.documents_required : JSON.stringify(orig.documents_required || []),
       typeof orig.fields_required === 'string' ? orig.fields_required : JSON.stringify(orig.fields_required || []),
       typeof orig.schedule === 'string' ? orig.schedule : JSON.stringify(orig.schedule || {}),
       orig.rules_text || null, orig.engine_id || null,
       orig.manual_instructions || null, orig.manual_sample || null,
       manualDocumentCount(orig.manual_doc_count)]
    );
    await logActivity(req.user.id, 'service.duplicate', { original_id: orig.id, service_id: r.rows[0].id });
    res.status(201).json({ service: r.rows[0] });
  } catch (e) {
    safeLog('[admin] service duplicate error:', e.message);
    res.status(500).json({ error: 'DUPLICATE_FAILED' });
  }
});

router.delete('/services/:id', async (req, res) => {
  try {
    if (req.query.confirm !== 'yes') return res.status(400).json({ error: 'CONFIRM_REQUIRED' });
    // M-12 fix (2026-10-15): block with a clear message when orders reference
    // the service (was: 500 DELETE_FAILED from the FK violation).
    const used = await db.query('SELECT COUNT(*) AS c FROM orders WHERE service_id = $1', [req.params.id]);
    if (parseInt(used.rows[0].c, 10) > 0) {
      return res.status(400).json({
        error: 'SERVICE_IN_USE',
        orders: parseInt(used.rows[0].c, 10),
        message: 'এই সার্ভিসে অর্ডার আছে — আগে সার্ভিসটি নিষ্ক্রিয় (inactive) করুন',
      });
    }
    const r = await db.query('DELETE FROM services WHERE id = $1 AND manual_birth_gender IS NULL RETURNING id, name', [req.params.id]);
    if (!r.rows.length) {
      const birth = await db.query('SELECT 1 FROM services WHERE id = $1 AND manual_birth_gender IS NOT NULL', [req.params.id]);
      if (birth.rows.length) return res.status(409).json({ error:'MANAGED_BIRTH_SERVICE' });
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    await logActivity(req.user.id, 'service.delete', { service_id: req.params.id, name: r.rows[0].name });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] service delete error:', e.message);
    res.status(500).json({ error: 'DELETE_FAILED' });
  }
});

// ============================================================
// SERVICE CATEGORIES
// ============================================================

// Returns category id if it exists, null for empty, false for invalid
async function resolveCategoryId(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const r = await db.query('SELECT id FROM service_categories WHERE id = $1', [String(val).trim()]);
  return r.rows.length ? r.rows[0].id : false;
}

router.get('/service-categories', async (req, res) => {
  try {
    const rows = await db.query(
      `SELECT sc.*, (SELECT COUNT(*) FROM services s WHERE s.category_id = sc.id) AS service_count
       FROM service_categories sc ORDER BY serial ASC, created_at ASC, id ASC`);
    res.json({ categories: rows.rows });
  } catch (e) {
    safeLog('[admin] service-categories list error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.post('/service-categories', async (req, res) => {
  try {
    const { name, name_bn, icon } = req.body || {};
    const normalizedName = typeof name === 'string' ? name.trim() : '';
    if (normalizedName.length < 2 || normalizedName.length > 160 ||
        (name_bn != null && (typeof name_bn !== 'string' || name_bn.trim().length > 160))) {
      return res.status(400).json({ error: 'INVALID_NAME' });
    }
    const r = await db.withTransaction(async client => {
      await client.query('LOCK TABLE service_categories IN SHARE ROW EXCLUSIVE MODE');
      return client.query(
        `INSERT INTO service_categories (name, name_bn, icon, serial)
         SELECT $1, $2, $3, COALESCE(MAX(serial), -1) + 1 FROM service_categories
         RETURNING *`,
        [normalizedName, name_bn?.trim() || null, [...String(icon || '📁')].slice(0, 20).join('')]
      );
    });
    await logActivity(req.user.id, 'service_category.create', { category_id: r.rows[0].id, name });
    res.status(201).json({ category: r.rows[0] });
  } catch (e) {
    safeLog('[admin] service-category create error:', e.message);
    res.status(500).json({ error: 'CREATE_FAILED' });
  }
});

// NOTE: reorder BEFORE :id so "reorder" isn't captured as an id
router.put('/service-categories/reorder', async (req, res) => {
  try {
    const { order, previous_order: previous } = req.body || {};
    const validOrder = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0) &&
      new Set(ids).size === ids.length;
    if (!validOrder(order) || (previous !== undefined && !validOrder(previous))) {
      return res.status(400).json({ error: 'INVALID_ORDER' });
    }
    const saved = await db.withTransaction(async client => {
      await client.query('LOCK TABLE service_categories IN SHARE ROW EXCLUSIVE MODE');
      const { rows } = await client.query('SELECT id FROM service_categories ORDER BY serial ASC, created_at ASC, id ASC');
      if (previous && (previous.length !== rows.length || rows.some((row, index) => row.id !== previous[index]))) return false;
      const requested = new Set(order);
      if (order.length !== rows.length || rows.some(row => !requested.has(row.id))) return false;
      await client.query(
        `UPDATE service_categories sc SET serial = (requested.position - 1)::int
         FROM unnest($1::uuid[]) WITH ORDINALITY AS requested(id, position)
         WHERE sc.id = requested.id AND sc.serial <> (requested.position - 1)::int`, [order]
      );
      return true;
    });
    if (!saved) return res.status(409).json({ error: 'CATEGORY_ORDER_CHANGED' });
    await logActivity(req.user.id, 'service_category.reorder', { count: order.length });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] category reorder error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.put('/service-categories/:id', async (req, res) => {
  try {
    const { name, name_bn, icon, status } = req.body || {};
    const sets = []; const params = []; let i = 1;
    const put = (col, val) => { sets.push(`${col} = $${i++}`); params.push(val); };
    if (name !== undefined) {
      const normalizedName = typeof name === 'string' ? name.trim() : '';
      if (normalizedName.length < 2 || normalizedName.length > 160) return res.status(400).json({ error: 'INVALID_NAME' });
      put('name', normalizedName);
    }
    if (name_bn !== undefined) {
      if (name_bn !== null && (typeof name_bn !== 'string' || name_bn.trim().length > 160)) {
        return res.status(400).json({ error: 'INVALID_NAME' });
      }
      put('name_bn', name_bn?.trim() || null);
    }
    if (icon !== undefined) put('icon', [...String(icon || '📁')].slice(0, 20).join(''));
    if (status !== undefined) {
      if (!['active', 'disabled'].includes(status)) return res.status(400).json({ error: 'INVALID_STATUS' });
      put('status', status);
    }
    if (!sets.length) return res.status(400).json({ error: 'NOTHING_TO_UPDATE' });
    params.push(req.params.id);
    const r = await db.query(`UPDATE service_categories SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`, params);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'service_category.update', { category_id: req.params.id });
    res.json({ category: r.rows[0] });
  } catch (e) {
    safeLog('[admin] service-category update error:', e.message);
    res.status(500).json({ error: 'UPDATE_FAILED' });
  }
});

router.delete('/service-categories/:id', async (req, res) => {
  try {
    if (req.query.confirm !== 'yes') return res.status(400).json({ error: 'CONFIRM_REQUIRED' });
    const r = await db.query('DELETE FROM service_categories WHERE id = $1 RETURNING id, name', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'service_category.delete', { category_id: req.params.id, name: r.rows[0].name });
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] service-category delete error:', e.message);
    res.status(500).json({ error: 'DELETE_FAILED' });
  }
});

// ============================================================
// TRANSACTIONS (recharge requests: approve / reject)
// ============================================================

// GET /api/admin/recharge/pending — latest pending recharges with user names
// (used by the admin dashboard TTS notifier; 2026-10-15: was calling a
// non-existent endpoint, so the customer-name announcement silently failed)
router.get('/recharge/pending', async (req, res) => {
  try {
    const r = await db.query(
      `SELECT t.id, t.amount, t.trxid, t.created_at, u.name AS user_name, u.phone AS user_phone
       FROM transactions t JOIN users u ON u.id = t.user_id
       WHERE t.status = 'pending' AND t.type = 'recharge'
       ORDER BY t.created_at DESC LIMIT 10`
    );
    res.json({ list: r.rows });
  } catch (e) {
    safeLog('[admin] recharge pending error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/reports/summary — server-side aggregates for the Reports tab.
// Client-side summing of capped (100-row) pages silently undercounts revenue.
router.get('/reports/summary', async (req, res) => {
  try {
    const [rev, rch, byStatus, users] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(price),0) AS revenue FROM orders WHERE status IN ('completed','delivered')`),
      db.query(`SELECT COALESCE(SUM(amount),0) AS recharge FROM transactions WHERE type = 'recharge' AND status = 'approved'`),
      db.query(`SELECT status, COUNT(*) AS c FROM orders GROUP BY status`),
      db.query(`SELECT COUNT(*) AS c FROM users`),
    ]);
    res.json({
      revenue: Number(rev.rows[0].revenue),
      recharge: Number(rch.rows[0].recharge),
      byStatus: Object.fromEntries(byStatus.rows.map(r => [r.status, Number(r.c)])),
      users: Number(users.rows[0].c),
    });
  } catch (e) {
    safeLog('[admin] reports summary error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.get('/transactions', async (req, res) => {
  try {
    const { page, limit, offset } = pageParams(req);
    const conds = [];
    const params = [];
    let i = 1;
    const VALID_TX_STATUS = ['pending','approved','rejected'];
    // Must match the transactions.type CHECK in database/schema.sql
    const VALID_TX_TYPE = ['recharge','cashback','promo','refund','debit','bonus'];
    if (req.query.status && VALID_TX_STATUS.includes(req.query.status)) { conds.push(`t.status = $${i++}`); params.push(req.query.status); }
    if (req.query.type && VALID_TX_TYPE.includes(req.query.type)) { conds.push(`t.type = $${i++}`); params.push(req.query.type); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const total = await db.query(`SELECT COUNT(*) FROM transactions t ${where}`, params);
    const rows = await db.query(
      `SELECT t.*, u.name AS user_name, u.phone AS user_phone
       FROM transactions t JOIN users u ON u.id = t.user_id
       ${where} ORDER BY t.created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
      [...params, limit, offset]);
    res.json({ transactions: rows.rows, total: parseInt(total.rows[0].count, 10), page, limit });
  } catch (e) {
    safeLog('[admin] transactions error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// PUT /api/admin/transactions/:id/approve — atomic wallet credit
router.put('/transactions/:id/approve', async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM transactions WHERE id = $1', [req.params.id]);
    const tx = r.rows[0];
    if (!tx) return res.status(404).json({ error: 'NOT_FOUND' });
    if (tx.status !== 'pending') return res.status(400).json({ error: 'ALREADY_PROCESSED' });

    // Recharge fraud guard: an SMS with the same TrxID but a different
    // amount must never be approved — reject it instead.
    // Recharge Bug 2 (2026-11-11): prefer an UNMATCHED SMS over a matched
    // one — latest-first among the same match state. Before, both lookups
    // took only the latest SMS by TrxID, so a newer SMS matched to ANOTHER
    // recharge blocked a valid approve with a wrong AMOUNT_MISMATCH /
    // DUPLICATE_TRANSACTION even though an older unmatched SMS was the
    // correct proof for this recharge.
    if (tx.type === 'recharge' && tx.trxid) {
      const sms = await db.query(
        `SELECT amount FROM incoming_sms
         WHERE trxid IS NOT NULL AND UPPER(trxid) = UPPER($1) AND amount IS NOT NULL
           AND matched_recharge_id IS DISTINCT FROM $2
         ORDER BY (matched_recharge_id IS NULL) DESC, created_at DESC LIMIT 1`,
        [String(tx.trxid).trim(), tx.id]
      );
      if (sms.rows.length) {
        const smsAmt = Number(sms.rows[0].amount);
        if (Math.abs(smsAmt - Number(tx.amount)) >= 0.005) {
          return res.status(400).json({
            error: 'AMOUNT_MISMATCH',
            sms_amount: smsAmt,
            requested_amount: Number(tx.amount),
          });
        }
      }
    }

    await db.withTransaction(async (client) => {
      // C-4 fix (2026-10-15): existing pending row reuse করা হয় — ডবল ledger row নয়।
      // Idempotent atomic credit; raises DUPLICATE_TRANSACTION if already applied
      if (tx.type === 'recharge') {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('recharge-credit'))");
        // Recharge Bug 2 (2026-11-11): same unmatched-first preference as
        // the pre-check above — an older unmatched SMS is the proof for
        // this recharge; a newer SMS matched to another recharge must not
        // be picked (it would wrongly throw DUPLICATE_TRANSACTION).
        const sms = tx.trxid ? await client.query(
          `SELECT * FROM incoming_sms WHERE UPPER(trxid) = UPPER($1)
           ORDER BY (matched_recharge_id IS NULL) DESC, created_at DESC LIMIT 1`, [tx.trxid]) : { rows: [] };
        // Manual approve (2026-11-11, recharge Bug 1): a TrxID-less Auto
        // recharge must NOT be a hard block. The admin confirms deliberately
        // in the modal after verifying the payment in their own statement,
        // and with no TrxID there is no SMS to check — so the flow proceeds
        // with smsId=null. approveRechargeTx credits via wallet_apply with
        // the traceable reference 'tx-<id>', and the row-level FOR UPDATE
        // + wallet_apply idempotency still prevent double credit. All fraud
        // guards below still run whenever an SMS IS present (a matched SMS
        // or an amount mismatch still blocks).
        const row = sms.rows[0];
        if (row?.matched_recharge_id) throw new Error('DUPLICATE_TRANSACTION');
        if (row?.amount != null && Math.abs(Number(row.amount) - Number(tx.amount)) >= 0.005)
          throw new Error('AMOUNT_MISMATCH');
        const approved = await approveRechargeTx(client, tx.id, row?.id || null, 'manual');
        if (!approved) throw new Error('ALREADY_PROCESSED');
      } else {
        await client.query('SELECT * FROM wallet_apply($1, $2, $3, $4, $5)', [
          tx.user_id, Number(tx.amount), tx.type, tx.trxid || ('tx-' + tx.id), tx.id,
        ]);
      }
      await client.query(
        `UPDATE transactions SET admin_id = $1 WHERE id = $2`,
        [req.user.id, tx.id]
      );
    });
    await logActivity(req.user.id, 'transaction.approve', { tx_id: tx.id, amount: tx.amount });

    // Customer notifications: recharge approved (WhatsApp + push).
    // Recharge Bug 6 (2026-11-11): these were fire-and-forget with
    // .catch(() => {}) — a failed notification was invisible to the
    // admin (approve showed success, customer got nothing). Await
    // them in parallel, log a WhatsApp failure prominently, and return
    // the outcome in the response so the UI can warn. A notification
    // failure NEVER fails the approve — the money is correctly credited.
    let notify = null;
    if (tx.type === 'recharge') {
      const [waRes, pushRes] = await Promise.all([
        wa.notifyRechargeApproved(db, tx).catch(() => ({ ok: false, error: 'FAILED' })),
        push.notifyUser(db, tx.user_id, '✅ রিচার্জ সফল!',
          '৳' + tx.amount + ' আপনার ওয়ালেটে যোগ হয়েছে।', '/wallet.html').catch(() => ({ ok: false })),
      ]);
      const waOk = !!(waRes && waRes.ok);
      notify = { whatsapp: waOk, push: !!(pushRes && pushRes.ok) };
      if (!waOk) {
        notify.whatsapp_error = (waRes && waRes.error) || 'FAILED';
        // tx id only — never log the phone number or TrxID here.
        safeLog('[admin] approve tx ' + tx.id + ': recharge approved but WhatsApp notification FAILED (' + notify.whatsapp_error + '). Customer was not notified.');
      }
    }

    res.json({ ok: true, notify });
  } catch (e) {
    safeLog('[admin] approve error:', e.message);
    const msg = /DUPLICATE_TRANSACTION|INSUFFICIENT_BALANCE|AUTO_REQUIRES_SMS_MATCH|AMOUNT_MISMATCH|SMS_ALREADY_MATCHED|ALREADY_PROCESSED/.test(e.message) ? e.message : 'APPROVE_FAILED';
    res.status(400).json({ error: msg });
  }
});

router.put('/transactions/:id/reject', async (req, res) => {
  try {
    // Audit #28 — the reject reason is stored (transactions.
    // cancel_reason) and told to the customer; before, only the
    // status changed and the reason was lost.
    const rawReason = req.body ? req.body.cancel_reason : undefined;
    const txReason = (rawReason !== undefined && rawReason !== null && String(rawReason).trim() !== '')
      ? String(rawReason).trim().slice(0, 500) : null;
    const r = await db.query(
      `UPDATE transactions SET status = 'rejected', cancel_reason = COALESCE($1, cancel_reason), admin_id = $2
       WHERE id = $3 AND status = 'pending' RETURNING *`,
      [txReason, req.user.id, req.params.id]
    );
    if (!r.rows.length) return res.status(400).json({ error: 'NOT_PENDING' });
    await logActivity(req.user.id, 'transaction.reject', { tx_id: req.params.id, cancel_reason: txReason });
    // Customer notifications: recharge rejected (WhatsApp + push)
    wa.notifyRechargeRejected(db, r.rows[0]).catch(() => {});
    if (r.rows[0].type === 'recharge') {
      push.notifyUser(db, r.rows[0].user_id, '❌ রিচার্জ সম্পন্ন হয়নি',
        'দুঃখিত — আপনার ৳' + r.rows[0].amount + ' রিচার্জের অনুরোধটি সম্পন্ন করা যায়নি।' +
        (txReason ? ' কারণ: ' + txReason : ''), '/wallet.html').catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) {
    safeLog('[admin] reject error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// ============================================================
// COUPONS / BANNERS / NOTICES
// ============================================================

router.get('/coupons', async (req,res) => {
 try {
  const page=Math.max(1,parseInt(req.query.page,10)||1),search=String(req.query.q||'').slice(0,40);
  const rows=await db.query('SELECT * FROM coupons WHERE code ILIKE $1 ORDER BY created_at DESC LIMIT 50 OFFSET $2',['%'+search+'%',(page-1)*50]);
  const count=await db.query('SELECT COUNT(*) AS n FROM coupons WHERE code ILIKE $1',['%'+search+'%']);
  res.json({coupons:rows.rows,total:Number(count.rows[0]?.n||0),page,server_now:new Date().toISOString()});
 }catch(e){res.status(500).json({error:'FAILED'});}
});
router.post('/coupons', async(req,res) => {
 try {
  const b=req.body||{},v=promotions.validateCampaign(b);
  const r=await db.query(`INSERT INTO coupons (code,type,percent,amount,service_id,expires_at,starts_at,is_campaign,per_user_limit,max_uses)
    VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8,$9) RETURNING *`,
    [String(b.code).trim().toUpperCase(),b.type,v.percent,v.amount,b.service_id||null,v.ends,v.starts,v.per,v.total]);
  await logActivity(req.user.id,'coupon.create',{code:b.code});
  res.status(201).json({coupon:r.rows[0]});
 }catch(e){res.status(e.statusCode || (e.code==='23505'?409:500)).json({error:e.statusCode?e.message:e.code==='23505'?'CODE_TAKEN':'CREATE_FAILED'});}
});

router.put('/coupons/:id', async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['active', 'disabled', 'expired'].includes(status)) {
      return res.status(400).json({ error: 'INVALID_STATUS' });
    }
    const changed = await db.query("UPDATE coupons SET status = $1 WHERE id = $2 AND (is_campaign = TRUE OR status <> 'redeemed') RETURNING id", [status, req.params.id]);
    if (!changed.rows.length) return res.status(409).json({error:'NOT_EDITABLE'});
    await logActivity(req.user.id, 'coupon.update', { coupon_id: req.params.id, status });
    res.json({ ok: true });
  } catch (e) { safeLog('[admin] coupon update error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.delete('/coupons/:id', async (req, res) => {
  try {
    const r = await db.query('DELETE FROM coupons WHERE id = $1 RETURNING code', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    await logActivity(req.user.id, 'coupon.delete', { coupon_id: req.params.id, code: r.rows[0].code });
    res.json({ ok: true });
  } catch (e) { safeLog('[admin] coupon delete error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.get('/banners', async (req, res) => {
  try {
    const rows = await db.query('SELECT * FROM banners ORDER BY created_at DESC');
    res.json({ banners: rows.rows });
  } catch (e) { safeLog('[admin] banners error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.post('/banners', async (req, res) => {
  try {
    const { type, title, design_id, content, active, animation_type, animation_speed } = req.body || {};
    if (!['banner', 'ad', 'popup'].includes(type) || !title) {
      return res.status(400).json({ error: 'INVALID_INPUT' });
    }
    const animType = ['slide', 'fade', 'ticker', 'bounce', 'none'].includes(animation_type) ? animation_type : 'slide';
    const animSpeed = Math.min(120, Math.max(5, Number(animation_speed) || 30));
    const r = await db.query(
      `INSERT INTO banners (type, title, design_id, content, active, animation_type, animation_speed)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [type, String(title).trim(), Math.min(50, Math.max(1, Number(design_id) || 1)),
       JSON.stringify(content || {}), active !== false, animType, animSpeed]
    );
    await logActivity(req.user.id, 'banner.create', { banner_id: r.rows[0].id });
    res.status(201).json({ banner: r.rows[0] });
  } catch (e) { safeLog('[admin] banner create error:', e.message); res.status(500).json({ error: 'CREATE_FAILED' }); }
});

router.put('/banners/:id', async (req, res) => {
  try {
    const { type, title, design_id, content, active, animation_type, animation_speed } = req.body || {};
    const sets = []; const params = []; let i = 1;
    if (type !== undefined && ['banner', 'ad', 'popup'].includes(type)) {
      sets.push(`type = $${i++}`); params.push(type);
    }
    if (title !== undefined) { sets.push(`title = $${i++}`); params.push(String(title).trim()); }
    if (design_id !== undefined) { sets.push(`design_id = $${i++}`); params.push(Math.min(50, Math.max(1, Number(design_id) || 1))); }
    if (content !== undefined) { sets.push(`content = $${i++}`); params.push(JSON.stringify(content)); }
    if (active !== undefined) { sets.push(`active = $${i++}`); params.push(!!active); }
    if (animation_type !== undefined && ['slide', 'fade', 'ticker', 'bounce', 'none'].includes(animation_type)) {
      sets.push(`animation_type = $${i++}`); params.push(animation_type);
    }
    if (animation_speed !== undefined) {
      sets.push(`animation_speed = $${i++}`); params.push(Math.min(120, Math.max(5, Number(animation_speed) || 30)));
    }
    if (!sets.length) return res.status(400).json({ error: 'NOTHING_TO_UPDATE' });
    params.push(req.params.id);
    const r = await db.query(`UPDATE banners SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`, params);
    if (!r.rows.length) return res.status(404).json({ error: 'NOT_FOUND' });
    res.json({ banner: r.rows[0] });
  } catch (e) { safeLog('[admin] banner update error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.delete('/banners/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM banners WHERE id = $1', [req.params.id]);
    await logActivity(req.user.id, 'banner.delete', { banner_id: req.params.id });
    res.json({ ok: true });
  } catch (e) { safeLog('[admin] banner delete error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.get('/notices', async (req, res) => {
  try {
    const rows = await db.query(
      `SELECT n.*, u.name AS user_name FROM notices n
       LEFT JOIN users u ON u.id = n.user_id
       ORDER BY n.created_at DESC LIMIT 100`);
    res.json({ notices: rows.rows });
  } catch (e) { safeLog('[admin] notices error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.post('/notices', async (req, res) => {
  try {
    const { user_id, title, message } = req.body || {};
    if (!title || !message) return res.status(400).json({ error: 'INVALID_INPUT' });
    const r = await db.query(
      'INSERT INTO notices (user_id, title, message) VALUES ($1,$2,$3) RETURNING *',
      [user_id || null, String(title).trim(), String(message).trim()]
    );
    await logActivity(req.user.id, 'notice.create', { notice_id: r.rows[0].id, user_id: user_id || 'all' });
    res.status(201).json({ notice: r.rows[0] });
  } catch (e) { safeLog('[admin] notice create error:', e.message); res.status(500).json({ error: 'CREATE_FAILED' }); }
});

router.delete('/notices/:id', async (req, res) => {
  try {
    await db.query('DELETE FROM notices WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { safeLog('[admin] notice delete error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// ============================================================
// ACTIVITY LOG + STATS + SETTINGS
// ============================================================

router.get('/activity-log', async (req, res) => {
  try {
    const { page, limit, offset } = pageParams(req);
    // Filters for the admin লগ tab: ?prefix=auth. matches an action
    // family (auth.* = লগইন/যাচাই, user.*, order.*, transaction.*,
    // sms.*, settings.* …); ?q= searches the actor's name/phone.
    const where = [];
    const params = [];
    const prefix = String(req.query.prefix || '').replace(/[^a-z0-9._-]/gi, '');
    if (prefix) {
      params.push(prefix.replace(/[%_]/g, '') + '%');
      where.push(`a.action LIKE $${params.length}`);
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      params.push('%' + q.replace(/[%_]/g, '') + '%');
      where.push(`(u.name ILIKE $${params.length} OR u.phone ILIKE $${params.length})`);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const total = await db.query(
      `SELECT COUNT(*) FROM activity_log a
       LEFT JOIN users u ON u.id = a.admin_id${whereSql}`, params);
    const rows = await db.query(
      `SELECT a.*, u.name AS admin_name, u.phone AS admin_phone FROM activity_log a
       LEFT JOIN users u ON u.id = a.admin_id${whereSql}
       ORDER BY a.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]);
    res.json({ log: rows.rows, total: parseInt(total.rows[0].count, 10), page, limit });
  } catch (e) { safeLog('[admin] activity error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// DELETE /api/admin/activity-log/old — prune entries older than 30
// days (owner-approved safe-cleanup design, 2026-10-21: no per-row
// delete, so recent evidence can't be quietly erased; the prune
// itself is logged and becomes part of the trail).
router.delete('/activity-log/old', async (req, res) => {
  try {
    const r = await db.query(
      `DELETE FROM activity_log WHERE created_at < NOW() - INTERVAL '30 days'`);
    const deleted = r.rowCount || 0;
    await logActivity(req.user.id, 'activity.prune', { deleted, older_than_days: 30 });
    res.json({ ok: true, deleted });
  } catch (e) { safeLog('[admin] activity prune error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

router.get('/stats', async (req, res) => {
  try {
    const r = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM users WHERE role = 'user') AS users,
        (SELECT COUNT(*) FROM users WHERE role = 'admin') AS admins,
        (SELECT COUNT(*) FROM orders) AS orders_total,
        (SELECT COUNT(*) FROM orders WHERE status = 'new') AS orders_new,
        (SELECT COUNT(*) FROM orders WHERE status IN ('pending','processing')) AS orders_active,
        (SELECT COUNT(*) FROM orders WHERE status = 'processing') AS orders_processing,
        (SELECT COUNT(*) FROM orders WHERE status = 'completed') AS orders_completed,
        (SELECT COUNT(*) FROM orders WHERE status = 'delivered') AS orders_delivered,
        (SELECT COUNT(*) FROM orders WHERE status = 'pending') AS orders_pending,
        (SELECT COUNT(*) FROM orders WHERE status = 'cancelled') AS orders_cancelled,
        (SELECT COUNT(*) FROM orders WHERE status = 'refunded') AS orders_refunded,
        (SELECT COUNT(*) FROM orders WHERE status = 'failed') AS orders_failed,
        -- L-13 (2026-10-15): today's counts (Asia/Dhaka)
        (SELECT COUNT(*) FROM orders
          WHERE created_at >= (CURRENT_DATE AT TIME ZONE 'Asia/Dhaka')::timestamptz
            AND created_at < ((CURRENT_DATE + 1) AT TIME ZONE 'Asia/Dhaka')::timestamptz) AS orders_today,
        (SELECT COUNT(*) FROM users
          WHERE role = 'user'
            AND created_at >= (CURRENT_DATE AT TIME ZONE 'Asia/Dhaka')::timestamptz
            AND created_at < ((CURRENT_DATE + 1) AT TIME ZONE 'Asia/Dhaka')::timestamptz) AS users_today,
        (SELECT COUNT(*) FROM transactions WHERE status = 'pending' AND type = 'recharge') AS pending_recharge,
        (SELECT COUNT(DISTINCT regexp_replace(trxid, ':svc$', ''))
           FROM transactions
          WHERE status = 'approved' AND type = 'debit' AND trxid LIKE 'abc-unlock-%') AS abc_paid_unlocks,
        -- Gateway-session premium (2026-11-04): monotonic count of SMS
        -- auto-matched approvals. The admin dashboard poller watches it
        -- like pending_recharge and toasts on rise — without this signal
        -- an auto-approved recharge produces no dashboard notice at all
        -- (it never enters the pending list), which is the "request
        -- asena" gap. Manual approvals are NOT counted (their action
        -- is 'transaction.approve', not 'sms.auto_match').
        (SELECT COUNT(*) FROM activity_log WHERE action = 'sms.auto_match') AS auto_matched_recharge,
        -- P2 (2026-11-03): revenue_today on the Dhaka day, like
        -- orders_today above (CURRENT_DATE is the DB server's day,
        -- which is not Dhaka's). DATE(timezone(...)) is Dhaka's
        -- calendar date even when the DB runs on UTC.
        (SELECT COALESCE(SUM(amount),0) FROM transactions
          WHERE type = 'recharge' AND status = 'approved'
            AND approved_at >= (DATE(timezone('Asia/Dhaka', now()))::timestamp AT TIME ZONE 'Asia/Dhaka')
            AND approved_at < ((DATE(timezone('Asia/Dhaka', now())) + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')) AS revenue_today,
        -- P2 (2026-11-03): paid manual ORDER count, on the exact
        -- condition of the orders list type=manual filter — so the
        -- manual type-tab badge counts what the tab shows. This is
        -- NOT manual_new (the free submission queue) below.
        (SELECT COUNT(*) FROM orders o
           JOIN services s ON s.id = o.service_id
          WHERE s.type = 'manual' OR (o.data::text LIKE '%_manual_form%')) AS orders_manual,
        (SELECT COUNT(*) FROM services WHERE status = 'active') AS services_active
    `);
    // Manual submissions count (defensive: table may not exist on old DBs)
    let manualNew = 0;
    try {
      const m = await db.query("SELECT COUNT(*) AS c FROM manual_submissions WHERE status = 'new'");
      manualNew = Number(m.rows[0].c) || 0;
    } catch (e) { /* ignore */ }
    const out = r.rows[0] || {};
    out.manual_new = manualNew;
    // Gateway-session premium (2026-11-04): the latest auto-matched
    // recharge, so the dashboard toast can name amount + customer +
    // TrxID. Defensive like manualNew above: a failure here must never
    // break the main stats endpoint.
    try {
      const lm = await db.query(
        `SELECT t.amount, t.trxid, u.name AS user_name, u.phone AS user_phone
         FROM activity_log a
         JOIN transactions t ON t.id::text = a.details->>'tx_id'
         JOIN users u ON u.id = t.user_id
         WHERE a.action = 'sms.auto_match'
         ORDER BY a.created_at DESC LIMIT 1`
      );
      // Project a fresh object (never the raw row): the stats response
      // must not alias the main row object, and only these four fields
      // are needed for the dashboard toast.
      const row = lm.rows[0];
      out.latest_auto_match = row ? {
        amount: row.amount, trxid: row.trxid,
        user_name: row.user_name, user_phone: row.user_phone,
      } : null;
    } catch (e) { out.latest_auto_match = null; }
    res.json(out);
  } catch (e) { safeLog('[admin] stats error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// Unmatched SMS count — separate query so a missing 005 migration
// can never break the main stats endpoint.
router.get('/stats/sms', async (req, res) => {
  try {
    const r = await db.query(
      // Audit #34 — the unmatched count includes unparsed SMS: they
      // arrived, matched nothing, and need admin attention. (The
      // admin toast fires when this count rises.)
      `SELECT COUNT(*) FROM incoming_sms
       WHERE matched_recharge_id IS NULL AND parse_status IN ('parsed', 'unparsed')`
    );
    res.json({ unmatched_sms: parseInt(r.rows[0].count, 10) });
  } catch (e) {
    res.json({ unmatched_sms: 0 }); // table may not exist yet
  }
});

router.get('/settings', async (req, res) => {
  try {
    const r = await db.query('SELECT key, value FROM settings');
    const out = {};
    for (const row of r.rows) out[row.key] = row.value;
    // Security: never return the WhatsApp access token to the client.
    // Clients see only whether a token is stored.
    if (out.whatsapp && typeof out.whatsapp === 'object') {
      let waVal = out.whatsapp;
      if (typeof waVal === 'string') {
        try { waVal = JSON.parse(waVal); } catch (_) { waVal = {}; }
      }
      if (waVal && typeof waVal === 'object') {
        const masked = Object.assign({}, waVal);
        masked.access_token_set = !!masked.access_token || !!process.env.WHATSAPP_ACCESS_TOKEN;
        masked.access_token_env = !!process.env.WHATSAPP_ACCESS_TOKEN && !masked.access_token;
        delete masked.access_token;
        out.whatsapp = masked;
      }
    }
    // Same treatment for the QR verification gateway key: clients
    // only ever learn whether a key is stored, never the key.
    if (out.qr_verify && typeof out.qr_verify === 'object') {
      let qrVal = out.qr_verify;
      if (typeof qrVal === 'string') {
        try { qrVal = JSON.parse(qrVal); } catch (_) { qrVal = {}; }
      }
      if (qrVal && typeof qrVal === 'object') {
        const masked = Object.assign({}, qrVal);
        masked.api_key_set = !!masked.api_key || !!process.env.QR_GATEWAY_API_KEY;
        masked.api_key_env = !!process.env.QR_GATEWAY_API_KEY && !masked.api_key;
        delete masked.api_key;
        out.qr_verify = masked;
      }
    }
    res.json(out);
  } catch (e) { safeLog('[admin] settings error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// Merge an incoming settings.whatsapp object with the stored one.
// - The access_token is only replaced when a non-empty, non-masked value
//   is supplied AND the admin's current password (body.admin_password)
//   verifies against their password hash. Otherwise the stored token is
//   preserved (it can never be blanked or read via this endpoint).
// - The access_token_set flag is never persisted.
async function mergeWhatsappSetting(req, incoming) {
  const cur = await db.query("SELECT value FROM settings WHERE key = 'whatsapp'");
  let existing = {};
  if (cur.rows.length) {
    const v = cur.rows[0].value;
    try {
      existing = (typeof v === 'string') ? JSON.parse(v) : (v || {});
    } catch (_) { existing = {}; }
  }
  const out = Object.assign({}, incoming);
  delete out.access_token_set; // mask flag is client-only, never stored
  const incomingToken = typeof out.access_token === 'string' ? out.access_token.trim() : '';
  const isNewToken = incomingToken !== '' && !incomingToken.startsWith('••••');
  if (isNewToken) {
    const pw = req.body && req.body.admin_password;
    if (!pw) {
      const err = new Error('WRONG_PASSWORD');
      err.status = 403;
      throw err;
    }
    const ur = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    const hash = ur.rows[0] && ur.rows[0].password_hash;
    const ok = hash ? await verifyPassword(String(pw), hash) : false;
    if (!ok) {
      const err = new Error('WRONG_PASSWORD');
      err.status = 403;
      throw err;
    }
    out.access_token = incomingToken;
  } else if (existing.access_token) {
    out.access_token = existing.access_token; // preserve stored token
  } else {
    delete out.access_token;
  }
  return out;
}

// Merge an incoming settings.qr_verify object with the stored one.
// Same protection as the WhatsApp token: the gateway API key is
// only replaced when a non-empty, non-masked value is supplied
// AND the admin's current password (body.admin_password) verifies.
// Otherwise the stored key is preserved — it can never be blanked
// or read via this endpoint. The api_key_set flag is never stored.
async function mergeQrVerifySetting(req, incoming) {
  const cur = await db.query("SELECT value FROM settings WHERE key = 'qr_verify'");
  let existing = {};
  if (cur.rows.length) {
    const v = cur.rows[0].value;
    try {
      existing = (typeof v === 'string') ? JSON.parse(v) : (v || {});
    } catch (_) { existing = {}; }
  }
  const out = Object.assign({}, incoming);
  for (const field of ['primary_price','bdx_price']) {
    if (!(field in incoming)) {
      if (existing[field] != null) out[field] = existing[field];
    } else if (incoming[field] === null) delete out[field];
    else if (typeof incoming[field] !== 'number' || !/^[0-9]{1,6}(?:[.][0-9]{1,2})?$/.test(String(incoming[field]))) {
      throw Object.assign(new Error('INVALID_QR_PRICE'), {status:400});
    }
  }
  delete out.api_key_set;
  delete out.api_key_env;
  if (typeof out.bdx_enabled !== 'boolean') out.bdx_enabled = existing.bdx_enabled !== false;
  const incomingKey = typeof out.api_key === 'string' ? out.api_key.trim() : '';
  const isNewKey = incomingKey !== '' && !incomingKey.startsWith('••••');
  if (isNewKey) {
    const pw = req.body && req.body.admin_password;
    if (!pw) {
      const err = new Error('WRONG_PASSWORD');
      err.status = 403;
      throw err;
    }
    const ur = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    const hash = ur.rows[0] && ur.rows[0].password_hash;
    const ok = hash ? await verifyPassword(String(pw), hash) : false;
    if (!ok) {
      const err = new Error('WRONG_PASSWORD');
      err.status = 403;
      throw err;
    }
    out.api_key = incomingKey;
  } else if (existing.api_key) {
    out.api_key = existing.api_key;
  } else {
    delete out.api_key;
  }
  return out;
}

// ---- Database backup (H-7 fix, 2026-10-15) ----------------------
// POST triggers pg_dump in background; GET shows last-backup status + files.
// For automatic daily backups add the cron line from backend/scripts/backup.js
// on the server.
const BACKUP_DIR = process.env.BACKUP_DIR || '/opt/all-in-one-abc-authentic/backups';
router.post('/backup', async (req, res) => {
  try {
    const { spawn } = require('child_process');
    const script = require('path').join(__dirname, '..', 'scripts', 'backup.js');
    const p = spawn(process.execPath, [script], {
      detached: true, stdio: 'ignore', env: process.env,
    });
    p.unref();
    await logActivity(req.user.id, 'backup.trigger', {});
    res.json({ ok: true, started: true });
  } catch (e) {
    safeLog('[admin] backup trigger error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});
router.get('/backup', async (req, res) => {
  try {
    const r = await db.query("SELECT value FROM settings WHERE key = 'backup.last' LIMIT 1");
    const v = r.rows[0] && r.rows[0].value;
    const last = v ? (typeof v === 'string' ? JSON.parse(v) : v) : null;
    let files = [];
    try {
      const path = require('path');
      files = fs.readdirSync(BACKUP_DIR)
        .filter((f) => f.endsWith('.dump'))
        .map((f) => {
          const st = fs.statSync(path.join(BACKUP_DIR, f));
          return { name: f, bytes: st.size, at: st.mtime.toISOString() };
        })
        .sort((a, b) => (a.at < b.at ? 1 : -1));
    } catch (e) { /* dir may not exist yet */ }
    res.json({ last, files });
  } catch (e) {
    safeLog('[admin] backup status error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

router.put('/settings', async (req, res) => {  try {
    const allowed = ['registration_enabled', 'maintenance_mode', 'file_upload',
                     'login_security', 'cashback', 'welcome_bonus', 'voice_greeting',
                     'whatsapp', 'qr_verify', 'bdris_apply.pdf_price', 'recharge_numbers',
                     'ip_blocklist', 'session_timeout', 'manual_template'];
    const updated = [];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        let val = req.body[key];
        if (key === 'whatsapp' && val && typeof val === 'object') {
          try {
            val = await mergeWhatsappSetting(req, val);
          } catch (e) {
            if (e.status === 403) return res.status(403).json({ error: 'WRONG_PASSWORD' });
            throw e;
          }
        }
        if (key === 'qr_verify' && val && typeof val === 'object') {
          try {
            val = await mergeQrVerifySetting(req, val);
          } catch (e) {
            if (e.status === 400) return res.status(400).json({error:'INVALID_QR_PRICE'});
            if (e.status === 403) return res.status(403).json({ error: 'WRONG_PASSWORD' });
            throw e;
          }
        }
        await db.query(
          `INSERT INTO settings (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [key, JSON.stringify(val)]
        );
        updated.push(key);
      }
    }
    await logActivity(req.user.id, 'settings.update', { keys: updated });
    res.json({ ok: true, updated });
  } catch (e) { safeLog('[admin] settings update error:', e.message); res.status(500).json({ error: 'FAILED' }); }
});

// Test WhatsApp Cloud API credentials (uses stored token, never returns it).
// No password confirmation needed: nothing sensitive is exposed.
router.post('/settings/whatsapp/test', async (req, res) => {
  try {
    const r = await wa.testConnection(db);
    res.json(r);
  } catch (e) {
    safeLog('[admin] whatsapp test error:', e.message);
    res.status(500).json({ ok: false, error: 'FAILED' });
  }
});

// ============================================================
// PDF REPORTS (Phase 3) — pdfkit, Coffee theme, Bengali font
// ============================================================
const PDFDocument = require('pdfkit');
const path = require('path');

function reportDoc(title) {
  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  const fontReg = path.join(__dirname, '..', '..', 'assets', 'fonts', 'NotoSansBengali-Regular.ttf');
  const fontBold = path.join(__dirname, '..', '..', 'assets', 'fonts', 'NotoSansBengali-Bold.ttf');
  try {
    doc.registerFont('bn', fontReg);
    doc.registerFont('bn-bold', fontBold);
  } catch (e) { /* fallback to Helvetica */ }
  // Header
  doc.fillColor('#2b1d14').fontSize(20);
  doc.font('Helvetica-Bold').text('All In One (Abc Authentic)', { align: 'center' });
  doc.fillColor('#8a7a5f').fontSize(10);
  try { doc.font('bn'); } catch (e) {}
  doc.text('বিশ্বাস ও সেবার ঠিকানা', { align: 'center' });
  doc.moveDown(0.5);
  doc.fillColor('#d4af37').fontSize(14);
  try { doc.font('bn-bold'); } catch (e) {}
  doc.text(title, { align: 'center' });
  doc.fillColor('#333').fontSize(9);
  try { doc.font('bn'); } catch (e) {}
  doc.text('তারিখ: ' + new Date().toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka', hourCycle: 'h23' }), { align: 'center' });
  doc.moveDown(1);
  return doc;
}

function reportCellLines(doc, value, width) {
  const lines = [];
  const segmenter = new Intl.Segmenter('bn');
  let runs = [], lineWidth = 0;
  const wrap = () => { lines.push(runs); runs = []; lineWidth = 0; };
  const measure = text => (text.match(/[\x20-\x7e]+|[^\x20-\x7e]+/g) || []).map(part => {
    const font = /^[\x20-\x7e]+$/.test(part) ? 'Helvetica' : 'bn';
    return { text: part, font, width: doc.font(font).widthOfString(part) };
  });
  const add = parts => {
    for (const part of parts) {
      if (lineWidth + part.width > width && runs.length) wrap();
      runs.push(part);
      lineWidth += part.width;
    }
  };
  for (const word of String(value).trim().split(/\s+/)) {
    const parts = measure(word);
    const wordWidth = parts.reduce((sum, part) => sum + part.width, 0);
    const space = measure(' ');
    if (lineWidth + (runs.length ? space[0].width : 0) + wordWidth > width && runs.length) wrap();
    if (runs.length) add(space);
    if (wordWidth <= width) add(parts);
    else for (const { segment } of segmenter.segment(word)) add(measure(segment));
  }
  if (runs.length) wrap();
  return lines;
}

function reportTable(doc, headers, rows) {
  const startX = 40, colW = (doc.page.width - 80) / headers.length;
  let y = doc.y;
  const cell = { width: colW - 8 };
  const bottom = doc.page.height - 40;
  const footerSpace = 24;
  const writeHeader = () => {
    doc.rect(startX, y - 4, doc.page.width - 80, 20).fill('#2b1d14');
    doc.fillColor('#d4af37').fontSize(9);
    try { doc.font('bn-bold'); } catch (e) {}
    headers.forEach((h, i) => doc.text(h, startX + i * colW + 4, y, cell));
    y += 22;
    doc.fillColor('#222').fontSize(8);
    try { doc.font('bn'); } catch (e) {}
  };
  writeHeader();
  const lineHeight = Math.ceil(doc.currentLineHeight(true));
  for (const row of rows) {
    const columns = row.map(c => reportCellLines(doc, c, cell.width));
    const height = Math.max(16, Math.max(...columns.map(lines => lines.length)) * lineHeight + 8);
    if (y + height + footerSpace > bottom) { doc.addPage(); y = 40; writeHeader(); }
    columns.forEach((lines, i) => lines.forEach((runs, j) => {
      let x = startX + i * colW + 4;
      for (const run of runs) {
        doc.font(run.font).text(run.text, x, y + j * lineHeight, { lineBreak: false });
        x += run.width;
      }
    }));
    y += height;
    doc.strokeColor('#e8dcc0').lineWidth(0.5).moveTo(startX, y - 4).lineTo(doc.page.width - 40, y - 4).stroke();
  }
  try { doc.font('bn'); } catch (e) {}
  doc.fillColor('#8a7a5f').fontSize(8);
  doc.text('মোট: ' + rows.length.toLocaleString('bn-BD') + ' টি রেকর্ড', startX, y + 8,
    { width: doc.page.width - 80, align: 'right' });
}

const REPORT_ROW_LIMIT = 500;

function reportDateFilter({ from, to }, column) {
  const valid = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
    const day = new Date(value + 'T00:00:00Z');
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
  };
  if ((from !== undefined && !valid(from)) || (to !== undefined && !valid(to)) ||
      (from && to && from > to)) return null;
  const params = [], conditions = [];
  if (from) {
    params.push(from);
    conditions.push(`${column} >= ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Dhaka')`);
  }
  if (to) {
    params.push(to);
    conditions.push(`${column} < (($${params.length}::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')`);
  }
  return { where: conditions.length ? 'WHERE ' + conditions.join(' AND ') : '', params };
}

// GET /api/admin/reports/orders?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get('/reports/orders', async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = reportDateFilter(req.query, 'o.created_at');
    if (!filter) return res.status(400).json({ error: 'INVALID_REPORT_DATES' });
    const { where, params } = filter;
    const rows = await db.query(
      `SELECT o.id, o.status, o.price, o.created_at, u.name AS user_name, u.phone AS user_phone,
              COALESCE(s.name_bn, s.name) AS service
       FROM orders o JOIN users u ON u.id = o.user_id
       LEFT JOIN services s ON s.id = o.service_id
       ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ${REPORT_ROW_LIMIT + 1}`, params);
    if (rows.rows.length > REPORT_ROW_LIMIT) return res.status(422).json({ error: 'REPORT_TOO_MANY_ROWS' });

    const doc = reportDoc('অর্ডার রিপোর্ট');
    reportTable(doc,
      ['তারিখ', 'ইউজার', 'সেবা', 'দাম', 'স্ট্যাটাস'],
      rows.rows.map(r => [
        new Date(r.created_at).toLocaleDateString('bn-BD', { timeZone: 'Asia/Dhaka' }),
        (r.user_name || '') + ' (' + (r.user_phone || '') + ')',
        r.service || '-', '৳' + Number(r.price).toLocaleString('bn-BD'), r.status,
      ]));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="orders-report.pdf"');
    doc.pipe(res); doc.end();
    await logActivity(req.user.id, 'report.orders', { from: from || null, to: to || null, count: rows.rows.length });
  } catch (e) {
    safeLog('[admin] report orders error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/reports/transactions?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get('/reports/transactions', async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = reportDateFilter(req.query, 't.created_at');
    if (!filter) return res.status(400).json({ error: 'INVALID_REPORT_DATES' });
    const { where, params } = filter;
    const rows = await db.query(
      `SELECT t.type, t.amount, t.method, t.status, t.created_at, u.name AS user_name, u.phone AS user_phone
       FROM transactions t JOIN users u ON u.id = t.user_id
       ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT ${REPORT_ROW_LIMIT + 1}`, params);
    if (rows.rows.length > REPORT_ROW_LIMIT) return res.status(422).json({ error: 'REPORT_TOO_MANY_ROWS' });

    const doc = reportDoc('লেনদেন রিপোর্ট');
    reportTable(doc,
      ['তারিখ', 'ইউজার', 'ধরন', 'টাকা', 'মাধ্যম', 'স্ট্যাটাস'],
      rows.rows.map(r => [
        new Date(r.created_at).toLocaleDateString('bn-BD', { timeZone: 'Asia/Dhaka' }),
        (r.user_name || '') + ' (' + (r.user_phone || '') + ')',
        r.type, '৳' + Number(r.amount).toLocaleString('bn-BD'), r.method || '-', r.status,
      ]));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="transactions-report.pdf"');
    doc.pipe(res); doc.end();
    await logActivity(req.user.id, 'report.transactions', { from: from || null, to: to || null, count: rows.rows.length });
  } catch (e) {
    safeLog('[admin] report transactions error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// GET /api/admin/monitor - System monitoring (user spec 2026-10-16)
router.get('/monitor', async (req, res) => {
  try {
    const [dbOk, ordC, usrC, txC] = await Promise.all([
      db.query('SELECT 1').then(() => true).catch(() => false),
      db.query("SELECT COUNT(*) AS c FROM orders WHERE created_at > NOW() - INTERVAL '24 hours'"),
      db.query("SELECT COUNT(*) AS c FROM users WHERE created_at > NOW() - INTERVAL '24 hours'"),
      db.query("SELECT COUNT(*) AS c FROM transactions WHERE created_at > NOW() - INTERVAL '24 hours'"),
    ]);
    const act = await db.query(
      'SELECT action, created_at FROM activity_log ORDER BY created_at DESC LIMIT 10'
    );
    res.json({
      ok: true,
      db: dbOk ? 'up' : 'down',
      last24h: {
        orders: Number(ordC.rows[0].c),
        users: Number(usrC.rows[0].c),
        transactions: Number(txC.rows[0].c),
      },
      recent_activity: act.rows,
      time: new Date().toISOString(),
    });
  } catch (e) {
    safeLog('[admin] monitor error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

// ---- History reset (admin, irreversible) -------------------------
// Wipes service history + customer orders + their stored files only.
// Users, balances, payments and settings are untouched. Requires the
// admin password, a typed confirmation, a backup from the last 24h and
// no in-progress orders (paid work must not be silently discarded).
const RESET_CONFIRM_TEXT = 'সব মুছুন';
const RESET_FILE_DIRS = [
  '/opt/all-in-one-abc-authentic/uploads/orders',
  '/opt/all-in-one-abc-authentic/uploads/manual',
  '/opt/all-in-one-abc-authentic/uploads/engine-jobs',
];
router.post('/reset-history', async (req, res) => {
  try {
    const b = req.body || {};
    if (String(b.confirm_text || '').trim() !== RESET_CONFIRM_TEXT) return res.status(400).json({ error: 'CONFIRM_TEXT' });
    const ur = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    const hash = ur.rows[0] && ur.rows[0].password_hash;
    const ok = hash && b.admin_password ? await verifyPassword(String(b.admin_password), hash) : false;
    if (!ok) return res.status(403).json({ error: 'WRONG_PASSWORD' });
    const br = await db.query("SELECT value FROM settings WHERE key = 'backup.last' LIMIT 1");
    let last = br.rows[0] && br.rows[0].value;
    try { if (typeof last === 'string') last = JSON.parse(last); } catch (_) { last = null; }
    const at = last && last.at ? Date.parse(last.at) : NaN;
    if (!Number.isFinite(at) || Date.now() - at > 24 * 3600 * 1000) return res.status(409).json({ error: 'BACKUP_REQUIRED' });
    let counts;
    await db.withTransaction(async (client) => {
      const act = await client.query("SELECT COUNT(*)::int AS n FROM orders WHERE status IN ('new','pending','processing')");
      const n = Number(act.rows[0] && act.rows[0].n) || 0;
      if (n > 0) { const e = new Error('ACTIVE_ORDERS'); e.active = n; throw e; }
      counts = {};
      for (const t of ['order_support_messages', 'chat_messages', 'order_status_history', 'orders', 'engine_jobs', 'manual_submissions', 'bdris_applications']) {
        const where = t === 'chat_messages' ? ' WHERE order_id IS NOT NULL' : '';
        const r = await client.query('DELETE FROM ' + t + where);
        counts[t] = r.rowCount || 0;
      }
    });
    let files = 0;
    const path = require('path');
    for (const dir of RESET_FILE_DIRS) {
      try {
        for (const f of fs.readdirSync(dir)) {
          const fp = path.join(dir, f);
          try { if (fs.statSync(fp).isFile()) { fs.unlinkSync(fp); files++; } } catch (_) {}
        }
      } catch (_) { /* dir may not exist */ }
    }
    await logActivity(req.user.id, 'history.reset', { counts, files });
    res.json({ ok: true, counts, files });
  } catch (e) {
    if (e.message === 'ACTIVE_ORDERS') return res.status(409).json({ error: 'ACTIVE_ORDERS', active: e.active });
    safeLog('[admin] history reset error:', e.message);
    res.status(500).json({ error: 'FAILED' });
  }
});

module.exports = router;
