import { isRecord as object } from './dataRecords.ts'
import type {
  CharacterIdentity, CharacterPortrait, CharacterLora, CharacterProfile, CharacterScene,
  CharacterRelation, CharacterRelationGraph, RelationPerson,
} from '../types/character'
import type { Scene } from '@/stores/sceneStore'
import { franchiseKey } from './franchiseLabel'
import type { AtlasEmblemName } from '@/components/visual/icons/atlas'

export type { CharacterProfile, CharacterScene } from '../types/character';

export { popularPortraitSrc, isPopularPortraitPending } from './popularPortraitSource.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function parseIdentity(value: unknown): CharacterIdentity | undefined {
  if (typeof value === 'string') return value.trim() ? { role: value.trim() } : undefined
  if (!isRecord(value)) return undefined
  const identity = {
    role: optionalString(value.role),
    age: optionalString(value.age),
    occupation: optionalString(value.occupation),
    faction: optionalString(value.faction),
    region: optionalString(value.region),
    race: optionalString(value.race),
    school: optionalString(value.school),
    classificationSource: optionalString(value.classificationSource),
  }
  return Object.values(identity).some(Boolean) ? identity : undefined
}

function parsePortrait(value: unknown): CharacterPortrait | undefined {
  if (!isRecord(value)) return undefined
  const portrait = {
    image: optionalString(value.image),
    alt: optionalString(value.alt),
  }
  return portrait.image || portrait.alt ? portrait : undefined
}

function parseLora(value: unknown): CharacterLora | undefined {
  if (!isRecord(value)) return undefined
  const triggerWords = stringList(value.trigger_words)
  const recommendedScenes = stringList(value.recommended_scene)
  const name = optionalString(value.name)
  if (!name && !triggerWords.length && !recommendedScenes.length) return undefined
  return {
    name,
    trigger_words: triggerWords,
    recommended_scene: recommendedScenes,
  }
}

export function parseCharacterProfiles(value: unknown): CharacterProfile[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((item): CharacterProfile[] => {
    if (!isRecord(item)) return []
    const id = optionalString(item.id)
    const name = optionalString(item.name)
    if (!id || !name || seen.has(id)) return []
    seen.add(id)
    const rawGraph = item.relationshipGraph
    let graph: CharacterProfile['relationshipGraph']
    return [{
      id,
      name,
      // Only the relations panel needs this graph. Keep a rejected graph (null)
      // distinct from a missing one and validate each snapshot at most once.
      get relationshipGraph() {
        if (rawGraph !== undefined && graph === undefined) graph = parseCharacterRelationGraph(rawGraph)
        return graph
      },
      type: optionalString(item.type),
      icon: optionalString(item.icon) ?? '',
      source: optionalString(item.source) ?? '',
      alias: stringList(item.alias),
      voice: optionalString(item.voice) ?? optionalString(item.speech) ?? '',
      tags: stringList(item.tags),
      bg_story: optionalString(item.bg_story) ?? '',
      personality: stringList(item.personality),
      likes: stringList(item.likes),
      identity: parseIdentity(item.identity),
      portrait: parsePortrait(item.portrait),
      lora: parseLora(item.lora),
    }]
  })
}

export function parseCharacterScenes(value: Scene[]): CharacterScene[] {
  return value.flatMap((scene): CharacterScene[] => {
    if (
      typeof scene.id !== 'string'
      || typeof scene.title !== 'string'
      || typeof scene.char !== 'string'
    ) return []
    return [{
      id: scene.id,
      title: scene.title,
      story: typeof scene.story === 'string' ? scene.story : '',
      char: scene.char,
    }]
  })
}

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const normalizeName = (value: string) => value.normalize('NFKC').replace(/[\s·・]+/g, '').toLowerCase()
function evidence(value: unknown): value is CharacterRelation['evidence'] {
  if (!object(value) || !text(value.title) || !text(value.url)) return false
  try { return new URL(value.url).protocol === 'https:' } catch { return false }
}

