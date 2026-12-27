import { buildBananaRigModel, type BananaLayer } from './bananaRigModel'
import { tAnime25d } from '../i18n/anime25d'
import type { IkiBuildResult } from './types'

const MAX_MANIFEST = 128 * 1024
const MAX_PACKAGE = 64 * 1024 * 1024
const MAX_CANVAS_PIXELS = 1_500_000
const MAX_DECODED_PIXELS = 12_000_000
const MAX_PARTS = 64

const PNG = [137, 80, 78, 71, 13, 10, 26, 10]

function normalizedPoint(value: unknown): [number, number] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length !== 2 || value.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1))
    throw new Error(tAnime25d('rigPivotInvalid'))
  return [value[0], value[1]]
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(tAnime25d('rigManifestInvalid'))
  return value as Record<string, unknown>
}
function integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum)
    throw new Error(tAnime25d('rigGeometryInvalid'))
  return value
}

export interface BananaRigFileEntry {
  path: string
  file: File
}

interface Part extends Omit<BananaLayer, 'data'> { file: File }

export async function importBananaRigEntries(entries: readonly BananaRigFileEntry[], signal?: AbortSignal): Promise<IkiBuildResult> {
  signal?.throwIfAborted()
  if (entries.length > 1024) throw new Error(tAnime25d('rigSelectModelDir'))
  const index = new Map<string, File>()
  const manifests: string[] = []
  for (const { path, file } of entries) {
    const segments = path.split('/')
    if (!path || segments.length < 2 || /[\\:\u0000-\u001f]/.test(path) || segments.some(s => !s || s === '.' || s === '..'))
      throw new Error(tAnime25d('rigInvalidPath'))
    if (index.has(path)) throw new Error(tAnime25d('rigDuplicatePath'))
    index.set(path, file)
    if (segments.at(-1) === 'rig.json') manifests.push(path)
  }
  if (manifests.length !== 1) throw new Error(tAnime25d('rigManifestCount'))
  const manifest = index.get(manifests[0])!
  const parent = manifests[0].slice(0, -'rig.json'.length)
  if (!manifest.size || manifest.size > MAX_MANIFEST) throw new Error(tAnime25d('rigManifestSize'))
  const value = asRecord(JSON.parse(await manifest.text()))
  signal?.throwIfAborted()
  const width = integer(value.canvasWidth, 1, 2048), height = integer(value.canvasHeight, 1, 2048)
  if (width * height > MAX_CANVAS_PIXELS) throw new Error(tAnime25d('rigCanvasPixels'))
  if (!Array.isArray(value.parts) || !value.parts.length || value.parts.length > MAX_PARTS)
    throw new Error(tAnime25d('rigPartCount', { max: MAX_PARTS }))

  let pixels = 0, bytes = 0, vertices = 0
  const ids = new Set<string>(), parts: Part[] = []
  for (const row of value.parts) {
    const item = asRecord(row), id = item.id
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || ids.has(id))
      throw new Error(tAnime25d('rigPartIdInvalid'))
    ids.add(id)
    // Never resolve a URL or traverse parents: source is a bare local parts/ name.
    const src = typeof item.src === 'string' && /^(?:\.\/)?(?:model\/)?parts\/([A-Za-z0-9_-]{1,80}\.png)$/.exec(item.src)
    if (!src) throw new Error(tAnime25d('rigPartSrcInvalid', { id }))
    const file = index.get(`${parent}parts/${src[1]}`)
    if (!file || !file.size) throw new Error(tAnime25d('rigPartFileMissing', { name: src[1] }))
    const bounds = asRecord(item.bounds)
    const x = integer(bounds.x, 0, width - 1), y = integer(bounds.y, 0, height - 1)
    const w = integer(bounds.w, 1, width - x), h = integer(bounds.h, 1, height - y)
    const z = integer(item.zIndex, -10000, 10000)
    const opacity = item.opacity ?? 1
    if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1)
      throw new Error(tAnime25d('rigPartOpacityInvalid', { id }))
    const cols = integer(item.meshCols ?? 8, 1, 32), rows = integer(item.meshRows ?? 8, 1, 48)
    const pivot = normalizedPoint(item.pivot)
    const clipBy = item.clipBy
    if (clipBy !== undefined && (typeof clipBy !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(clipBy)))
      throw new Error(tAnime25d('rigPartMaskInvalid', { id }))
    bytes += file.size
    pixels += w * h
    vertices += (cols + 1) * (rows + 1)
    if (bytes > MAX_PACKAGE || pixels > MAX_DECODED_PIXELS || vertices > 20_000)
      throw new Error(tAnime25d('rigPackageLimit'))
    parts.push({ id, x, y, w, h, z, pivot, clipBy, opacity: item.visible === false ? 0 : opacity, cols, rows, file })
  }
  for (const [ids, labelKey] of [[['face_base', 'face'], 'baseFace'], [['eye_L_sclera', 'eye_L'], 'baseEyeL'],
    [['eye_R_sclera', 'eye_R'], 'baseEyeR'], [['mouth_closed', 'mouth'], 'baseMouth']] as const) {
    if (!parts.some(part => part.opacity > 0 && ids.some(id => id === part.id))) throw new Error(tAnime25d('rigMissingBase', { label: tAnime25d(labelKey) }))
  }
  const byId = new Map(parts.map(part => [part.id, part]))
  for (const part of parts) {
    if (!part.clipBy) continue
    const mask = byId.get(part.clipBy)
    if (!mask || mask === part || mask.clipBy) throw new Error(tAnime25d('rigMaskNested', { id: part.id }))
  }
  // Rotate about the neck seam, not the face center, so the head follows the
  // torso without translating the attachment point when it tilts.
  const head = normalizedPoint(value.neckPivot) ?? normalizedPoint(value.headPivot) ?? [0.5, 0.45]
  const bodyLayer = byId.get('body_inner') ?? byId.get('body')
  const body: readonly [number, number] = bodyLayer?.pivot ?? [0.5, bodyLayer ? (bodyLayer.y + bodyLayer.h * 0.62) / height : 0.72]
  const name = typeof value.modelName === 'string' && value.modelName.trim() ? value.modelName.trim().slice(0, 100) : tAnime25d('rigDefaultName')
  const sortedParts = parts.sort((a, b) => a.z - b.z)
  // Validate all 24-byte PNG headers concurrently before decoding full bitmaps.
  await Promise.all(sortedParts.map(async part => {
    signal?.throwIfAborted()
    const header = await part.file.slice(0, 24).arrayBuffer()
    const signature = new Uint8Array(header), view = new DataView(header)
    if (header.byteLength !== 24 || !PNG.every((byte, i) => signature[i] === byte)
      || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452
      || view.getUint32(16) !== part.w || view.getUint32(20) !== part.h)
      throw new Error(tAnime25d('rigPngSizeMismatch', { id: part.id }))
  }))
  signal?.throwIfAborted()

  const layers: BananaLayer[] = new Array(sortedParts.length)
  const bitmaps: ImageBitmap[] = []
  try {
    // Decode ImageBitmaps in bounded parallel batches; blit directly to the atlas with zero getImageData readback.
    const batchSize = 8
    for (let start = 0; start < sortedParts.length; start += batchSize) {
      signal?.throwIfAborted()
      const batch = sortedParts.slice(start, start + batchSize)
      const decoded = await Promise.all(batch.map(async part => {
        const bitmap = await createImageBitmap(part.file)
        if (bitmap.width !== part.w || bitmap.height !== part.h) {
          bitmap.close()
          throw new Error(tAnime25d('rigDecodeSizeMismatch', { id: part.id }))
        }
        return { part, bitmap }
      }))
      for (let i = 0; i < decoded.length; i++) {
        const { part, bitmap } = decoded[i]!
        bitmaps.push(bitmap)
        const { file: _file, ...layer } = part
        layers[start + i] = { ...layer, bitmap }
      }
    }
    signal?.throwIfAborted()
    return await buildBananaRigModel(name, width, height, layers, head, body, signal)
  } finally {
    for (const bitmap of bitmaps) bitmap.close()
  }
}

export function importBananaRigFolder(files: readonly File[], signal?: AbortSignal): Promise<IkiBuildResult> {
  return importBananaRigEntries(files.map(file => ({ path: file.webkitRelativePath, file })), signal)
}
