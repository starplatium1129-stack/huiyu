import { particleNeedsOutline } from './particlePortrait'
import {
  LIGHT_PARTICLE_SCALE,
  PARTICLE_EDGE_SCALE,
  LIGHT_PARTICLE_EDGE_ALPHA,
  LIGHT_PARTICLE_TAIL_ALPHA,
  PARTICLE_INTERACTION_RADIUS,
  PARTICLE_REPULSION_FORCE,
  PARTICLE_SPRING,
  PARTICLE_DAMPING,
  type ParticleBodyStyle,
  type RuntimeParticle,
} from './particleSimulation'
import type { ParticleShapeId } from './characterTheme'

export type { ParticleShapeId }

export interface ParticlePoint {
  x: number
  y: number
  tone: 0 | 1 | 2
  /** 角色剪影模式的调色板序号（particlePortrait），抽象形状不使用。 */
  paint?: number
}

interface MutablePoint {
  x: number
  y: number
}

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0
    seed = seed + 0x6d2b79f5 | 0
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed)
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value
    return ((value ^ value >>> 14) >>> 0) / 4294967296
  }
}

function line(a: MutablePoint, b: MutablePoint, t: number): MutablePoint {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

function samplePolyline(points: MutablePoint[], t: number): MutablePoint {
  const segments = points.length - 1
  const position = Math.min(segments - Number.EPSILON, t * segments)
  const index = Math.floor(position)
  return line(points[index], points[index + 1], position - index)
}

function boundaryPoint(shape: ParticleShapeId, t: number, random: () => number): MutablePoint {
  const angle = t * Math.PI * 2

  if (shape === 'heart') {
    const x = 16 * Math.sin(angle) ** 3
    const y = 13 * Math.cos(angle) - 5 * Math.cos(2 * angle) - 2 * Math.cos(3 * angle) - Math.cos(4 * angle)
    return { x: 0.5 + x / 38, y: 0.5 - y / 38 }
  }

  if (shape === 'cup') {
    const cup = [
      { x: 0.24, y: 0.35 }, { x: 0.28, y: 0.72 }, { x: 0.65, y: 0.72 },
      { x: 0.7, y: 0.35 }, { x: 0.24, y: 0.35 },
    ]
    if (t < 0.72) return samplePolyline(cup, t / 0.72)
    const handleAngle = (t - 0.72) / 0.28 * Math.PI * 2
    return { x: 0.7 + Math.cos(handleAngle) * 0.13, y: 0.51 + Math.sin(handleAngle) * 0.16 }
  }

  if (shape === 'moon') {
    const ring = t < 0.64
    const local = ring ? t / 0.64 : (t - 0.64) / 0.36
    const arc = ring ? local * Math.PI * 2 : Math.PI * 0.56 + local * Math.PI * 0.88
    const radius = ring ? 0.3 : 0.24
    const cx = ring ? 0.47 : 0.57
    return { x: cx + Math.cos(arc) * radius, y: 0.5 + Math.sin(arc) * radius }
  }

  if (shape === 'book') {
    const outline = [
      { x: 0.16, y: 0.28 }, { x: 0.46, y: 0.34 }, { x: 0.5, y: 0.74 },
      { x: 0.54, y: 0.34 }, { x: 0.84, y: 0.28 }, { x: 0.8, y: 0.7 },
      { x: 0.5, y: 0.78 }, { x: 0.2, y: 0.7 }, { x: 0.16, y: 0.28 },
    ]
    return samplePolyline(outline, t)
  }

  if (shape === 'mountain') {
    const ridge = [
      { x: 0.1, y: 0.72 }, { x: 0.27, y: 0.48 }, { x: 0.37, y: 0.6 },
      { x: 0.56, y: 0.3 }, { x: 0.86, y: 0.72 }, { x: 0.1, y: 0.72 },
    ]
    return samplePolyline(ridge, t)
  }

  if (shape === 'lantern') {
    if (t < 0.16) return line({ x: 0.5, y: 0.14 }, { x: 0.5, y: 0.26 }, t / 0.16)
    if (t < 0.86) {
      const local = (t - 0.16) / 0.7
      const a = local * Math.PI * 2
      const width = 0.22 + 0.05 * Math.cos(a * 2)
      return { x: 0.5 + Math.cos(a) * width, y: 0.5 + Math.sin(a) * 0.27 }
    }
    return line({ x: 0.5, y: 0.74 }, { x: 0.5 + (random() - 0.5) * 0.08, y: 0.88 }, (t - 0.86) / 0.14)
  }

  if (shape === 'frame') {
    const frame = [
      { x: 0.17, y: 0.25 }, { x: 0.83, y: 0.25 }, { x: 0.83, y: 0.75 },
      { x: 0.17, y: 0.75 }, { x: 0.17, y: 0.25 },
    ]
    if (t < 0.78) return samplePolyline(frame, t / 0.78)
    return line({ x: 0.35, y: 0.5 }, { x: 0.65, y: 0.5 }, (t - 0.78) / 0.22)
  }

  if (shape === 'spark') {
    const rays = 8
    const scaled = t * rays
    const ray = Math.floor(scaled)
    const local = scaled - ray
    const rayAngle = ray / rays * Math.PI * 2
    const radius = local < 0.5 ? 0.06 + local * 0.62 : 0.37 - (local - 0.5) * 0.62
    return { x: 0.5 + Math.cos(rayAngle) * radius, y: 0.5 + Math.sin(rayAngle) * radius }
  }

  // Atelier：双轨椭圆与一条穿过中心的创作轴，作为首页原创母题。
  if (t < 0.42) return { x: 0.5 + Math.cos(angle / 0.42) * 0.32, y: 0.5 + Math.sin(angle / 0.42) * 0.22 }
  if (t < 0.8) {
    const localAngle = (t - 0.42) / 0.38 * Math.PI * 2
    return { x: 0.5 + Math.cos(localAngle) * 0.19, y: 0.5 + Math.sin(localAngle) * 0.31 }
  }
  return line({ x: 0.18, y: 0.72 }, { x: 0.82, y: 0.28 }, (t - 0.8) / 0.2)
}

export function createParticleShape(shape: ParticleShapeId, count: number): ParticlePoint[] {
  const seed = [...shape].reduce((value, character) => value + character.charCodeAt(0), 1729)
  const random = mulberry32(seed + count)
  const points: ParticlePoint[] = []

  for (let index = 0; index < count; index += 1) {
    const t = (index + random() * 0.42) / count
    const boundary = boundaryPoint(shape, t, random)
    const isInner = index % 5 === 0
    const depth = isInner ? 0.22 + random() * 0.72 : 0.88 + random() * 0.12
    const jitter = isInner ? 0.012 : 0.006
    const x = 0.5 + (boundary.x - 0.5) * depth + (random() - 0.5) * jitter
    const y = 0.5 + (boundary.y - 0.5) * depth + (random() - 0.5) * jitter
    points.push({ x, y, tone: index % 17 === 0 ? 2 : index % 4 === 0 ? 1 : 0 })
  }

  return points.sort((a, b) => {
    const rowA = Math.round(a.y * 18)
    const rowB = Math.round(b.y * 18)
    return rowA === rowB ? a.x - b.x : rowA - rowB
  })
}

const updateVertex = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPosPrev;
layout(location=1) in vec2 aVel;
layout(location=2) in vec4 aTargetPhaseSize;
uniform float uStep;
uniform vec2 uPointer;
uniform float uPointerActive;
out vec4 vPosPrev;
out vec2 vVel;
void main() {
  vec2 pos = aPosPrev.xy;
  vec2 vel = aVel;
  vec2 target = aTargetPhaseSize.xy;
  float phase = aTargetPhaseSize.z;
  vec2 prev = pos;
  vel += (target - pos) * (${PARTICLE_SPRING} * uStep);
  if (uPointerActive > 0.5) {
    vec2 diff = pos - uPointer;
    float distSq = dot(diff, diff);
    if (distSq < ${(PARTICLE_INTERACTION_RADIUS * PARTICLE_INTERACTION_RADIUS).toFixed(1)}) {
      float dist = sqrt(distSq);
      vec2 dir = dist > 0.1 ? (diff / dist) : vec2(cos(phase), sin(phase));
      float t = 1.0 - dist / ${PARTICLE_INTERACTION_RADIUS.toFixed(1)};
      float force = t * t * ${PARTICLE_REPULSION_FORCE};
      vel += dir * (force * uStep);
    }
  }
  float damping = pow(${PARTICLE_DAMPING}, uStep);
  vel *= damping;
  pos += vel * uStep;
  vPosPrev = vec4(pos, prev);
  vVel = vel;
}`
const updateFragment = `#version 300 es
precision highp float;
void main() {}`
const vertex = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPosPrev;
layout(location=1) in vec4 aTargetPhaseSize;
uniform vec2 resolution;
uniform float dpr;
uniform int kind;
uniform float uGroupRadius;
out vec2 local;
flat out vec2 segment;
flat out float size;
void main() {
  vec2 a = aPosPrev.xy;
  vec2 b = kind == 2 || kind == 3 ? aPosPrev.zw : a;
  float radius = uGroupRadius * aTargetPhaseSize.w;
  size = kind == 1 ? radius * ${PARTICLE_EDGE_SCALE} : kind == 2 ? 1.2 : kind == 3 ? .7 : radius;
  if ((kind == 2 || kind == 3) && dot(a-b,a-b) <= .12) size = -1.;
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 p = mix(min(a,b)-size-1./dpr, max(a,b)+size+1./dpr, corner);
  local = p-a;
  segment = b-a;
  gl_Position = vec4(p/resolution*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
}`
const fragment = `#version 300 es
precision highp float;
in vec2 local;
flat in vec2 segment;
flat in float size;
uniform float dpr;
out vec4 color;
void main() {
  if (size < 0.) discard;
  float invSeg = 1. / max(dot(segment, segment), .000001);
  // Fast exact interior/exterior early-out: max subpixel offset is 0.375*sqrt(2)/dpr (~0.531/dpr)
  // and ramp half-width is 0.125/dpr, so beyond +-0.7/dpr all 16 subpixel samples agree.
  float t0 = clamp(dot(local, segment) * invSeg, 0., 1.);
  float d0 = length(local - segment * t0);
  float band = .7 / dpr;
  if (d0 >= size + band) discard;
  if (d0 <= size - band) {
    color = vec4(1.);
    return;
  }
  // Pixel-area coverage matters for the tiny dots at DPR 1. A center-distance
  // ramp over-brightens their curved edges; integrate sixteen subpixel samples.
  float coverage = 0.;
  for (int y=0; y<4; y++) for (int x=0; x<4; x++) {
    vec2 p = local + (vec2(float(x),float(y))*.25-.375)/dpr;
    float t = clamp(dot(p,segment)*invSeg,0.,1.);
    coverage += clamp(.5-(length(p-segment*t)-size)*dpr*4.,0.,1.)/16.;
  }
  color = vec4(coverage);
}`
const compositeVertex = `#version 300 es
precision highp float;
uniform vec4 bounds;
uniform vec2 resolution;
out vec2 uv;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1),float(gl_VertexID >> 1));
  uv = mix(bounds.xy,bounds.zw,corner)/resolution;
  gl_Position = vec4(uv*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
}`
const compositeFragment = `#version 300 es
precision highp float;
uniform sampler2D mask;
uniform vec4 paints[4];
uniform int count;
in vec2 uv;
out vec4 color;
void main() {
  vec4 m = texture(mask, vec2(uv.x, 1. - uv.y));
  vec4 acc = vec4(0.);
  float a0 = m.r * paints[0].a;
  acc = vec4(paints[0].rgb * a0, a0);
  if (count > 1) {
    float a1 = m.g * paints[1].a;
    acc = vec4(paints[1].rgb * a1, a1) + acc * (1. - a1);
  }
  if (count > 2) {
    float a2 = m.b * paints[2].a;
    acc = vec4(paints[2].rgb * a2, a2) + acc * (1. - a2);
  }
  if (count > 3) {
    float a3 = m.a * paints[3].a;
    acc = vec4(paints[3].rgb * a3, a3) + acc * (1. - a3);
  }
  color = acc;
}`

function program(gl: WebGL2RenderingContext, vert: string, frag: string, transformFeedbackVaryings?: readonly string[]) {
  const shaders: WebGLShader[] = []
  const result = gl.createProgram()!
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, frag]] as const) {
      const shader = gl.createShader(type)!
      shaders.push(shader); gl.shaderSource(shader, source); gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || 'Particle shader failed')
      gl.attachShader(result, shader)
    }
    if (transformFeedbackVaryings?.length) {
      gl.transformFeedbackVaryings(result, transformFeedbackVaryings, gl.INTERLEAVED_ATTRIBS)
    }
    gl.linkProgram(result)
    if (!gl.getProgramParameter(result, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(result) || 'Particle program failed')
    return result
  } catch (error) { gl.deleteProgram(result); throw error }
  finally { shaders.forEach(shader => gl.deleteShader(shader)) }
}

