import { GENERATION_FILTER_FIELDS, normalizeGalleryFilterSnapshot, type GalleryFilterSnapshot } from '@/application/artwork/galleryGenerationConditions'
import { tStorageRuntime } from '@/i18n/storageRuntime'

export interface GalleryFilterPreset { id: string; name: string; filters: GalleryFilterSnapshot }
export const GALLERY_FILTER_NAME_LIMIT = 60
// Cross-window merges can exceed the UI creation count. Bound bytes instead of
// making valid concurrent additions unreadable and impossible to remove.
const GALLERY_FILTER_PRESET_MAX_BYTES = 4 * 1024 * 1024
function withinPresetBudget(raw: string): boolean {
  return raw.length <= GALLERY_FILTER_PRESET_MAX_BYTES && new TextEncoder().encode(raw).byteLength <= GALLERY_FILTER_PRESET_MAX_BYTES
}

type Row = Record<string, unknown>
function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parsePreset(id: string, entry: unknown): GalleryFilterPreset | null {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || !isRow(entry)) return null
  if ('version' in entry && entry.version !== 1) return null
  const { name, filters: input } = entry
  if (typeof name !== 'string' || !name.trim() || name.length > GALLERY_FILTER_NAME_LIMIT || !isRow(input)) return null
  const filters = normalizeGalleryFilterSnapshot(input)
  // Missing fields in older snapshots inherit defaults. Never silently broaden a malformed condition.
  if (!Object.keys(filters).some(key => key in input)) return null
  for (const [key, value] of Object.entries(filters)) {
    if (key !== 'generation' && key in input && input[key] !== value) return null
  }
  if ('generation' in input) {
    const generation = input.generation
    if (!isRow(generation) || GENERATION_FILTER_FIELDS.some(field =>
      field in generation && generation[field] !== filters.generation[field])) return null
  }
  return { id, name: name.trim(), filters }
}

export function decodeGalleryPresets(raw: string | null) {
  const invalid = new Error(tStorageRuntime('filterPresetUnreadable'))
  if (raw !== null && !withinPresetBudget(raw)) throw invalid
  let rows: unknown
  try { rows = raw === null ? {} : JSON.parse(raw) } catch { throw invalid }
  if (!isRow(rows)) throw invalid
  const presets: GalleryFilterPreset[] = []
  let skipped = 0
  for (const [id, entry] of Object.entries(rows)) {
    const preset = parsePreset(id, entry)
    if (preset) presets.push(preset)
    else skipped++
  }
  return { rows, presets, skipped }
}

// Keep flat IDs for cross-window merges and retain unknown fields when updating a known row.
export function updateGalleryPreset(rows: Row, { id, name, filters }: GalleryFilterPreset) {
  const entry = isRow(rows[id]) ? rows[id] : {}
  const previous = isRow(entry.filters) ? entry.filters : {}
  const generation = isRow(previous.generation) ? previous.generation : {}
  rows[id] = { ...entry, name, filters: { ...previous, ...filters, generation: { ...generation, ...filters.generation } } }
}

export function encodeGalleryPresets(rows: Row) {
  const raw = JSON.stringify(rows)
  if (!withinPresetBudget(raw)) throw new Error(tStorageRuntime('filterPresetTooLarge'))
  return raw
}
