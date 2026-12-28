'use strict';

const engine = require('../../engines/abc-engine');
let active = 0;

module.exports = async function family(config, token, res) {
  if (active >= 4) return { ok: false, status: 429 };
  active++;
  const abort = new AbortController();
  const stop = () => abort.abort();
  res.once('close', stop);
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(55000)]);
  const start = Date.now();
  try {
    const { computeFamilyInShard, peer, isMeaningfulHouse } = await import('../../engines/abc-engine/family.mjs');
    const { shard: shardId, index } = engine.parseUnlockToken(token);
    async function load(family, cursor, params) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await engine.signedPage(config, { family, shardId, ...params }, cursor, signal);
        } catch (error) {
          if (signal.aborted || error.status !== 503 || attempt >= 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
        }
      }
    }
    const { center, area, areaName, blocks } = await load('center', 0, { index, token });
    if (center[0] !== index || !Number.isInteger(blocks) || blocks < 1 || blocks > 512) throw Error();
    const origin = { ...peer(center), area_name: areaName };
    const house = isMeaningfulHouse(origin.house_key, areaName) ? origin.house_key.replace(/ /g,'') : '';
    const voters = [], locations = new Map();
    async function scan(cursor) {
      try {
        return (await load('peers', cursor, { area, house })).peers;
      } catch (error) {
        if (error.status !== 503 || signal.aborted) throw error;
        const a = await load('peers', cursor, { area, house, part: 1 });
        const b = await load('peers', cursor, { area, house, part: 2 });
        return a.peers.concat(b.peers);
      }
    }
    for (let i = 0; i < blocks; i += 3) {
      const pages = await Promise.all(Array.from({ length: Math.min(3, blocks - i) }, (_, j) => scan(i+j)));
      for (const [j, rows] of pages.entries()) {
        if (voters.length + rows.length > 40000) throw Error('Too many candidates');
        for (const row of rows) {
          locations.set(row[0], i+j);
          voters.push(peer(row));
        }
      }
    }
    if (!locations.has(index)) throw Error();
    const match = computeFamilyInShard(voters, origin);
    const byBlock = new Map(), previews = new Map();
    for (const item of match.all_members) {
      const block = locations.get(item.rowIndex);
      if (!byBlock.has(block)) byBlock.set(block, []);
      byBlock.get(block).push(item.rowIndex);
    }
    for (const [block, ids] of byBlock) {
      const { members } = await load('members', block, { ids });
      for (const item of members) previews.set(item.index, engine.decodePreview({ shardId }, item));
    }
    const convert = ({ rowIndex, relation, relation_bn, score, reason }) => {
      const item = previews.get(rowIndex);
      if (!item) throw Error();
      return { ...item, relation, relation_bn, score, reason };
    };
    return { ok: true, center: convert(origin), all_members: match.all_members.map(convert),
      groups: Object.fromEntries(Object.entries(match.groups).map(([k, items]) => [k, items.map(convert)])),
      summary: { ...match.summary, took_ms: Date.now() - start } };
  } catch (error) {
    console.warn('[abc-family] lookup failed', error.name, error.status);
    return { ok: false, status: error.status === 403 ? 403 : 503 };
  } finally {
    res.off('close', stop);
    stop();
    active--;
  }
};
