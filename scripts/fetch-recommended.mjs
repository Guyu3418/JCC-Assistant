#!/usr/bin/env node
// 推荐数据抓取 + 合并（CI 用）：datatft > dataj > maomitft。
// 输出 data/recommended/s<season>.json（只含数值数据，不带攻略正文；Sources 里标来源）。
// 用法：node scripts/fetch-recommended.mjs [seasonNumber=19]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const SEASON = Number(process.argv[2] ?? 19)
const OUT_FILE = `data/recommended/s${SEASON}.json`
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
// 源级缓存（GitHub 上随数据一起提交）：6 天内且完整抓过的源不再访问站点（补跑/手动触发不重复撞站）。
const CACHE_FILE = `data/ci-cache/s${SEASON}.json`
const CACHE_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000
function readCache() {
  try {
    return JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  } catch {
    return {}
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function getText(url, tries = 3) {
  let lastError
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'application/json,text/html,*/*' },
      })
      if (res.status === 403) {
        const error = new Error(`HTTP 403 ${url}`)
        error.rateLimited = true
        throw error
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
      return await res.text()
    } catch (error) {
      lastError = error
      if (error.rateLimited) throw error
      await sleep(500 * (attempt + 1))
    }
  }
  throw lastError
}
async function getJson(url) {
  return JSON.parse(await getText(url))
}

// ---------------- datatft ----------------
const DATATFT_API = 'https://api.datatft.com'
const DATATFT_SITE = 'https://jcc.datatft.com'
const DATATFT_SALT = 'koTefnFEdaYDuLFmXyzt'
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
let datatftDid = null
function datatftSign() {
  if (!datatftDid) datatftDid = `did_${Math.random().toString(36).slice(2, 10)}_${Date.now()}`
  const t = String(Date.now())
  let nonce = ''
  for (let i = 0; i < 16; i += 1) nonce += ALNUM[Math.floor(Math.random() * ALNUM.length)]
  const signature = createHash('md5')
    .update(`${t}${nonce}${datatftDid}${DATATFT_SALT}`)
    .digest('hex')
  return { t, nonce, signature }
}
async function datatftPost(path, body) {
  const { t, nonce, signature } = datatftSign()
  const res = await fetch(`${DATATFT_API}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      t,
      did: datatftDid,
      nonce,
      signature,
      'browser-language': 'ZH-CN',
      'accept-language': 'zh-cn',
      'app-platform': 'jcc',
      origin: DATATFT_SITE,
      referer: `${DATATFT_SITE}/`,
      'user-agent': UA,
    },
    body: JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  if (res.status === 403) {
    const error = new Error(`HTTP 403 ${path}`)
    error.rateLimited = true
    throw error
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`)
  const json = JSON.parse(text)
  if (json.code !== 1) {
    const error = new Error(`datatft ${path}: code ${json.code} ${json.message ?? ''}`)
    error.business = true
    throw error
  }
  return json.data
}

