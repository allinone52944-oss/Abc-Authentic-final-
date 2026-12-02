'use strict';

const path = require('node:path');

const views = Object.freeze({
  mrp: 'passport.html',
  epassport: 'epassport.html',
});
const frontend = path.join(__dirname, '..', '..', 'frontend');

function passportWorkspace(req, res) {
  return serve(req, res, false);
}

function serve(req, res, embedded) {
  const mode = req.query.mode;
  if ((embedded || mode !== undefined) && (typeof mode !== 'string' || !Object.hasOwn(views, mode))) {
    return res.sendStatus(404);
  }

  // This HTML is public like the legacy pages. The service APIs still require
  // authentication. Inline document fonts and local image previews need data/blob.
  res.set('Content-Security-Policy', [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    embedded ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    "frame-src 'self' blob:",
  ].join('; '));
  res.set('Cache-Control', 'no-store');
  res.set('X-Frame-Options', embedded ? 'SAMEORIGIN' : 'DENY');
  return res.sendFile(embedded ? views[mode] : 'passport-workspace.html', { root: frontend, cacheControl: false });
}

module.exports = passportWorkspace;
module.exports.form = (req, res) => serve(req, res, true);
