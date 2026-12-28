'use strict';

const { JSONParser, TokenType } = require('@streamparser/json');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');

async function* decode(body) {
  const source = Readable.from(body);
  const chunks = source.iterator({ destroyOnReturn: false });
  try {
    let start = Buffer.alloc(0);
    while (start.length < 2) {
      const next = await chunks.next();
      if (next.done) break;
      start = Buffer.concat([start, Buffer.from(next.value)]);
    }
    async function* bytes() { yield start; yield* chunks; }
    const input = Readable.from(bytes());
    if (start[0] !== 0x1f || start[1] !== 0x8b) {
      yield* input;
      return;
    }
    const gunzip = createGunzip();
    const finished = pipeline(input, gunzip);
    finished.catch(() => {});
    try { yield* gunzip; await finished; }
    finally { gunzip.destroy(); }
  } finally {
    source.destroy();
  }
}

async function* redactShardStream(body, redactRow, { rowsOnly = false } = {}) {
  const parser = new JSONParser({ paths: ['$.r.*', '$.div', '$.dist', '$.upz'], keepStack: false });
  const metadata = { div: '', dist: '', upz: '' };
  let size = 0;
  let count = 0;
  let depth = 0;
  let expectKey = false;
  let pendingRows = false;
  let foundRows = false;
  let pending = [];
  parser.onToken = ({ token, value }) => {
    if (!depth && token !== TokenType.LEFT_BRACE && !foundRows) throw new Error('Invalid shard');
    if (depth === 1 && pendingRows && token !== TokenType.COLON) {
      if (foundRows || token !== TokenType.LEFT_BRACKET) throw new Error('Invalid shard rows');
      foundRows = true;
      pendingRows = false;
    }
    if (depth === 1 && expectKey && token === TokenType.STRING) {
      pendingRows = value === 'r';
      expectKey = false;
    }
    if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) depth++;
    if (token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET) depth--;
    if (depth === 1 && (token === TokenType.LEFT_BRACE || token === TokenType.COMMA)) expectKey = true;
  };
  parser.onValue = ({ value, key, parent, stack }) => {
    if (stack.length === 1 && Object.hasOwn(metadata, key)) {
      if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error('Invalid shard metadata');
      metadata[key] = String(value ?? '');
      return;
    }
    if (stack.length !== 2 || !Array.isArray(parent) || key !== count) throw new Error('Invalid shard row');
    const row = JSON.stringify(redactRow(value, count));
    pending.push(rowsOnly ? row + '\n' : (count ? ',' : '') + row);
    count++;
  };
  if (!rowsOnly) yield '{"r":[';
  for await (const chunk of decode(body)) {
    size += chunk.length;
    if (size > (rowsOnly ? 384 : 256) * 1024 * 1024) throw new Error('Shard too large');
    for (let offset = 0; offset < chunk.length; offset += 32768) {
      parser.write(chunk.subarray(offset, offset + 32768));
      if (pending.length) { yield pending.join(''); pending = []; }
    }
  }
  if (!parser.isEnded) parser.end();
  if (!foundRows) throw new Error('Invalid shard');
  if (!rowsOnly) yield '],' + JSON.stringify(metadata).slice(1);
}

module.exports = { redactShardStream, decode };
