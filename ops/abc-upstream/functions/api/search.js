import fullIndex from './_abcFull.json'
import * as ranking from '../../family.mjs'
import familyPages from './_abcFamily.json'
import nextPages from './_abcNext.json'
import firstPages from './_abcFirst.json'
import directory from './_abcRanges.json'
import aliases from './_abcAliases.json'

const encoder = new TextEncoder()
const letters = { 'ী':'ি','ূ':'ু','ষ':'স','শ':'স','ণ':'ন','ৎ':'ত' }
function normalize(text) {
  return String(text ?? '').normalize('NFC').toLowerCase().replace(/য়/g,'য')
    .replace(/[ীূষশণৎ]/g, c => letters[c]).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
}

function reply(status, body) {
  return Response.json(body, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  } })
}

async function authenticate(request, env, raw) {
  const timestamp = request.headers.get('X-ABC-Time')
  const sig = request.headers.get('X-ABC-Signature')
  if (!env.SSO_SECRET || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now()/1000 - Number(timestamp)) > 60 || !/^[a-f0-9]{64}$/.test(sig)) return null
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.SSO_SECRET),
    { name:'HMAC', hash:'SHA-256' }, false, ['verify','sign'])
  const bytes = Uint8Array.from(sig.match(/../g), s => parseInt(s,16))
  const data = encoder.encode(['abc-search.v1',timestamp,raw].join('\n'))
  return await crypto.subtle.verify('HMAC',key,bytes,data) ? key : null
}

async function preview(key, shardId, { row, index }) {
  const data = ['unlock.v1', shardId, index, row[0], row[6], row[1]].join('\n')
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(data)))
  const hex = Array.from(sig, n => n.toString(16).padStart(2,'0')).join('')
  return { index, token: 'v1.' + shardId + '.' + index + '.' + hex,
    fields: [row[1],row[2],row[3],row[4],row[5],row[7],row[8],row[9],row[11],row[12],row[13]] }
}