/** Reject the entire malformed graph rather than silently presenting incomplete relationships. */
function parseCharacterRelationGraph(value: unknown): CharacterRelationGraph | null {
  if (!object(value) || value.version !== 1 || !text(value.work) || !Array.isArray(value.people) || !Array.isArray(value.relations)) return null
  const people: RelationPerson[] = [], relations: CharacterRelation[] = [], ids = new Set<string>()
  for (const person of value.people) {
    if (!object(person) || !text(person.id) || !text(person.name) || ids.has(person.id)
      || !Array.isArray(person.aliases) || !person.aliases.every(text)
      || (person.characterId !== undefined && !text(person.characterId))
      || (person.role !== undefined && !text(person.role))
      || (person.summary !== undefined && !text(person.summary))
      || (person.avatar !== undefined && !text(person.avatar))) return null
    ids.add(person.id)
    people.push({ id: person.id, name: person.name, aliases: [...person.aliases], characterId: person.characterId as string | undefined,
      role: person.role as string | undefined, summary: person.summary as string | undefined, avatar: person.avatar as string | undefined })
  }
  const relationIds = new Set<string>()
  for (const relation of value.relations) {
    if (!object(relation) || !text(relation.id) || relationIds.has(relation.id)
      || !text(relation.source) || !text(relation.target) || !ids.has(relation.source) || !ids.has(relation.target) || relation.source === relation.target
      || !text(relation.label) || !text(relation.description) || !text(relation.stage)
      || typeof relation.directed !== 'boolean' || typeof relation.spoiler !== 'boolean' || !evidence(relation.evidence)) return null
    relationIds.add(relation.id)
    relations.push({ id: relation.id, source: relation.source, target: relation.target, label: relation.label,
      description: relation.description, stage: relation.stage, directed: relation.directed, spoiler: relation.spoiler,
      evidence: { ...relation.evidence } })
  }
  return { version: 1, work: value.work, people, relations }
}

export function indexRelationProfiles(profiles: CharacterProfile[]) {
  const ids = new Map<string, CharacterProfile>()
  const works = new Map<string, Map<string, number>>()
  profiles.forEach((profile, index) => {
    ids.set(profile.id, profile)
    const work = franchiseKey(profile.source)
    let names = works.get(work)
    if (!names) { names = new Map(); works.set(work, names) }
    for (const name of [profile.name, ...profile.alias]) {
      const key = normalizeName(name)
      if (!names.has(key)) names.set(key, index)
    }
  })
  return (person: RelationPerson, work: string): CharacterProfile | undefined => {
    const bound = ids.get(person.characterId || person.id)
    if (bound) return bound
    const names = works.get(franchiseKey(work))
    if (!names) return undefined
    // Older unbound people match the first catalog profile sharing a name in this work.
    let first = profiles.length
    for (const name of [person.name, ...person.aliases]) first = Math.min(first, names.get(normalizeName(name)) ?? first)
    return profiles[first]
  }
}

interface AtlasCell { x: number; y: number; points: string }
export interface AtlasShape { cells: AtlasCell[]; outline: string; width: number; height: number }
const RADIUS = 126
type Axial = { q: number; r: number }
const ROOT_THREE = Math.sqrt(3)
const hexCenter = ({ q, r }: Axial) => ({ x: RADIUS * 1.5 * q, y: RADIUS * ROOT_THREE * (r + q / 2) })

const HEX_OFFSETS: ReadonlyArray<{ x: number; y: number }> = Array.from({ length: 6 }, (_, i) => ({
  x: RADIUS * Math.cos(i * Math.PI / 3),
  y: RADIUS * Math.sin(i * Math.PI / 3),
}))
const ATLAS_SHAPE_CACHE = new Map<number, AtlasShape>()

