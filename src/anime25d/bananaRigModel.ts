import { ATLAS_PADDING, createGridMesh, EditorDocument, packAtlas, uvRectFor, type AtlasAssignment } from '@ikijs/editor'
import { tAnime25d } from '../i18n/anime25d'
import { IKI_FORMAT_VERSION, loadIkiModel, StandardParameter as P, type IkiBinding, type IkiModel, type IkiPart } from '@ikijs/format'
import type { IkiBuildResult } from './types'

type Point = readonly [number, number]
export interface BananaLayer {
  id: string
  x: number
  y: number
  w: number
  h: number
  z: number
  opacity: number
  cols: number
  rows: number
  pivot?: Point
  clipBy?: string
  data?: Uint8ClampedArray<ArrayBuffer>
  bitmap?: ImageBitmap
}

const HEAD = 'banana_head'
const BODY = 'banana_body'
const POUT = 'BananaPout'
const STARS = 'BananaStars'
const MAX_ATLAS = 4096
const binding = (parameter: string, channel: IkiBinding['channel'], from: number, to: number): IkiBinding =>
  ({ parameter, channel, from, to })
const isBody = (id: string) => /^(?:body|neck_shadow|arm_|skirt|jacket|strap_|hip_|ribbon_)/.test(id)
function swing(id: string) {
  if (/^(?:back_hair|hair_back|hair_side_)/.test(id)) return { segments: 3, stiffness: 38, damping: 4.5, amount: 0.16, air: 0.016 }
  if (/^(?:hair_bangs|hair_front|ahoge|cat_ear_)/.test(id)) return { segments: 2, stiffness: 65, damping: 5, amount: 0.15, air: 0.012 }
  if (/^(?:skirt|strap_|hip_|ribbon_|arm_)/.test(id)) return { segments: 2, stiffness: 30, damping: 5.5, amount: 0.12, air: 0.011 }
  return undefined
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)))
  }
  return btoa(chunks.join(''))
}

function drawAtlasLayers(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  placements: ReturnType<typeof packAtlas>['placements'],
  byId: Map<string, BananaLayer>,
  pageWidth: number,
  pageHeight: number,
  idFor: (id: string) => string,
): AtlasAssignment[] {
  const partTextureAssignments: AtlasAssignment[] = []
  for (const placement of placements) {
    const layer = byId.get(placement.id)!
    if (layer.bitmap) {
      context.drawImage(layer.bitmap, placement.x, placement.y)
    } else if (layer.data) {
      context.putImageData(new ImageData(layer.data, layer.w, layer.h), placement.x, placement.y)
    }
    partTextureAssignments.push({ partId: idFor(layer.id), uv: uvRectFor(placement, { width: pageWidth, height: pageHeight }, 0) })
  }
  return partTextureAssignments
}

async function encodeAtlas(
  layout: ReturnType<typeof packAtlas>,
  byId: Map<string, BananaLayer>,
  idFor: (id: string) => string,
  signal?: AbortSignal,
): Promise<{ source: string; partTextureAssignments: AtlasAssignment[] }> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(layout.pageWidth, layout.pageHeight)
    const context = canvas.getContext('2d')
    if (!context) throw new Error(tAnime25d('bananaAtlasContextFailed'))
    try {
      const partTextureAssignments = drawAtlasLayers(context, layout.placements, byId, canvas.width, canvas.height, idFor)
      let encoded = await canvas.convertToBlob({ type: 'image/webp', quality: 0.92 })
      if (encoded.type !== 'image/webp') {
        encoded = await canvas.convertToBlob({ type: 'image/png' })
      }
      signal?.throwIfAborted()
      canvas.width = 0; canvas.height = 0
      const bytes = new Uint8Array(await encoded.arrayBuffer())
      signal?.throwIfAborted()
      const mime = encoded.type || 'image/png'
      return { source: `data:${mime};base64,${bytesToBase64(bytes)}`, partTextureAssignments }
    } finally { canvas.width = 0; canvas.height = 0 }
  }
  const canvas = document.createElement('canvas')
  canvas.width = layout.pageWidth; canvas.height = layout.pageHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error(tAnime25d('bananaAtlasContextFailed'))
  try {
    const partTextureAssignments = drawAtlasLayers(context, layout.placements, byId, canvas.width, canvas.height, idFor)
    // Prefer WebP 0.92 (matching ikiLoader) for 4-10x faster/smaller atlas encoding, falling back to PNG.
    const encoded = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob) { resolve(blob); return }
        canvas.toBlob(fallback => fallback ? resolve(fallback) : reject(new Error(tAnime25d('bananaAtlasEncodeFailed'))), 'image/png')
      }, 'image/webp', 0.92)
    })
    signal?.throwIfAborted()
    canvas.width = 0; canvas.height = 0
    const source = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(tAnime25d('bananaAtlasReadFailed')))
      reader.onerror = () => reject(reader.error ?? new Error(tAnime25d('bananaAtlasReadFailed')))
      reader.readAsDataURL(encoded)
    })
    signal?.throwIfAborted()
    return { source, partTextureAssignments }
  } finally { canvas.width = 0; canvas.height = 0 }
}

