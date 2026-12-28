'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const engine = require('../../engines/abc-engine');
const { cacheDir, shardFile, buildIndex } = require('./abcEngineSearch');

function plan(manifest, secret) {
  const ids = new Set();
  if (!manifest.generated_at || !Array.isArray(manifest.shards) ||
      !manifest.shards.length || manifest.shards.length !== manifest.total_shards) {
    throw new Error('Incomplete manifest');
  }
  const areas = manifest.shards.map(({ id, voters, raw_bytes, gz_bytes }) => {
    if (!/^[a-f0-9]{12}$/.test(id) || ids.has(id) ||
        ![voters, raw_bytes, gz_bytes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('Invalid area metadata');
    }
    ids.add(id);
    const revision = createHash('sha256').update(JSON.stringify([
      'compact-v2', secret, manifest.version, manifest.generated_at, id, voters, raw_bytes, gz_bytes,
    ])).digest('hex');
    return { id, voters, revision };
  });
  if (areas.reduce((sum, area) => sum + area.voters, 0) !== manifest.total_voters) {
    throw new Error('Inconsistent manifest count');
  }
  return areas;
}

async function current(area) {
  const target = shardFile(area.id);
  try {
    const info = await fs.stat(target);
    if (!info.size || await fs.readFile(target + '.revision', 'utf8') !== area.revision) return false;
    // Only renew after the upstream manifest confirmed this release.
    if (Date.now() - info.mtimeMs > 6 * 3600000) {
      const now = new Date();
      await fs.utimes(target, now, now);
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function run() {
  require('dotenv').config();
  const config = engine.configuration();
  if (!config) throw new Error('Configuration missing');
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const started = Date.now();
  const areas = plan(await engine.fetchSearchManifest(config, AbortSignal.timeout(45000)), config.secret);
  const pending = [];
  const recentErrors = new Set();
  const failuresFile = path.join(cacheDir, 'failed-areas.json');
  const lastErrors = new Set((await fs.readFile(failuresFile, 'utf8').catch(() => '')).match(/[a-f0-9]{12}/g) || []);
  let ready = 0, failed = 0, records = 0;
  for (const area of areas) {
    if (await current(area)) { ready++; records += area.voters; }
    else if (!lastErrors.has(area.id)) pending.push(area);
  }
  const status = async () => {
    const file = path.join(cacheDir, 'coverage.json');
    await fs.writeFile(file + '.tmp', JSON.stringify({
      total: areas.length, ready, records, failed, checked: new Date().toISOString(),
    }), { mode: 0o600 });
    await fs.rename(file + '.tmp', file);
  };
  // Defer failures for one batch so one broken source cannot starve other areas.
  await fs.writeFile(failuresFile, '[]', { mode: 0o600 });
  await status();
  pending.sort((a, b) => a.voters - b.voters);
  // Mix large and small areas, one build at a time. Recheck the manifest
  // between batches. Atomic revisions let a restarted service resume.
  let turn = 0;
  while (pending.length && Date.now() - started < 3600000) {
    const area = ++turn % 10 === 0 ? pending.pop() : pending.shift();
    const { id } = area;
    const disk = await fs.statfs(cacheDir);
    if (disk.bavail * disk.bsize < 6 * 1024 ** 3) throw new Error('Disk reserve reached');
    // Give interactive work priority during swap or scheduled OS maintenance.
    const pressure = await fs.readFile('/proc/pressure/memory', 'utf8').catch(() => '');
    if (Number(pressure.match(/full avg10=([0-9.]+)/)?.[1]) > 5) {
      pending.unshift(area);
      await sleep(15000);
      continue;
    }
    const begin = Date.now();
    try {
      const built = await buildIndex(id,
        signal => engine.fetchSearchShard(config, id, signal),
        (row, index) => engine.searchPreview(config.secret, id, row, index),
        config.secret, area);
      if (built) {
        ready++;
        records += area.voters;
        console.log('[abc-index] ready=%d/%d area=%s rows=%d ms=%d',
          ready, areas.length, id, area.voters, Date.now() - begin);
      }
    } catch (error) {
      failed++;
      recentErrors.add(id);
      await fs.writeFile(failuresFile, JSON.stringify([...recentErrors]), { mode: 0o600 });
      console.error('[abc-index] failed area=%s type=%s', id, error.code || error.name);
      if (failed >= 5) break;
    }
    await status();
    await sleep(750);
  }
  await status();
  if (failed) process.exitCode = 1;
}

if (require.main === module) run().catch(error => {
  console.error('[abc-index] stopped:', error.code || error.name);
  process.exitCode = 1;
});
module.exports = { plan, current };