function hexField(centers: Array<{ x: number; y: number }>) {
  let minX = Infinity, minY = Infinity
  for (const p of centers) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
  }
  const origin = { x: minX - RADIUS - 6, y: minY - RADIUS * ROOT_THREE / 2 - 6 }
  const edges = new Map<string, { path: string; count: number }>()
  let maxX = -Infinity, maxY = -Infinity
  const cells = centers.map(center => {
    const x = center.x - origin.x, y = center.y - origin.y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    const vx = new Float64Array(6), vy = new Float64Array(6)
    let points = ''
    for (let i = 0; i < 6; i++) {
      const px = x + HEX_OFFSETS[i].x, py = y + HEX_OFFSETS[i].y
      vx[i] = px; vy[i] = py
      points += i ? ` ${px},${py}` : `${px},${py}`
    }
    for (let i = 0; i < 6; i++) {
      const next = (i + 1) % 6
      const ax = vx[i], ay = vy[i], bx = vx[next], by = vy[next]
      const ka = `${ax.toFixed(2)},${ay.toFixed(2)}`, kb = `${bx.toFixed(2)},${by.toFixed(2)}`
      const key = ka <= kb ? `${ka}|${kb}` : `${kb}|${ka}`
      const edge = edges.get(key)
      if (edge) edge.count++
      else edges.set(key, { path: `M${ax},${ay}L${bx},${by}`, count: 1 })
    }
    return { x, y, points }
  })
  let outline = ''
  for (const edge of edges.values()) if (edge.count === 1) outline += edge.path
  const shape: AtlasShape = {
    cells,
    outline,
    width: maxX + RADIUS + 6,
    height: maxY + RADIUS * ROOT_THREE / 2 + 6,
  }
  return { origin, shape }
}

/** Flat-top hexagons share exact edges; the perimeter excludes internal seams. */
export function atlasShape(count: number): AtlasShape {
  const cached = ATLAS_SHAPE_CACHE.get(count)
  if (cached) return cached
  const axial: Array<[number, number]> = [[0, 0]], seen = new Set(['0,0'])
  const directions = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]]
  for (let index = 0; axial.length < count; index++) {
    const [q, r] = axial[index]
    for (const [dq, dr] of directions) {
      const next: [number, number] = [q + dq, r + dr], key = `${next[0]},${next[1]}`
      if (seen.has(key)) continue
      seen.add(key); axial.push(next)
      if (axial.length >= count) break
    }
  }
  const shape = hexField(axial.map(([q, r]) => hexCenter({ q, r }))).shape
  if (count >= 1 && count <= 128) ATLAS_SHAPE_CACHE.set(count, shape)
  return shape
}

