import { readPsd, type Layer } from 'ag-psd'
import { loadIkiModel } from '@ikijs/format'
import {
  ATLAS_PADDING,
  EditorDocument,
  ROLE_TABLE,
  UV_INSET_PX,
  createLayerSetMeasurer,
  generateIkiFromLayerSet,
  packAtlas,
  partIdsOfRole,
  uvRectFor,
  type AtlasAssignment,
  type AtlasSource,
  type LayerInput,
} from '@ikijs/editor'
import type { IkiBuildResult, IkiSourceKind } from './types'

const MAX_ATLAS_SIDE = 4096
const VALID_ROLES = new Set<string>(ROLE_TABLE.map(spec => spec.role))

export interface RawLayerEntry {
  name: string
  left: number
  top: number
  width: number
  height: number
  opacity: number
  data: Uint8ClampedArray
}

type SplitTarget = 'eye' | 'iris' | 'pupil' | 'highlight' | 'lash' | 'lash_lower' | 'brow' | 'blush' | 'hair_side' | 'arm'

const DIRECT_ALIASES: Readonly<Record<string, string>> = {
  // Face / Head
  face: 'face',
  head: 'face',
  skin: 'face',
  脸: 'face',
  脸部: 'face',
  头部: 'face',
  // Body / Neck
  body: 'body',
  torso: 'body',
  neck: 'body',
  clothes: 'body',
  outfit: 'body',
  身体: 'body',
  脖子: 'body',
  服装: 'body',
  // Hair
  hair_front: 'hair_front',
  hairfront: 'hair_front',
  fronthair: 'hair_front',
  bangs: 'hair_front',
  前发: 'hair_front',
  刘海: 'hair_front',
  hair_back: 'hair_back',
  hairback: 'hair_back',
  backhair: 'hair_back',
  后发: 'hair_back',
  长发: 'hair_back',
  // Nose
  nose: 'nose',
  鼻子: 'nose',
  // Mouth
  mouth: 'mouth',
  mouth_closed: 'mouth',
  mouthclosed: 'mouth',
  嘴: 'mouth',
  嘴巴: 'mouth',
  闭嘴: 'mouth',
  mouth_open: 'mouth_open',
  mouthopen: 'mouth_open',
  openmouth: 'mouth_open',
  张嘴: 'mouth_open',
  mouth_inner: 'mouth_inner',
  mouthinner: 'mouth_inner',
  mouth_inside: 'mouth_inner',
  口腔: 'mouth_inner',
  mouth_tongue: 'mouth_tongue',
  tongue: 'mouth_tongue',
  舌头: 'mouth_tongue',
  mouth_teeth: 'mouth_teeth',
  teeth: 'mouth_teeth',
  牙齿: 'mouth_teeth',
  lip_upper: 'lip_upper',
  upperlip: 'lip_upper',
  上唇: 'lip_upper',
  lip_lower: 'lip_lower',
  lowerlip: 'lip_lower',
  下唇: 'lip_lower',
}

const SPLIT_ALIASES: Readonly<Record<string, SplitTarget>> = {
  eye: 'eye',
  eyes: 'eye',
  eyewhite: 'eye',
  sclera: 'eye',
  眼白: 'eye',
  眼睛: 'eye',
  iris: 'iris',
  irides: 'iris',
  eyeball: 'iris',
  虹膜: 'iris',
  瞳孔: 'iris',
  pupil: 'pupil',
  highlight: 'highlight',
  高光: 'highlight',
  lash: 'lash',
  eyelash: 'lash',
  eyelashes: 'lash',
  睫毛: 'lash',
  上睫毛: 'lash',
  lash_lower: 'lash_lower',
  lowerlash: 'lash_lower',
  下睫毛: 'lash_lower',
  brow: 'brow',
  brows: 'brow',
  eyebrow: 'brow',
  eyebrows: 'brow',
  眉毛: 'brow',
  blush: 'blush',
  cheek: 'blush',
  腮红: 'blush',
  hair_side: 'hair_side',
  sidehair: 'hair_side',
  sidelocks: 'hair_side',
  鬓角: 'hair_side',
  侧发: 'hair_side',
  arm: 'arm',
  arms: 'arm',
  手臂: 'arm',
}

function normalizeName(raw: string): string {
  return raw
    .trim()
    .replace(/\.png$/i, '')
    .toLowerCase()
    .replace(/[\s\-]+/g, '_')
}

