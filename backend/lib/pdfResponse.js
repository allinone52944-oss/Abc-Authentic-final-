'use strict';

function isCompletePdf(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.toString('ascii', 0, 5) !== '%PDF-') return false;
  const tail = bytes.subarray(-1024).toString('latin1');
  const trailer = /(?:^|[\r\n])startxref\s+(\d+)\s+%%EOF[ \t\r\n\f\0]*$/.exec(tail);
  if (!trailer) return false;
  const offset = Number(trailer[1]);
  if (!Number.isSafeInteger(offset) || offset < 8 || offset >= bytes.length) return false;
  const section = bytes.toString('latin1', offset, offset + 1024);
  return /^xref\s/.test(section) ||
    (/^\d+\s+\d+\s+obj\b/.test(section) && /\/Type\s*\/XRef\b/.test(section));
}

module.exports = { isCompletePdf };