async function datatftMaps() {
  const html = await getText(`${DATATFT_SITE}/`)
  const entry = html.match(/src="(\/assets\/index-[A-Za-z0-9_-]+\.js)"/)?.[1]
  if (!entry) throw new Error('datatft: entry script not found')
  const entryJs = await getText(`${DATATFT_SITE}${entry}`)
  const loadData = entryJs.match(/(loadData-[A-Za-z0-9_-]+\.js)/)?.[1]
  if (!loadData) throw new Error('datatft: loadData not found')
  const loadJs = await getText(`${DATATFT_SITE}/assets/${loadData}`)
  const re = /"?([\d.]+)"?\s*:\s*new URL\("(h5-data-([a-z]{2})-([\d.]+)-[A-Za-z0-9_-]+\.json)"/g
  let file = null
  for (const match of loadJs.matchAll(re)) {
    if (Number(match[4]) === SEASON) {
      if (!file || match[3] === 'cn') file = match[2]
    }
  }
  if (!file) throw new Error('datatft: h5-data not found for season')
  const h5 = await getJson(`${DATATFT_SITE}/assets/${file}`)
  const heroByCode = new Map()
  const heroes = []
  for (const item of h5[`heros${SEASON}`] ?? []) {
    const hero = {
      id: String(item.chessId ?? ''),
      key: item.key ?? '',
      name: (item.displayName ?? '').trim(),
      code: item.code ?? '',
    }
    if (!hero.id || !hero.name) continue
    heroes.push(hero)
    if (hero.code.length === 2) heroByCode.set(hero.code, hero)
  }
  const equipNameByCode = new Map()
  const equipNameByKey = new Map()
  const equipTypeByKey = new Map()
  for (const item of h5[`equips${SEASON}`] ?? []) {
    const name = (item.jccname || item.name || '').trim()
    if ((item.code ?? '').length === 2 && name) equipNameByCode.set(item.code, name)
    if (item.key && name) equipNameByKey.set(item.key, name)
    if (item.key && item.type2) equipTypeByKey.set(item.key, item.type2)
  }
  const hexNameByCode = new Map()
  for (const grp of h5[`hexs${SEASON}`] ?? []) {
    const items = Array.isArray(grp) ? grp : [grp]
    for (const h of items) {
      const code = String(h?.code ?? '').trim()
      const name = String(h?.name ?? '').trim()
      if (code.length === 2 && name) hexNameByCode.set(code, name)
    }
  }
  return { heroByCode, heroes, equipNameByCode, equipNameByKey, equipTypeByKey, hexNameByCode }
}

const POSITION_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!<>.'
function decodeTeamUrl(raw, maps) {
  let text = String(raw ?? '').trim()
  text = text.replace(/^https?:\/\/(?:www|jcc)\.datatft\.com\//i, '')
  text = text.replace(/^(?:team-builder|simulator)\//i, '')
  try {
    text = decodeURIComponent(text)
  } catch {
    /* keep raw */
  }
  text = text.replace(/%7C/gi, '|').replace(/\s/g, '')
  while (text.endsWith('.')) text = text.slice(0, -1)
  text = text.replace(/s\d+(?:\.\d+)?$/, '')
  const units = []
  let i = 0
  while (i < text.length) {
    if (text[i] === '|') break
    const pos = POSITION_CHARS.indexOf(text[i])
    i += 1
    if (pos < 0) throw new Error(`teamUrl bad position char at ${i}`)
    if (i + 2 > text.length) throw new Error('teamUrl truncated')
    const code = text.slice(i, i + 2)
    i += 2
    let hero = maps.heroByCode.get(code)
    const unit = { pos, heroName: hero?.name ?? '', stars: 0, equips: [] }
    if (i < text.length && /\d/.test(text[i])) {
      const count = Number(text[i])
      i += 1
      for (let k = 0; k < count && i + 2 <= text.length; k += 1) {
        const e = text.slice(i, i + 2)
        i += 2
        const name = maps.equipNameByCode.get(e)
        if (name) unit.equips.push(name)
      }
    }
    if (text[i] === '*') {
      i += 1
      unit.stars = Number(text[i] ?? '0') || 0
      i += 1
    }
    if (text[i] === '_') i += 3
    while (text[i] === '^') i += 2
    if (text[i] === '-') i += 2
    if (hero) units.push(unit)
  }
  return units
}
function positionFromIndex(index) {
  if (index < 0 || index >= 28) return { Item1: 0, Item2: 0 }
  return { Item1: Math.floor(index / 7) + 1, Item2: (index % 7) + 1 }
}
function pad3(names) {
  const out = names.slice(0, 3)
  while (out.length < 3) out.push('')
  return out
}
function pickBuild(rows, isCommon, nameOf) {
  let fallback = null
  for (const row of rows) {
    if (!row || row.length !== 3) continue
    const names = []
    let ok = true
    for (const key of row) {
      if (!isCommon(key)) {
        ok = false
        break
      }
      const name = nameOf(key)
      if (!name) {
        ok = false
        break
      }
      names.push(name)
    }
    if (!ok) continue
    if (!fallback) fallback = names
    if ((row.count ?? 0) >= 200) return names
  }
  return fallback
}

async function fetchDatatft() {
  const result = { lineups: [], equipment: {}, hexes: [], lineupsSource: 'datatft' }
  const maps = await datatftMaps()
  // 推荐阵容
  try {
    const list = await datatftPost('/team/list', { season: String(SEASON) })
    const rows = list.list ?? []
    for (const row of rows) {
      const id = row.id
      let strategy = null
      if (id != null) {
        await sleep(250)
        try {
          strategy = await datatftPost('/team/strategy', { id })
        } catch (error) {
          console.warn(`datatft strategy ${id} failed: ${error.message}`)
        }
      }
      await sleep(250)
      let units = []
      if (strategy?.teamUrl) {
        try {
          units = decodeTeamUrl(strategy.teamUrl, maps).map((u) => ({
            HeroName: u.heroName,
            EquipmentNames: pad3(u.equips),
            Position: positionFromIndex(u.pos),
            PositionLayer: 0,
            HeroStar: u.stars,
          }))
        } catch (error) {
          console.warn(`datatft teamUrl decode failed (${row.title}): ${error.message}`)
        }
      }
      if (units.length === 0) {
        units = (row.heros ?? [])
          .map((h) => {
            const hero = h.id != null ? maps.heroes.find((x) => x.id === String(h.id)) : null
            const name = hero?.name
            if (!name) return null
            const equips = (h.tftEquips ?? [])
              .map((k) => maps.equipNameByKey.get(k) ?? '')
              .filter(Boolean)
            return {
              HeroName: name,
              EquipmentNames: pad3(equips),
              Position: { Item1: 0, Item2: 0 },
              PositionLayer: 0,
              HeroStar: h.stars ?? 0,
            }
          })
          .filter(Boolean)
      }
      result.lineups.push({
        LineUpName: (row.title ?? '').trim(),
        Tier: row.tier ?? '',
        WinRate: row.won ?? 0,
        TopFourRate: row.top4 ?? 0,
        PickRate: row.playRate ?? 0,
        AverageRank: row.place ?? 0,
        Tags: row.tags ?? [],
        LineUpUnits: units,
      })
    }
  } catch (error) {
    console.warn(`datatft lineups failed: ${error.message}`)
  }
  // 三件套（逐英雄）
  for (const hero of maps.heroes) {
    await sleep(250)
    try {
      const detail = await datatftPost('/data/explore/detail', {
        id: hero.id,
        name: hero.name,
        filterTargetType: 'hero',
        key: hero.key,
      })
      const rows = (detail.equipBuilds ?? []).map((b) => {
        const arr = [...(b.key ?? [])]
        arr.count = b.count ?? 0
        return arr
      })
      const picked = pickBuild(
        rows,
        (key) => maps.equipTypeByKey.get(key) === 'common',
        (key) => maps.equipNameByKey.get(key) ?? '',
      )
      if (picked) result.equipment[hero.name] = picked
    } catch (error) {
      console.warn(`datatft detail ${hero.name} failed: ${error.message}`)
      if (error.rateLimited) break
    }
  }
  // 海克斯评级（补充 maomitft/dataj：按 datatft 2 字符代码解析 S/A/B/C/D）
  if (maps.hexNameByCode.size > 0) {
    try {
      const cfg = await getJson(`${DATATFT_API}/augment-tier/config?platform=jcc&season=${SEASON}`)
      const tierMap = new Map()
      const tiersObj = cfg?.data?.tiers ?? cfg?.data ?? {}
      for (const tierName of ['S', 'A', 'B', 'C', 'D']) {
        const raw = tiersObj[tierName] ?? tiersObj[tierName.toLowerCase()]
        if (typeof raw !== 'string') continue
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const ch = raw[i]
          if (ch === '(' || ch === '[') {
            const close = ch === '(' ? ')' : ']'
            const end = raw.indexOf(close, i + 1)
            i = end === -1 ? raw.length : end - 1
            continue
          }
          const code = raw.slice(i, i + 2)
          const name = maps.hexNameByCode.get(code)
          if (name && !tierMap.has(name)) tierMap.set(name, tierName)
        }
      }
      for (const name of maps.hexNameByCode.values()) {
        result.hexes.push({
          Name: name,
          Tier: tierMap.get(name) ?? '',
          Samples: 0,
          AvgPlacement: 0,
          TopFourRate: 0,
          WinRate: 0,
          PlayRate: 0,
        })
      }
    } catch (error) {
      console.warn(`datatft augment-tier failed: ${error.message}`)
    }
  }
  return result
}

// ---------------- dataj ----------------
const DATAJ_API = 'https://www.dataj.cc/api/web'
async function datajGet(path) {
  const json = await getJson(`${DATAJ_API}${path}`)
  if (json?.success === false) throw new Error(`dataj ${path}: ${json.message}`)
  return json.data
}
async function pickDatajVersion() {
  for (const version of [`${SEASON}.2`, `${SEASON}.1a`, `${SEASON}.1`]) {
    try {
      const summary = await datajGet(`/stats/summary?setId=${SEASON}&gameVersion=${version}`)
      if ((summary?.gamesAnalyzed ?? 0) > 0) return version
    } catch {
      /* try next */
    }
  }
  throw new Error('dataj: no valid gameVersion')
}
async function fetchDataj() {
  const version = await pickDatajVersion()
  const q = `setId=${SEASON}&gameVersion=${version}`
  const result = { lineups: [], equipment: {}, hexes: [] }
  // 海克斯
  try {
    const hexes = await datajGet(`/stats/hex?${q}`)
    result.hexes = (hexes ?? [])
      .map((h) => ({
        Name: h.name ?? '',
        Tier: h.tier ?? '',
        Samples: h.sampleCount ?? 0,
        AvgPlacement: h.avgPlacement ?? 0,
        TopFourRate: h.top4Rate ?? 0,
        WinRate: h.topRate ?? 0,
        PlayRate: h.playRate ?? 0,
      }))
      .filter((h) => h.Name)
  } catch (error) {
    console.warn(`dataj hexes failed: ${error.message}`)
  }
  // 装备名
  const equipNames = new Map()
  try {
    for (const e of (await datajGet(`/stats/equip?${q}`)) ?? []) {
      equipNames.set(String(e.equipId), e.name ?? '')
    }
  } catch (error) {
    console.warn(`dataj equips failed: ${error.message}`)
  }
  // 阵容（无站位）
  try {
    const comps = await datajGet(`/comp/rank?${q}`)
    result.lineups = (comps ?? []).map((c) => ({
      LineUpName: (c.name ?? '').trim(),
      Tier: c.tier ?? '',
      WinRate: c.topRate ?? 0,
      TopFourRate: c.top4Rate ?? 0,
      PickRate: c.pickRate ?? 0,
      AverageRank: c.avgPlacement ?? 0,
      Tags: [],
      LineUpUnits: (c.heroes ?? [])
        .map((h) => {
          const heroId = String(h.heroId ?? '')
          const equips = (c.equips ?? [])
            .filter((e) => String(e.heroId) === heroId)
            .map((e) => equipNames.get(String(e.equipId)) ?? '')
            .filter(Boolean)
          return {
            HeroName: h.heroName ?? '',
            EquipmentNames: pad3(equips),
            Position: { Item1: 0, Item2: 0 },
            PositionLayer: 0,
            HeroStar: h.heroStarNum ?? 0,
          }
        })
        .filter((u) => u.HeroName),
    }))
  } catch (error) {
    console.warn(`dataj comps failed: ${error.message}`)
  }
  // 三件套
  try {
    const heroes = (await datajGet(`/stats/hero?${q}`)) ?? []
    for (const hero of heroes) {
      const heroId = hero.heroId
      const name = (hero.name ?? '').trim()
      if (!name) continue
      try {
        const combos = (await datajGet(`/stats/hero/${heroId}/three-equip-combos?${q}`)) ?? []
        const rows = combos.map((row) => {
          const arr = (row.equips ?? []).map((e) => e.name ?? '')
          arr.count = row.sampleCount ?? 0
          return arr
        })
        const picked = pickBuild(
          rows,
          () => true,
          (x) => x,
        )
        if (picked) result.equipment[name] = picked
      } catch (error) {
        console.warn(`dataj combos ${name} failed: ${error.message}`)
        if (error.rateLimited) break
      }
      await sleep(180)
    }
  } catch (error) {
    console.warn(`dataj hero list failed: ${error.message}`)
  }
  return result
}

// ---------------- maomitft ----------------
const MAOMI_API = 'https://api.maomitft.com/live/jcc'
const MAOMI_SITE = 'https://maomitft.com'
async function fetchMaomi() {
  const result = { lineups: [], equipment: {}, hexes: [] }
  const current = await getJson(`${MAOMI_API}/current.json`)
  const generation = current.generation
  const statsRel = current.stats || `generations/${generation}/jcc_stats_snapshot.json`
  const snapshot = await getJson(`${MAOMI_API}/${statsRel}`)
  const unitEquip = await getJson(`${MAOMI_API}/generations/${generation}/unit_equip.json`)
  const itemInfo = new Map()
  for (const item of snapshot?.entities?.items ?? []) {
    itemInfo.set(String(item.entity_id), { name: item.name ?? '', category: item.category ?? '' })
  }
  // 海克斯评级（tier S/A/B/C/D）只有 maomi 的 augments 有。同名的回合行（2-1 / 3-2 / 4-2）评级可能不同，
  // 只取 round === 'all' 的汇总行（一名一条，335 条），并带上 rarity / level / strength / rated。
  result.hexes = (snapshot?.augments ?? [])
    .filter((a) => (a.round ?? 'all') === 'all')
    .map((a) => ({
      Name: a.name ?? '',
      Tier: a.tier ?? '',
      Rarity: a.rarity ?? '',
      Level: a.level ?? 0,
      Samples: a.samples ?? 0,
      AvgPlacement: a.avg_placement ?? 0,
      TopFourRate: (a.top4_rate ?? 0) * 100,
      WinRate: (a.win_rate ?? 0) * 100,
      PlayRate: (a.play_rate ?? 0) * 100,
      Strength: a.strength ?? 0,
      Rated: a.rated === true,
    }))
    .filter((h) => h.Name)
  const itemsList = unitEquip?.items ?? []
  for (const [heroName, info] of Object.entries(unitEquip?.units ?? {})) {
    const rows = (info.t ?? []).map((row) => {
      const arr = [row[0], row[1], row[2]]
      arr.count = row[3] ?? 0
      return arr
    })
    const picked = pickBuild(
      rows,
      (index) => itemInfo.get(itemsList[index])?.category === 'combined',
      (index) => itemInfo.get(itemsList[index])?.name ?? '',
    )
    if (picked) result.equipment[heroName] = picked
  }
  try {
    const insights = await getJson(`${MAOMI_SITE}/data/s${SEASON}/comp_insights_v4.json`)
    for (const [name, comp] of Object.entries(insights?.jcc?.comps ?? {})) {
      if (comp.status && comp.status !== 'ok') continue
      const units = (comp.board ?? []).map((b) => {
        const x = Number(b.x)
        const y = Number(b.y)
        const position =
          x >= 0 && x < 7 && y >= 0 && y < 4
            ? { Item1: y + 1, Item2: x + 1 }
            : { Item1: 0, Item2: 0 }
        const equips = (comp.equip?.[b.unit] ?? []).map((e) => e.name ?? '').filter(Boolean)
        return {
          HeroName: b.unit ?? '',
          EquipmentNames: pad3(equips),
          Position: position,
          PositionLayer: 0,
          HeroStar: 0,
        }
      })
      result.lineups.push({
        LineUpName: name,
        Tier: comp.match_tier ?? '',
        WinRate: 0,
        TopFourRate: 0,
        PickRate: 0,
        AverageRank: comp.base_avg ?? 0,
        Tags: [],
        LineUpUnits: units.filter((u) => u.HeroName),
      })
    }
  } catch (error) {
    console.warn(`maomi comps failed: ${error.message}`)
  }
  return result
}

// ---------------- merge & output ----------------
async function safe(label, fn) {
  try {
    return await fn()
  } catch (error) {
    console.warn(`[${label}] failed: ${error.message}`)
    return { lineups: [], equipment: {}, hexes: [] }
  }
}

const cache = readCache()
const anySourceFetched = []
function isComplete(name, data) {
  if ((data?.lineups ?? []).length === 0) return false
  if (name === 'maomitft') return true
  if (Object.keys(data?.equipment ?? {}).length < 50) return false
  if (name === 'dataj' && (data?.hexes ?? []).length === 0) return false
  return true
}
// 缓存形状校验：maomitft 的海克斯映射在 2026-12-22 改为「round=all 汇总行 + Rarity/Level/Strength/Rated」，
// 旧缓存（777 行、无 Rarity）必须作废重抓，否则新映射永远用不上。
function cacheShapeOk(name, hit) {
  if (!hit) return false
  if (name !== 'maomitft') return true
  const hexes = hit.data?.hexes ?? []
  return hexes.length === 0 || hexes.every((h) => typeof h.Rarity === 'string')
}
async function sourceOrCache(name, fn) {
  const hit = cache[name]
  if (
    hit &&
    Date.now() - hit.fetchedAt < CACHE_MAX_AGE_MS &&
    hit.complete &&
    cacheShapeOk(name, hit)
  ) {
    console.log(`[${name}] fresh cache (${new Date(hit.fetchedAt).toISOString()}), skip fetching`)
    return hit.data
  }
  anySourceFetched.push(name)
  const data = await safe(name, fn)
  cache[name] = { fetchedAt: Date.now(), complete: isComplete(name, data), data }
  return data
}
const [datatft, dataj, maomi] = await Promise.all([
  sourceOrCache('datatft', fetchDatatft),
  sourceOrCache('dataj', fetchDataj),
  sourceOrCache('maomitft', fetchMaomi),
])
let previousGeneratedAt = null
if (existsSync(OUT_FILE)) {
  try {
    previousGeneratedAt = JSON.parse(readFileSync(OUT_FILE, 'utf8')).GeneratedAt ?? null
  } catch {
    previousGeneratedAt = null
  }
}
const generatedAt =
  anySourceFetched.length === 0 && previousGeneratedAt
    ? previousGeneratedAt
    : new Date().toISOString()

let lineups = datatft.lineups
let lineupsSource = 'datatft'
if (lineups.length === 0 && dataj.lineups.length > 0) {
  lineups = dataj.lineups
  lineupsSource = 'dataj'
}
if (lineups.length === 0 && maomi.lineups.length > 0) {
  lineups = maomi.lineups
  lineupsSource = 'maomitft'
}
const equipment = {}
const equipmentSources = {}
for (const [sourceName, bucket] of [
  ['datatft', datatft.equipment],
  ['dataj', dataj.equipment],
  ['maomitft', maomi.equipment],
]) {
  for (const [hero, items] of Object.entries(bucket)) {
    if (!equipment[hero]) {
      equipment[hero] = items
      equipmentSources[hero] = sourceName
    }
  }
}
// 海克斯优先 maomitft（带 Tier 评级与统计）；dataj 兜底；再用 datatft 补全缺失海克斯与评级。
let hexes = [...maomi.hexes]
let hexesSource = 'maomitft'
if (hexes.length === 0 && dataj.hexes.length > 0) {
  hexes = [...dataj.hexes]
  hexesSource = 'dataj'
}
if (datatft.hexes.length > 0) {
  if (hexes.length === 0) {
    hexes = [...datatft.hexes]
    hexesSource = 'datatft'
  } else {
    const seen = new Set(hexes.map((h) => h.Name))
    let added = 0
    for (const h of datatft.hexes) {
      if (!seen.has(h.Name)) {
        hexes.push(h)
        seen.add(h.Name)
        added += 1
      }
    }
    if (added > 0) hexesSource = `${hexesSource}+datatft`
  }
}

const output = {
  Schema: 1,
  Season: SEASON,
  GeneratedAt: generatedAt,
  Sources: { LineUps: lineupsSource, Hexes: hexesSource },
  LineUps: lineups,
  EquipmentData: equipment,
  EquipmentSources: equipmentSources,
  Hexes: hexes,
}
mkdirSync('data/recommended', { recursive: true })
writeFileSync(OUT_FILE, JSON.stringify(output, null, 1))
if (anySourceFetched.length > 0) {
  mkdirSync('data/ci-cache', { recursive: true })
  writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1))
  console.log(`[fetch-recommended] cache updated for: ${anySourceFetched.join(', ')}`)
}
console.log(
  `[fetch-recommended] season=${SEASON} lineups=${lineups.length}(${lineupsSource}) equipment=${Object.keys(equipment).length} hexes=${hexes.length}(${hexesSource}) -> ${OUT_FILE}`,
)