function matchExactRole(raw: string): string | null {
  const norm = normalizeName(raw)
  for (const role of VALID_ROLES) {
    if (role.toLowerCase() === norm) return role
  }
  const compact = norm.replace(/_/g, '')
  if (DIRECT_ALIASES[norm]) return DIRECT_ALIASES[norm]
  if (DIRECT_ALIASES[compact]) return DIRECT_ALIASES[compact]

  // Match explicit left/right suffixes (e.g. left_eye, eye_left, 左眼, 右眉)
  let side: 'L' | 'R' | null = null
  let stem = norm
  if (/(?:^|_)l(?:eft)?$/.test(norm)) {
    side = 'L'
    stem = norm.replace(/(?:^|_)l(?:eft)?$/, '')
  } else if (/(?:^|_)r(?:ight)?$/.test(norm)) {
    side = 'R'
    stem = norm.replace(/(?:^|_)r(?:ight)?$/, '')
  } else if (/^l(?:eft)?_/.test(norm)) {
    side = 'L'
    stem = norm.replace(/^l(?:eft)?_/, '')
  } else if (/^r(?:ight)?_/.test(norm)) {
    side = 'R'
    stem = norm.replace(/^r(?:ight)?_/, '')
  } else if (raw.includes('左')) {
    side = 'L'
    stem = normalizeName(raw.replace(/左/g, ''))
  } else if (raw.includes('右')) {
    side = 'R'
    stem = normalizeName(raw.replace(/右/g, ''))
  }

  if (side) {
    const target = SPLIT_ALIASES[stem] || SPLIT_ALIASES[stem.replace(/_/g, '')]
    if (target) {
      const candidate = `${target}_${side}`
      if (VALID_ROLES.has(candidate)) return candidate
    }
  }
  return null
}

function matchSplitTarget(raw: string): SplitTarget | null {
  const norm = normalizeName(raw)
  const compact = norm.replace(/_/g, '')
  return SPLIT_ALIASES[norm] || SPLIT_ALIASES[compact] || null
}

function collectVisibleLayers(layers: Layer[] | undefined, parentOpacity: number, out: RawLayerEntry[]) {
  if (!layers) return
  for (const layer of layers) {
    if (layer.hidden) continue
    const opacity = parentOpacity * (typeof layer.opacity === 'number' ? layer.opacity : 1)
    if (opacity <= 0) continue
    if (layer.children?.length) {
      collectVisibleLayers(layer.children, opacity, out)
    } else if (layer.imageData && layer.imageData.width > 0 && layer.imageData.height > 0) {
      const rawData = layer.imageData.data
      const clamped = rawData instanceof Uint8ClampedArray
        ? rawData
        : new Uint8ClampedArray(rawData.buffer, rawData.byteOffset, rawData.byteLength)
      out.push({
        name: layer.name || '',
        left: Math.round(layer.left ?? 0),
        top: Math.round(layer.top ?? 0),
        width: layer.imageData.width,
        height: layer.imageData.height,
        opacity,
        data: clamped,
      })
    }
  }
}

function compositeLayerInto(
  dst: Uint8ClampedArray,
  canvasW: number,
  canvasH: number,
  src: RawLayerEntry,
  xMin = 0,
  xMax = canvasW,
) {
  const startY = Math.max(0, src.top)
  const endY = Math.min(canvasH, src.top + src.height)
  const startX = Math.max(xMin, src.left)
  const endX = Math.min(xMax, src.left + src.width)
  if (startX >= endX || startY >= endY) return

  const op = src.opacity
  for (let y = startY; y < endY; y++) {
    const sy = y - src.top
    for (let x = startX; x < endX; x++) {
      const sx = x - src.left
      const si = (sy * src.width + sx) * 4
      const sa = (src.data[si + 3] / 255) * op
      if (sa <= 0) continue
      const di = (y * canvasW + x) * 4
      const da = dst[di + 3] / 255
      const outA = sa + da * (1 - sa)
      if (outA <= 0) continue
      const invOutA = 1 / outA
      dst[di] = Math.round((src.data[si] * sa + dst[di] * da * (1 - sa)) * invOutA)
      dst[di + 1] = Math.round((src.data[si + 1] * sa + dst[di + 1] * da * (1 - sa)) * invOutA)
      dst[di + 2] = Math.round((src.data[si + 2] * sa + dst[di + 2] * da * (1 - sa)) * invOutA)
      dst[di + 3] = Math.round(outA * 255)
    }
  }
}