export async function buildBananaRigModel(
  name: string, width: number, height: number, layers: readonly BananaLayer[], head: Point, body: Point, signal?: AbortSignal,
): Promise<IkiBuildResult> {
  signal?.throwIfAborted()
  const hasId = new Set(layers.map(layer => layer.id))
  const idFor = (id: string) => 'nb3_' + id
  const hasOpen = ['mouth_open', 'mouth_cavity', 'mouth_lip_open'].some(id => hasId.has(id))
  const hasPout = hasId.has('mouth_pout')
  const hasStars = [...hasId].some(id => /_starry$/.test(id))
  const unit = Math.min(width, height)
  const modelPoint = ([x,y]: Point) => ({ x: (x - 0.5) * width, y: (0.5 - y) * height })
  const headOrigin = modelPoint(head), bodyOrigin = modelPoint(body)
  const model: IkiModel = {
    version: IKI_FORMAT_VERSION, name, canvas: { width, height },
    parameters: [
      { id: P.AngleX, min: -30, max: 30, default: 0 },
      { id: P.AngleY, min: -30, max: 30, default: 0 },
      { id: P.AngleZ, min: -30, max: 30, default: 0 },
      { id: P.BodyAngleX, min: -10, max: 10, default: 0 },
      { id: P.BodyAngleY, min: -10, max: 10, default: 0 },
      { id: P.BodyAngleZ, min: -10, max: 10, default: 0 },
      { id: P.EyeOpenLeft, min: 0, max: 1, default: 1 },
      { id: P.EyeOpenRight, min: 0, max: 1, default: 1 },
      { id: P.EyeballX, min: -1, max: 1, default: 0 },
      { id: P.EyeballY, min: -1, max: 1, default: 0 },
      { id: P.MouthOpen, min: 0, max: 1, default: 0 },
      { id: P.Breath, min: 0, max: 1, default: 0 },
      { id: P.AmbientSway, min: -1, max: 1, default: 0 },
    ],
    parts: [],
    deformers: [
      { id: BODY, pivot: bodyOrigin, bindings: [
        { parameter: P.BodyAngleX, channel: 'translateX', from: -unit * 0.015, to: unit * 0.015 },
        { parameter: P.BodyAngleY, channel: 'translateY', from: -unit * 0.015, to: unit * 0.015 },
        { parameter: P.BodyAngleZ, channel: 'rotate', from: 7, to: -7 },
        { parameter: P.Breath, channel: 'scaleY', from: 0, to: 0.012 },
      ] },
      { id: HEAD, parent: BODY, pivot: headOrigin, bindings: [
        { parameter: P.AngleZ, channel: 'rotate', from: 16, to: -16 },
        { parameter: P.AngleY, channel: 'translateY', from: -unit * 0.008, to: unit * 0.008 },
      ] },
    ],
    physicsChains: [], physics: [], expressions: [],
    motions: {
      // i18n-ignore: embedded Iki model JSON metadata; UI reads labels by id via capabilities.ts
      Nod: [{ description: '点头', duration: 1, curves: [
        { parameter: P.AngleY, keys: [[0,0],[0.35,-18],[0.72,5],[1,0]] },
        { parameter: P.BodyAngleY, keys: [[0,0],[0.35,-3],[0.75,1],[1,0]] },
      ] }],
      // i18n-ignore: embedded Iki model JSON metadata; UI reads labels by id via capabilities.ts
      Shake: [{ description: '摇头', duration: 1.15, curves: [
        { parameter: P.AngleX, keys: [[0,0],[0.3,-23],[0.7,23],[1.15,0]] },
        { parameter: P.AngleZ, keys: [[0,0],[0.3,-16],[0.7,16],[1.15,0]] },
      ] }],
      // i18n-ignore: embedded Iki model JSON metadata; UI reads labels by id via capabilities.ts
      Tilt: [{ description: '歪头', duration: 1.15, curves: [
        { parameter: P.AngleZ, keys: [[0,0],[0.36,24],[0.67,24],[1.15,0]] },
        { parameter: P.BodyAngleZ, keys: [[0,0],[0.36,6],[0.68,6],[1.15,0]] },
      ] }],
    },
  }
  if (hasPout) {
    model.parameters.push({ id: POUT, min: 0, max: 1, default: 0 })
    // i18n-ignore: embedded Iki model JSON metadata; UI reads labels by id via capabilities.ts
    model.expressions!.push({ id: 'pout', description: '嘟嘴', parameters: [{ parameter: POUT, value: 1, blend: 'overwrite' }] })
  }
  if (hasStars) {
    model.parameters.push({ id: STARS, min: 0, max: 1, default: 0 })
    // i18n-ignore: embedded Iki model JSON metadata; UI reads labels by id via capabilities.ts
    model.expressions!.push({ id: 'starry', description: '星星眼', parameters: [{ parameter: STARS, value: 1, blend: 'overwrite' }] })
  }
  const jelly = new Map<string, readonly [string, string]>()
  for (const side of ['L', 'R']) {
    if (!layers.some(layer => layer.id === `eye_${side}_iris`)) continue
    const x = `BananaJelly${side}X`, y = `BananaJelly${side}Y`
    jelly.set(side, [x, y])
    for (const [parameter, driver, stiffness] of [[x, P.EyeballX, 110], [y, P.EyeballY, 140]] as const) {
      model.parameters.push({ id: parameter, min: -1, max: 1, default: 0 })
      model.physics!.push({ id: parameter + '_spring', input: { parameter: driver, weight: 0.8, mode: 'lag' },
        output: { parameter, scale: 1 }, mass: 0.6, stiffness, damping: 5 })
    }
  }
  for (const layer of layers) {
    const id = idFor(layer.id)
    const mesh = createGridMesh(layer.cols, layer.rows)
    const x = layer.x + layer.w / 2 - width / 2, y = height / 2 - layer.y - layer.h / 2
    const bodyPart = isBody(layer.id)
    const part: IkiPart = {
      id, width: layer.w, height: layer.h, order: layer.z, color: [1, 1, 1, 1],
      transform: { x, y, opacity: layer.opacity }, deformer: bodyPart ? BODY : HEAD, mesh, bindings: [], warps: [],
    }
    const bindings = part.bindings!, warps = part.warps!
    if (!bodyPart) {
      const gain = /^(?:ear_|hair_back|back_hair)/.test(layer.id) ? -0.45 : /^(?:nose|eye_|mouth)/.test(layer.id) ? 1 : 0.55
      const dx = Math.min(0.045, unit * 0.008 / layer.w) * gain
      warps.push({ parameter: P.AngleX, keyforms: [-30, 0, 30].map(value => ({
        value,
        offsets: mesh.vertices.map((v, i) => i % 2 ? 0 : value / 30 * dx *
          Math.min(1, Math.max(0, (y + mesh.vertices[i + 1] * layer.h - headOrigin.y) / (unit * 0.11)))),
      })) })
    }
    const eye = /^eye_([LR])(?:_(.+))?$/.exec(layer.id)
    if (eye) {
      const side = eye[1], kind = eye[2]
      const blink = side === 'L' ? P.EyeOpenLeft : P.EyeOpenRight
      if (kind === 'closed') {
        bindings.push(binding(blink, 'opacity', 1, 0))
      } else {
        bindings.push(binding(blink, 'scaleY', -0.86, 0), binding(blink, 'opacity', 0, 1))
        if (kind && /^(?:iris|highlight|starry)/.test(kind)) {
          bindings.push(binding(P.EyeballX, 'translateX', -layer.w * 0.16, layer.w * 0.16),
            binding(P.EyeballY, 'translateY', -layer.h * 0.11, layer.h * 0.11))
          const lag = jelly.get(side)
          if (lag) bindings.push(binding(lag[0], 'translateX', -layer.w * 0.055, layer.w * 0.055),
            binding(lag[1], 'translateY', -layer.h * 0.045, layer.h * 0.045))
        }
        if (kind === 'starry') bindings.push(binding(STARS, 'opacity', 0, 1))
        else if (hasStars && hasId.has(`eye_${side}_starry`) && kind?.startsWith('highlight')) bindings.push(binding(STARS, 'opacity', 1, 0))
      }
    }
    if (layer.id.startsWith('mouth')) {
      if (layer.id === 'mouth_pout') bindings.push(binding(POUT, 'opacity', 0, 1))
      else {
        if (hasPout) bindings.push(binding(POUT, 'opacity', 1, 0))
        if (layer.id === 'mouth_closed' || layer.id === 'mouth') {
          bindings.push(hasOpen ? binding(P.MouthOpen, 'opacity', 1, 0) : binding(P.MouthOpen, 'scaleY', 0, 0.8))
        } else bindings.push(binding(P.MouthOpen, 'opacity', 0, 1))
      }
    }
    if (layer.clipBy) part.clip = { masks: [idFor(layer.clipBy)] }

    const dynamics = swing(layer.id)
    if (dynamics) {
      const anchor = `${id}_anchor`
      const pivot = layer.pivot ? modelPoint(layer.pivot) : { x, y: y + layer.h / 2 }
      model.deformers!.push({ id: anchor, parent: part.deformer, pivot })
      part.deformer = anchor
      const pivotRow = Math.max(0, Math.min(0.85, (y + layer.h / 2 - pivot.y) / layer.h))
      const depth = (v: number) => Math.max(0, (0.5 - v - pivotRow) / (1 - pivotRow))
      const segments = Array.from({ length: dynamics.segments }, (_, i) => {
        const parameter = `${id}_sway${i}`
        model.parameters.push({ id: parameter, min: -28, max: 28, default: 0 })
        // Each link affects a progressively lower span; pin the root so the
        // attachment never slides away from the scalp or garment.
        warps.push({ parameter, keyforms: [-28,0,28].map(value => ({
          value,
          offsets: mesh.vertices.map((v,j) => j % 2 ? 0 : value / 28 * dynamics.amount *
            Math.min(1, layer.h / layer.w) * Math.pow(depth(mesh.vertices[j+1]), 1.6 + i) / dynamics.segments),
        })) })
        return { output: { parameter, scale: 1 }, mass: 0.65 + i * 0.08,
          stiffness: dynamics.stiffness - i * 4, damping: dynamics.damping + i * 0.25 }
      })
      model.physicsChains!.push({ id: `${id}_chain`, anchorDeformer: anchor, gravity: { angle: -90, strength: 8 }, segments })
      const ambient = `${id}_air`
      model.parameters.push({ id: ambient, min: -1, max: 1, default: 0 })
      model.physics!.push({ id: `${id}_spring`, input: { parameter: P.AmbientSway, weight: 0.8 },
        output: { parameter: ambient, scale: 1 }, mass: 1, stiffness: dynamics.stiffness, damping: dynamics.damping })
      warps.push({ parameter: ambient, keyforms: [-1,0,1].map(value => ({
        value, offsets: mesh.vertices.map((v,i) => i % 2 ? 0 : value * dynamics.air * depth(mesh.vertices[i+1]) ** 2),
      })) })
    }
    model.parts.push(part)
  }

  const layout = packAtlas(layers.map(layer => ({ id: layer.id, width: layer.w, height: layer.h })), ATLAS_PADDING, MAX_ATLAS)
  if (layout.pageWidth > MAX_ATLAS || layout.pageHeight > MAX_ATLAS) throw new Error(tAnime25d('bananaAtlasOverflow'))
  const byId = new Map(layers.map(layer => [layer.id, layer]))
  const { source, partTextureAssignments } = await encodeAtlas(layout, byId, idFor, signal)
  // Validate the IKI model schema with a tiny placeholder texture instead of cloning the model or re-parsing a multi-MB base64 JSON string.
  const placeholder = 'data:image/webp;base64,AA=='
  const doc = new EditorDocument(model)
  doc.applyAtlas({ textures: [{ source: placeholder }], partTextureAssignments })
  const probeJson = doc.serialize()
  loadIkiModel(probeJson)
  const sentinel = `"source": "${placeholder}"`
  const at = probeJson.indexOf(sentinel)
  let serialized: string
  if (at >= 0) {
    serialized = probeJson.slice(0, at) + `"source": ${JSON.stringify(source)}` + probeJson.slice(at + sentinel.length)
  } else {
    doc.applyAtlas({ textures: [{ source }], partTextureAssignments })
    serialized = doc.serialize()
  }
  return {
    serialized, sourceKind: 'banana', layerCount: layers.length,
    warnings: [tAnime25d('bananaRigWarning')],
  }
}
