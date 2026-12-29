import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { test } from 'node:test'

const file = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const secret = 'fixture-only'
const id = 'abcdef012345'
const row = ['secret-number','নমুনা হাসান','করিম',0,'সালমা',1,'secret-date',32,'job','address','','area','ward','1']
const data = Buffer.from(JSON.stringify([row,row,row]).slice(1,-1))
const zip = gzipSync(data)
const tables = [[0,zip.length,'','',0,data.length,101,3]]
const directory = { key:'private', areas:{ [id]:[0,1,zip.length,'fixture',1,tables[0],[[1,101]],gzipSync('[[101,0]]').toString('base64')] } }
directory.areas['111111111111']=directory.areas[id]
directory.areas['222222222222']=[0,1,zip.length,'fixture',1,[...tables[0].slice(0,6),0,3],[[0,0]],gzipSync('[[0,0],[2,1]]').toString('base64')]
const source = file('./functions/api/search.js')
  .replace("'../../family.mjs'", JSON.stringify(new URL('../../engines/abc-engine/family.mjs',import.meta.url).href))
  .replace("import fullIndex from './_abcFull.json'", "const fullIndex={version:1,keys:['packed'],areas:{abcdef012345:[0,0,5,'fixture',[123]]}}")
  .replace("import familyPages from './_abcFamily.json'", "const familyPages={key:'packedFamily',areas:{'111111111111':['fixture',3075,Array(25).fill([0,1])]}}")
  .replace("import nextPages from './_abcNext.json'", "const nextPages={key:'more',areas:{'111111111111':[0,1,3,3075,'fixture']}}")
  .replace("import firstPages from './_abcFirst.json'", "const firstPages={key:'small',areas:{'222222222222':[0,1,3,3,'fixture'],'111111111111':[0,1,3072,3075,'fixture'],abcdef012345:[0,1,3,5,'fixture']}}")
  .replace("import directory from './_abcRanges.json'", 'const directory = '+JSON.stringify(directory))
  .replace("import aliases from './_abcAliases.json'", 'const aliases = '+file('../../backend/lib/abcEngineNameAliases.json'))
const {onRequest} = await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))
const env = {SSO_SECRET:secret,VOTER_BUCKET:{async get(key) {
  if (key==='private') throw new Error('Unnecessary seek table read')
  return Object.assign(new Response(zip),{etag:'fixture'})
}}}
function send(query, age=0, signingKey=secret) {
  const body=JSON.stringify({shardId:id,...query})
  const time=String(Math.floor(Date.now()/1000)-age)
  const sig=createHmac('sha256',signingKey).update(['abc-search.v1',time,body].join('\n')).digest('hex')
  return onRequest({env,request:new Request('https://example.invalid/api/search',{method:'POST',body,
    headers:{'Content-Length':String(Buffer.byteLength(body)),'X-ABC-Time':time,'X-ABC-Signature':sig}})})
}
test('rejects wrong secrets, expired messages and invalid areas',async()=>{
  assert.equal((await send({name:'Hasan'},0,'other')).status,401)
  assert.equal((await send({name:'Hasan'},90)).status,401)
  assert.equal((await send({shardId:'../',name:'Hasan'})).status,400)
})
test('returns only signed previews with stable indexes for split and full reads',async()=>{
  const query={name:'Hasan',guardian:'Karim',mother:'সালমা',gender:'female'}
  const response=await send(query)
  assert.equal(response.status,200)
  const {results}=await response.json()
  assert.deepEqual(results.map(r=>r.index),[101,102,103])
  assert.doesNotMatch(JSON.stringify(results),/secret-number|secret-date/)
  const mac=createHmac('sha256',secret).update(['unlock.v1',id,101,row[0],row[6],row[1]].join('\n')).digest('hex')
  assert.equal(results[0].token,'v1.'+id+'.101.'+mac)
  const halves=await Promise.all([1,2].map(async part=>(await (await send({...query,part})).json()).results))
  assert.deepEqual(halves.flat(),results)
  assert.deepEqual((await (await send({...query,gender:'male'})).json()).results,[])
})

test('small pages require continuation instead of returning partial matches', async()=>{
  const response = await send({name:'Hasan',smallPage:true})
  assert.deepEqual(await response.json(),{needsStream:true})
})