/** One continuous Voronoi cell per portrait inside a hexagon-padded envelope. */
export function atlasPortraitField(centers: Array<{ x: number; y: number }>) {
  type Point = { x: number; y: number }
  const points: Point[] = new Array(centers.length * 6)
  let pIdx = 0
  let minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let c = 0; c < centers.length; c++) {
    const cx = centers[c].x, cy = centers[c].y
    for (let i = 0; i < 6; i++) {
      const px = cx + HEX_OFFSETS[i].x, py = cy + HEX_OFFSETS[i].y
      if (py < minY) minY = py
      if (px > maxX) maxX = px
      if (py > maxY) maxY = py
      points[pIdx++] = { x: px, y: py }
    }
  }
  points.sort((a, b) => a.x - b.x || a.y - b.y)
  const cross = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
  const half = (reverse: boolean) => {
    const hull: Point[] = []
    if (!reverse) {
      for (let i = 0; i < points.length; i++) {
        const point = points[i]
        while (hull.length > 1 && cross(hull[hull.length - 2], hull[hull.length - 1], point) <= 0) hull.pop()
        hull.push(point)
      }
    } else {
      for (let i = points.length - 1; i >= 0; i--) {
        const point = points[i]
        while (hull.length > 1 && cross(hull[hull.length - 2], hull[hull.length - 1], point) <= 0) hull.pop()
        hull.push(point)
      }
    }
    hull.pop()
    return hull
  }
  const hull = [...half(false), ...half(true)]
  const origin = { x: points[0].x - 6, y: minY - 6 }
  const local = (point: Point) => `${point.x - origin.x},${point.y - origin.y}`
  // Subpixel separation gives coincident portraits distinct cells without moving their cards.
  const sites = centers.map((point, index) => ({ x: point.x + Math.cos(index) * 1e-4, y: point.y + Math.sin(index) * 1e-4 }))
  const cells = sites.map((site, index) => {
    let polygon = hull
    let maxDistSq = 0
    for (let i = 0; i < polygon.length; i++) {
      const dx = polygon[i].x - site.x, dy = polygon[i].y - site.y
      const d2 = dx * dx + dy * dy
      if (d2 > maxDistSq) maxDistSq = d2
    }
    for (let other = 0; other < sites.length; other++) {
      if (other === index || polygon.length === 0) continue
      const neighbor = sites[other], nx = neighbor.x - site.x, ny = neighbor.y - site.y
      const distSq = nx * nx + ny * ny
      // If neighbor is more than 2x farther than the farthest cell vertex, its bisector cannot clip this cell.
      if (distSq > 4 * maxDistSq) continue
      const limit = nx * (neighbor.x + site.x) / 2 + ny * (neighbor.y + site.y) / 2
      let allInside = true
      for (let i = 0; i < polygon.length; i++) {
        if (polygon[i].x * nx + polygon[i].y * ny > limit) { allInside = false; break }
      }
      if (allInside) continue
      const clipped: Point[] = []
      let nextMaxDistSq = 0
      for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i], b = polygon[(i + 1) % polygon.length]
        const da = a.x * nx + a.y * ny - limit, db = b.x * nx + b.y * ny - limit
        if (da <= 0) {
          clipped.push(a)
          const dx = a.x - site.x, dy = a.y - site.y
          const d2 = dx * dx + dy * dy
          if (d2 > nextMaxDistSq) nextMaxDistSq = d2
        }
        if ((da <= 0) !== (db <= 0)) {
          const ratio = da / (da - db)
          const px = a.x + (b.x - a.x) * ratio, py = a.y + (b.y - a.y) * ratio
          clipped.push({ x: px, y: py })
          const dx = px - site.x, dy = py - site.y
          const d2 = dx * dx + dy * dy
          if (d2 > nextMaxDistSq) nextMaxDistSq = d2
        }
      }
      polygon = clipped
      maxDistSq = nextMaxDistSq
    }
    return { x: centers[index].x - origin.x, y: centers[index].y - origin.y, points: polygon.map(local).join(' ') }
  })
  const shape: AtlasShape = {
    cells,
    outline: `M${hull.map(local).join('L')}Z`,
    width: maxX - origin.x + 6,
    height: maxY - origin.y + 6,
  }
  return { origin, shape }
}

const emblems: Record<string, AtlasEmblemName> = {
  '龙门': 'atlas-dragon', '炎': 'atlas-sun', '拉特兰': 'atlas-halo', '莱塔尼亚': 'atlas-lyre', '叙拉古': 'atlas-wolf',
  '萨尔贡': 'atlas-leaf', '萨米': 'atlas-pine', '哥伦比亚': 'atlas-city', '东国': 'atlas-gate', '玻利瓦尔': 'atlas-bird',
  '罗德岛': 'atlas-tower', '维多利亚': 'atlas-crown', '阿戈尔': 'atlas-wave', '卡兹戴尔': 'atlas-spire',
  '千年科学学园': 'atlas-orbit', '崔尼蒂综合学院': 'atlas-lily', '歌赫娜学园': 'atlas-wings',
  '龙': 'atlas-dragon', '菲林': 'atlas-cat', '鲁珀': 'atlas-wolf', '萨卡兹': 'atlas-spire', '萨科塔': 'atlas-halo',
  '黎博利': 'atlas-bird', '卡普里尼': 'atlas-horns', '埃拉菲亚': 'atlas-leaf', '沃尔珀': 'atlas-cat', '斐迪亚': 'atlas-wave',
}
const colors = ['--accent', '--accent-violet', '--info', '--success', '--warning']
export function atlasIdentity(label: string) {
  let hash = 0
  for (const letter of label) hash = (hash * 31 + letter.charCodeAt(0)) >>> 0
  return { emblem: emblems[label] || 'atlas-leaf', color: `var(${colors[hash % colors.length]})` }
}

