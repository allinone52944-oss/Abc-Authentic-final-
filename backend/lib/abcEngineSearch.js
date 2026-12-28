'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { redactShardStream } = require('./abcEngineShardStream');

const { createHash } = require('node:crypto');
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

function startWorker(mode, filename, signal, expected) {
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3', [worker, mode, filename, ...(expected == null ? [] : [String(expected)])], {
    stdio: ['pipe', 'pipe', 'ignore'], signal,
  });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Search worker failed')));
  });
  finished.catch(() => {});
  return { process: child, finished };
}

// Keep only a digest on disk. On expiry compare the compressed source before
// doing any JSON parsing, token generation or full-text indexing.
async function checkSource(body, previous, hash) {
  const iterator = body[Symbol.asyncIterator]();
  const buffered = [];
  let size = 0;
  async function* remaining() {
    try {
      yield* buffered;
      for (;;) {
        const item = await iterator.next();
        if (item.done) return;
        hash.update(item.value);
        yield item.value;
      }
    } finally { await iterator.return?.(); }
  }
  if (previous) {
    while (size <= 24 * 1024 * 1024) {
      const item = await iterator.next();
      if (item.done) return hash.copy().digest('hex') === previous ? null : buffered;
      size += item.value.byteLength;
      hash.update(item.value);
      buffered.push(item.value);
    }
  }
  return remaining();
}

async function buildIndex(id, source, preview, version = '', area = null) {
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const target = shardFile(id);
  const lock = target + '.lock';
  // One producer for this area across the web process and background worker.
  try {
    await fs.mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const held = await fs.stat(lock).catch(() => null);
    if (held && Date.now() - held.mtimeMs > 75 * 60 * 1000) {
      const abandoned = lock + '.' + process.pid;
      await fs.rename(lock, abandoned);
      await fs.rm(path.join(abandoned, 'search.sqlite'), { force: true });
      await fs.rmdir(abandoned);
    }
    return false;
  }
  try {
    const disk = await fs.statfs(cacheDir);
    if (process.platform !== 'win32' && disk.bavail * disk.bsize < 6 * 1024 ** 3) {
      throw new Error('Disk reserve reached');
    }
    await publish(target, source, preview, version, area);
    return true;
  } finally {
    await fs.rmdir(lock);
  }
}

async function publish(target, source, preview, version, area) {
  const stamp = target + '.sha256';
  const previous = await fs.stat(target).then(() => fs.readFile(stamp, 'utf8')).catch(() => '');
  const revision = target + '.revision';
  // The low-priority prebuilder can take longer than an interactive request.
  const signal = AbortSignal.timeout(area ? 60 * 60 * 1000 : 420000);
  const hash = createHash('sha256').update('compact-v2:' + (area?.voters ?? '') + ':' + version + ':');
  const body = await checkSource(await source(signal), previous, hash);
  if (!body) {
    const now = new Date();
    await fs.utimes(target, now, now);
    if (area) await fs.writeFile(revision, area.revision, { mode: 0o600 });
    return;
  }
  const temp = target + '.lock';
  const filename = path.join(temp, 'search.sqlite');
  const { process, finished } = startWorker('build', filename, signal, area?.voters);
  process.stdout.resume();
  try {
    await Promise.all([
      pipeline(redactShardStream(body, preview, { rowsOnly: true }), process.stdin, { signal }),
      finished,
    ]);
    await fs.chmod(filename, 0o600);
    await fs.rm(revision, { force: true });
    await fs.rm(stamp, { force: true });
    await fs.rename(filename, target);
    await fs.writeFile(stamp, hash.digest('hex'), { mode: 0o600 });
    if (area) await fs.writeFile(revision, area.revision, { mode: 0o600 });
  } finally {
    process.kill();
    await finished.catch(() => {});
    await fs.unlink(filename).catch(() => {});
  }
}

async function findRecords(id, query, source, preview, version = '') {
  const filename = shardFile(id);
  const info = await fs.stat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info || Date.now() - info.mtimeMs >= maxAgeMs) {
    if (Date.now() - (failures.get(id) || 0) < 30000) return { state: 'unavailable' };
    if (!activeBuild) {
      activeBuild = buildIndex(id, source, preview, version).catch(() => {
        if (failures.size >= 16) failures.delete(failures.keys().next().value);
        failures.set(id, Date.now());
        console.warn('[abc-search] index preparation failed for area ' + id);
      }).finally(() => { activeBuild = null; });
    }
    return { state: 'preparing' };
  }
  if (!query) return { state: 'ready' };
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

module.exports = { findRecords, buildIndex, shardFile, cacheDir };
