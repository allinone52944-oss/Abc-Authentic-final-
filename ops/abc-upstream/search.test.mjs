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
const directory = { key:'private', areas:{ [id]:[0,1,zip.length,'fixture',1,tables[0]] } }
const source = file('./functions/api/search.js')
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
