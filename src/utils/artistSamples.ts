import type { ShowcaseEntry } from './showcaseManifest'

export type ArtistSampleRole = 'signature' | 'benchmark' | 'baseline'

export interface ArtistSampleSet {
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

export function inferArtistSampleRole(entry: ShowcaseEntry): ArtistSampleRole {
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