function findHorizontalCenter(rgba: Uint8ClampedArray, width: number, height: number): number {
  let minX = width
  let maxX = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] >= 16) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
      }
    }
  }
  return maxX >= minX ? Math.round((minX + maxX) / 2) : Math.round(width / 2)
}

function encodeAtlasCanvas(canvas: HTMLCanvasElement): string {
  const webp = canvas.toDataURL('image/webp', 0.92)
  if (webp.startsWith('data:image/webp')) return webp
  return canvas.toDataURL('image/png')
}

export function parseIkiText(jsonText: string): IkiBuildResult {
  const model = loadIkiModel(jsonText)
  return {
    serialized: jsonText,
    sourceKind: 'iki',
    layerCount: model.parts.length,
    warnings: [],
  }
}

export function buildIkiFromPsd(buffer: ArrayBuffer): IkiBuildResult {
  const psd = readPsd(buffer, {
    useImageData: true,
    skipThumbnail: true,
    skipCompositeImageData: true,
  })
  const width = psd.width
  const height = psd.height
  if (!width || !height) {
    throw new Error('PSD 画布尺寸无效，无法解析。')
  }

  const rawLayers: RawLayerEntry[] = []
  collectVisibleLayers(psd.children, 1, rawLayers)
  if (!rawLayers.length) {
    throw new Error('这份 PSD 中没有可用的可见像素图层。')
  }

  return buildIkiFromLayers(width, height, rawLayers, 'psd')
}

