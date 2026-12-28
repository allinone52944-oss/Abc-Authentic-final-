'use strict';
const { Worker, parentPort, workerData, isMainThread } = require('node:worker_threads');
const engine = require('../../engines/abc-engine');
const { redactShardStream } = require('./abcEngineShardStream');
const aliases = require('./abcEngineNameAliases.json');
const letters = { 'ী':'ি','ূ':'ু','ষ':'স','শ':'স','ণ':'ন','ৎ':'ত' };
function normalize(value) {
  return String(value ?? '').normalize('NFC').toLowerCase().replace(/য়/g,'য')
    .replace(/[ীূষশণৎ]/g, c => letters[c]).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}
async function scan(body, query, secret) {
  const terms = [];
  for (const [field, column] of [['name',1],['guardian',2],['mother',4]]) {
    for (const token of normalize(query[field]).split(' ').filter(Boolean)) {
      const words = Object.hasOwn(aliases,token) ? aliases[token].map(normalize) : [token];
      terms.push({column, token, words});
    }
  }
  if (!terms.length) return [];
  const hits = [], fallback = [];
  function visit(row,index) {
    if (!Array.isArray(row) || row.length < 14) throw new Error('Invalid row');
    if (hits.length === 30 || (query.gender && query.gender !== (row[5] ? 'female' : 'male'))) return null;
    let field, text, preferred = true, original = fallback.length < 30;
    for (const t of terms) {
      if (field !== t.column) { field = t.column; text = normalize(row[field]); }
      preferred = preferred && t.words.some(word => text.includes(word));
      original = original && text.includes(t.token);
      if (!preferred && !original) return null;
    }
    (preferred ? hits : fallback).push(engine.searchPreview(secret, query.shardId, row, index));
    return null;
  }
  for await (const _ of redactShardStream(body, visit, {rowsOnly:true})) {
    if (hits.length === 30) break;
  }
  return hits.concat(fallback).slice(0,30);
}
if (!isMainThread && workerData?.abcStream) {
  const {config,query} = workerData;
  engine.fetchSearchShard(config, query.shardId, AbortSignal.timeout(90000))
    .then(body => scan(body,query,config.secret))
    .then(results => parentPort.postMessage(results))
    .catch(() => parentPort.postMessage(null));
}

let active = 0;
async function stream(config, query, signal) {
  signal.throwIfAborted();
  if (active >= 2) return null;
  const worker = new Worker(__filename, {workerData:{abcStream:true,config,query},
    resourceLimits:{maxOldGenerationSizeMb:64}});
  active++;
  const stop = () => worker.terminate();
  signal.addEventListener('abort', stop, {once:true});
  try {
    return await new Promise((resolve,reject) => {
      worker.once('message', rows => Array.isArray(rows) ? resolve(rows) : reject(new Error('Stream unavailable')));
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Stream stopped')));
    });
  } finally {
    signal.removeEventListener('abort',stop);
    await worker.terminate();
    active--;
  }
}
module.exports = {stream,scan};
