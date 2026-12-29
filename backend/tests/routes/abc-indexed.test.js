'use strict';
const engine=require('../../../engines/abc-engine');
const {indexed}=require('../../lib/abcIndexedSearch');
const query={name:'Example',shardId:'123456abcdef'};
const plan={pages:[0,2],rows:21111,starts:[0,9000,18000]};
afterEach(()=>jest.restoreAllMocks());
test('indexed search prioritizes aliases, ignores noncandidate segments and groups masked previews',async()=>{
  const request=jest.spyOn(engine,'signedPage').mockImplementation(async (_,q,b)=>{
    if(q.operation==='match') return b===0?{hits:[2],other:[0,3]}:{hits:[19000],other:[17000]};
    if(q.operation==='previews')return {items:q.indices.map(index=>({
      index,token:'v1.'+query.shardId+'.'+index+'.'+'a'.repeat(64),
      fields:['Example','F',0,'M',1,34,'work','address','area','ward','serial']
    }))};
    throw Error('Unexpected request');
  });
  const partial=[];
  const results=await indexed({},query,new AbortController().signal,plan,items=>partial.push(items.map(x=>x.rowIndex)));
  expect(partial).toEqual([[2]]);
  expect(results.map(r=>r.rowIndex)).toEqual([2,19000,0,3,17000]);
  expect(request.mock.calls.filter(c=>c[1].operation==='match').map(c=>c[2])).toEqual([0,2]);
  expect(request.mock.calls.filter(c=>c[1].operation==='previews')).toHaveLength(4);
});
test('no candidate pages means no data access',async()=>{
  const request=jest.spyOn(engine,'signedPage');
  expect(await indexed({},query,new AbortController().signal,{...plan,pages:[]})).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});
test('incomplete and wrong index replies fail closed',async()=>{
  const request=jest.spyOn(engine,'signedPage').mockResolvedValue({hits:[21111],other:[]});
  const signal=new AbortController().signal;
  await expect(indexed({},query,signal,plan)).rejects.toThrow('Invalid index result');
  request.mockImplementation(async (_,q,b)=>q.operation==='match'?{hits:[8192*b],other:[]}:{items:[]});
  await expect(indexed({},query,signal,plan)).rejects.toThrow('Incomplete previews');
  await expect(indexed({},query,signal,{...plan,pages:[0,0]})).rejects.toThrow('Invalid index directory');
});
test('partial results are followed by the same complete job without a second quick read',async()=>{
  const {findRemote}=require('../../lib/abcRemoteSearch');
  const first=jest.spyOn(engine,'remoteSearch').mockResolvedValue({
    needsStream:true,indexPlan:{...plan,pages:[0]},partial:[{rowIndex:5}]
  });
  const reads=[];
  let release;
  const gate=new Promise(resolve=>{ release=resolve; });
  jest.spyOn(engine,'signedPage').mockImplementation(async (_,q)=>{
    if(q.operation==='match') { await gate;return {hits:[5,10],other:[]}; }
    if(q.operation==='previews') reads.push(...q.indices);
    if(q.operation==='previews')return {items:q.indices.map(index=>({
      index,token:'v1.'+query.shardId+'.'+index+'.'+'a'.repeat(64),
      fields:['Example','F',0,'M',1,34,'work','address','area','ward','serial']
    }))};
    throw Error('Unexpected request');
  });
  const partial=await findRemote({},['user','session'],query,true);
  expect(partial.state).toBe('partial');
  release();
  const complete=await findRemote({},['user','session'],query,false);
  expect(complete.state).toBe('ready');
  expect(complete.results.map(r=>r.rowIndex)).toEqual([5,10]);
  expect(reads).toEqual([10]);
  expect(first).toHaveBeenCalledTimes(1);
});

test('dense partial fills page zero without requesting later segments',async()=>{
  const hits=Array.from({length:30},(_,i)=>i);
  const partial=hits.slice(0,20).map(rowIndex=>({rowIndex}));
  const calls=[];
  jest.spyOn(engine,'decodePreview').mockImplementation((q,item)=>({rowIndex:item.index}));
  jest.spyOn(engine,'signedPage').mockImplementation(async (_,q,cursor)=>{
    calls.push([q.operation,cursor,q.indices]);
    if(q.operation==='match') return {hits,other:[]};
    return {items:q.indices.map(index=>({index}))};
  });
  const result=await indexed({},query,new AbortController().signal,plan,null,partial);
  expect(result.map(item=>item.rowIndex)).toEqual(hits);
  expect(calls).toEqual([['match',0,undefined],['previews',0,hits.slice(20)]]);
});

test('continuation takes only preferred hits from disjoint compact ranges',async()=>{
  const {findRemote}=require('../../lib/abcRemoteSearch');
  const rows=(start,n)=>Array.from({length:n},(_,i)=>({rowIndex:start+i}));
  const mock=jest.spyOn(engine,'remoteSearch')
    .mockResolvedValueOnce({partial:rows(0,3),canContinue:true,needsStream:true})
    .mockResolvedValueOnce({results:rows(3072,29),fallback:rows(4000,1)});
  const result=await findRemote({},['compact'],query);
  expect(result.results).toEqual([...rows(0,3),...rows(3072,27)]);
  expect(mock.mock.calls[1][1].operation).toBe('continuation');
});

test('stalled compact read is cancelled when the bounded retry wins',async()=>{
  const {findRemote}=require('../../lib/abcRemoteSearch');
  let cancelled=false;
  const mock=jest.spyOn(engine,'remoteSearch').mockImplementationOnce((c,q,i,signal)=>
    new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{
      cancelled=true;
      reject(signal.reason);
    },{once:true}))).mockResolvedValueOnce({blocks:1,results:[],fallback:[],next:null});
  const result=await findRemote({},['slow'],query);
  expect(result.state).toBe('ready');
  expect(mock).toHaveBeenCalledTimes(2);
  expect(cancelled).toBe(true);
});

test('a delayed primary and its spare do not also launch a speculative range', async()=>{
  jest.useFakeTimers();
  try {
    const {findRemote}=require('../../lib/abcRemoteSearch');
    const mock=jest.spyOn(engine,'remoteSearch').mockImplementation((c,q,i,signal)=>
      new Promise((resolve,reject)=>{
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
        setTimeout(()=>resolve({blocks:1,results:Array.from({length:30},(_,rowIndex)=>({rowIndex})),fallback:[],next:null}),310);
      }));
    const pending=findRemote({},['dense'],{...query,name:'পরীক্ষা'});
    await jest.advanceTimersByTimeAsync(250);
    expect(mock.mock.calls.map(call=>call[1].operation)).toEqual([undefined,undefined]);
    await jest.advanceTimersByTimeAsync(60);
    expect((await pending).results).toHaveLength(30);
  } finally { jest.useRealTimers(); }
});