test('full index checks section boundaries, aliases, gender and multi-field conditions',async()=>{
  const original=env.VOTER_BUCKET.get
  const data=gzipSync(JSON.stringify([['নমুনা হাসান\nঅন্য\nনমুনা হাসান\nহাসান\nহাসান\n','করিম\nকরিম\nকরিম\nঅন্য\nকরিম\n','সালমা\nসালমা\nসালমা\nসালমা\nঅন্য\n'],[[0],[0],[0]],'11011']))
  env.VOTER_BUCKET.get=async key=>key==='packed'?new Response(data):original(key)
  try {
    const q={name:'Hasan',guardian:'Karim',mother:'সালমা',gender:'female',cursor:0}
    const plan=await (await send({...q,operation:'plan'})).json()
    assert.deepEqual(plan.pages,[0])
    const matches=await (await send({...q,operation:'match'})).json()
    assert.deepEqual(matches.hits,[0])
    assert.deepEqual((await (await send({...q,operation:'match',gender:'male'})).json()).hits,[2])
    assert.equal((await send({...q,operation:'match',cursor:1})).status,503)
    assert.equal((await send({...q,operation:'previews',indices:[-1]})).status,503)
    assert.equal((await send({...q,operation:'plan'},0,'other')).status,401)
  } finally { env.VOTER_BUCKET.get=original }
})

test('family validates the selected token and masks all returned rows', async()=>{
  const original = await (await send({name:'Hasan'})).json()
  const {token,index} = original.results[0]
  env.VOTER_BUCKET.get = async key => key==='private' ? {json:async()=>tables} :
    Object.assign(new Response(zip),{etag:'fixture'})
  assert.equal((await send({family:'center',index,token:'invalid'})).status,403)
  const fast=await (await send({family:'center',index,token,fast:true})).json()
  assert.equal(fast.members[0].token,token)
  assert.equal(fast.summary.area_total,1)
  assert.equal(fast.members.length,1)
  const op = {operation:'record',index,token}
  assert.equal((await send({...op,index:index+1})).status,403)
  assert.equal((await send(op,0,'invalid')).status,401)
  const single = await send(op)
  assert.equal(single.headers.get('cache-control'),'private, no-store')
  assert.deepEqual(await single.json(),{row})
  assert.doesNotMatch(JSON.stringify(fast),/secret-number|secret-date|name_core/)
  const selected=await (await send({family:'center',index,token})).json()
  assert.equal(selected.center[0],index)
  const peers=await (await send({family:'peers',cursor:0,area:selected.area})).json()
  assert.equal(peers.peers.length,3)
  const page=await (await send({family:'members',cursor:0,ids:[index]})).json()
  assert.equal(page.members[0].token,token)
  assert.doesNotMatch(JSON.stringify([selected,peers,page]),/secret-number|secret-date/)
})

test('gateway ranks family members and limits UI fields', async t=>{
  const {default:engine}=await import('../../engines/abc-engine/index.js')
  const {default:family}=await import('../../backend/lib/abcFamily.js')
  const {EventEmitter}=await import('node:events')
  const original=engine.signedPage
  t.after(()=>{engine.signedPage=original})
  const item=i=>({index:i,token:'v1.'+id+'.'+i+'.'+'a'.repeat(64),
    fields:['Test','Father',0,'Mother',0,28,'','','area','ward','']})
  const center=[0,'Test','Father',0,'Mother',0,28,'',true]
  engine.signedPage=async(_,q,cursor)=>{
    if(q.family==='center')return {center,area:'test',blocks:2}
    if(q.family==='peers')return {peers:cursor?[[1,'Sibling','Father',0,'Mother',1,25,'',true]]:[center]}
    return {members:q.ids.map(item)}
  }
  const result=await family({},item(0).token,new EventEmitter())
  assert.equal(result.groups.siblings.length,1)
  assert.equal(result.all_members.length,2)
  assert.equal(result.center.unlockToken,item(0).token)
  assert.doesNotMatch(JSON.stringify(result),/house_key|name_core|voter_no|dob/)
})

test('one signed call returns the same locked family groups', async t=>{
  const {default:engine}=await import('../../engines/abc-engine/index.js')
  const {default:family}=await import('../../backend/lib/abcFamily.js')
  const {EventEmitter}=await import('node:events')
  const original=engine.signedPage
  t.after(()=>{engine.signedPage=original})
  const item=i=>({index:i,token:'v1.'+id+'.'+i+'.'+'a'.repeat(64),
    fields:['Test','Father',0,'Mother',0,28,'','','area','ward','']})
  let calls=0
  engine.signedPage=async(_,q)=>{
    calls++
    assert.equal(q.fast,true)
    return {members:[{...item(0),relation:'self'},{...item(1),relation:'sibling'}],
      summary:{total_members:2,male:2,female:0,area_total:40}}
  }
  const result=await family({},item(0).token,new EventEmitter())
  assert.equal(calls,1)
  assert.equal(result.groups.siblings[0].unlockToken,item(1).token)
  assert.equal(result.summary.total_members,2)
  const response = new EventEmitter()
  family.warm({},item(0).token,'session-a')
  for (let i=0;i<2;i++) {
    const cached=await family({},item(0).token,response,'session-a')
    assert.equal(cached.summary.total_members,2)
  }
  assert.equal(calls,2)
  await family({},item(0).token,response,'session-b')
  assert.equal(calls,3)
})