type Bounds = [number, number, number, number]
const emptyBounds = (): Bounds => [Infinity, Infinity, -Infinity, -Infinity]
const rgb = (color: string) => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16) / 255)

let softwareParticleRenderer = false

/** Instanced circle/capsule masks keep each palette pass a union, as in Path2D,
 * with WebGL2 Transform Feedback GPU physics residency (zero per-frame CPU
 * particle iteration, zero per-frame bufferSubData, zero readbacks). */
export function createParticleGpuRenderer(canvas = document.createElement('canvas')) {
  if (softwareParticleRenderer) return null
  let lost = false, disposed = false
  canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); lost = true })
  // The owner can keep its Canvas fallback for the rest of this component's life.
  let gl: WebGL2RenderingContext | null
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      failIfMajorPerformanceCaveat: true,
    })
  } catch { return null }
  if (!gl) return null
  const debugInfo = gl.getExtension('WEBGL_debug_renderer_info')
  const rendererName = String(gl.getParameter(debugInfo?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER))
  if (/SwiftShader|llvmpipe|softpipe|software rasterizer|WARP/i.test(rendererName)) {
    softwareParticleRenderer = true
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return null
  }
  let updateProgram: WebGLProgram, maskProgram: WebGLProgram, compositeProgram: WebGLProgram
  try {
    updateProgram = program(gl, updateVertex, updateFragment, ['vPosPrev', 'vVel'])
    maskProgram = program(gl, vertex, fragment)
    compositeProgram = program(gl, compositeVertex, compositeFragment)
  } catch {
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return null
  }
  const staticBuffer = gl.createBuffer()!
  const stateBuffers = [gl.createBuffer()!, gl.createBuffer()!] as const
  const texture = gl.createTexture()!, framebuffer = gl.createFramebuffer()!
  const updateVaos = [gl.createVertexArray()!, gl.createVertexArray()!] as const
  const renderVao = gl.createVertexArray()!, compositeVao = gl.createVertexArray()!
  const uniform = (p: WebGLProgram, name: string) => gl.getUniformLocation(p, name)
  const updateStep = uniform(updateProgram, 'uStep')
  const updatePointer = uniform(updateProgram, 'uPointer')
  const updatePointerActive = uniform(updateProgram, 'uPointerActive')
  const maskResolution = uniform(maskProgram, 'resolution')
  const maskDpr = uniform(maskProgram, 'dpr')
  const kind = uniform(maskProgram, 'kind')
  const maskGroupRadius = uniform(maskProgram, 'uGroupRadius')
  const compositeResolution = uniform(compositeProgram, 'resolution')
  const boundsUniform = uniform(compositeProgram, 'bounds')
  const paintsUniform = uniform(compositeProgram, 'paints[0]')
  const countUniform = uniform(compositeProgram, 'count')
  const batchPaints = new Float32Array(16)
  const batchGroups = new Int32Array(4)
  const batchX = new Int32Array(4), batchY = new Int32Array(4), batchR = new Int32Array(4), batchB = new Int32Array(4)

  for (let i = 0; i < 2; i++) {
    gl.bindVertexArray(updateVaos[i]!)
    gl.bindBuffer(gl.ARRAY_BUFFER, stateBuffers[i]!)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 16)
    gl.bindBuffer(gl.ARRAY_BUFFER, staticBuffer)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, 0)
  }
  gl.bindVertexArray(renderVao)
  gl.enableVertexAttribArray(0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribDivisor(0, 1)
  gl.vertexAttribDivisor(1, 1)
  gl.bindVertexArray(null)
  gl.bindBuffer(gl.ARRAY_BUFFER, null)

  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)

  let staticData = new Float32Array(0)
  let stateData = new Float32Array(0)
  let capacity = 0
  let particleCount = 0
  let readIdx = 0
  let source: readonly RuntimeParticle[] | null = null
  let groupCount = 0
  let groupCounts: number[] = []
  let starts: number[] = []
  let targetBounds: Bounds[] = []
  let groupMaxSizes: number[] = []
  let groupRadii: number[] = []
  let colorKey = '', colors: number[][] = [], outlines: boolean[] = []
  let outlineKey = '', under: number[] = []
  let textureWidth = 0, textureHeight = 0

  function upload(points: readonly RuntimeParticle[], paintsLength: number): boolean {
    if (lost || disposed || gl!.isContextLost() || paintsLength <= 0) return false
    if (source === points && groupCount === paintsLength) return true
    const buckets: number[][] = Array.from({ length: paintsLength }, () => [])
    for (let i = 0; i < points.length; i++) {
      const g = Math.min(paintsLength - 1, Math.max(0, points[i]!.paint))
      buckets[g]!.push(i)
    }
    const count = points.length
    if (staticData.length < count * 4) staticData = new Float32Array(count * 4)
    if (stateData.length < count * 6) stateData = new Float32Array(count * 6)

    groupCounts = new Array(paintsLength)
    starts = new Array(paintsLength)
    targetBounds = Array.from({ length: paintsLength }, emptyBounds)
    groupMaxSizes = new Array(paintsLength).fill(0)
    groupRadii = new Array(paintsLength).fill(1)

    let offset = 0
    let staticCursor = 0
    let stateCursor = 0
    for (let g = 0; g < paintsLength; g++) {
      const indices = buckets[g]!
      starts[g] = offset
      groupCounts[g] = indices.length
      offset += indices.length
      const b = targetBounds[g]!
      let maxSize = 0
      for (let k = 0; k < indices.length; k++) {
        const p = points[indices[k]!]!
        staticData[staticCursor++] = p.targetX
        staticData[staticCursor++] = p.targetY
        staticData[staticCursor++] = p.phase
        staticData[staticCursor++] = p.size
        stateData[stateCursor++] = p.x
        stateData[stateCursor++] = p.y
        stateData[stateCursor++] = p.prevX
        stateData[stateCursor++] = p.prevY
        stateData[stateCursor++] = p.velocityX
        stateData[stateCursor++] = p.velocityY
        if (p.targetX < b[0]) b[0] = p.targetX
        if (p.targetY < b[1]) b[1] = p.targetY
        if (p.targetX > b[2]) b[2] = p.targetX
        if (p.targetY > b[3]) b[3] = p.targetY
        if (p.size > maxSize) maxSize = p.size
      }
      groupMaxSizes[g] = maxSize
    }

    gl!.bindVertexArray(null)
    gl!.bindBufferBase(gl!.TRANSFORM_FEEDBACK_BUFFER, 0, null)
    if (count > capacity) {
      capacity = count
      gl!.bindBuffer(gl!.ARRAY_BUFFER, staticBuffer)
      gl!.bufferData(gl!.ARRAY_BUFFER, staticData, gl!.STATIC_DRAW)
      gl!.bindBuffer(gl!.ARRAY_BUFFER, stateBuffers[0]!)
      gl!.bufferData(gl!.ARRAY_BUFFER, stateData, gl!.DYNAMIC_COPY)
      gl!.bindBuffer(gl!.ARRAY_BUFFER, stateBuffers[1]!)
      gl!.bufferData(gl!.ARRAY_BUFFER, stateData.byteLength, gl!.DYNAMIC_COPY)
    } else if (count > 0) {
      gl!.bindBuffer(gl!.ARRAY_BUFFER, staticBuffer)
      gl!.bufferSubData(gl!.ARRAY_BUFFER, 0, staticData, 0, count * 4)
      gl!.bindBuffer(gl!.ARRAY_BUFFER, stateBuffers[0]!)
      gl!.bufferSubData(gl!.ARRAY_BUFFER, 0, stateData, 0, count * 6)
    }
    gl!.bindBuffer(gl!.ARRAY_BUFFER, null)
    readIdx = 0
    particleCount = count
    source = points
    groupCount = paintsLength
    return true
  }

  function step(elapsed: number, interactive: boolean, pointerActive: boolean, pointerX: number, pointerY: number): boolean {
    if (lost || disposed || gl!.isContextLost()) return false
    if (particleCount === 0) return true
    const writeIdx = 1 - readIdx
    gl!.useProgram(updateProgram)
    gl!.uniform1f(updateStep, elapsed / 16.67)
    gl!.uniform2f(updatePointer, pointerX, pointerY)
    gl!.uniform1f(updatePointerActive, interactive && pointerActive ? 1 : 0)
    gl!.bindVertexArray(updateVaos[readIdx]!)
    gl!.bindBufferBase(gl!.TRANSFORM_FEEDBACK_BUFFER, 0, stateBuffers[writeIdx]!)
    gl!.enable(gl!.RASTERIZER_DISCARD)
    gl!.beginTransformFeedback(gl!.POINTS)
    gl!.drawArrays(gl!.POINTS, 0, particleCount)
    gl!.endTransformFeedback()
    gl!.disable(gl!.RASTERIZER_DISCARD)
    gl!.bindBufferBase(gl!.TRANSFORM_FEEDBACK_BUFFER, 0, null)
    gl!.bindVertexArray(null)
    readIdx = writeIdx
    return true
  }

  return {
    canvas,
    upload,
    step,
    draw(width: number, height: number, dpr: number,
      points: readonly RuntimeParticle[], style: ParticleBodyStyle, redraw = true, moving = false): boolean {
      if (lost || disposed || gl.isContextLost() || !style.paints?.length) return false
      if (!style.paints.every(color => /^#[\da-f]{6}$/i.test(color)) || !/^#[\da-f]{6}$/i.test(style.outline)) return false
      const paints = style.paints
      if (!upload(points, paints.length)) return false
      const w = Math.round(width * dpr), h = Math.round(height * dpr)
      if (!redraw && textureWidth === w && textureHeight === h) return true
      const key = `${paints.join(',')}|${style.surface}|${style.darkTheme}`
      if (key !== colorKey) {
        colorKey = key; colors = paints.map(rgb)
        outlines = paints.map(color => !style.darkTheme && particleNeedsOutline(color, style.surface))
      }
      if (outlineKey !== style.outline) { outlineKey = style.outline; under = rgb(outlineKey) }
      if (textureWidth !== w || textureHeight !== h) {
        canvas.width = w; canvas.height = h; textureWidth = w; textureHeight = h
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) { lost = true; return false }
      }
      for (let g = 0; g < groupCount; g++) {
        groupRadii[g] = (style.radii[g] || 1) * (style.darkTheme ? 1 : LIGHT_PARTICLE_SCALE) * style.energyScale
      }
      gl.viewport(0, 0, w, h); gl.disable(gl.SCISSOR_TEST)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.SCISSOR_TEST); gl.enable(gl.BLEND)
      gl.useProgram(maskProgram)
      gl.uniform2f(maskResolution, w / dpr, h / dpr); gl.uniform1f(maskDpr, dpr)
      gl.useProgram(compositeProgram); gl.uniform2f(compositeResolution, w / dpr, h / dpr)
      // Pack up to 4 palette masks into RGBA8 channels per FBO clear/composite round-trip (4x fewer FBO switches).
      const activeStateBuffer = stateBuffers[readIdx]!
      const flushBatch = (pass: number, n: number) => {
        if (!n) return
        let ux = w, uy = h, ur = 0, ub = 0
        for (let k = 0; k < n; k++) {
          if (batchX[k]! < ux) ux = batchX[k]!
          if (batchY[k]! < uy) uy = batchY[k]!
          if (batchR[k]! > ur) ur = batchR[k]!
          if (batchB[k]! > ub) ub = batchB[k]!
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
        gl.colorMask(true, true, true, true)
        gl.scissor(ux, h - ub, ur - ux, ub - uy)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.useProgram(maskProgram); gl.bindVertexArray(renderVao)
        gl.uniform1i(kind, pass)
        gl.blendEquation(gl.MAX); gl.blendFunc(gl.ONE, gl.ONE)
        for (let k = 0; k < n; k++) {
          const g = batchGroups[k]!
          gl.colorMask(k === 0, k === 1, k === 2, k === 3)
          gl.scissor(batchX[k]!, h - batchB[k]!, batchR[k]! - batchX[k]!, batchB[k]! - batchY[k]!)
          gl.bindBuffer(gl.ARRAY_BUFFER, activeStateBuffer)
          gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, starts[g]! * 24)
          gl.bindBuffer(gl.ARRAY_BUFFER, staticBuffer)
          gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 16, starts[g]! * 16)
          gl.uniform1f(maskGroupRadius, groupRadii[g]!)
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, groupCounts[g]!)
        }
        gl.colorMask(true, true, true, true)
        gl.scissor(ux, h - ub, ur - ux, ub - uy)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.useProgram(compositeProgram); gl.bindVertexArray(compositeVao)
        gl.uniform4f(boundsUniform, ux / dpr, uy / dpr, ur / dpr, ub / dpr)
        gl.uniform4fv(paintsUniform, batchPaints)
        gl.uniform1i(countUniform, n)
        gl.blendEquation(gl.FUNC_ADD)
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }
      const drawPass = (pass: number, alpha: number, filterOutline: boolean, fixedColor?: number[]) => {
        let n = 0
        for (let i = 0; i < groupCount; i++) {
          if (filterOutline && !outlines[i]) continue
          if (!groupCounts[i]) continue
          let x: number, y: number, right: number, bottom: number
          if (moving) {
            x = 0; y = 0; right = w; bottom = h
          } else {
            const b = targetBounds[i]!
            const margin = groupRadii[i]! * groupMaxSizes[i]! * PARTICLE_EDGE_SCALE + 1 / dpr
            x = Math.max(0, Math.floor((b[0] - margin) * dpr))
            y = Math.max(0, Math.floor((b[1] - margin) * dpr))
            right = Math.min(w, Math.ceil((b[2] + margin) * dpr))
            bottom = Math.min(h, Math.ceil((b[3] + margin) * dpr))
          }
          if (right <= x || bottom <= y) continue
          const color = fixedColor || colors[i]!
          batchGroups[n] = i
          batchX[n] = x; batchY[n] = y; batchR[n] = right; batchB[n] = bottom
          const off = n * 4
          batchPaints[off] = color[0]!; batchPaints[off + 1] = color[1]!; batchPaints[off + 2] = color[2]!; batchPaints[off + 3] = alpha
          n++
          if (n === 4) { flushBatch(pass, 4); n = 0 }
        }
        flushBatch(pass, n)
      }
      drawPass(1, LIGHT_PARTICLE_EDGE_ALPHA, true, under)
      if (moving && !style.darkTheme) drawPass(2, LIGHT_PARTICLE_TAIL_ALPHA, false, under)
      if (moving) drawPass(3, .34, false)
      drawPass(0, style.darkTheme ? .96 : 1, false)
      gl.bindVertexArray(null)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      gl.disable(gl.SCISSOR_TEST)
      return true
    },
    release() {
      if (disposed) return
      disposed = true
      gl.bindVertexArray(null)
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
      gl.deleteBuffer(staticBuffer)
      gl.deleteBuffer(stateBuffers[0]); gl.deleteBuffer(stateBuffers[1])
      gl.deleteTexture(texture); gl.deleteFramebuffer(framebuffer)
      gl.deleteVertexArray(updateVaos[0]); gl.deleteVertexArray(updateVaos[1])
      gl.deleteVertexArray(renderVao); gl.deleteVertexArray(compositeVao)
      gl.deleteProgram(updateProgram); gl.deleteProgram(maskProgram); gl.deleteProgram(compositeProgram)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      canvas.width = canvas.height = 0
      source = null; groupCount = 0; particleCount = 0; capacity = 0
      staticData = new Float32Array(0); stateData = new Float32Array(0)
      groupCounts = []; starts = []; targetBounds = []; groupMaxSizes = []; groupRadii = []
      colors = []; outlines = []; under = []
    },
  }
}
