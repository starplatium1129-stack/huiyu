import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'
export type ShowcaseRating = 'All' | 'R15' | 'R18'
export type ShowcaseEntryType = 'scene' | 'artist' | 'popular' | 'lora'

export function catalogShowcaseId(record: { kind: string; id: string; characterId: string }): string {
  return record.kind === 'blueprint' ? `pc_${record.characterId}_${record.id}` : record.id
}

/** Lookup identity only; published IDs and their actual file paths stay intact. */
export function canonicalShowcaseId(entry: Pick<ShowcaseEntry, 'id' | 'char' | 'type'>): string {
  const prefix = `pc_${entry.char}_`
  return entry.type === 'popular' && entry.id.startsWith(prefix + prefix) ? entry.id.slice(prefix.length) : entry.id
}

/**
 * 生成版本元数据：字段全部可选，旧样张缺省即视为「未记录」。
 * engine/model/checkpoint 指生成引擎、模型名与 checkpoint 文件；
 * loraId/loraVersion 记录 LoRA 与版本；seed 为确定性的生成种子。
 */
interface ShowcaseGenMeta {
  engine?: string
  model?: string
  checkpoint?: string
  loraId?: string
  loraVersion?: string
  seed?: number
  steps?: number
  cfg?: number
}

/** 审核依据：发布脚本把人工复核的 verdict/recordId/notes 写回条目顶部。 */
interface ShowcaseReviewRef {
  verdict: 'pass'
  recordId?: string
  notes?: string
  reviewedAt?: string
}

/** 生成来源追踪：批次、候选 key、通过的 recordId 与复核信息。 */
interface ShowcaseProvenance {
  batch?: string
  key?: string
  recordId?: string
  attempt?: number
  generatedAt?: string
  review?: ShowcaseReviewRef
}

export interface ShowcaseEntry {
  id: string
  title: string
  story: string
  category: string
  char: string
  rating: ShowcaseRating
  attempt: number
  /** 条目类型：scene（场景样张，默认）/ artist（画师风格）/ popular（热门角色）/ lora（LoRA 样张） */
  type: ShowcaseEntryType
  /** Artist option identity for style-reference samples. */
  artistId?: string
  /** 画师样张角色：signature（招牌代表图）/ benchmark（同题对照图）/ baseline（无画师基准原版） */
  sampleRole?: 'signature' | 'benchmark' | 'baseline'
  /** 展示名：热门角色样张用于角色标签（如「雷电将军 (Genshin Impact)」） */
  displayName?: string
  /** 相对 showcase 根目录的大图/缩略图路径；缺省时按 id 约定（{id}.jpg）推导 */
  image?: string
  thumb?: string
  /** Optional source dimensions used to reserve card space before the image decodes. */
  width?: number
  height?: number
  /** Thumbnail pixels can differ slightly from the original after resizing. */
  thumbWidth?: number
  thumbHeight?: number
  /** 生成版本元数据；缺省时 UI 不渲染元数据行 */
  meta?: ShowcaseGenMeta
  /** 完整 prompt / negative；新发布条目保留用于审计，UI 不强制展示 */
  prompt?: string
  negative?: string
  /** 来源与审核依据；缺省表示旧样张未记录 */
  provenance?: ShowcaseProvenance
}

/** Never mix one thumbnail axis with the other axis of the original image. */
export function showcasePreviewDimensions(entry: ShowcaseEntry | undefined) {
  if (entry?.thumbWidth && entry.thumbHeight) return { width: entry.thumbWidth, height: entry.thumbHeight }
  if (entry?.width && entry.height) return { width: entry.width, height: entry.height }
  return undefined
}