// Private seek hints contain a compressed dictionary and row offsets.
// The corresponding R2 object is pinned by ETag. Never serve hints to browsers.
function bytes(text) {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i=0; i<binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function readBlock(bucket, id, start, end, etag) {
  const object = await bucket.get('shards/' + id + '.json.gz', {
    range: {offset:start,length:end-start}, onlyIf: {etagMatches:etag}
  })
  if (!object?.body || object.etag !== etag) throw new Error('Source changed')
  return object.arrayBuffer()
}

async function readRows(bucket, id, entry, etag, part, fetched) {
  const [start,end,head,tail,lo,hi,base,count] = entry
  const data = fetched ?? await readBlock(bucket,id,start,end,etag)
  const input = new Blob([bytes(head),data,bytes(tail)])
  const decoded = await new Response(input.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  const text = new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(decoded,lo,hi-lo))
  // The export uses scalar arrays and literal UTF-8. A quoted delimiter
  // inside a field is escaped, so it cannot be a row separator.
  const lines = text.split('],["')
  if (lines.length !== count) throw new Error('Invalid block')
  const half = Math.ceil(count / 2)
  const from = part === 2 ? half : 0
  return {lines, base, from, to: part === 1 ? half : count}
}

// Conservative prefilter for literal runs unaffected by Bengali normalization.
// Always run full field-specific matching on candidates.
function anchor(word) {
  const run = word.match(/[a-z]{2,}|[কখগঘঙচছজঝঞটঠডঢতথদধনপফবভমরলসহাুি]{2,}/g)
  if (!run) return null
  const text = run.sort((a,b) => b.length-a.length)[0]
  return new RegExp(text.replace(/ি/g,'[িী]').replace(/ু/g,'[ুূ]').replace(/স/g,'[সশষ]')
    .replace(/ন/g,'[নণ]').replace(/ত/g,'[তৎ]'), 'iu')
}

// Full column index. The signed gateway can request a plan, row positions,
// or at most 30 redacted previews. No raw index bytes leave the Worker.
function fullInfo(id) {
  const page = fullIndex.areas[id]
  if (fullIndex.version !== 1 || !page || page[3] !== directory.areas[id]?.[3] ||
      page[2] !== firstPages.areas[id]?.[3]) throw new Error('Index source changed')
  return page
}
function termsFor(q) {
  const terms = []
  for (const [field,column] of [['name',1],['guardian',2],['mother',4]]) {
    for (const token of normalize(q[field]).split(' ').filter(Boolean)) {
      const words = Object.hasOwn(aliases,token) ? aliases[token].map(normalize) : [token]
      terms.push({column,field:column===4?2:column-1,token,words})
    }
  }
  return terms
}
async function range(bucket,pack,offset,length) {
  const object = await bucket.get(fullIndex.keys[pack],{range:{offset,length}})
  if (!object?.body || (object.range && object.range.length !== length)) throw new Error('Index range')
  return object.body
}
function slotsFor(terms) {
  const slots = new Set()
  for (const {field,token,words} of terms) {
    if (words.length !== 1 || token !== words[0]) continue
    const span = Math.min(4,token.length)
    if (span < 3) continue
    for (let j=span-1;j<token.length;j++) {
      let h = field+1
      for (let k=0;k<span;k++) h = Math.imul(h,16777619)^token.charCodeAt(j-k)
      const x = (h^(h>>>16))>>>0
      slots.add(span===3 ? x&65535 : 65536+x%196608)
    }
  }
  const keys = [...slots]
  return keys.length<=4 ? keys : [0,1,2,3].map(i=>keys[Math.floor(i*(keys.length-1)/3)])
}
async function indexPlan(bucket,q) {
  const [pack,start,rows,,ends] = fullInfo(q.shardId)
  const terms = termsFor(q)
  const width = Math.ceil(ends.length/8)
  const slots = ends.length>2 ? slotsFor(terms) : []
  const masks = await Promise.all(slots.map(async slot=>{
    const body = await range(bucket,pack,start+ends.at(-1)+slot*width,width)
    const mask = new Uint8Array(await new Response(body).arrayBuffer())
    if (mask.length!==width) throw new Error('Truncated mask')
    return mask
  }))
  const pages = []
  for (let b=0;b<ends.length;b++)
    if (terms.length && masks.every(m=>m[b>>3]&(1<<(b%8)))) pages.push(b)
  return {pages,rows,starts:directory.areas[q.shardId][6].map(x=>x[1])}
}
function rowFor(text,ranks,pos) {
  let lo=0,hi=ranks.length
  while(lo+1<hi) {
    const mid=(lo+hi)>>1
    if (ranks[mid]<=pos) lo=mid
    else hi=mid
  }
  let row=lo*64,at=ranks[lo],end
  while ((end=text.indexOf('\n',at))>=0 && end<pos) {at=end+1;row++}
  if(end<0) throw new Error('Rank mismatch')
  return row
}
function fieldValue(text,ranks,row) {
  let at=ranks[row>>6]
  for(let i=0;i<(row&63);i++) at=text.indexOf('\n',at)+1
  return text.slice(at,text.indexOf('\n',at))
}
function findRows(cols,ranks,sex,terms,q,base) {
  if (!terms.length) return {hits:[],other:[]}
  // Search the longest required fragment. Verify remaining terms against
  // the same row, including aliases and the secondary literal match.
  const anchor = terms.reduce((a,b)=>a.token.length>=b.token.length?a:b)
  const text = cols[anchor.field], rank = ranks[anchor.field]
  const words = [...new Set([...anchor.words,anchor.token])].filter(Boolean)
  const positions = words.map(word=>text.indexOf(word))
  const hits=[],other=[]
  let prev=-1
  while (hits.length<30) {
    let i=-1
    for(let w=0;w<words.length;w++)
      if(positions[w]>=0 && (i<0 || positions[w]<positions[i])) i=w
    if(i<0) break
    const pos=positions[i],end=text.indexOf('\n',pos)
    if(end<0) throw new Error('Invalid line')
    positions[i]=text.indexOf(words[i],end+1)
    if(pos<prev) continue
    prev=end+1
    const row=rowFor(text,rank,pos)
    if (row>=sex.length) throw new Error('Invalid index')
    if (q.gender && q.gender!==(sex[row]==='1'?'female':'male')) continue
    let exact=true,preferred=true,last=-1,value
    for(const t of terms) {
      if(last!==t.field) {
        last=t.field
        value=last===anchor.field ? text.slice(text.lastIndexOf('\n',pos)+1,end)
          :fieldValue(cols[last],ranks[last],row)
      }
      if(preferred && !t.words.some(w=>value.includes(w))) preferred=false
      if(exact && !value.includes(t.token)) exact=false
      if(!preferred&&!exact)break
    }
    if(preferred) hits.push(base+row)
    else if(exact && other.length<30) other.push(base+row)
  }
  return {hits,other}
}
async function indexMatch(bucket,q) {
  const [pack,start,rows,,ends] = fullInfo(q.shardId)
  const b=q.cursor
  if (!Number.isInteger(b)||b<0||b>=ends.length) throw new Error('Invalid segment')
  const lo=ends[b-1]||0
  const body=await range(bucket,pack,start+lo,ends[b]-lo)
  const [cols,ranks,sex]=await new Response(body.pipeThrough(new DecompressionStream('gzip'))).json()
  if(sex.length!==Math.min(8192,rows-b*8192)) throw new Error('Incomplete segment')
  return findRows(cols,ranks,sex,termsFor(q),q,b*8192)
}
async function indexPreviews(bucket,key,q) {
  const id=q.shardId, indices=q.indices, b=q.cursor
  const [offset,length,,etag,total,first,positions]=directory.areas[id]
  if (!Number.isInteger(b)||b<0||b>=total||!Array.isArray(indices)||!indices.length||
      indices.length>30||indices.some(i=>!Number.isSafeInteger(i)||i<positions[b][1]||
        i>=(positions[b+1]?.[1]??fullInfo(id)[2]))) throw new Error('Wrong block')
  const [start,,lo,hi]=positions[b]
  const end=positions[b+1]?.[0]??length
  const [entry,data]=await Promise.all([
    b===0 ? first : bucket.get(directory.key,{range:{offset:offset+start,length:end-start-1}}).then(o=>o.json()),
    readBlock(bucket,id,lo,hi,etag)])
  if(entry[0]!==lo||entry[1]!==hi)throw new Error('Seek mismatch')
  const {lines,base}=await readRows(bucket,id,entry,etag,undefined,data)
  return {items:await Promise.all(indices.map(index=>{
    const i=index-base
    const row=JSON.parse((i?'["':'')+lines[i]+(i+1===lines.length?'':']'))
    return preview(key,id,{row,index})
  }))}
}

async function compactRows(bucket,id,etag,more) {
  const pages = more ? nextPages : firstPages
  const segment = pages.areas[id]
  if (!segment || segment[4] !== etag) throw new Error('Compact version mismatch')
  const [offset,length,count,rows] = segment
  const base = more ? 3072 : 0
  if (count <= 0 || count > (more ? 5120 : 3072) || base + count > rows ||
      (more && (firstPages.areas[id]?.[2] !== base || firstPages.areas[id][3] !== rows)))
    throw new Error('Invalid compact bounds')
  const obj = await bucket.get(pages.key,{range:{offset,length}})
  if (!obj?.body) throw new Error('Missing compact rows')
  const data = await new Response(obj.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  const lines = new TextDecoder('utf-8',{fatal:true}).decode(data).split('],["')
  if (lines.length !== count) throw new Error('Incomplete compact rows')
  return {lines,base,from:0,to:count,rows}
}

async function search(bucket, key, query) {
  const { shardId, gender, cursor = 0 } = query
  const info = directory.areas[shardId]
  if (!info) return null
  // The first block has no preceding dictionary. Avoid fetching the entire seek table.
  const [offset,length,,etag,total,first] = info
  let entry = first, blocks = total
  // Opt-in: never inflate a full seek block on a CPU-limited worker.
  const compact = query.smallPage === true && cursor === 0 && !query.part
  let incomplete = false
  if (compact) {
    const more = query.operation === 'continuation'
    entry = await compactRows(bucket,shardId,etag,more)
    blocks = 1
    incomplete = !more && entry.to < entry.rows
  } else if (cursor !== 0 || !entry) {
    const hints = await bucket.get(directory.key,{range:{offset,length}})
    if (!hints) throw new Error('Missing seek data')
    const entries = await hints.json()
    blocks = entries.length
    entry = entries[cursor]
  }
  if (!Number.isInteger(cursor) || cursor < 0 || cursor >= blocks || !entry) throw new Error('Bad cursor')
  const terms = termsFor(query)
  if (!terms.length) return {results:[],fallback:[],blocks:1,next:null}
  const hits = [], fallback = []
  const next = cursor + 1
  const hasAliases = terms.some(t => t.words.length !== 1 || t.words[0] !== t.token)
  const filters = terms.map(t => [...new Set([t.token,...t.words])].map(anchor))
    .filter(group => group.every(Boolean))
  {
    const {lines,base,from,to} = compact ? entry : await readRows(bucket,shardId,entry,etag,query.part)
    for (let i = from; i < to; i++) {
      const line = lines[i]
      if (!line.includes('\\u') && filters.some(group => !group.some(re => re.test(line)))) continue
      const index = base + i
      const row = JSON.parse((i ? '["' : '') + line + (i + 1 === lines.length ? '' : ']'))
      if (!Array.isArray(row) || row.length < 14) throw new Error('Invalid row')
      if (gender && gender !== (row[5] ? 'female' : 'male')) continue
      let field = 0, text, preferred = true, original = hasAliases && fallback.length < 30
      for (const term of terms) {
        if (term.column !== field) { field = term.column; text = normalize(row[field]) }
        if (preferred && !term.words.some(word => text.includes(word))) preferred = false
        if (original && !text.includes(term.token)) original = false
        if (!preferred && !original) break
      }
      if (preferred) hits.push({row,index})
      else if (original) fallback.push({row,index})
      if (hits.length === 30) break
    }
  }
  // A short page must never be confused with a complete search.
  if (incomplete && hits.length < 30) {
    if (query.indexed && hits.length) return {needsStream:true,
      partial:await Promise.all(hits.map(hit=>preview(key,shardId,hit)))}
    return {needsStream:true}
  }
  return {
    results: await Promise.all(hits.map(hit => preview(key,shardId,hit))),
    fallback: await Promise.all(fallback.slice(0,30-hits.length).map(hit => preview(key,shardId,hit))),
    blocks,
    next: hits.length === 30 || next >= blocks ? null : next,
  }
}

const BN_TO_EN = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' }
export const bnToEnDigits = (s) => (s || '').replace(/[০-৯]/g, (c) => BN_TO_EN[c] || c)

const PREFIX_RE = /^(?:মোসা[ঃ:.]?|মোসাম্মৎ|মোছা[ঃ:.]?|মোহাম্মদ|মুহাম্মদ|মোহা[ঃ:.]?|মো[ঃ:.]?|মিসেস|শ্রীমতি|শ্রীমতী|শ্রী|মৃত|আলহাজ্ব|আলহাজ্জ|আলহাজ|হাফেজ|মাওলানা|ডা[ঃ:.]?|ইঞ্জি[ঃ:.]?|অ্যাডভোকেট|মরহুম)\s+/u

function normalizeBn(text) {
  if (!text) return ''
  let s = String(text)
    .normalize('NFC')
    .replace(/\u09af\u09bc/g, 'য়')
    .replace(/\u09a1\u09bc/g, 'ড়')
    .replace(/\u09a2\u09bc/g, 'ঢ়')
    .toLowerCase()
    .replace(/[০-৯]/g, (c) => BN_TO_EN[c] || c)
    .replace(/[,.;:।|/\\()\[\]{}\-_"'`~!?@#$%^&*+=]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s
    .replace(/ী/g, 'ি').replace(/ূ/g, 'ু')
    .replace(/[ষশ]/g, 'স').replace(/ণ/g, 'ন')
    .replace(/ঢ়/g, 'ড়').replace(/য়/g, 'য')
    .replace(/ৎ/g, 'ত').replace(/[ঁঃ]/g, '')
    .replace(/আব্দু/g, 'আবদু').replace(/খাতূন/g, 'খাতুন')
    .replace(/আকতার/g, 'আক্তার').replace(/উদ্দীন/g, 'উদ্দিন')
    .replace(/হোসাইন/g, 'হোসেন').replace(/আহম্মদ|আহাম্মদ|আহমেদ/g, 'আহমদ')
    .replace(/মহাম্মদ|মোহাম্মাদ/g, 'মোহাম্মদ')
    .trim()
}

// Only the signed gateway can request family pages. Never return voter numbers or dates.
async function family(bucket,key,q) {
  const info = directory.areas[q.shardId]
  if (!info) return reply(404,{})
  const [offset,length,,etag,total,first,positions] = info
  const packed = familyPages.areas[q.shardId]
  if (!q.localOnly && q.fast && q.family === 'center' && packed?.[0] === etag &&
      Number.isSafeInteger(q.index) && q.index >= 0 && q.index < packed[1]) {
    try {
      const [offset,length] = packed[2][Math.floor(q.index/128)]
      const obj = await bucket.get(familyPages.key,{range:{offset,length}})
      const {entries,source} = await new Response(obj.body.pipeThrough(new DecompressionStream('gzip'))).json()
      const entry = entries[q.index%128]
      if (entry && entry.members[0].index === q.index) {
        const center = await preview(key,q.shardId,{row:source[q.index],index:q.index})
        if (center.token !== q.token) return reply(403,{})
        const members = await Promise.all(entry.members.map(async m => ({
          ...m,...(m.index===q.index ? center : await preview(key,q.shardId,{index:m.index,row:source[m.index]}))
        })))
        return reply(200,{members,summary:entry.summary})
      }
    } catch { /* Missing or unreadable optional page: run the original lookup. */ }
  }
  // Seek directly to the selected dictionary instead of re-reading every block.
  const entries = positions ? null : await (await bucket.get(directory.key,{range:{offset,length}})).json()
  const blocks = positions ? total : entries.length
  const locate = index => positions
    ? positions.findLastIndex(pair => pair[1] <= index)
    : entries.findIndex(e => index >= e[6] && index < e[6]+e[7])
  const cursor = q.operation === 'record' || q.family === 'center' ? locate(q.index) : q.cursor
  if (!Number.isInteger(cursor) || cursor < 0 || cursor >= blocks) return reply(400,{})
  async function page(cursor) {
    let entry = entries ? entries[cursor] : first
    if (positions && cursor) {
      const start = positions[cursor][0]
      const end = positions[cursor+1]?.[0] ?? length
      const hints = bucket.get(directory.key,{range:{offset:offset+start,length:end-start-1}}).then(r => r.json())
      const [,,lo,hi] = positions[cursor]
      if (Number.isInteger(lo) && hi > lo) {
        const [decoded,data] = await Promise.all([hints,readBlock(bucket,q.shardId,lo,hi,etag)])
        if (decoded[0] !== lo || decoded[1] !== hi) throw new Error('Range changed')
        return readRows(bucket,q.shardId,decoded,etag,q.part,data)
      }
      entry = await hints
    }
    return readRows(bucket,q.shardId,entry,etag,q.part)
  }
  let relevant, intervals
  if (q.family === 'center' && info[7]) {
    const stream = new Blob([bytes(info[7])]).stream().pipeThrough(new DecompressionStream('gzip'))
    const runs = await new Response(stream).json()
    const group = runs.findLast(pair => pair[0] <= q.index)?.[1]
    const selected = new Set()
    intervals = []
    for (let i = 0; i < runs.length; i++) {
      if (runs[i][1] !== group) continue
      intervals.push([runs[i][0], runs[i+1]?.[0] ?? Infinity])
      const last = runs[i+1] ? locate(runs[i+1][0]-1) : blocks-1
      for (let b = locate(runs[i][0]); b <= last; b++) selected.add(b)
    }
    relevant = [...selected]
  }
  if (q.operation === 'record') {
    const p = await page(cursor)
    const i = q.index - p.base
    if (i < 0 || i >= p.lines.length) return reply(404,{})
    const row = JSON.parse((i ? '["' : '') + p.lines[i] + (i+1 === p.lines.length ? '' : ']'))
    const expected = await preview(key,q.shardId,{row,index:q.index})
    if (expected.token !== q.token) return reply(403,{})
    const [div,dist,upz] = info[8] || []
    return reply(200,{row:row.slice(0,14),div,dist,upz})
  }
  // Only compare nonempty identifiers. Never send them in family previews.
  const identity = r => r[0] ? JSON.stringify([r[0],r[6]]) : null
  async function opaque(r) {
    const value = identity(r)
    if (!value) return null
    const tag = await crypto.subtle.sign('HMAC',key,encoder.encode('family.v1:'+q.shardId+':'+value))
    return btoa(String.fromCharCode(...new Uint8Array(tag,0,16)))
  }
  if (q.fast && relevant?.length && relevant.length <= 4) {
    // Use smaller reads only if the entire locality is covered.
    const a = firstPages.areas[q.shardId], b = nextPages.areas[q.shardId]
    const limit = a?.[2] === 3072 && b ? 3072 + b[2] : a?.[2]
    const covered = intervals.length && intervals.every(([lo,hi]) => lo >= 0 && hi <= limit)
    const parts = covered ? [false,true].filter(more => intervals.some(([lo,hi]) =>
      more ? hi > 3072 : lo < 3072)) : []
    const pages = covered ? await Promise.all(parts.map(more => compactRows(bucket,q.shardId,etag,more)))
      : await Promise.all(relevant.map(page))
    const at = (p,i) => JSON.parse((i ? '["' : '') + p.lines[i] + (i+1 === p.lines.length ? '' : ']'))
    const origin = pages.find(p => q.index >= p.base && q.index < p.base+p.lines.length)
    const row = at(origin,q.index-origin.base)
    if ((await preview(key,q.shardId,{row,index:q.index})).token !== q.token) return reply(403,{})
    const compact = (r,index) => [index,r[1],r[2],r[3],r[4],r[5],r[7],String(r[9]||'').split(',')[0],true,identity(r)]
    const center = {...ranking.peer(compact(row,q.index)),area_name:row[11]}
    if (q.localOnly || !ranking.isMeaningfulHouse(center.house_key,row[11])) {
      // The gateway only displays relationships backed by exact name fields.
      // A candidate must share a name with the selected row. Use a literal
      // prefilter only for safe, NFC-stable fragments, never on escaped JSON.
      const clean = v => String(v || '').normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase()
      const names = new Set([row[1],row[2],row[4]].map(clean).filter(Boolean))
      // Compare complete quoted fields. Accept both canonical spellings
      // of Bengali composite letters and vowel signs, plus repeated spaces.
      const narrow = q.localOnly && names.size && [...names].every(n=>/^[\u0980-\u09ff a-z0-9]+$/u.test(n))
      const literal = n => n.normalize('NFD')
        .replace(/য়/g,'(?:য়|\\u09df)').replace(/ড়/g,'(?:ড়|\\u09dc)').replace(/ঢ়/g,'(?:ঢ়|\\u09dd)')
        .replace(/\u09c7\u09be/g,'(?:ো|ো)').replace(/\u09c7\u09d7/g,'(?:ৌ|ৌ)').replace(/ /g,'\\s+')
      const needed = narrow && new RegExp('"\\s*(?:'+[...names].map(literal).join('|')+')\\s*"','iu')
      const same = r => names.has(clean(r[1])) || names.has(clean(r[2])) || names.has(clean(r[4]))
      // Parse only the indexed runs. Drop duplicate copies before the expensive
      // name normalization, always retaining the exact selected row.
      const candidates = [], source = new Map(), seen = new Set([center.identity])
      for (const p of pages) {
        for (const [start,end] of intervals) {
          const stop = Math.min(end, p.base + p.lines.length)
          for (let index = Math.max(start,p.base); index < stop; index++) {
            const line = p.lines[index-p.base]
            if (narrow && index !== q.index && !line.includes('\\') &&
                !needed.test(line)) continue
            const r = at(p,index-p.base)
            if (q.localOnly && index !== q.index && !same(r)) continue
            if (r[10] !== row[10]) continue
            const id = identity(r)
            if (id && index !== q.index && seen.has(id)) continue
            seen.add(id)
            source.set(index,r)
            candidates.push(index === q.index ? center : ranking.peer(compact(r,index)))
          }
        }
      }
      if (!source.has(q.index)) throw new Error('Missing selected row')
      const match = ranking.computeFamilyInShard(candidates,center)
      if (q.localOnly) match.summary.area_total = intervals.reduce((n,[lo,hi]) =>
        n + Math.min(hi,firstPages.areas[q.shardId][3]) - lo,0)
      const members = await Promise.all(match.all_members.map(async m => ({
        ...await preview(key,q.shardId,{index:m.rowIndex,row:source.get(m.rowIndex)}),
        relation:m.relation,relation_bn:m.relation_bn,score:m.score,reason:m.reason
      })))
      return reply(200,{members,summary:match.summary})
    }
  }
  if (q.warmOnly) return reply(200,{deferred:true})
  if (q.family === 'members' && Array.isArray(q.ids) && q.ids.length && q.ids.length<=54 &&
      q.ids.every(i=>Number.isSafeInteger(i) && i>=0 && i<Math.min(8192,firstPages.areas[q.shardId]?.[3]) && locate(i)===cursor)) {
    const slices=await Promise.all([false,true].filter(more=>q.ids.some(i=>(i>=3072)===more))
      .map(more=>compactRows(bucket,q.shardId,etag,more)))
    const members=await Promise.all(q.ids.map(index=>{
      const p=slices.find(p=>index>=p.base && index<p.base+p.to)
      const i=index-p.base
      const row=JSON.parse((i?'["':'')+p.lines[i]+(i+1===p.to?'':']'))
      return preview(key,q.shardId,{index,row})
    }))
    return reply(200,{members})
  }
  const {lines,base,from,to} = await page(cursor)
  const rowAt = i => JSON.parse((i ? '["' : '') + lines[i] + (i+1 === lines.length ? '' : ']'))
  const peer = async (r,index,local) => [index,r[1],r[2],r[3],r[4],r[5],r[7],String(r[9]||'').split(',')[0],local,await opaque(r)]
  if (q.family === 'center') {
    const row = rowAt(q.index-base)
    const item = await preview(key,q.shardId,{row,index:q.index})
    if (item.token !== q.token) return reply(403,{})
    const result = {blocks,relevant,area:row[10],areaName:row[11],center:await peer(row,q.index,true)}
    if (relevant && q.includePeers) {
      result.cursor = cursor
      result.peers = []
      const area = JSON.stringify(row[10])
      for (let i = from; i < to; i++) {
        if (!lines[i].includes(area) && !lines[i].includes('\\u')) continue
        const candidate = rowAt(i)
        if (candidate[10] === row[10]) result.peers.push(peer(candidate,base+i,true))
      }
    }
    if (result.peers) result.peers = await Promise.all(result.peers)
    return reply(200,result)
  }
  if (q.family === 'members' && Array.isArray(q.ids) && q.ids.length <= 54) {
    const members = await Promise.all(q.ids.map(index => {
      if (!Number.isInteger(index) || locate(index)!==cursor) throw new Error('Wrong block')
      return preview(key,q.shardId,{index,row:rowAt(index-base)})
    }))
    return reply(200,{members})
  }
  if (q.family !== 'peers') return reply(400,{})
  const peers = []
  const area = JSON.stringify(q.area)
  const house = q.house && anchor(q.house.replace(/[াহমদবকতর]/g,' '))
  for (let i=from;i<to;i++) {
    const line = lines[i]
    if (!line.includes(area) && (!q.house || (house && !house.test(line))) && !line.includes('\\u')) continue
    const row = rowAt(i)
    const local = row[10] === q.area
    if (!local && (!q.house || normalizeBn(String(row[9]||'').split(',')[0]).replace(/ /g,'') !== q.house)) continue
    peers.push(peer(row,base+i,local))
  }
  return reply(200,{peers:await Promise.all(peers)})
}

export async function onRequest({request,env}) {
  if (request.method !== 'POST') return reply(405,{error:'POST_REQUIRED'})
  if (!request.headers.has('X-ABC-Signature')) return reply(401,{error:'UNAUTHORIZED'})
  if (Number(request.headers.get('Content-Length') || Infinity) > 8192) return reply(413,{error:'LIMIT'})
  const raw = await request.text()
  const key = await authenticate(request, env, raw)
  if (!key) return reply(401,{error:'UNAUTHORIZED'})
  let q
  try { q = JSON.parse(raw) } catch { return reply(400,{error:'INVALID_QUERY'}) }
  if (q?.operation === 'record') {
    if (!/^[a-f0-9]{12}$/.test(q.shardId) || !Number.isSafeInteger(q.index) || q.index < 0 ||
        typeof q.token !== 'string' || q.family || q.fast || q.part) return reply(400,{})
    try { return await family(env.VOTER_BUCKET,key,q) }
    catch { return reply(503,{error:'RECORD_UNAVAILABLE'}) }
  }
  if (q?.family && /^[a-f0-9]{12}$/.test(q.shardId)) {
    try { return await family(env.VOTER_BUCKET,key,q) }
    catch { return reply(503,{error:'FAMILY_UNAVAILABLE'}) }
  }
  if (typeof q?.shardId !== 'string' || !/^[a-f0-9]{12}$/.test(q.shardId) ||
      ![q.name,q.guardian,q.mother].some(v => typeof v === 'string' && /\p{L}.*\p{L}/u.test(v)) ||
      [q.name,q.guardian,q.mother].some(v => v != null && (typeof v !== 'string' || v.length > 100)) ||
      (q.gender && !['male','female'].includes(q.gender))) return reply(400,{error:'INVALID_QUERY'})
  try {
    if(q.operation==='plan') return reply(200,await indexPlan(env.VOTER_BUCKET,q))
    if(q.operation==='match') return reply(200,await indexMatch(env.VOTER_BUCKET,q))
    if(q.operation==='previews') return reply(200,await indexPreviews(env.VOTER_BUCKET,key,q))
    if(q.indexed===true && q.smallPage===true && q.cursor===0 && !q.part) {
      // Overlap the filter lookup with the first read for selective queries.
      const selective = termsFor(q).length>1 || [q.name,q.guardian,q.mother].some(x=>x?.length>=8)
      const [page,plan] = await Promise.all([
        search(env.VOTER_BUCKET,key,q),
        selective ? indexPlan(env.VOTER_BUCKET,q) : null
      ])
      if(!page) return reply(404,{error:'UNKNOWN_AREA'})
      if(!page.needsStream) return reply(200,page)
      if(page.partial) return reply(200,{partial:page.partial,needsStream:true,indexPlan:plan,
        canContinue:!selective && !!nextPages.areas[q.shardId]})
      return reply(200,{indexPlan:plan || await indexPlan(env.VOTER_BUCKET,q)})
    }
    const results = await search(env.VOTER_BUCKET,key,q)
    return results ? reply(200,results) : reply(404,{error:'UNKNOWN_AREA'})
  } catch { return reply(503,{error:'SEARCH_UNAVAILABLE'}) }
}
