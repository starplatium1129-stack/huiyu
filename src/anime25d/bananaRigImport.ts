import { buildBananaRigModel, type BananaLayer } from './bananaRigModel'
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
    throw new Error('拆件包支点必须是画布上的归一化坐标。')
  return [value[0], value[1]]
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('拆件包清单格式无效。')
  return value as Record<string, unknown>
}
function integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum)
    throw new Error('拆件包画布尺寸、图层顺序或坐标无效。')
  return value
}

interface Part extends Omit<BananaLayer, 'data'> { file: File }

export async function importBananaRigFolder(files: readonly File[], signal?: AbortSignal): Promise<IkiBuildResult> {
  signal?.throwIfAborted()
  if (files.length > 1024) throw new Error('请选择拆件包的 model 文件夹，不要选择项目上层目录。')
  const index = new Map<string, File>()
  const manifests: string[] = []
  for (const file of files) {
    const path = file.webkitRelativePath
    const segments = path.split('/')
    if (!path || segments.length < 2 || /[\\:\u0000-\u001f]/.test(path) || segments.some(s => !s || s === '.' || s === '..'))
      throw new Error('拆件包包含无效路径，请使用文件夹导入。')
    if (index.has(path)) throw new Error('拆件包中有重复的文件路径。')
    index.set(path, file)
    if (segments.at(-1) === 'rig.json') manifests.push(path)
  }
  if (manifests.length !== 1) throw new Error('拆件包须包含唯一的 rig.json 和同目录下的 parts 文件夹。')
  const manifest = index.get(manifests[0])!
  const parent = manifests[0].slice(0, -'rig.json'.length)
  if (!manifest.size || manifest.size > MAX_MANIFEST) throw new Error('拆件包清单为空或超出限制。')
  const value = asRecord(JSON.parse(await manifest.text()))
  signal?.throwIfAborted()
  const width = integer(value.canvasWidth, 1, 2048), height = integer(value.canvasHeight, 1, 2048)
  if (width * height > MAX_CANVAS_PIXELS) throw new Error('拆件包画布超出 150 万像素，请统一缩放母版和部件。')
  if (!Array.isArray(value.parts) || !value.parts.length || value.parts.length > MAX_PARTS)
    throw new Error(`拆件包须包含 1–${MAX_PARTS} 个部件。`)

  let pixels = 0, bytes = 0, vertices = 0
  const ids = new Set<string>(), parts: Part[] = []
  for (const row of value.parts) {
    const item = asRecord(row), id = item.id
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || ids.has(id))
      throw new Error('拆件包包含重复或无效的部件编号。')
    ids.add(id)
    // Never resolve a URL or traverse parents: source is a bare local parts/ name.
    const src = typeof item.src === 'string' && /^(?:\.\/)?(?:model\/)?parts\/([A-Za-z0-9_-]{1,80}\.png)$/.exec(item.src)
    if (!src) throw new Error(`部件 ${id} 必须引用 parts 内的本地 PNG。`)
    const file = index.get(`${parent}parts/${src[1]}`)
    if (!file || !file.size) throw new Error(`缺少部件图片：${src[1]}。`)
    const bounds = asRecord(item.bounds)
    const x = integer(bounds.x, 0, width - 1), y = integer(bounds.y, 0, height - 1)
    const w = integer(bounds.w, 1, width - x), h = integer(bounds.h, 1, height - y)
    const z = integer(item.zIndex, -10000, 10000)
    const opacity = item.opacity ?? 1
    if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1)
      throw new Error(`部件 ${id} 的不透明度无效。`)
    const cols = integer(item.meshCols ?? 8, 1, 32), rows = integer(item.meshRows ?? 8, 1, 48)
    const pivot = normalizedPoint(item.pivot)
    const clipBy = item.clipBy
    if (clipBy !== undefined && (typeof clipBy !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(clipBy)))
      throw new Error(`部件 ${id} 引用了无效遮罩。`)
    bytes += file.size
    pixels += w * h
    vertices += (cols + 1) * (rows + 1)
    if (bytes > MAX_PACKAGE || pixels > MAX_DECODED_PIXELS || vertices > 20_000)
      throw new Error('拆件包图片或网格总量超出预览限制。')
    parts.push({ id, x, y, w, h, z, pivot, clipBy, opacity: item.visible === false ? 0 : opacity, cols, rows, file })
  }
  for (const [ids, label] of [[['face_base', 'face'], '脸部'], [['eye_L_sclera', 'eye_L'], '左眼'],
    [['eye_R_sclera', 'eye_R'], '右眼'], [['mouth_closed', 'mouth'], '闭嘴口型']] as const) {
    if (!parts.some(part => part.opacity > 0 && ids.some(id => id === part.id))) throw new Error(`拆件包缺少${label}底层。`)
  }
  const byId = new Map(parts.map(part => [part.id, part]))
  for (const part of parts) {
    if (!part.clipBy) continue
    const mask = byId.get(part.clipBy)
    if (!mask || mask === part || mask.clipBy) throw new Error(`部件 ${part.id} 的遮罩不存在或不支持嵌套。`)
  }
  // Rotate about the neck seam, not the face center, so the head follows the
  // torso without translating the attachment point when it tilts.
  const head = normalizedPoint(value.neckPivot) ?? normalizedPoint(value.headPivot) ?? [0.5, 0.45]
  const bodyLayer = byId.get('body_inner') ?? byId.get('body')
  const body: readonly [number, number] = bodyLayer?.pivot ?? [0.5, bodyLayer ? (bodyLayer.y + bodyLayer.h * 0.62) / height : 0.72]
  const name = typeof value.modelName === 'string' && value.modelName.trim() ? value.modelName.trim().slice(0, 100) : 'Banana 3 立绘'
  const layers: BananaLayer[] = []
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('无法读取拆件包图片。')
  try {
    for (const part of parts.sort((a, b) => a.z - b.z)) {
      signal?.throwIfAborted()
      const header = await part.file.slice(0, 24).arrayBuffer()
      const signature = new Uint8Array(header), view = new DataView(header)
      if (header.byteLength !== 24 || !PNG.every((byte, i) => signature[i] === byte)
        || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452
        || view.getUint32(16) !== part.w || view.getUint32(20) !== part.h)
        throw new Error(`部件 ${part.id} 的 PNG 尺寸与清单不符。`)
      signal?.throwIfAborted()
      const bitmap = await createImageBitmap(part.file)
      try {
        signal?.throwIfAborted()
        if (bitmap.width !== part.w || bitmap.height !== part.h) throw new Error(`部件 ${part.id} 的解码尺寸与清单不符。`)
        canvas.width = part.w; canvas.height = part.h
        context.drawImage(bitmap, 0, 0)
        const data = context.getImageData(0, 0, part.w, part.h).data
        const { file: _file, ...layer } = part
        layers.push({ ...layer, data })
      } finally { bitmap.close() }
    }
  } finally { canvas.width = 0; canvas.height = 0 }

  signal?.throwIfAborted()
  return buildBananaRigModel(name, width, height, layers, head, body, signal)
}
