import { readPsd, type Layer } from 'ag-psd'
import { tAnime25d } from '../i18n/anime25d'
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
  const srcData = src.data
  const srcW4 = src.width * 4
  const dstW4 = canvasW * 4
  const startSx4 = (startX - src.left) * 4
  const startDx4 = startX * 4
  const span = endX - startX
  const inv255 = 1 / 255
  const opScale = op * inv255
  const fullOpacity = op === 1

  for (let y = startY; y < endY; y++) {
    let si = (y - src.top) * srcW4 + startSx4
    let di = y * dstW4 + startDx4
    for (let i = 0; i < span; i++, si += 4, di += 4) {
      const saByte = srcData[si + 3]
      if (saByte === 0) continue
      const daByte = dst[di + 3]
      if (daByte === 0) {
        dst[di] = srcData[si]
        dst[di + 1] = srcData[si + 1]
        dst[di + 2] = srcData[si + 2]
        dst[di + 3] = fullOpacity ? saByte : Math.round(saByte * op)
        continue
      }
      if (fullOpacity && saByte === 255) {
        dst[di] = srcData[si]
        dst[di + 1] = srcData[si + 1]
        dst[di + 2] = srcData[si + 2]
        dst[di + 3] = 255
        continue
      }
      const sa = saByte * opScale
      const da = daByte * inv255
      const invSa = 1 - sa
      const outA = sa + da * invSa
      const invOutA = 1 / outA
      const daInvSa = da * invSa
      dst[di] = Math.round((srcData[si] * sa + dst[di] * daInvSa) * invOutA)
      dst[di + 1] = Math.round((srcData[si + 1] * sa + dst[di + 1] * daInvSa) * invOutA)
      dst[di + 2] = Math.round((srcData[si + 2] * sa + dst[di + 2] * daInvSa) * invOutA)
      dst[di + 3] = Math.round(outA * 255)
    }
  }
}

function findHorizontalCenter(rgba: Uint8ClampedArray, width: number, height: number): number {
  let minX = width
  let maxX = -1
  for (let y = 0; y < height; y++) {
    const row = y * width
    const leftLimit = minX < width ? minX : width
    for (let x = 0; x < leftLimit; x++) {
      if (rgba[(row + x) * 4 + 3] >= 16) {
        minX = x
        if (x > maxX) maxX = x
        break
      }
    }
    const rightLimit = maxX >= 0 ? maxX : -1
    for (let x = width - 1; x > rightLimit; x--) {
      if (rgba[(row + x) * 4 + 3] >= 16) {
        maxX = x
        if (x < minX) minX = x
        break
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

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(chunks.join(''))
}

async function encodeOffscreenAtlas(canvas: OffscreenCanvas): Promise<string> {
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.92 })
  if (blob.type !== 'image/webp') {
    blob = await canvas.convertToBlob({ type: 'image/png' })
  }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const mime = blob.type || 'image/png'
  return `data:${mime};base64,${bytesToBase64(bytes)}`
}

function parsePsdLayers(buffer: ArrayBuffer): { width: number; height: number; rawLayers: RawLayerEntry[] } {
  const psd = readPsd(buffer, {
    useImageData: true,
    skipThumbnail: true,
    skipCompositeImageData: true,
  })
  const width = psd.width
  const height = psd.height
  if (!width || !height) {
    throw new Error(tAnime25d('psdInvalidSize'))
  }

  const rawLayers: RawLayerEntry[] = []
  collectVisibleLayers(psd.children, 1, rawLayers)
  if (!rawLayers.length) {
    throw new Error(tAnime25d('psdNoVisibleLayers'))
  }
  return { width, height, rawLayers }
}

export function buildIkiFromPsd(buffer: ArrayBuffer): IkiBuildResult {
  const { width, height, rawLayers } = parsePsdLayers(buffer)
  return buildIkiFromLayers(width, height, rawLayers, 'psd')
}

export async function buildIkiFromPsdOffscreen(buffer: ArrayBuffer): Promise<IkiBuildResult> {
  const { width, height, rawLayers } = parsePsdLayers(buffer)
  return buildIkiFromLayersOffscreen(width, height, rawLayers, 'psd')
}

export { buildIkiFromPsdAsync } from './psdIkiLauncher'

function prepareIkiAtlas(
  width: number, height: number, rawLayers: RawLayerEntry[], sourceKind: IkiSourceKind, warnings: string[] = [],
) {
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
      warnings.push(tAnime25d('warnMissingHairFront'))
      roleBuffers.delete('hair_side_L')
      roleBuffers.delete('hair_side_R')
    }
  }

  const missing: string[] = []
  if (!roleBuffers.has('face')) missing.push(tAnime25d('layerFace'))
  if (!roleBuffers.has('eye_L')) missing.push(tAnime25d('layerEyeL'))
  if (!roleBuffers.has('eye_R')) missing.push(tAnime25d('layerEyeR'))
  if (!roleBuffers.has('mouth') && !hasLipSet) missing.push(tAnime25d('layerMouth'))
  if (missing.length) {
    throw new Error(tAnime25d('missingRequiredLayers', {
      source: sourceKind === 'psd' ? tAnime25d('sourcePsd') : tAnime25d('sourceRig'),
      layers: missing.join('、'),
    }))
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
    throw new Error(tAnime25d('emptyRequiredLayer'))
  }

  const measurement = measurer.finish()
  const rawModel = generateIkiFromLayerSet(measurement.layers, { width, height }, measurement.turnOptions)

  const atlasSources: AtlasSource[] = []
  for (const layer of measurement.layers) {
    atlasSources.push({ id: layer.role, width: layer.bbox.w, height: layer.bbox.h })
  }
  const layout = packAtlas(atlasSources, ATLAS_PADDING, MAX_ATLAS_SIDE)
  if (layout.pageWidth > MAX_ATLAS_SIDE || layout.pageHeight > MAX_ATLAS_SIDE) {
    throw new Error(tAnime25d('psdAtlasOverflow', { maxSide: MAX_ATLAS_SIDE }))
  }

  return { width, sourceKind, warnings, skippedNames, roleBuffers, measuredByRole, measurement, rawModel, layout }
}