export interface ShowcaseManifest {
  /** 场景数语义：只数 type === 'scene' 的条目 */
  sceneCount: number
  /** 全部条目数（含画师/热门角色/LoRA） */
  entryCount: number
  /** 各类型条目数 */
  typeCounts: Record<ShowcaseEntryType, number>
  /** 按 rating 对所有条目计数（R18 直接可筛，默认模糊） */
  counts: Record<ShowcaseRating, number>
  entries: ShowcaseEntry[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function optionalDimension(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(number) && number > 0 ? number : undefined
}

function parseMeta(value: unknown): ShowcaseGenMeta | undefined {
  if (!isRecord(value)) return undefined
  const meta: ShowcaseGenMeta = {}
  const engine = optionalString(value.engine)
  if (engine) meta.engine = engine
  const model = optionalString(value.model)
  if (model) meta.model = model
  const checkpoint = optionalString(value.checkpoint)
  if (checkpoint) meta.checkpoint = checkpoint
  const loraId = optionalString(value.loraId)
  if (loraId) meta.loraId = loraId
  const loraVersion = optionalString(value.loraVersion)
  if (loraVersion) meta.loraVersion = loraVersion
  const seed = nonNegativeNumber(value.seed)
  if (seed !== undefined) meta.seed = Math.trunc(seed)
  const steps = nonNegativeNumber(value.steps)
  if (steps !== undefined) meta.steps = Math.trunc(steps)
  const cfg = nonNegativeNumber(value.cfg)
  if (cfg !== undefined) meta.cfg = cfg
  return Object.keys(meta).length ? meta : undefined
}

function parseReview(value: unknown): ShowcaseReviewRef | undefined {
  if (!isRecord(value) || value.verdict !== 'pass') return undefined
  const review: ShowcaseReviewRef = { verdict: 'pass' }
  const recordId = optionalString(value.recordId)
  if (recordId) review.recordId = recordId
  const notes = optionalString(value.notes)
  if (notes) review.notes = notes
  const reviewedAt = optionalString(value.reviewedAt)
  if (reviewedAt) review.reviewedAt = reviewedAt
  return review
}

function parseProvenance(value: unknown): ShowcaseProvenance | undefined {
  if (!isRecord(value)) return undefined
  const provenance: ShowcaseProvenance = {}
  const batch = optionalString(value.batch)
  if (batch) provenance.batch = batch
  const key = optionalString(value.key)
  if (key) provenance.key = key
  const recordId = optionalString(value.recordId)
  if (recordId) provenance.recordId = recordId
  const attempt = nonNegativeNumber(value.attempt)
  if (attempt !== undefined) provenance.attempt = Math.trunc(attempt)
  const generatedAt = optionalString(value.generatedAt)
  if (generatedAt) provenance.generatedAt = generatedAt
  const review = parseReview(value.review)
  if (review) provenance.review = review
  return Object.keys(provenance).length ? provenance : undefined
}

function parseEntry(value: unknown): ShowcaseEntry | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== 'string' || !value.id.trim()) return null
  if (typeof value.title !== 'string' || !value.title.trim()) return null
  const rawType = value.type
  const type: ShowcaseEntryType = rawType === 'artist'
    ? 'artist'
    : rawType === 'popular'
      ? 'popular'
      : rawType === 'lora'
        ? 'lora'
        : 'scene'
  const char = typeof value.char === 'string' ? value.char.trim() : ''
  if (type === 'scene') {
    if (char !== 'nene' && char !== 'natsume' && char !== 'triad') return null
  } else if (!char) {
    return null
  }
  if (value.rating !== 'All' && value.rating !== 'R15' && value.rating !== 'R18') return null
  const entry: ShowcaseEntry = {
    id: value.id.trim(),
    title: value.title.trim(),
    story: typeof value.story === 'string' ? value.story : '',
    category: typeof value.category === 'string' ? value.category : '',
    char,
    rating: value.rating,
    // 2026-08-16 审计：外层 Math.max(1,·) 会把显式 attempt:0（未迭代首版）抬成 1，
    // 与 provenance.attempt 的 Math.trunc 语义不一致。缺省 1、显式 0 保留。
    attempt: Math.trunc(nonNegativeNumber(value.attempt) ?? 1),
    type,
  }
  // Older artist samples can retain the display name of the subject they replaced.
  const displayName = type === 'artist' && char === 'original' ? tUtilsDrawing('showcaseOriginalChar') : optionalString(value.displayName)
  if (displayName) entry.displayName = displayName
  const artistId = optionalString(value.artistId)
  if (type === 'artist' && artistId) entry.artistId = artistId
  const rawRole = optionalString(value.sampleRole)
  if (type === 'artist' && (rawRole === 'signature' || rawRole === 'benchmark' || rawRole === 'baseline')) {
    entry.sampleRole = rawRole
  }
  const image = optionalString(value.image)
  if (image) entry.image = image
  const thumb = optionalString(value.thumb)
  if (thumb) entry.thumb = thumb
  const width = optionalDimension(value.width)
  const height = optionalDimension(value.height)
  if (width !== undefined) entry.width = width
  if (height !== undefined) entry.height = height
  const thumbWidth = optionalDimension(value.thumbWidth)
  const thumbHeight = optionalDimension(value.thumbHeight)
  if (thumbWidth !== undefined) entry.thumbWidth = thumbWidth
  if (thumbHeight !== undefined) entry.thumbHeight = thumbHeight
  const meta = parseMeta(value.meta)
  if (meta) entry.meta = meta
  const prompt = optionalString(value.prompt)
  if (prompt) entry.prompt = prompt
  const negative = optionalString(value.negative)
  if (negative) entry.negative = negative
  const provenance = parseProvenance(value.provenance)
  if (provenance) entry.provenance = provenance
  return entry
}