test('one delayed foreground read can recover without waiting for a stalled origin',async t=>{
  const {default:engine}=await import('../../engines/abc-engine/index.js')
  const {default:family}=await import('../../backend/lib/abcFamily.js')
  const {EventEmitter}=await import('node:events')
  const original=engine.signedPage
  t.after(()=>{engine.signedPage=original})
  const token='v1.'+id+'.0.'+'b'.repeat(64)
  let calls=0, cancelled=false
  engine.signedPage=async(_,q,cursor,signal)=>{
    assert.equal(q.family,'center')
    assert.equal(q.fast,true)
    if (++calls===1) return new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>{cancelled=true;reject(signal.reason)},{once:true})
    })
    return {members:[{index:0,token,relation:'self',fields:['Test','F',0,'M',0,28,'','','','','']}],
      summary:{total_members:1,male:1,female:0,area_total:1}}
  }
  const result=await family({},token,new EventEmitter())
  assert.equal(result.ok,true)
  assert.equal(calls,2)
  assert.equal(cancelled,true)
})

test('signed continuation keeps absolute positions and masks fields',async()=>{
  const res=await send({shardId:'111111111111',name:'Hasan',smallPage:true,cursor:0,operation:'continuation'})
  const body=await res.json()
  assert.deepEqual(body.results.map(x=>x.index),[3072,3073,3074])
  assert.ok(!JSON.stringify(body).includes('secret-number'))
})

test('packed family authenticates center and returns only signed fields',async t=>{
  const shardId='111111111111'
  const {results}=await (await send({shardId,name:'Hasan',smallPage:true,cursor:0,operation:'continuation'})).json()
  const {index,token}=results[0]
  const saved=env.VOTER_BUCKET.get
  t.after(()=>env.VOTER_BUCKET.get=saved)
  env.VOTER_BUCKET.get=async key=>key==='packedFamily'?new Response(gzipSync(JSON.stringify({
    entries:[{members:[{index,relation:'self'}],summary:{total_members:1}}],source:{[index]:row}
  }))):saved(key)
  const q={shardId,index,token,fast:true,family:'center'}
  assert.equal((await send({...q,token:'wrong'})).status,403)
  const body=await (await send(q)).json()
  assert.equal(body.members[0].token,token)
  assert.equal(body.members[0].relation,'self')
  assert.ok(!JSON.stringify(body).includes('secret-number'))
})

test('guardian roles, adjacent households and ambiguous parents cannot create family labels',async t=>{
  const {default:engine}=await import('../../engines/abc-engine/index.js')
  const {default:family}=await import('../../backend/lib/abcFamily.js')
  const {EventEmitter}=await import('node:events')
  const original=engine.signedPage
  t.after(()=>{engine.signedPage=original})
  const member=(index,relation,name,guardian='A',husband=0)=>({index,relation,
    token:'v1.'+id+'.'+index+'.'+'a'.repeat(64),
    fields:[name,guardian,husband,'M',index===0?1:0,32,'','House 3','area','ward','']})
  const members=[member(0,'self','X','A',1),member(1,'father','A'),
    member(2,'sibling','Y'),member(3,'spouse','B'),member(4,'household','Z'),
    member(5,'mother','M'),member(6,'mother','M')]
  engine.signedPage=async()=>({members,summary:{area_total:7}})
  const result=await family({},members[0].token,new EventEmitter())
  assert.equal(result.summary.total_members,1)
  assert.deepEqual(result.all_members.map(x=>x.relation),['self'])
  members[3]=member(3,'spouse','A')
  const confirmed=await family({},members[0].token,new EventEmitter())
  assert.equal(confirmed.groups.spouse.length,1)
  assert.equal(confirmed.summary.total_members,2)
})

test('direct area lookup authenticates the center and excludes a different locality with identical house text',async t=>{
  const saved=env.VOTER_BUCKET.get
  t.after(()=>env.VOTER_BUCKET.get=saved)
  const shardId='222222222222'
  const rows=[0,1,2].map(i=>{
    const r=[...row]
    r[0]='secret-number'+i
    r[9]='House 72'
    r[10]=i===2?'B':'A'
    r[2]=i?'করিম  আলী':'করিম আলী'
    r[1]=i?'অন্য':'নমুনা হাসান'
    return r
  })
  const content=gzipSync(JSON.stringify(rows).slice(1,-1))
  env.VOTER_BUCKET.get=async k=>{assert.equal(k,'small');return new Response(content)}
  const initial=await (await send({shardId,name:'Hasan',smallPage:true})).json()
  const {index,token}=initial.results[0]
  const q={shardId,index,token,fast:true,localOnly:true,family:'center'}
  assert.equal((await send({...q,token:'invalid'})).status,403)
  const body=await (await send(q)).json()
  assert.deepEqual(body.members.map(m=>m.index),[0,1])
  assert.equal(body.summary.area_total,2)
  assert.doesNotMatch(JSON.stringify(body),/secret-number|secret-date/)
})
