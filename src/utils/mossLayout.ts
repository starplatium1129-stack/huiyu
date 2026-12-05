import type { MossLayoutSide } from '../types/prompt.ts'
export type { MossLayoutSide } from '../types/prompt.ts'
import { isRecord as record } from './dataRecords.ts'
import { withMossQuality } from './mossQuality.mts'
export interface MossCanvasSize { width: number; height: number }
export type MossLayoutCanvas = 'single' | 'multi_panel' | 'collage'
type Box = [number, number, number, number]

export interface MossLayoutItem {
  label: 'character' | 'object' | 'text'
  caption: string
  bbox: Box
  text?: string
}

const centered = 'abs_centralized'
const modelOrder = 'yxyx'

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isMossLayoutInput(value: string) {
  return /^(?:\{|```(?:json)?\s*\{)/i.test(value.trimStart())
}

function readBox(value: unknown, index: number): Box {
  if (!Array.isArray(value) || value.length !== 4
    || !value.every(n => typeof n === 'number' && Number.isFinite(n))
    || !(value[0] < value[2] && value[1] < value[3])) {
    throw new Error(`第 ${index + 1} 项的 bbox 需要四个有效坐标，且结束位置须大于起始位置`)
  }
  return value as Box
}

function inBounds([top, left, bottom, right]: Box, size: MossCanvasSize) {
  return top >= -size.height / 2 && bottom <= size.height / 2
    && left >= -size.width / 2 && right <= size.width / 2
}

export function compileMossLayout(source: string, size?: MossCanvasSize, addQuality = false) {
  const json = source.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, '$1')
  let layout: unknown
  try { layout = JSON.parse(json) }
  catch (cause) { throw new Error('布局 JSON 无法解析，请检查引号、逗号和括号', { cause }) }
  if (!record(layout) || !record(layout.summary) || !nonempty(layout.summary.caption)) {
    throw new Error('布局需要填写 summary.caption 来描述整体画面')
  }
  const canvasKind = layout.summary.canvas
  if (canvasKind !== undefined && !['single', 'multi_panel', 'collage'].some(canvas => canvas === canvasKind)) {
    throw new Error('summary.canvas 支持 single、multi_panel 或 collage')
  }
  if (!Array.isArray(layout.items) || !layout.items.length) {
    throw new Error('布局的 items 至少需要一个画面元素')
  }

  const draft = layout.bbox_coord_space === 'abs' && layout.bbox_format === 'xyxy'
  if (!draft && (layout.bbox_coord_space !== centered || layout.bbox_format !== modelOrder)) {
    throw new Error('布局坐标须为 abs_centralized / yxyx，或使用 abs / xyxy 草稿')
  }
  const { width, height } = layout
  if (draft && Object.keys(layout).some(key => !['width', 'height', 'summary', 'items', 'bbox_coord_space', 'bbox_format'].includes(key))) {
    throw new Error('像素草稿包含无法编译的顶层字段，请保留画幅、summary、items 和坐标声明')
  }
  if (draft && (typeof width !== 'number' || typeof height !== 'number'
    || ![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n % 16 === 0))) {
    throw new Error('像素草稿的 width 和 height 须为正的 16 倍数')
  }
  if (draft && size && (width !== size.width || height !== size.height)) {
    throw new Error(`布局草稿为 ${width}×${height}，请将画幅与草稿尺寸对齐`)
  }
  const canvas = draft ? { width: width as number, height: height as number } : size
  let hasText = false
  const items = layout.items.map((item: unknown, index: number) => {
    if (!record(item) || !['character', 'object', 'text'].some(label => label === item.label)
      || !nonempty(item.caption)) {
      throw new Error(`第 ${index + 1} 项需要有效的 label 和 caption`)
    }
    if (item.label === 'text' && !nonempty(item.text)) {
      throw new Error(`第 ${index + 1} 项须在 text 中填写画面文字原文`)
    }
    hasText ||= nonempty(item.text)
    const box = readBox(item.bbox, index)
    const bbox: Box = draft && canvas ? [
      Math.floor(box[1]) - canvas.height / 2, Math.floor(box[0]) - canvas.width / 2,
      Math.ceil(box[3]) - canvas.height / 2, Math.ceil(box[2]) - canvas.width / 2,
    ] : box
    if (canvas && !inBounds(bbox, canvas)) {
      throw new Error(`第 ${index + 1} 项的 bbox 超出 ${canvas.width}×${canvas.height} 画幅`)
    }
    return { ...item, bbox }
  })
  const caption = layout.summary.caption
  const effective = addQuality ? withMossQuality(caption, ', ') : caption
  const summary = effective === caption ? layout.summary : { ...layout.summary, caption: effective }
  const editable = effective === caption ? json : JSON.stringify({ ...layout, summary }, null, json.includes('\n') ? 2 : undefined)
  const prompt = draft
    ? JSON.stringify({ summary, items, bbox_coord_space: centered, bbox_format: modelOrder }, null, 2)
    : editable
  return { prompt, editable, hasText, caption }
}

export function mossSubjectBox({ width, height }: MossCanvasSize, placement?: MossLayoutSide | 'center'): Box {
  const left = placement === 'right' ? 0.44 : placement === 'center' ? 0.16 : 0
  const right = placement === 'left' ? 0.56 : placement === 'center' ? 0.84 : 1
  return [-height / 2, Math.floor(left * width) - width / 2, height / 2, Math.ceil(right * width) - width / 2]
}

export function mossTriptychBox({ width, height }: MossCanvasSize, index: number): Box {
  const edge = (column: number) => Math.round(column * width / 3) - width / 2
  return [-height / 2, edge(index), height / 2, edge(index + 1)]
}

export function mossCastBoxes(size: MossCanvasSize, count: number, formation?: import('../types/prompt').CastFormation): Box[] {
  function row(length: number, top: number, left: number, bottom: number, right: number, overlap: number): Box[] {
    const span = (right - left) / (length - overlap * (length - 1))
    return Array.from({ length }, (_, index) => {
      const start = left + index * span * (1 - overlap)
      return mossNormalizedBox(size, [top, start, bottom, start + span])
    })
  }
  if (count >= 4 && formation === 'staggered') {
    const front = row(2, 0.46, count === 4 ? 0.02 : 0.14, 1, count === 4 ? 0.98 : 0.86, 0.02)
    const rear = row(count - 2, 0.02, count === 4 ? 0.18 : 0.01, 0.58, count === 4 ? 0.82 : 0.99, 0.02)
    return [...front, ...rear]
  }
  if (formation === 'close' && count >= 2) {
    const margin = count === 2 ? 0.04 : 0.02
    return row(count, 0, margin, 1, 1 - margin, count === 2 ? 0.12 : 0.08)
  }
  return row(count, 0, 0.01, 1, 0.99, 0)
}

export function mossTextBox(size: MossCanvasSize, placement: string): Box {
  const horizontal = placement.match(/\b(?:left|right|center)\b|左|右|居中/i)?.[0].toLowerCase()
  const side = horizontal === 'left' || horizontal === '左' ? 'left'
    : horizontal === 'right' || horizontal === '右' ? 'right'
    : horizontal === 'center' || horizontal === '居中' ? 'center' : undefined
  const box = mossSubjectBox(size, side)
  const vertical = placement.match(/\b(?:top|upper|bottom|lower)\b|上|下|顶|底/i)?.[0] ?? ''
  if (/^(?:top|upper|上|顶)$/i.test(vertical)) box[2] = -Math.floor(size.height / 6)
  if (/^(?:bottom|lower|下|底)$/i.test(vertical)) box[0] = Math.floor(size.height / 6)
  return box
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** Convert a normalized [y1, x1, y2, x2] (0..1) box to valid centered integer yxyx bounds. */
export function mossNormalizedBox({ width, height }: MossCanvasSize, [y1, x1, y2, x2]: Box): Box {
  const halfH = height / 2, halfW = width / 2
  const minY = Math.ceil(-halfH), maxY = Math.floor(halfH)
  const minX = Math.ceil(-halfW), maxX = Math.floor(halfW)
  const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0))
  const ny1 = clamp01(y1), nx1 = clamp01(x1), ny2 = clamp01(y2), nx2 = clamp01(x2)
  let top = clampInt(ny1 * height - halfH, minY, maxY - 1)
  let bottom = clampInt(ny2 * height - halfH, minY + 1, maxY)
  if (bottom <= top) {
    if (top < maxY) bottom = top + 1
    else top = bottom - 1
  }
  let left = clampInt(nx1 * width - halfW, minX, maxX - 1)
  let right = clampInt(nx2 * width - halfW, minX + 1, maxX)
  if (right <= left) {
    if (left < maxX) right = left + 1
    else left = right - 1
  }
  return [top, left, bottom, right]
}

export function mossLayoutJson(caption: string, items: MossLayoutItem[], canvas: boolean | MossLayoutCanvas) {
  const resolved: MossLayoutCanvas = typeof canvas === 'string' ? canvas : canvas ? 'multi_panel' : 'single'
  return JSON.stringify({
    summary: { canvas: resolved, caption },
    items,
    bbox_coord_space: centered,
    bbox_format: modelOrder,
  }, null, 2)
}
