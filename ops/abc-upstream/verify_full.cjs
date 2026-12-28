// Run offline against a completed private pack directory. Never print rows.
const fs=require('node:fs'), path=require('node:path'), z=require('node:zlib')
const {createHash}=require('node:crypto')
const assert=require('node:assert/strict')
const [out,manifest]=process.argv.slice(2)
const p=f=>path.join(out,f)
const d=JSON.parse(fs.readFileSync(p('_abcFull.json')))
const m=JSON.parse(fs.readFileSync(manifest))
const source=fs.readFileSync(path.join(__dirname,'functions/api/search.js'),'utf8')
const scope=source.slice(source.indexOf('function slotsFor('),source.indexOf('async function indexMatch('))
const {slotsFor,findRows,fieldValue}=new Function(scope+'\nreturn {slotsFor,findRows,fieldValue}')()
function read(fd,start,len){
  const b=Buffer.alloc(len)
  assert.equal(fs.readSync(fd,b,0,len,start),len)
  return b
}
async function verify(){
  const sizes=[]
  for(const [k,key] of d.keys.entries()){
    const hash=createHash('sha256')
    for await(const buf of fs.createReadStream(p(k+'.pack'))) hash.update(buf)
    assert.equal(key,'search-private/full-v1/'+hash.digest('hex')+'.bin')
    sizes.push(fs.statSync(p(k+'.pack')).size)
  }
  const files=d.keys.map((_,k)=>fs.openSync(p(k+'.pack'),'r'))
  let count=0,total=0,checks=0
  const tails=d.keys.map(()=>0)
  for(const a of m.shards.slice().sort((x,y)=>y.voters-x.voters)){
    const [k,start,n,etag,ends]=d.areas[a.id]
    assert.equal(start,tails[k])
    assert.equal(n,a.voters)
    assert.equal(ends.length,Math.ceil(n/8192))
    const width=Math.ceil(ends.length/8)
    tails[k]+=ends.at(-1)+width*262144
    const page=parseInt(a.id.slice(0,6),16)%ends.length
    const lo=ends[page-1]||0,base=page*8192
    const [cols,ranks,sex]=JSON.parse(z.gunzipSync(read(files[k],start+lo,ends[page]-lo)))
    assert.equal(sex.length,Math.min(n-base,8192))
    const j=Math.min(sex.length-1,67)
    for(let field=0;field<3;field++){
      const token=fieldValue(cols[field],ranks[field],j).split(' ').sort((a,b)=>b.length-a.length)[0]
      if(!token)continue
      const terms=[{field,token,words:[token]}]
      for(const slot of slotsFor(terms)){
        const bit=read(files[k],start+ends.at(-1)+slot*width+(page>>3),1)[0]
        assert.ok(bit&(1<<(page%8)), 'missing candidate')
      }
      const actual=findRows(cols,ranks,sex,terms,{},base).hits
      const expected=[]
      for(const [i,line] of cols[field].split('\n').entries()){
        if(line.includes(token))expected.push(i+base)
        if(expected.length===30)break
      }
      assert.deepEqual(actual,expected)
      checks++
    }
    count++
    total+=n
  }
  for(const fd of files)fs.closeSync(fd)
  assert.deepEqual(tails,sizes)
  assert.equal(total,m.total_voters)
  assert.equal(count,m.total_shards)
  console.log({areas:count,rows:total,checks,bytes:sizes.reduce((a,b)=>a+b,0)})
}
verify().catch(err=>{console.error(err.message.slice(0,130));process.exitCode=1})
