// Usage: node pack_family.mjs exportRoot privateOutput shardId [shardId...]
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {gzipSync,gunzipSync} from 'node:zlib'
import {computeFamilyInShard,peer,isMeaningfulHouse,normalizeBn} from '../../engines/abc-engine/family.mjs'
const [root,out,...ids]=process.argv.slice(2)
const manifest=JSON.parse(readFileSync(join(root,'manifest.json')))
const hash=(b,alg='sha256')=>createHash(alg).update(b).digest('hex')
const blocks=[],areas={}
let offset=0
for(const id of ids){
  const meta=manifest.shards.find(s=>s.id===id)
  const input=readFileSync(join(root,meta.path))
  const rows=JSON.parse(gunzipSync(input)).r
  if(rows.length!==meta.voters) throw Error('Row count mismatch')
  const count=Math.min(8192,rows.length)
  const house=r=>normalizeBn(String(r[9]||'').split(',')[0]).replaceAll(' ','')
  const local=new Map(),extra=new Map()
  for(const r of rows.slice(0,count)){
    local.set(r[10],[])
    if(isMeaningfulHouse(normalizeBn(String(r[9]||'').split(',')[0]),r[11]))extra.set(house(r),[])
  }
  const decoded=new Map()
  const get=i=>{
    if(!decoded.has(i)){
      const r=rows[i]
      decoded.set(i,peer([i,r[1],r[2],r[3],r[4],r[5],r[7],String(r[9]||'').split(',')[0],true,
        r[0]?JSON.stringify([r[0],r[6]]):null]))
    }
    return decoded.get(i)
  }
  rows.forEach((r,i)=>{local.get(r[10])?.push(i);extra.get(house(r))?.push(i)})
  const ranges=[]
  for(let start=0;start<count;start+=128){
    const entries=[],source={}
    for(let i=start;i<Math.min(start+128,count);i++){
      const row=rows[i],center={...get(i),area_name:row[11]}
      const others=isMeaningfulHouse(center.house_key,row[11])?extra.get(house(row)).filter(j=>rows[j][10]!==row[10]):[]
      const indices=local.get(row[10])
      if(indices.length+others.length>40000){entries.push(null);continue}
      const candidates=others.length?indices.concat(others).sort((a,b)=>a-b).map(j=>
        rows[j][10]===row[10]?get(j):{...get(j),area_code:false}):indices.map(get)
      const {all_members,summary}=computeFamilyInShard(candidates,center)
      delete summary.took_ms
      const members=all_members.map(({rowIndex,relation,relation_bn,score,reason})=>{
        source[rowIndex]=rows[rowIndex].slice(0,14)
        return {index:rowIndex,relation,relation_bn,score,reason}
      })
      if(members[0].index!==i)throw Error('Missing center')
      entries.push({members,summary})
    }
    const block=gzipSync(JSON.stringify({entries,source}))
    ranges.push([offset,block.length])
    blocks.push(block);offset+=block.length
  }
  areas[id]=[hash(input,'md5'),count,ranges]
}
const data=Buffer.concat(blocks),key='search-private/family-'+hash(data).slice(0,20)+'.bin'
mkdirSync(out,{recursive:true})
writeFileSync(join(out,'family.bin'),data)
writeFileSync(join(out,'_abcFamily.json'),JSON.stringify({key,areas}))
console.log(ids.length,key,data.length)
