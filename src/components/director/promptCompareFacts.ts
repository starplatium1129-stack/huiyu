import type { CompareSide, ResultSnapshot } from '@/composables/prompt/usePromptResultActions'
import type { useRuntimeImage } from '@/composables/useRuntimeImage'
import { readKreaStyles, describeKreaStyles } from '@/utils/kreaStyleSelection'

export interface CompareEntry {
  side: CompareSide
  snap: ResultSnapshot
  label: string
  preview: ReturnType<typeof useRuntimeImage>
  facts: ReturnType<typeof compareFacts>
}

export function parseDimensions(size: string): { w: number; h: number } | null {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/.exec(size)
  if (!match) return null
  const w = Number(match[1])
  const h = Number(match[2])
  return w > 0 && h > 0 ? { w, h } : null
}

export function snapshotRatioStyle(size: string) {
  const dim = parseDimensions(size) ?? { w: 3, h: 4 }
  return { ratio: `${dim.w} / ${dim.h}`, numeric: dim.w / dim.h }
}

function styleDescription(snap: ResultSnapshot) {
  return snap.styleLoraId || snap.styleLoras?.length ? describeKreaStyles(readKreaStyles(snap)) : ''
}

export function compareDifferences(a: ResultSnapshot, b: ResultSnapshot) {
  return {
    seed: a.seed !== b.seed,
    size: a.size !== b.size,
    sampler: a.sampler !== b.sampler,
    cfg: a.cfg !== b.cfg,
    steps: a.steps !== b.steps,
    hires: a.hires !== b.hires,
    style: styleDescription(a) !== styleDescription(b),
  }
}

type Differences = ReturnType<typeof compareDifferences>

export function compareSummary(diffs: Differences, currentSize: string): string {
  const changed: string[] = []
  if (diffs.seed) changed.push('Seed')
  if (diffs.size) changed.push('尺寸')
  if (diffs.sampler) changed.push('采样器')
  if (diffs.cfg) changed.push('CFG')
  if (diffs.steps) changed.push('步数')
  if (diffs.hires) changed.push('高清')
  if (diffs.style) changed.push('风格 LoRA')
  if (!changed.length) return `参数一致 · ${currentSize}`
  if (changed.length === 1 && changed[0] === 'Seed') return `仅 Seed 不同 · ${currentSize}`
  return `${changed.slice(0, 3).join(' · ')}${changed.length > 3 ? ` 等 ${changed.length} 项` : ''}变化`
}

export function compareFacts(snap: ResultSnapshot, diffs: Differences) {
  const list: Array<{ key: string; text: string; diff: boolean }> = [
    { key: 'seed', text: `Seed ${snap.seed ?? '随机'}`, diff: diffs.seed },
    { key: 'size', text: snap.size, diff: diffs.size },
    { key: 'sampler', text: snap.sampler, diff: diffs.sampler },
    { key: 'cfg', text: `CFG ${snap.cfg}`, diff: diffs.cfg },
    { key: 'steps', text: `${snap.steps} 步`, diff: diffs.steps },
  ]
  if (diffs.hires || (snap.hires && snap.hires !== '关' && snap.hires !== '—')) {
    list.push({ key: 'hires', text: `Hires ${snap.hires}`, diff: diffs.hires })
  }
  const styleText = styleDescription(snap)
  if (styleText) {
    list.push({ key: 'style', text: `风格 · ${styleText}`, diff: diffs.style })
  }
  return list
}
