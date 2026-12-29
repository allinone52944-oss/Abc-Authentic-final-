'use strict';

const { createHash } = require('node:crypto');
const engine = require('../../engines/abc-engine');

// Only a bounded, session-scoped in-flight result lives in RAM. The browser
// already polls 202 responses. No index or raw area file is written here.
const jobs = new Map();
const maxJobs = 12;
let backupActive = false;

// A single stalled compact read may use one spare request across all jobs.
// Never duplicate multi-page scans, payments, or requests under load.
async function compactRead(config, query, signal) {
  const stop = new AbortController();
  const child = AbortSignal.any([signal,stop.signal]);
  const read = () => engine.remoteSearch(config,query,0,child);
  const primary = read();
  let timer;
  try {
    const slow = new Promise(resolve => {timer=setTimeout(()=>resolve(null),query.operation ? 360 : 210);});
    const first = await Promise.race([primary,slow]);
    if (first || signal.aborted || backupActive || jobs.size>1) return await primary;
    backupActive=true;
    try { return await Promise.any([primary,read()]); }
    catch (error) { throw error.errors?.[0] || error; }
    finally { backupActive=false; }
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}
const { indexed } = require('./abcIndexedSearch');

async function collect(config, query, job) {
  const start = Date.now();
  async function fullSearch(plan, partial) {
    const controller = new AbortController();
    const signal = AbortSignal.any([job.abort.signal,AbortSignal.timeout(95000),controller.signal]);
    const publish = results => job.publish({state:'partial',results,took_ms:Date.now()-start});
    let results;
    try { results = await indexed(config,query,signal,plan,publish,partial); }
    finally { controller.abort(); }
    return {state:'ready',results,took_ms:Date.now()-start};
  }
  const remote = new AbortController();
  const results = [], fallback = [];
  async function page(cursor) {
    const signal = AbortSignal.any([job.abort.signal, remote.signal, AbortSignal.timeout(15000)]);
    try {
      return cursor===0 ? await compactRead(config,{...query,indexed:true,smallPage:true},signal)
        : await engine.remoteSearch(config,query,cursor,signal);
    } catch (error) {
      if (cursor === 0 && error.status === 503) return {needsStream:true};
      if (error.limited || error.status !== 503 || signal.aborted) throw error;
      const halves = await Promise.all([1, 2].map(part =>
        engine.remoteSearch(config, { ...query, part }, cursor, signal)));
      const [a,b] = halves;
      if (a.blocks !== b.blocks) throw new Error('Area changed');
      return { blocks: a.blocks, next: b.next, results: a.results.concat(b.results).slice(0, 30),
        fallback: a.fallback.concat(b.fallback).slice(0, 30) };
    }
  }
  let timer, tailPromise, publishTimer;
  const stop = new AbortController();
  const continuation = () => {
    if (!tailPromise) {
      const signal = AbortSignal.any([job.abort.signal,stop.signal,AbortSignal.timeout(900)]);
      tailPromise = compactRead(config, {...query,smallPage:true,operation:'continuation'},signal).catch(()=>null);
    }
    return tailPromise;
  };
  try {
    // Overlap at most one additional read on slow, single-term requests.
    if (jobs.size <= 2 && !query.guardian && !query.mother && !query.gender &&
        /^\p{Script=Bengali}{2,7}$/u.test(query.name || '')) timer=setTimeout(()=>{
      // Prioritize the first 30 rows. Never speculate on a second range
      // while a spare read is recovering the first one.
      if (!backupActive && jobs.size <= 2) continuation();
    },240);
    const first = await page(0);
    clearTimeout(timer);
    const publish = () => job.publish({state:'partial',results:first.partial,took_ms:Date.now()-start});
    if (first.partial?.length && !first.canContinue) publish();
    if (first.canContinue && first.partial?.length) {
      // Only a complete ordered prefix can finish early. Literal matches
      // remain deferred until the full index has settled their priority.
      publishTimer=setTimeout(publish,Math.max(0,550-(Date.now()-start)));
      const tail = await continuation();
      clearTimeout(publishTimer);
      if (tail?.results?.length && first.partial.length + tail.results.length >= 30) {
        const ordered = (items,lo,hi) => items.every(({rowIndex:n},i) =>
          Number.isSafeInteger(n) && n>=lo && n<hi && (!i || items[i-1].rowIndex<n));
        if (ordered(first.partial,0,3072) && ordered(tail.results,3072,8192))
          return {state:'ready',results:first.partial.concat(tail.results).slice(0,30),took_ms:Date.now()-start};
      }
    }
    if (first.partial?.length && first.canContinue) publish();
    if (first.needsStream || first.indexPlan) return fullSearch(first.indexPlan, first.partial);
    function append(data) {
      if (data.blocks !== first.blocks) throw new Error('Area changed');
      results.push(...data.results.slice(0, 30 - results.length));
      fallback.push(...data.fallback.slice(0, 30 - fallback.length));
    }
    append(first);
    if (first.next !== null) {
      for (let i = 1; i < first.blocks && results.length < 30; i += 3) {
        const batch = Array.from({ length: Math.min(3, first.blocks - i) }, (_, j) => page(i + j));
        for (const data of await Promise.all(batch)) append(data);
      }
    }
    return { state: 'ready', results: results.concat(fallback).slice(0, 30), took_ms: Date.now() - start };
  } catch (error) {
    remote.abort();
    if (!error.limited || job.abort.signal.aborted) throw error;
    return fullSearch();
  } finally {
    clearTimeout(timer);
    clearTimeout(publishTimer);
    stop.abort();
  }
}

async function findRemote(config, session, query, progressive=false) {
  const key = createHash('sha256').update(JSON.stringify([session, query])).digest('hex');
  let job = jobs.get(key);
  if (!job) {
    if (jobs.size >= maxJobs) return { state: 'busy' };
    job = { abort: new AbortController() };
    job.partial = new Promise(resolve=>{job.publish=resolve;});
    jobs.set(key, job);
    job.result = collect(config, query, job).catch(error => {
      job.abort.abort();
      console.warn('[abc-search] upstream search failed', error.name);
      return { state: 'unavailable' };
    });
  }
  clearTimeout(job.expire);
  job.expire = setTimeout(() => {
    job.abort.abort();
    if (jobs.get(key) === job) jobs.delete(key);
  }, 30000);
  job.expire.unref();
  let timer;
  try {
    const wait = new Promise(resolve => {
      timer = setTimeout(() => resolve({ state: 'preparing' }), 6000);
    });
    const result = await Promise.race(progressive ? [job.result,job.partial,wait] : [job.result,wait]);
    if (result.state !== 'partial' && result.state !== 'preparing' && jobs.get(key) === job) {
      clearTimeout(job.expire);
      jobs.delete(key);
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { findRemote };
