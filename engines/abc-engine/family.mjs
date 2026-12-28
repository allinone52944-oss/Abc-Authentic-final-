// Family ranking from the ABC voterCore module. Use masked row order for proximity.
const BN_MAP = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯']

export const toBnDigits = (v) => (v == null ? '' : String(v).replace(/\d/g, (d) => BN_MAP[+d]))
const BN_TO_EN = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' }
export const bnToEnDigits = (s) => (s || '').replace(/[০-৯]/g, (c) => BN_TO_EN[c] || c)

const PREFIX_RE = /^(?:মোসা[ঃ:.]?|মোসাম্মৎ|মোছা[ঃ:.]?|মোহাম্মদ|মুহাম্মদ|মোহা[ঃ:.]?|মো[ঃ:.]?|মিসেস|শ্রীমতি|শ্রীমতী|শ্রী|মৃত|আলহাজ্ব|আলহাজ্জ|আলহাজ|হাফেজ|মাওলানা|ডা[ঃ:.]?|ইঞ্জি[ঃ:.]?|অ্যাডভোকেট|মরহুম)\s+/u

export function normalizeBn(text) {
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

export function normalizeCore(text) {
  let s = String(text || '').trim()
  for (let i = 0; i < 2; i++) {
    const ns = s.replace(PREFIX_RE, '').trim()
    if (ns === s) break
    s = ns
  }
  return normalizeBn(s)
}

export function isMeaningfulHouse(hk, areaName) {
  if (!hk || hk.length < 2) return false
  const an = normalizeBn(areaName)
  if (an && hk === an) return false
  return /বাড়ি|বাড়ি|বাসা|হোল্ডিং|ফ্ল্যাট|প্লট|ভিলা|মঞ্জিল|ভবন|কুটির|\d/.test(hk)
}

function namesMatch(a, b) {
  if (!a || !b || a.length < 2 || b.length < 2) return false
  if (a === b) return true
  const ta = a.split(' '), tb = b.split(' ')
  return ta.length >= 2 && tb.length >= 2 && ta[0] === tb[0] && ta[ta.length - 1] === tb[tb.length - 1] && Math.abs(ta.length - tb.length) <= 1
}

// Fetch & decompress a gzip shard (handles both raw .json.gz and server Content-Encoding: gzip)
export function computeFamilyInShard(voters, center) {
  const t0 = performance.now()
  const cHouseSpec = isMeaningfulHouse(center.house_key, center.area_name)
  const sameHouseCheck = (a, b) => cHouseSpec && a && b && (a === b || a.replace(/ /g, '') === b.replace(/ /g, ''))
  // Keep the selected copy even if an earlier row has the same identity.
  const seen = new Set([center.identity])
  const peers = voters.filter(v => {
    if (v.id === center.id || !v.identity) return true
    if (seen.has(v.identity)) return false
    seen.add(v.identity)
    return true
  }).filter((v) => v.area_code === center.area_code || sameHouseCheck(center.house_key, v.house_key))
  const assigned = new Set([center.id])

  const parents = [], spouse = [], siblings = [], children = [], same_house = []
  const sharedChildAges = new Map()

  for (const p of peers) {
    if (p.id === center.id) continue
    if (center.age && p.age && center.age - p.age < 12) continue
    if (center.gender === 'male' && namesMatch(p.father_core, center.name_core) && p.mother_core) {
      const arr = sharedChildAges.get(p.mother_core) || []
      arr.push(p.age || -1)
      sharedChildAges.set(p.mother_core, arr)
    } else if (center.gender === 'female' && namesMatch(p.mother_core, center.name_core) && p.father_core) {
      const arr = sharedChildAges.get(p.father_core) || []
      arr.push(p.age || -1)
      sharedChildAges.set(p.father_core, arr)
    }
  }

  const candFathers = [], candMothers = []
  for (const p of peers) {
    if (assigned.has(p.id)) continue
    const ageDiff = p.age && center.age ? p.age - center.age : null
    const vnDiff = p.order_hint && center.order_hint ? Math.abs(p.order_hint - center.order_hint) : 999999
    const hs = sameHouseCheck(center.house_key, p.house_key)
    const isF = p.gender === 'male' && namesMatch(p.name_core, center.father_core)
    const isM = p.gender === 'female' && namesMatch(p.name_core, center.mother_core)
    if (isF || isM) {
      if (ageDiff !== null && ageDiff < 12) continue
      const score = 60 + (hs ? 25 : 0) + (vnDiff <= 15 ? 20 : vnDiff <= 100 ? 8 : 0)
      const obj = { ...p, relation: isF ? 'father' : 'mother', relation_bn: isF ? 'বাবা' : 'মা', score, reason: isF ? 'পিতার নামের সাথে মিল' : 'মাতার নামের সাথে মিল', _hs: hs, _vn: vnDiff, _ad: ageDiff }
      if (isF) candFathers.push(obj); else candMothers.push(obj)
    }
  }
  const pickParents = (cands) => {
    let strong = cands.filter((x) => x.score >= 68 || x._hs || x._vn <= 40)
    if (!strong.length && cands.length <= 2) strong = cands.filter((x) => x._ad === null || x._ad >= 15)
    return strong.sort((a, b) => b.score - a.score).slice(0, 2)
  }
  const keptParents = [...pickParents(candFathers), ...pickParents(candMothers)]
  keptParents.forEach((x) => assigned.add(x.id))

  const lastTok = (s) => { const ps = (s || '').split(' ').filter((t) => t.length >= 2); return ps.length ? ps[ps.length - 1] : '' }
  const cLast = lastTok(center.name_core), cFLast = lastTok(center.father_core)

  for (const p of peers) {
    if (assigned.has(p.id) || p.gender === center.gender) continue
    const ageDiff = p.age && center.age ? Math.abs(p.age - center.age) : null
    const vnDiff = p.order_hint && center.order_hint ? Math.abs(p.order_hint - center.order_hint) : 999999
    const hs = sameHouseCheck(center.house_key, p.house_key)
    let score = 0
    const reasons = []
    if (center.gender === 'female' && center.father_label === 'স্বামী' && namesMatch(p.name_core, center.father_core)) { score += 95; reasons.push('স্বামী হিসেবে উল্লেখিত') }
    if (p.gender === 'female' && p.father_label === 'স্বামী' && namesMatch(p.father_core, center.name_core)) { score += 95; reasons.push('স্ত্রীর রেকর্ডে স্বামী') }
    let mc = 0
    for (const [op, ages] of sharedChildAges.entries()) {
      if (namesMatch(p.name_core, op)) {
        for (const ca of ages) if (!p.age || ca < 0 || p.age - ca >= 14) mc++
      }
    }
    if (mc > 0 && (mc >= 2 || hs || vnDiff <= 20)) { score += 75; reasons.push(`একই সন্তানের পিতা-মাতা (${toBnDigits(mc)})`) }
    if (hs && vnDiff <= 6 && (ageDiff === null || ageDiff <= 22)) { score += 65; reasons.push('একই বাড়ি ও পাশাপাশি ভোটার নং') }
    if (hs && (ageDiff === null || ageDiff <= 16)) {
      const pLast = lastTok(p.name_core), pFLast = lastTok(p.father_core)
      if (center.gender === 'male' && p.gender === 'female' && cLast && pLast === cLast && pFLast && pFLast !== pLast && (!center.age || !p.age || center.age - p.age >= -3)) {
        score += 75; reasons.push('একই বাড়ি ও বিবাহিত পদবী মিল')
      } else if (center.gender === 'female' && p.gender === 'male' && cLast && pLast === cLast && cFLast && cFLast !== cLast && (!center.age || !p.age || p.age - center.age >= -3)) {
        score += 75; reasons.push('একই বাড়ি ও বিবাহিত পদবী মিল')
      }
    }
    if (score >= 55) spouse.push({ ...p, relation: 'spouse', relation_bn: center.gender === 'male' ? 'স্ত্রী' : 'স্বামী', score, reason: reasons.join(' + ') })
  }
  spouse.sort((a, b) => b.score - a.score)
  const keptSpouse = spouse.slice(0, 1)
  keptSpouse.forEach((x) => assigned.add(x.id))
  const spouseCores = keptSpouse.map((x) => x.name_core)

  for (const p of peers) {
    if (assigned.has(p.id)) continue
    const fm = namesMatch(p.father_core, center.father_core)
    const mm = namesMatch(p.mother_core, center.mother_core)
    const vnDiff = p.order_hint && center.order_hint ? Math.abs(p.order_hint - center.order_hint) : 999999
    const hs = sameHouseCheck(center.house_key, p.house_key)
    const ageDiff = p.age && center.age ? Math.abs(p.age - center.age) : null
    if (fm && mm && (ageDiff === null || ageDiff <= 32)) {
      siblings.push({ ...p, relation: 'sibling', relation_bn: p.gender === 'male' ? 'ভাই' : 'বোন', score: 85 + (hs ? 10 : 0), reason: 'একই পিতা ও মাতা' })
    } else if ((fm || mm) && (hs || vnDiff <= 10) && (ageDiff === null || ageDiff <= 28)) {
      siblings.push({ ...p, relation: 'sibling', relation_bn: p.gender === 'male' ? 'ভাই (সম্ভাব্য)' : 'বোন (সম্ভাব্য)', score: 60, reason: fm ? 'একই পিতা' : 'একই মাতা' })
    }
  }
  siblings.sort((a, b) => b.score - a.score)
  const keptSiblings = siblings.slice(0, 18)
  keptSiblings.forEach((x) => assigned.add(x.id))

  for (const p of peers) {
    if (assigned.has(p.id)) continue
    const ageDiff = center.age && p.age ? center.age - p.age : null
    if (ageDiff !== null && ageDiff < 12) continue
    const vnDiff = p.order_hint && center.order_hint ? Math.abs(p.order_hint - center.order_hint) : 999999
    const hs = sameHouseCheck(center.house_key, p.house_key)
    const isC = (center.gender === 'male' && namesMatch(p.father_core, center.name_core)) || (center.gender === 'female' && namesMatch(p.mother_core, center.name_core))
    if (!isC) continue
    const op = center.gender === 'male' ? p.mother_core : p.father_core
    const spM = spouseCores.some((sc) => namesMatch(op, sc))
    const score = 55 + (spM ? 35 : 0) + (hs ? 20 : 0) + (vnDiff <= 20 ? 15 : 0)
    if (score >= 70 || spM || hs || vnDiff <= 30) {
      children.push({ ...p, relation: 'child', relation_bn: p.gender === 'male' ? 'ছেলে' : 'মেয়ে', score, reason: spM ? 'উভয় পিতা-মাতার মিল' : 'পিতা/মাতার নামের মিল' })
    }
  }
  children.sort((a, b) => b.score - a.score)
  const keptChildren = children.slice(0, 18)
  keptChildren.forEach((x) => assigned.add(x.id))

  for (const p of peers) {
    if (assigned.has(p.id)) continue
    const vnDiff = p.order_hint && center.order_hint ? Math.abs(p.order_hint - center.order_hint) : 999999
    if (sameHouseCheck(center.house_key, p.house_key) && vnDiff <= 20) {
      same_house.push({ ...p, relation: 'household', relation_bn: 'একই বাড়ির সদস্য', score: 50 - vnDiff, reason: `একই বাড়ি (${center.house_key})` })
    }
  }
  const keptHouse = same_house.sort((a, b) => b.score - a.score).slice(0, 12)

  const all_members = [
    { ...center, relation: 'self', relation_bn: 'মূল ব্যক্তি', score: 100, reason: 'নির্বাচিত ভোটার' },
    ...keptParents, ...keptSpouse, ...keptSiblings, ...keptChildren, ...keptHouse,
  ]
  return {
    center,
    groups: { parents: keptParents, spouse: keptSpouse, siblings: keptSiblings, children: keptChildren, same_house: keptHouse },
    all_members,
    summary: {
      total_members: all_members.length,
      male: all_members.filter((m) => m.gender === 'male').length,
      female: all_members.filter((m) => m.gender === 'female').length,
      area_total: peers.length,
      took_ms: Math.round((performance.now() - t0) * 10) / 10,
    },
  }
}

export function peer([index,name,father,husband,mother,sex,age,address,local,identity]) {
  return {identity, id:index+1, order_hint:index+1, rowIndex:index,
    name_core:normalizeCore(name), father_core:normalizeCore(father), mother_core:normalizeCore(mother),
    father_label:husband?'স্বামী':'পিতা', gender:sex?'female':'male', age,
    house_key:normalizeBn(address), area_code:local}
}
