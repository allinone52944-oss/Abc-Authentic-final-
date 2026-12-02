'use strict';

const path = require('node:path');

const views = Object.freeze({
  mrp: 'passport.html',
  epassport: 'epassport.html',
});
const frontend = path.join(__dirname, '..', '..', 'frontend');

function passportWorkspace(req, res) {
  const mode = req.query.mode ?? 'mrp';
  if (typeof mode !== 'string' || !Object.hasOwn(views, mode)) return res.sendStatus(404);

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
    "frame-ancestors 'none'",
  ].join('; '));
  res.set('Cache-Control', 'no-store');
  return res.sendFile(views[mode], { root: frontend, cacheControl: false });
}

module.exports = passportWorkspace;