function entryOrder(entry: ShowcaseEntry): number {
  const suffix = Number(entry.id.match(/(\d+)$/)?.[1])
  return Number.isFinite(suffix) ? suffix : Number.MAX_SAFE_INTEGER
}

export function parseShowcaseManifest(value: unknown): ShowcaseManifest {
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    throw new Error(tUtilsDrawing('showcaseManifestInvalid'))
  }
  const entries: ShowcaseEntry[] = []
  const order = new Map<string, number>()
  const typeCounts: Record<ShowcaseEntryType, number> = { scene: 0, artist: 0, popular: 0, lora: 0 }
  const counts: Record<ShowcaseRating, number> = { All: 0, R15: 0, R18: 0 }
  for (const raw of value.entries) {
    const entry = parseEntry(raw)
    if (!entry || order.has(entry.id)) continue
    entries.push(entry)
    order.set(entry.id, entryOrder(entry))
    typeCounts[entry.type]++
    counts[entry.rating]++
  }
  entries.sort((a, b) => order.get(a.id)! - order.get(b.id)! || a.id.localeCompare(b.id))
  if (!entries.length && value.entries.length) throw new Error(tUtilsDrawing('showcaseManifestNoEntries'))

  return {
    // 一律由条目推导：sceneCount 语义为「场景数」，旧 v14 manifest 全为 scene
    // 条目，推导结果与历史 sceneCount 一致；新增的 entryCount/typeCounts 同样
    // 以条目为准，避免 manifest 里的冗余数字与真实数据漂移。
    sceneCount: typeCounts.scene,
    entryCount: entries.length,
    typeCounts,
    counts,
    entries,
  }
}

type ArtistSampleRole = 'signature' | 'benchmark' | 'baseline'

interface ArtistSampleSet {
  /** 招牌风格图：按画师最擅长题材与代表作气质定制，用于图卡封面与上线展示 */
  signature?: ShowcaseEntry
  /** 同题对照图：统一人物/构图/种子生成，用于跨画师公平比对纯画风差异 */
  benchmark?: ShowcaseEntry
  /** 全部关联样张（招牌优先、同题其次） */
  all: readonly ShowcaseEntry[]
}

export interface ArtistSampleIndex {
  byArtist: ReadonlyMap<string, ArtistSampleSet>
  /** 无画师基准原版（同题不加 @画师），用于按住对比净增益 */
  baseline?: ShowcaseEntry
}

const BASELINE_IDS = new Set(['__baseline__', 'baseline', 'none'])

function inferArtistSampleRole(entry: ShowcaseEntry): ArtistSampleRole {
  if (entry.sampleRole === 'signature' || entry.sampleRole === 'benchmark' || entry.sampleRole === 'baseline') {
    return entry.sampleRole
  }
  const id = entry.id.toLowerCase()
  const artistId = (entry.artistId || '').toLowerCase()
  if (id === 'artist_baseline' || id.startsWith('artist_baseline_') || BASELINE_IDS.has(artistId)) {
    return 'baseline'
  }
  if (id.startsWith('artist_sig_') || id.startsWith('artist_signature_')) {
    return 'signature'
  }
  return 'benchmark'
}

export function buildArtistSampleIndex(entries: readonly ShowcaseEntry[]): ArtistSampleIndex {
  const buckets = new Map<string, { signature?: ShowcaseEntry; benchmark?: ShowcaseEntry; all: ShowcaseEntry[] }>()
  let baseline: ShowcaseEntry | undefined

  for (const entry of entries) {
    if (entry.type !== 'artist') continue
    const role = inferArtistSampleRole(entry)
    if (role === 'baseline') {
      if (!baseline) baseline = entry
      continue
    }
    if (!entry.artistId) continue
    let bucket = buckets.get(entry.artistId)
    if (!bucket) {
      bucket = { all: [] }
      buckets.set(entry.artistId, bucket)
    }
    if (role === 'signature') {
      if (!bucket.signature) bucket.signature = entry
      bucket.all.unshift(entry)
    } else {
      if (!bucket.benchmark) bucket.benchmark = entry
      bucket.all.push(entry)
    }
  }

  return { byArtist: buckets, baseline }
}

export function primaryArtistSample(set: ArtistSampleSet | undefined): ShowcaseEntry | undefined {
  return set?.signature ?? set?.benchmark ?? set?.all[0]
}