/** Compact, irregular packing follows actual links without implying geographic coordinates. */
export function arrangeTerritories(items: Array<{ id: string; width: number; height: number }>, links: Array<[string, string]>) {
  type Placed = { x: number; y: number; width: number; height: number; cx: number; cy: number; right: number; bottom: number }
  const placed = new Map<string, Placed>()
  const placedList: Placed[] = []
  const adjacency = new Map<string, string[]>()
  for (let i = 0; i < links.length; i++) {
    const [a, b] = links[i]
    let listA = adjacency.get(a)
    if (!listA) { listA = []; adjacency.set(a, listA) }
    listA.push(b)
    let listB = adjacency.get(b)
    if (!listB) { listB = []; adjacency.set(b, listB) }
    listB.push(a)
  }
  let maxRight = 0
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]
    const linked = adjacency.get(item.id)
    const neighbors: Placed[] = []
    if (linked) {
      for (let j = 0; j < linked.length; j++) {
        const hit = placed.get(linked[j])
        if (hit) neighbors.push(hit)
      }
    }
    const halfW = item.width * 0.5, halfH = item.height * 0.5
    const spanW = item.width + 38, spanH = item.height + 38
    const neighborCount = neighbors.length
    let bestX = 0, bestY = 0, bestScore = Infinity
    for (let i = 0; i < 600; i++) {
      const radius = 68 * Math.sqrt(i)
      // Lower bound: score >= radius * 0.4, so no larger spiral radius can beat bestScore.
      if (radius * 0.4 >= bestScore) break
      const angle = i * 2.399963229728653
      const x = Math.cos(angle) * radius - halfW, y = Math.sin(angle) * radius * .68 - halfH
      const xSpan = x + spanW, ySpan = y + spanH
      let overlaps = false
      for (let j = 0; j < placedList.length; j++) {
        const p = placedList[j]
        if (x < p.right + 38 && xSpan > p.x && y < p.bottom + 38 && ySpan > p.y) {
          overlaps = true
          break
        }
      }
      if (overlaps) continue
      let score: number
      if (neighborCount) {
        const cx = x + halfW, cy = y + halfH
        let distSum = 0
        for (let j = 0; j < neighborCount; j++) {
          distSum += Math.hypot(cx - neighbors[j].cx, cy - neighbors[j].cy)
        }
        score = radius * .4 + distSum / neighborCount
      } else {
        score = radius * 1.4
      }
      if (score < bestScore) {
        bestX = x; bestY = y; bestScore = score
        if (!neighborCount) break
      }
    }
    // The search radius grows with catalog size so every territory keeps its own space.
    if (!Number.isFinite(bestScore)) {
      bestX = maxRight + 80
      bestY = 0
    }
    const entry: Placed = {
      x: bestX,
      y: bestY,
      width: item.width,
      height: item.height,
      cx: bestX + halfW,
      cy: bestY + halfH,
      right: bestX + item.width,
      bottom: bestY + item.height,
    }
    if (entry.right > maxRight) maxRight = entry.right
    placed.set(item.id, entry)
    placedList.push(entry)
  }
  const result = new Map<string, { x: number; y: number; width: number; height: number }>()
  for (const [id, p] of placed) result.set(id, { x: p.x, y: p.y, width: p.width, height: p.height })
  return result
}
