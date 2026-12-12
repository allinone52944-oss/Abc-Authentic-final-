'use strict';

const fs = require('node:fs');

const MIN_ORIGINAL_BYTES = 8000;
const PDF_HEADER = Buffer.from('%PDF-');
const END_OF_FILE = Buffer.from('%%EOF');
const TAIL_BYTES = 2048;

function isCompleteForm1Pdf(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length > MIN_ORIGINAL_BYTES
    && bytes.subarray(0, PDF_HEADER.length).equals(PDF_HEADER)
    && bytes.subarray(-TAIL_BYTES).includes(END_OF_FILE);
}

function storedForm1Size(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size <= MIN_ORIGINAL_BYTES) return 0;
    const header = Buffer.alloc(PDF_HEADER.length);
    const tail = Buffer.alloc(TAIL_BYTES);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length
      || fs.readSync(fd, tail, 0, tail.length, info.size - tail.length) !== tail.length) return 0;
    return header.equals(PDF_HEADER) && tail.includes(END_OF_FILE) ? info.size : 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { isCompleteForm1Pdf, storedForm1Size };
