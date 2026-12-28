// Pack completed shards into immutable private R2 objects. One bit per
// segment per gram hash. Collisions only add candidates; verify all matches.
const fs=require('node:fs'),z=require('node:zlib'),path=require('node:path')
const {createHash}=require('node:crypto')
const [root,out,ranges]=process.argv.slice(2)
const areas=JSON.parse(fs.readFileSync(ranges)).areas
const m=JSON.parse(fs.readFileSync(path.join(root,'manifest.json')))
const order=m.shards.slice().sort((a,b)=>b.voters-a.voters)
const directory={version:1,keys:[],areas:{}}
const loc=name=>path.join(out,name)
let fd,hash,offset=0,rows=0,parts=0,total=0
function append(buf){
 if(fd===undefined){fd=fs.openSync(loc(parts+'.pack'),'w');hash=createHash('sha256')}
 fs.writeFileSync(fd,buf)
 hash.update(buf)
 offset+=buf.length
}
function flush(){
 fs.closeSync(fd)
 const key='search-private/full-v1/'+hash.digest('hex')+'.bin'
 directory.keys.push(key)
 total+=offset
 if(total>3900000000)throw Error('Storage guard')
 fs.writeFileSync(loc(parts+'.meta'),JSON.stringify({key,bytes:offset}))
 console.log('pack',parts,offset,rows,total)
 parts++
 offset=0
 fd=undefined
}
function directoryBits(bytes,ends,n){
 const width=Math.ceil(ends.length/8)
 const bits=Buffer.alloc(width*262144)
 for(let b=0;b<ends.length;b++){
  const [cols,ranks,sex]=JSON.parse(z.gunzipSync(bytes.subarray(ends[b-1]||0,ends[b])))
  if(sex.length!==Math.min(8192,n-b*8192))throw Error('Gender vector')
  for(let field=0;field<3;field++){
   const s=cols[field],mask=1<<(b%8),byte=b>>3
   let run=0,lines=0
   for(let j=0;j<s.length;j++){
    const c=s.charCodeAt(j)
    if(c===10){
     if(lines%64===0 && ranks[field][lines/64]!==j-runLength(s,j))throw Error('Bad rank')
     lines++
    }
    if(c<=32){run=0;continue}
    if(++run>=3){
     let h=Math.imul(field+1,16777619)^c
     h=Math.imul(h,16777619)^s.charCodeAt(j-1)
     h=Math.imul(h,16777619)^s.charCodeAt(j-2)
     bits[((h^(h>>>16))&65535)*width+byte]|=mask
     if(run>=4){
      h=Math.imul(h,16777619)^s.charCodeAt(j-3)
      const slot=65536+((h^(h>>>16))>>>0)%196608
      bits[slot*width+byte]|=mask
     }
    }
   }
   if(lines!==sex.length)throw Error('Line count')
  }
 }
 return bits
}
function runLength(s,j){return j===0?0:j-1-s.lastIndexOf('\n',j-1)}
async function main(){
 for(const a of order){
  const f=loc(a.id)
  while(!fs.existsSync(f+'.json'))await new Promise(r=>setTimeout(r,1500))
  const {rows:n,ends,etag}=JSON.parse(fs.readFileSync(f+'.json'))
  const bytes=fs.readFileSync(f+'.bin')
  if(n!==a.voters||ends.at(-1)!==bytes.length||etag!==areas[a.id][3])throw Error('Source mismatch')
  const bits=directoryBits(bytes,ends,n)
  if(offset+bytes.length+bits.length>185000000)flush()
  directory.areas[a.id]=[parts,offset,n,etag,ends]
  append(bytes);append(bits)
  rows+=n
 }
 if(offset)flush()
 if(rows!==m.total_voters||Object.keys(directory.areas).length!==m.total_shards)throw Error('Incomplete')
 fs.writeFileSync(loc('_abcFull.json'),JSON.stringify(directory))
 console.log('complete',rows,total)
}
main().catch(e=>{console.error(e);process.exitCode=1})
