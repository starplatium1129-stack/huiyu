import type { InterrogateAssistLayout, InterrogateAssistLayoutCanvas, InterrogateAssistLayoutItem } from '../../types/generation.ts'

export function interrogateRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

export function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

const ASSIST_CANVASES = new Set<InterrogateAssistLayoutCanvas>(['single', 'multi_panel', 'collage'])

const ASSIST_LABELS = new Set<InterrogateAssistLayoutItem['label']>(['character', 'object', 'text'])

/** Validate and deep-clone a normalized assist layout (`bbox` in [y1, x1, y2, x2] 0..1). */
export function parseAssistLayout(value: unknown): InterrogateAssistLayout | null {
  const data = interrogateRecord(value)
  if (!data || typeof data.canvas !== 'string' || !ASSIST_CANVASES.has(data.canvas as InterrogateAssistLayoutCanvas)) {
    return null
  }
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 12) {
    return null
  }
  const items: InterrogateAssistLayoutItem[] = []
  for (const entry of data.items) {
    const item = interrogateRecord(entry)
    if (!item || typeof item.label !== 'string' || !ASSIST_LABELS.has(item.label as InterrogateAssistLayoutItem['label'])) {
      return null
    }
    if (typeof item.caption !== 'string' || !item.caption.trim()) return null
    if (!Array.isArray(item.bbox) || item.bbox.length !== 4) return null
    const [y1, x1, y2, x2] = item.bbox
    if (!isProbability(y1) || !isProbability(x1) || !isProbability(y2) || !isProbability(x2) || !(y1 < y2 && x1 < x2)) {
      return null
    }
    const label = item.label as InterrogateAssistLayoutItem['label']
    if (item.text !== undefined && typeof item.text !== 'string') return null
    if (item.clothing !== undefined && typeof item.clothing !== 'string') return null
    if (item.pose !== undefined && typeof item.pose !== 'string') return null
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    const clothing = label === 'character' && typeof item.clothing === 'string' ? item.clothing.trim() : ''
    const pose = label === 'character' && typeof item.pose === 'string' ? item.pose.trim() : ''
    if (label === 'text' && !text) return null
    items.push({
      label,
      caption: item.caption.trim(),
      bbox: [y1, x1, y2, x2],
      ...(clothing ? { clothing } : {}),
      ...(pose ? { pose } : {}),
      ...(label === 'text' || text ? { text } : {}),
    })
  }
  const scene = typeof data.scene === 'string' && data.scene.trim() ? data.scene.trim() : undefined
  return { canvas: data.canvas as InterrogateAssistLayoutCanvas, ...(scene ? { scene } : {}), items }
}

export function referenceCharacterCount(layout: InterrogateAssistLayout | null | undefined): number {
  return layout?.items.filter(item => item.label === 'character').length ?? 0
}
