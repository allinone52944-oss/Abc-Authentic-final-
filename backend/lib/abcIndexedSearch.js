'use strict';
const engine = require('../../engines/abc-engine');

function ordered(values, max) {
  return Array.isArray(values) && values.every((x,i) =>
    Number.isSafeInteger(x) && x >= 0 && x < max && (!i || x > values[i-1]));
}

// All filtering and row decoding happen at the signed origin. The gateway
// holds ordered row positions and masked previews, never a shard or index.
async function indexed(config, query, signal, plan, notify, partial = []) {
  async function call(operation, cursor, extra = {}) {
    for (let attempt = 0; ;attempt++) {
      signal.throwIfAborted();
      try {
        return await engine.signedPage(config,{...query,operation,...extra},cursor,
          AbortSignal.any([signal,AbortSignal.timeout(6000)]));
      } catch (error) {
        if (attempt || signal.aborted || (error.status && ![502,503,504].includes(error.status))) throw error;
      }
    }
  }
  const {pages,rows,starts} = plan || await call('plan',0);
  if (!Number.isSafeInteger(rows) || rows <= 0 || rows>4194304 ||
      !ordered(pages,Math.ceil(rows/8192)) || !ordered(starts,rows) || starts[0]!==0)
    throw new Error('Invalid index directory');
  const hits=[],other=[],result=new Map();
  // Only reuse previews confirmed again by the ordered index for this job.
  const confirmed = new Map(partial.map(item => [item.rowIndex, item]));
  const scheduled=new Set();
  // Fetch masked rows while remaining segments are searched. Only preferred
  // hits have a stable position before all literal fallback hits are known.
  let firstBatch=partial.length>0,failed;
  const lanes=[Promise.resolve(),Promise.resolve()];
  let lane=0;
  function enqueue(chosen,show=false) {
    const groups=new Map();
    for (const index of chosen) {
      if (scheduled.has(index)) continue;
      scheduled.add(index);
      if (confirmed.has(index)) {
        result.set(index, confirmed.get(index));
        continue;
      }
      const cursor=starts.findLastIndex(x=>x<=index);
      if(!groups.has(cursor)) groups.set(cursor,[]);
      groups.get(cursor).push(index);
    }
    for (const [cursor,indices] of groups) {
      const publish=show && !firstBatch;
      firstBatch=true;
      const slot=lane++%lanes.length;
      lanes[slot]=lanes[slot].then(async()=>{
        if(failed) return;
        const {items}=await call('previews',cursor,{indices});
        if(!Array.isArray(items)||items.length!==indices.length) throw new Error('Incomplete previews');
        items.forEach((item,j)=>{
          if(item.index!==indices[j] || result.has(item.index)) throw new Error('Wrong preview');
          result.set(item.index,engine.decodePreview(query,item));
        });
        if(publish && notify && !failed) notify(indices.map(i=>result.get(i)));
      }).catch(error=>{failed=error;});
    }
  }
  // A dense prefix usually fills the grid in page zero. Avoid competing
  // reads for three more segments until we know they are needed.
  for (let i=0; i<pages.length && hits.length<30;) {
    const width = i===0 && pages[0]===0 && confirmed.size>=15 ? 1 : 4;
    const group=pages.slice(i,i+width);
    const matches=group.map(cursor=>call('match',cursor));
    // Always observe later failures, even when an earlier read fails.
    for(const pending of matches) pending.catch(()=>{});
    for (const [j,pending] of matches.entries()) {
      const page=await pending;
      if (failed) throw failed;
      const start=group[j]*8192;
      for (const [source,target] of [[page.hits,hits],[page.other,other]]) {
        if (!ordered(source,Math.min(rows,start+8192)) || source.length>30 || source[0]<start)
          throw new Error('Invalid index result');
        target.push(...source.slice(0,30-target.length));
      }
      if(hits.length===30) break;
      if(hits.length && !firstBatch && i+j+1<pages.length) enqueue(hits,true);
    }
    i+=group.length;
    if(hits.length<30 && i<pages.length) enqueue(hits);
  }
  const chosen=hits.concat(other).slice(0,30);
  enqueue(chosen);
  await Promise.all(lanes);
  if(failed) throw failed;
  if(result.size!==chosen.length) throw new Error('Inconsistent results');
  return chosen.map(i=>result.get(i));
}
module.exports = {indexed};
