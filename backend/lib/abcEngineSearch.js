'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { redactShardStream } = require('./abcEngineShardStream');

const worker = path.join(__dirname, 'abcEngineSearch.py');
const cacheDir = path.resolve(process.env.ABC_ENGINE_SEARCH_DIR ||
  path.join(process.cwd(), 'private', 'abc-search'));
const maxAgeMs = 24 * 60 * 60 * 1000;
let activeBuild;
const failures = new Map();
let activeQueries = 0;

function shardFile(id) {
  if (!/^[a-f0-9]{12}$/.test(id)) throw new Error('Invalid area');
  return path.join(cacheDir, id + '.sqlite');
}

function startWorker(mode, filename, signal) {
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3', [worker, mode, filename], {
    stdio: ['pipe', 'pipe', 'ignore'], signal,
  });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Search worker failed')));
  });
  finished.catch(() => {});
  return { process: child, finished };
}

async function buildIndex(id, source, preview) {
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const temp = await fs.mkdtemp(path.join(cacheDir, 'index-'));
  const filename = path.join(temp, 'search.sqlite');
  const signal = AbortSignal.timeout(420000);
  const { process, finished } = startWorker('build', filename, signal);
  process.stdout.resume();
  try {
    const body = await source(signal);
    await Promise.all([
      pipeline(redactShardStream(body, preview, { rowsOnly: true }), process.stdin, { signal }),
      finished,
    ]);
    await fs.chmod(filename, 0o600);
    await fs.rename(filename, shardFile(id));
    const indexes = await Promise.all((await fs.readdir(cacheDir))
      .filter(name => /^[a-f0-9]{12}\.sqlite$/.test(name))
      .map(async name => {
        const file = path.join(cacheDir, name);
        return { file, mtime: (await fs.stat(file)).mtimeMs };
      }));
    indexes.sort((a, b) => b.mtime - a.mtime);
    for (const entry of indexes.slice(8)) await fs.unlink(entry.file);
  } finally {
    process.kill();
    await finished.catch(() => {});
    await fs.unlink(filename).catch(() => {});
    await fs.rmdir(temp);
  }
}

async function findRecords(id, query, source, preview) {
  const filename = shardFile(id);
  const info = await fs.stat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info || Date.now() - info.mtimeMs >= maxAgeMs) {
    if (Date.now() - (failures.get(id) || 0) < 30000) return { state: 'unavailable' };
    if (!activeBuild) {
      activeBuild = buildIndex(id, source, preview).catch(() => {
        if (failures.size >= 16) failures.delete(failures.keys().next().value);
        failures.set(id, Date.now());
        console.warn('[abc-search] index preparation failed for area ' + id);
      }).finally(() => { activeBuild = null; });
    }
    return { state: 'preparing' };
  }
  if (activeQueries >= 6) return { state: 'busy' };
  activeQueries++;
  try {
    const signal = AbortSignal.timeout(12000);
    const { process, finished } = startWorker('search', filename, signal);
    process.stdin.on('error', () => {});
    process.stdin.end(JSON.stringify(query));
    let output = '';
    for await (const chunk of process.stdout) {
      output += chunk.toString('utf8');
      if (output.length > 256 * 1024) { process.kill(); throw new Error('Search response too large'); }
    }
    await finished;
    return { state: 'ready', ...JSON.parse(output) };
  } finally {
    activeQueries--;
  }
}

module.exports = { findRecords, buildIndex };
