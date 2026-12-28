// Build outside web roots. Each immutable segment has three searchable
// columns, a gender vector and a sparse row directory per column.
const fs=require('node:fs'), z=require('node:zlib'), path=require('node:path')
const {createHash}=require('node:crypto')
const {Worker,isMainThread,parentPort}=require('node:worker_threads')
const [root,out,ranges]=process.argv.slice(2)
const areas=JSON.parse(fs.readFileSync(ranges)).areas
const letters = { 'ী':'ি','ূ':'ু','ষ':'স','শ':'স','ণ':'ন','ৎ':'ত' }
const memo=new Map()
function norm(t){
  if(memo.has(t))return memo.get(t)
  const s=String(t??'').normalize('NFC').toLowerCase().replace(/য়/g,'য')
    .replace(/[ীূষশণৎ]/g,c=>letters[c]).replace(/[^\p{L}\p{M}\p{N}]+/gu,' ').trim()
  if(memo.size>65000)memo.clear()
  memo.set(t,s)
  return s
}
const size=8192
async function build(a){
 const file=path.join(out,a.id),etag=areas[a.id][3]
 const source=path.join(root,a.path)
 const hash=createHash('md5')
 for await (const chunk of fs.createReadStream(source))hash.update(chunk)
 if(hash.digest('hex')!==etag)throw Error('Source mismatch '+a.id)
 if(fs.existsSync(file+'.json')){
  const meta=JSON.parse(fs.readFileSync(file+'.json'))
  if(meta.etag===etag && meta.rows===a.voters && fs.statSync(file+'.bin').size===meta.ends.at(-1))return
 }
 const iter=fs.createReadStream(source).pipe(z.createGunzip({chunkSize:262144}))[Symbol.asyncIterator]()
 let raw=Buffer.alloc(0), exhausted=false
 const fd=fs.openSync(file+'.bin','w'),ends=[]
 let pos=0,off=0
 for(let base=0;base<a.voters;base+=size){
  const count=Math.min(size,a.voters-base)
  let chunks=[raw.subarray(pos)],len=chunks[0].length
  while(!exhausted&&(len<5*1024*1024||base+count===a.voters)){
   let c=await iter.next()
   if(c.done){exhausted=true;break}
   chunks.push(c.value);len+=c.value.length
  }
  raw=Buffer.concat(chunks)
  pos=base?0:raw.indexOf(',"r":[')+6
  let stop=raw.lastIndexOf('],"cnt":')
  if(base+count<a.voters){
   stop=pos
   for(let j=0;j<count;j++){stop=raw.indexOf('],["',stop)+2;if(stop===1)throw Error(a.id)}
   stop--
  }
  const rows=JSON.parse('['+raw.toString('utf8',pos,stop)+']')
  if(rows.length!==count)throw Error('Count '+a.id)
  pos=stop+1
  const cols=['','',''],offsets=[[],[],[]]
  let sex=''
  for(let j=0;j<count;j++){
   const row=rows[j]
   if(row.length<14)throw Error('Short row')
   if(!(j%64))for(let k=0;k<3;k++)offsets[k].push(cols[k].length)
   cols[0]+=norm(row[1])+'\n'
   cols[1]+=norm(row[2])+'\n'
   cols[2]+=norm(row[4])+'\n'
   sex+=row[5]?'1':'0'
  }
  const buf=z.gzipSync(JSON.stringify([cols,offsets,sex]),{level:2})
  fs.writeFileSync(fd,buf)
  ends.push(off+=buf.length)
 }
 fs.closeSync(fd)
 fs.writeFileSync(file+'.json',JSON.stringify({etag,rows:a.voters,ends}))
}
if(!isMainThread)parentPort.on('message',async a=>{await build(a);parentPort.postMessage(a.voters)})
else{
 fs.mkdirSync(out,{recursive:true})
 const m=JSON.parse(fs.readFileSync(path.join(root,'manifest.json')))
 const queue=m.shards.slice().sort((a,b)=>b.voters-a.voters)
 if(queue.length!==Object.keys(areas).length)throw Error('Area count')
 let done=0,rows=0,start=Date.now()
 for(let i=0;i<2;i++){
  const w=new Worker(__filename,{argv:[root,out,ranges]})
  function next(){if(queue.length)w.postMessage(queue.shift());else w.terminate()}
  w.on('message',n=>{
   done++;rows+=n
   if(done%10===0||done<5||done===m.shards.length)console.log(done,rows,Math.round((Date.now()-start)/1000))
   next()
  })
  next()
 }
}
