'use strict';

const engine = require('../../engines/abc-engine');
let active = 0;
let backupActive = false;

// Only hedge a foreground read. Never duplicate a payment, a background
// preparation, or the full multi-block fallback. Bound extra work per worker.
async function firstPage(config, query, signal) {
  const read = child => engine.signedPage(config, query, 0, child);
  if (query.warmOnly) return read(signal);
  const stop = new AbortController();
  const child = AbortSignal.any([signal, stop.signal]);
  let timer;
  const primary = read(child);
  try {
    const delayed = new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 600);
    });
    const result = await Promise.race([primary, delayed]);
    if (result || signal.aborted || backupActive || active > 1) return await primary;
    backupActive = true;
    try {
      return await Promise.any([primary, read(child)]);
    } catch (error) {
      throw error.errors?.[0] || error;
    } finally {
      backupActive = false;
    }
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

// Apply the same conservative display rules to every upstream response.
// A guardian labelled husband is never evidence of paternity.
function present(all, summary, start) {
  const [center, ...others] = all;
  if (center?.relation !== 'self') throw Error('Invalid family center');
  const clean = value => String(value || '').normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase();
  const same = (a,b) => Boolean(clean(a)) && clean(a) === clean(b);
  const father = p => p.father_label === 'পিতা' ? p.father : '';
  const husband = p => p.father_label === 'স্বামী' ? p.father : '';
  const plausible = p => {
    switch (p.relation) {
      case 'father': return same(father(center),p.name);
      case 'mother': return same(center.mother,p.name);
      case 'sibling': return same(father(center),father(p)) && same(center.mother,p.mother);
      case 'spouse': return same(husband(center),p.name) || same(husband(p),center.name);
      case 'child': return same(center.gender === 'male' ? father(p) : p.mother,center.name);
      default: return false;
    }
  };
  const candidates = others.filter(plausible);
  const keys = {father:'parents',mother:'parents',spouse:'spouse',sibling:'siblings',child:'children'};
  const groups = {parents:[],spouse:[],siblings:[],children:[],same_house:[]};
  const members = [center];
  for (const p of candidates) {
    if (['father','mother','spouse'].includes(p.relation) &&
        candidates.some(x=>x!==p && x.relation===p.relation)) continue;
    const member = {...p,relation_bn:(p.relation_bn || '').replace(/ \(সম্ভাব্য\)$/u,'')+' (সম্ভাব্য)'};
    groups[keys[p.relation]].push(member);
    members.push(member);
  }
  const male = members.filter(m=>m.gender==='male').length;
  return {ok:true,center,all_members:members,groups,summary:{
    total_members:members.length,male,female:members.length-male,
    scope:'area',area_total:summary.area_total,took_ms:Date.now()-start
  }};
}

async function family(config, token, res, warmOnly = false) {
  if (active >= 4) return { ok: false, status: 429 };
  active++;
  const abort = new AbortController();
  const stop = () => abort.abort();
  res?.once('close', stop);
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(warmOnly ? 1800 : 55000)]);
  const start = Date.now();
  try {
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
    let quick;
    try {
      const params = { index, token, localOnly: true, fast: true, includePeers: !warmOnly, warmOnly };
      try {
        quick = await firstPage(config, { family: 'center', shardId, ...params }, signal);
      } catch (error) {
        if (!error.limited || warmOnly || signal.aborted) throw error;
        quick = await engine.signedPage(config, {family:'center',shardId,...params},0,signal);
      }
    } catch (error) {
      if (signal.aborted || error.status !== 503) throw error;
    }
    if (warmOnly && !quick?.members) return { ok: false };
    if (quick?.members) {
      if (quick.members.length > 54 || quick.members[0]?.token !== token) throw Error();
      const all = quick.members.map(({ relation, relation_bn, score, reason, ...item }) =>
        ({ ...engine.decodePreview({ shardId }, item), relation, relation_bn, score, reason }));
      return present(all, quick.summary, start);
    }
    const { center, area, areaName, blocks, relevant, cursor: initial, peers } =
      quick || await load('center', 0, { index, token, includePeers: true });
    if (center[0] !== index || !Number.isInteger(blocks) || blocks < 1 || blocks > 512) throw Error();
    const { computeFamilyInShard, peer } = await import('../../engines/abc-engine/family.mjs');
    const origin = { ...peer(center), area_name: areaName };
    // A street or house label can recur in unrelated electoral areas.
    const house = '';
    const voters = [], locations = new Map();
    const selected = relevant?.includes(initial)
      ? relevant : Array.from({ length: blocks }, (_, i) => i);
    async function scan(cursor) {
      if (cursor === initial && peers) return peers;
      try {
        return (await load('peers', cursor, { area, house })).peers;
      } catch (error) {
        if (error.status !== 503 || signal.aborted) throw error;
        const a = await load('peers', cursor, { area, house, part: 1 });
        const b = await load('peers', cursor, { area, house, part: 2 });
        return a.peers.concat(b.peers);
      }
    }
    for (let i = 0; i < selected.length; i += 3) {
      const pages = await Promise.all(selected.slice(i, i+3).map(scan));
      for (const [j, rows] of pages.entries()) {
        if (voters.length + rows.length > 40000) throw Error('Too many candidates');
        for (const row of rows) {
          locations.set(row[0], selected[i+j]);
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
    await Promise.all([...byBlock].map(async ([block, ids]) => {
      const { members } = await load('members', block, { ids });
      for (const item of members) previews.set(item.index, engine.decodePreview({ shardId }, item));
    }));
    const convert = ({ rowIndex, relation, relation_bn, score, reason }) => {
      const item = previews.get(rowIndex);
      if (!item) throw Error();
      return { ...item, relation, relation_bn, score, reason };
    };
    return present(match.all_members.map(convert), match.summary, start);
  } catch (error) {
    if (!warmOnly) console.warn('[abc-family] lookup failed', error.name, error.status);
    return { ok: false, status: error.status === 403 ? 403 : 503 };
  } finally {
    res?.off('close', stop);
    stop();
    active--;
  }
};

// Access is checked by abcEngineSso before every read. Only locked previews
// are retained in process memory, scoped to one session and signed record.
const previews = new Map();
let warming = false;
function remember(key, value) {
  const item = { value };
  if (previews.size >= 64) previews.delete(previews.keys().next().value);
  previews.set(key, item);
  setTimeout(() => {
    if (previews.get(key) === item) previews.delete(key);
  }, 60000).unref();
}

async function lookup(config, token, res, session) {
  if (!session) return family(config, token, res);
  const key = JSON.stringify([session, token]);
  const existing = previews.get(key);
  if (existing) {
    const result = await existing.value;
    if (result.ok) return { ...result, reused: true };
    if (res.destroyed) return result;
  }
  const result = await family(config, token, res);
  if (result.ok) remember(key, result);
  return result;
}

lookup.warm = (config, token, session) => {
  if (!session || !engine.parseUnlockToken(token)) return;
  const key = JSON.stringify([session, token]);
  if (previews.has(key)) return previews.get(key).value;
  if (warming || active > 0) return;
  warming = true;
  const job = family(config, token, null, true);
  remember(key, job);
  job.then(result => {
    if (!result.ok && previews.get(key)?.value === job) previews.delete(key);
    warming = false;
  });
  return job;
};

module.exports = lookup;
