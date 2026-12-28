import * as ranking from '../../family.mjs'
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
    const page = firstPages.areas[shardId]
    if (!page || page[4] !== etag) throw new Error('First page version mismatch')
    const [start,size,count,rows] = page
    const obj = await bucket.get(firstPages.key,{range:{offset:start,length:size}})
    if (!obj?.body) throw new Error('First page missing')
    const data = await new Response(obj.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    const lines = new TextDecoder('utf-8',{fatal:true}).decode(data).split('],["')
    if (lines.length !== count || count > 3072 || count > rows) throw new Error('Bad first page')
    entry = {lines,base:0,from:0,to:count}
    blocks = 1
    incomplete = count < rows
  } else if (cursor !== 0 || !entry) {
    const hints = await bucket.get(directory.key,{range:{offset,length}})
    if (!hints) throw new Error('Missing seek data')
    const entries = await hints.json()
    blocks = entries.length
    entry = entries[cursor]
  }
  if (!Number.isInteger(cursor) || cursor < 0 || cursor >= blocks || !entry) throw new Error('Bad cursor')
  const terms = []
  for (const [field, column] of [['name',1],['guardian',2],['mother',4]]) {
    for (const token of normalize(query[field]).split(' ').filter(Boolean)) {
      const words = Object.hasOwn(aliases,token) ? aliases[token].map(normalize) : [token]
      terms.push({ column, token, words })
    }
  }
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
  if (incomplete && hits.length < 30) return {needsStream:true}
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
    const pages = await Promise.all(relevant.map(page))
    const at = (p,i) => JSON.parse((i ? '["' : '') + p.lines[i] + (i+1 === p.lines.length ? '' : ']'))
    const origin = pages[relevant.indexOf(cursor)]
    const row = at(origin,q.index-origin.base)
    if ((await preview(key,q.shardId,{row,index:q.index})).token !== q.token) return reply(403,{})
    const compact = (r,index) => [index,r[1],r[2],r[3],r[4],r[5],r[7],String(r[9]||'').split(',')[0],true,identity(r)]
    const center = {...ranking.peer(compact(row,q.index)),area_name:row[11]}
    if (!ranking.isMeaningfulHouse(center.house_key,row[11])) {
      // Parse only the indexed runs. Drop duplicate copies before the expensive
      // name normalization, always retaining the exact selected row.
      const candidates = [], source = new Map(), seen = new Set([center.identity])
      for (const p of pages) {
        for (const [start,end] of intervals) {
          const stop = Math.min(end, p.base + p.lines.length)
          for (let index = Math.max(start,p.base); index < stop; index++) {
            const r = at(p,index-p.base)
            if (r[10] !== row[10]) continue
            const id = identity(r)
            if (id && index !== q.index && seen.has(id)) continue
            seen.add(id)
            source.set(index,r)
            candidates.push(index === q.index ? center : ranking.peer(compact(r,index)))
          }
        }
      }
      const match = ranking.computeFamilyInShard(candidates,center)
      const members = await Promise.all(match.all_members.map(async m => ({
        ...await preview(key,q.shardId,{index:m.rowIndex,row:source.get(m.rowIndex)}),
        relation:m.relation,relation_bn:m.relation_bn,score:m.score,reason:m.reason
      })))
      return reply(200,{members,summary:match.summary})
    }
  }
  if (q.warmOnly) return reply(200,{deferred:true})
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
    const results = await search(env.VOTER_BUCKET,key,q)
    return results ? reply(200,results) : reply(404,{error:'UNKNOWN_AREA'})
  } catch { return reply(503,{error:'SEARCH_UNAVAILABLE'}) }
}