export function buildIkiFromLayers(
  width: number, height: number, rawLayers: RawLayerEntry[], sourceKind: IkiSourceKind, warnings: string[] = [],
): IkiBuildResult {
  const roleBuffers = new Map<string, Uint8ClampedArray>()
  const splitPending: Array<{ target: SplitTarget; entry: RawLayerEntry }> = []
  const skippedNames: string[] = []

  const getRoleBuffer = (role: string) => {
    let buf = roleBuffers.get(role)
    if (!buf) {
      buf = new Uint8ClampedArray(width * height * 4)
      roleBuffers.set(role, buf)
    }
    return buf
  }

  for (const entry of rawLayers) {
    const exact = matchExactRole(entry.name)
    if (exact) {
      compositeLayerInto(getRoleBuffer(exact), width, height, entry)
      continue
    }
    const split = matchSplitTarget(entry.name)
    if (split) {
      splitPending.push({ target: split, entry })
      continue
    }
    if (entry.name) skippedNames.push(entry.name)
  }

  const faceBuf = roleBuffers.get('face')
  const centerX = faceBuf ? findHorizontalCenter(faceBuf, width, height) : Math.round(width / 2)

  // Iki convention: _R = character's right (viewer's left, x < centerX); _L = character's left (viewer's right, x >= centerX)
  for (const { target, entry } of splitPending) {
    compositeLayerInto(getRoleBuffer(`${target}_R`), width, height, entry, 0, centerX)
    compositeLayerInto(getRoleBuffer(`${target}_L`), width, height, entry, centerX, width)
  }

  // Enforce Iki role dependency rules cleanly
  const hasLipSet = roleBuffers.has('mouth_inner') && roleBuffers.has('lip_lower') && roleBuffers.has('lip_upper')
  if (hasLipSet) {
    roleBuffers.delete('mouth')
    roleBuffers.delete('mouth_open')
  } else {
    for (const r of ['mouth_inner', 'lip_lower', 'lip_upper', 'mouth_tongue', 'mouth_teeth']) {
      roleBuffers.delete(r)
    }
  }
  if (!roleBuffers.has('body')) {
    roleBuffers.delete('arm_L')
    roleBuffers.delete('arm_R')
  }
  if (!roleBuffers.has('arm_L')) roleBuffers.delete('forearm_pose_L')
  if (!roleBuffers.has('arm_R')) roleBuffers.delete('forearm_pose_R')
  if (!roleBuffers.has('hair_front')) {
    if (roleBuffers.has('hair_side_L') || roleBuffers.has('hair_side_R')) {
      warnings.push('缺少 hair_front 图层，侧发图层已跳过。')
      roleBuffers.delete('hair_side_L')
      roleBuffers.delete('hair_side_R')
    }
  }

  const missing: string[] = []
  if (!roleBuffers.has('face')) missing.push('face（脸部）')
  if (!roleBuffers.has('eye_L')) missing.push('eye_L（左眼）')
  if (!roleBuffers.has('eye_R')) missing.push('eye_R（右眼）')
  if (!roleBuffers.has('mouth') && !hasLipSet) missing.push('mouth（嘴巴）')
  if (missing.length) {
    throw new Error(`${sourceKind === 'psd' ? 'PSD' : '拆件包'}缺少 Iki 必需图层：${missing.join('、')}。请补齐图层，或直接导入 .iki 模型。`)
  }

  const measurer = createLayerSetMeasurer({ width, height })
  const measuredByRole = new Map<string, LayerInput>()
  for (const spec of ROLE_TABLE) {
    const rgba = roleBuffers.get(spec.role)
    if (!rgba) continue
    const measured = measurer.add({ role: spec.role, fileName: `${spec.role}.png`, rgba })
    if (measured) measuredByRole.set(spec.role, measured)
  }

  if (!measuredByRole.has('face') || !measuredByRole.has('eye_L') || !measuredByRole.has('eye_R')
    || (!measuredByRole.has('mouth') && !(measuredByRole.has('mouth_inner') && measuredByRole.has('lip_lower') && measuredByRole.has('lip_upper')))) {
    throw new Error('必需图层（face / eye_L / eye_R / mouth）存在空白像素，无法自动绑骨。')
  }

  const measurement = measurer.finish()
  const rawModel = generateIkiFromLayerSet(measurement.layers, { width, height }, measurement.turnOptions)

  const atlasSources: AtlasSource[] = []
  for (const layer of measurement.layers) {
    atlasSources.push({ id: layer.role, width: layer.bbox.w, height: layer.bbox.h })
  }
  const layout = packAtlas(atlasSources, ATLAS_PADDING, MAX_ATLAS_SIDE)
  if (layout.pageWidth > MAX_ATLAS_SIDE || layout.pageHeight > MAX_ATLAS_SIDE) {
    throw new Error(`图层纹理图集尺寸超出 ${MAX_ATLAS_SIDE}px 上限，请先缩小 PSD 分辨率后再导入。`)
  }

  const atlasCanvas = document.createElement('canvas')
  atlasCanvas.width = layout.pageWidth
  atlasCanvas.height = layout.pageHeight
  const ctx = atlasCanvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 2D 画布以打包纹理图集。')

  const assignments: AtlasAssignment[] = []
  const page = { width: layout.pageWidth, height: layout.pageHeight }

  for (const placement of layout.placements) {
    const layer = measuredByRole.get(placement.id)
    const rgba = roleBuffers.get(placement.id)
    if (!layer || !rgba) continue
    const { x: bx, y: by, w: bw, h: bh } = layer.bbox
    const crop = ctx.createImageData(bw, bh)
    for (let row = 0; row < bh; row++) {
      const srcOffset = ((by + row) * width + bx) * 4
      crop.data.set(rgba.subarray(srcOffset, srcOffset + bw * 4), row * bw * 4)
    }
    ctx.putImageData(crop, placement.x, placement.y)

    const uv = uvRectFor(placement, page, UV_INSET_PX)
    for (const partId of partIdsOfRole(layer.role)) {
      assignments.push({ partId, uv })
    }
  }

  const doc = new EditorDocument(rawModel)
  doc.applyAtlas({
    textures: [{ source: encodeAtlasCanvas(atlasCanvas) }],
    partTextureAssignments: assignments,
  })
  const serialized = doc.serialize()

  if (skippedNames.length) {
    const sample = skippedNames.slice(0, 4).join('、')
    warnings.push(`已忽略 ${skippedNames.length} 个未匹配图层（${sample}${skippedNames.length > 4 ? ' 等' : ''}）。`)
  }

  return {
    serialized,
    sourceKind,
    layerCount: measurement.layers.length,
    warnings,
  }
}

export async function importIkiOrPsdFile(file: File): Promise<IkiBuildResult> {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.iki') || lower.endsWith('.json')) {
    return parseIkiText(await file.text())
  }
  if (lower.endsWith('.psd')) {
    return buildIkiFromPsd(await file.arrayBuffer())
  }
  throw new Error('仅支持 .iki 模型文件或分层 .psd 文件。')
}