function renderAtlasToContext(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  prepared: ReturnType<typeof prepareIkiAtlas>,
): AtlasAssignment[] {
  const assignments: AtlasAssignment[] = []
  const page = { width: prepared.layout.pageWidth, height: prepared.layout.pageHeight }
  const srcWidth = prepared.width
  const srcHeight = prepared.roleBuffers.values().next().value
    ? Math.round(prepared.roleBuffers.values().next().value!.length / (srcWidth * 4))
    : 0
  for (const placement of prepared.layout.placements) {
    const layer = prepared.measuredByRole.get(placement.id)
    const rgba = prepared.roleBuffers.get(placement.id)
    if (!layer || !rgba) continue
    const { x: bx, y: by, w: bw, h: bh } = layer.bbox
    if (typeof ImageData !== 'undefined' && srcHeight > 0 && rgba.buffer instanceof ArrayBuffer) {
      const full = new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, srcWidth, srcHeight)
      ctx.putImageData(full, placement.x - bx, placement.y - by, bx, by, bw, bh)
    } else {
      const crop = ctx.createImageData(bw, bh)
      for (let row = 0; row < bh; row++) {
        const srcOffset = ((by + row) * srcWidth + bx) * 4
        crop.data.set(rgba.subarray(srcOffset, srcOffset + bw * 4), row * bw * 4)
      }
      ctx.putImageData(crop, placement.x, placement.y)
    }

    const uv = uvRectFor(placement, page, UV_INSET_PX)
    for (const partId of partIdsOfRole(layer.role)) {
      assignments.push({ partId, uv })
    }
  }
  return assignments
}

function finalizeIkiBuild(
  prepared: ReturnType<typeof prepareIkiAtlas>,
  atlasSource: string,
  assignments: AtlasAssignment[],
): IkiBuildResult {
  const doc = new EditorDocument(prepared.rawModel)
  doc.applyAtlas({
    textures: [{ source: atlasSource }],
    partTextureAssignments: assignments,
  })
  const serialized = doc.serialize()

  if (prepared.skippedNames.length) {
    const sample = prepared.skippedNames.slice(0, 4).join('、')
    prepared.warnings.push(tAnime25d('warnSkippedLayers', {
      count: prepared.skippedNames.length,
      sample,
      more: prepared.skippedNames.length > 4 ? tAnime25d('warnSkippedMore') : '',
    }))
  }

  return {
    serialized,
    sourceKind: prepared.sourceKind,
    layerCount: prepared.measurement.layers.length,
    warnings: prepared.warnings,
  }
}

export function buildIkiFromLayers(
  width: number, height: number, rawLayers: RawLayerEntry[], sourceKind: IkiSourceKind, warnings: string[] = [],
): IkiBuildResult {
  const prepared = prepareIkiAtlas(width, height, rawLayers, sourceKind, warnings)
  const atlasCanvas = document.createElement('canvas')
  atlasCanvas.width = prepared.layout.pageWidth
  atlasCanvas.height = prepared.layout.pageHeight
  try {
    const ctx = atlasCanvas.getContext('2d')
    if (!ctx) throw new Error(tAnime25d('psdCanvasFailed'))
    const assignments = renderAtlasToContext(ctx, prepared)
    const atlasSource = encodeAtlasCanvas(atlasCanvas)
    return finalizeIkiBuild(prepared, atlasSource, assignments)
  } finally {
    atlasCanvas.width = 0
    atlasCanvas.height = 0
  }
}

async function buildIkiFromLayersOffscreen(
  width: number, height: number, rawLayers: RawLayerEntry[], sourceKind: IkiSourceKind, warnings: string[] = [],
): Promise<IkiBuildResult> {
  const prepared = prepareIkiAtlas(width, height, rawLayers, sourceKind, warnings)
  const atlasCanvas = new OffscreenCanvas(prepared.layout.pageWidth, prepared.layout.pageHeight)
  try {
    const ctx = atlasCanvas.getContext('2d')
    if (!ctx) throw new Error(tAnime25d('psdCanvasFailed'))
    const assignments = renderAtlasToContext(ctx, prepared)
    const atlasSource = await encodeOffscreenAtlas(atlasCanvas)
    return finalizeIkiBuild(prepared, atlasSource, assignments)
  } finally {
    atlasCanvas.width = 0
    atlasCanvas.height = 0
  }
}
