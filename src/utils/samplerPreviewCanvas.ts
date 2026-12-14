/**
 * Zero-copy sampler preview renderer backed by WebGPU (preferred when a hardware
 * adapter is available) with automatic Canvas 2D fallback.
 *
 * Accepts a `Uint8Array` view directly over the WebView2 SharedBuffer `ArrayBuffer`:
 * - `SHM_FORMAT_RGBA8`: direct `GPUQueue.writeTexture` / `ImageData` + `putImageData`
 * - `SHM_FORMAT_JPEG`: WebCodecs `ImageDecoder` (`Uint8Array` -> `VideoFrame`, no Blob)
 *   -> `GPUQueue.copyExternalImageToTexture` / `ctx.drawImage`, with `createImageBitmap` fallback
 * - Regular image URLs (`blob:` / `data:` / HTTP) via `renderImageUrl`
 * - 0%..30% blank theme-matched studio paper via `renderStandby`
 *
 * Invisible WebGPU craft pipeline (zero extra VRAM, single fullscreen pass,
 * styled strictly to the active Atelier / Manga / Terraria theme):
 * 1. Edge-preserving despeckle so noisy linear projections (e.g. Anima) match clean FLUX.2/MOSS frames.
 * 2. Regularized Lucas-Kanade optical-flow warp for fluid non-ghosting step morphs.
 * 3. 2x2 structure tensor driving tangent-aligned pencil hatching (Atelier) or halftone screentone (Manga)
 *    with DoG + Sobel hand-inked lineart.
 * 4. Register-reused 4-sector soft-Kuwahara gouache/watercolor bridge converging smoothly to native detail.
 * 5. Area-balanced subject-centered organic wavefront + continuous sunlit glaze through VAE decode.
 */

import {
  SHM_FLAG_FINAL_FRAME,
  SHM_FORMAT_JPEG,
  SHM_FORMAT_RGBA8,
  type ShmDecodedHeader,
} from './webviewShmProtocol.ts'

export type PreviewThemeStyle = 'atelier' | 'manga' | 'terraria'

export interface SamplerPreviewPalette {
  paper: [number, number, number]
  ink: [number, number, number]
  accent: [number, number, number]
  secondary: [number, number, number]
}

interface GpuTextureLike {
  createView(): unknown
  destroy(): void
}

interface GpuBufferLike {
  destroy(): void
}

interface GpuRenderPassEncoderLike {
  setPipeline(pipeline: unknown): void
  setBindGroup(index: number, bindGroup: unknown): void
  draw(vertexCount: number): void
  end(): void
}

interface GpuCommandEncoderLike {
  beginRenderPass(descriptor: unknown): GpuRenderPassEncoderLike
  finish(): unknown
}

interface GpuQueueLike {
  writeBuffer(buffer: GpuBufferLike, bufferOffset: number, data: ArrayBufferView): void
  writeTexture(
    destination: { texture: GpuTextureLike },
    data: Uint8Array<ArrayBuffer>,
    dataLayout: { bytesPerRow: number; rowsPerImage: number },
    size: { width: number; height: number },
  ): void
  copyExternalImageToTexture(
    source: { source: VideoFrame | ImageBitmap | HTMLImageElement },
    destination: { texture: GpuTextureLike },
    copySize: [number, number],
  ): void
  submit(commandBuffers: unknown[]): void
}

interface GpuDeviceLike {
  queue: GpuQueueLike
  lost: Promise<unknown>
  createShaderModule(descriptor: { code: string }): unknown
  createRenderPipeline(descriptor: unknown): unknown
  createSampler(descriptor: unknown): unknown
  createTexture(descriptor: unknown): GpuTextureLike
  createBuffer(descriptor: { size: number; usage: number }): GpuBufferLike
  createBindGroup(descriptor: unknown): unknown
  createCommandEncoder(): GpuCommandEncoderLike
  destroy(): void
}

interface GpuAdapterLike {
  isFallbackAdapter?: boolean
  info?: { isFallbackAdapter?: boolean }
  requestDevice(): Promise<GpuDeviceLike | null>
}

interface GpuCanvasContextLike {
  configure(config: { device: GpuDeviceLike; format: string; alphaMode?: 'opaque' | 'premultiplied' }): void
  getCurrentTexture(): GpuTextureLike
  unconfigure?(): void
}

interface GpuApiLike {
  requestAdapter(options?: { powerPreference?: 'high-performance' | 'low-power' }): Promise<GpuAdapterLike | null>
  getPreferredCanvasFormat(): string
}

interface ImageDecoderLike {
  decode(): Promise<{ image: VideoFrame }>
  close(): void
}

type ImageDecoderCtor = new (init: { type: string; data: Uint8Array }) => ImageDecoderLike

const DESPECKLE_SHADER = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VsOut;
  out.pos = vec4f(positions[idx], 0.0, 1.0);
  out.uv = uvs[idx];
  return out;
}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;

fn clampUv(uv: vec2f) -> vec2f {
  return clamp(uv, vec2f(0.002), vec2f(0.998));
}

@fragment
fn fs_despeckle(in: VsOut) -> @location(0) vec4f {
  let c0 = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv), 0.0).rgb;
  let invDim = vec2f(1.0) / max(vec2f(textureDimensions(srcTex)), vec2f(1.0));
  let ox = vec2f(invDim.x * 1.15, 0.0);
  let oy = vec2f(0.0, invDim.y * 1.15);
  let cL = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv - ox), 0.0).rgb;
  let cR = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv + ox), 0.0).rgb;
  let cU = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv - oy), 0.0).rgb;
  let cD = textureSampleLevel(srcTex, srcSampler, clampUv(in.uv + oy), 0.0).rgb;
  let lo = min(min(cL, cR), min(cU, cD));
  let hi = max(max(cL, cR), max(cU, cD));
  return vec4f(mix(c0, clamp(c0, lo, hi), 0.94), 1.0);
}
`

const FULLSCREEN_SHADER = /* wgsl */ `
struct Uniforms {
  // x: blend, y: visualProgress (0..1), z: time (sec), w: aspect
  p0: vec4f,
  // x: stepPulse, y: decodeMix (0..1), z: darkMode (0..1), w: themeStyle (0=atelier, 1=manga, 2=terraria)
  p1: vec4f,
  // x: texelW, y: texelH, z: decodeTime (sec), w: frameReveal (0..1)
  p2: vec4f,
  // x: focalX, y: focalY, z: brushX, w: brushY
  p3: vec4f,
  // rgb: paper color, w: brushEnergy (0..1)
  paper: vec4f,
  // rgb: ink color, w: standbyProgress (0..1)
  ink: vec4f,
  // rgb: theme accent color, w: handoverActive (0 or 1)
  accent: vec4f,
  // rgb: secondary glaze color, w: reserved
  secondary: vec4f,
  // rgb: early-step exposure/white-balance stabilization gain, w: handoverMix (0..1)
  tone: vec4f,
};

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VsOut;
  out.pos = vec4f(positions[idx], 0.0, 1.0);
  out.uv = uvs[idx];
  return out;
}

@group(0) @binding(0) var previewSampler: sampler;
@group(0) @binding(1) var prevTex: texture_2d<f32>;
@group(0) @binding(2) var currTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> u: Uniforms;

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q = q + dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn valueNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2f(1.0, 0.0));
  let c = hash21(i + vec2f(0.0, 1.0));
  let d = hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

fn fbm2(p: vec2f) -> f32 {
  let a = valueNoise(p);
  let b = valueNoise(p * 2.07 + vec2f(13.4, 7.9));
  let c = valueNoise(p * 4.19 + vec2f(29.1, 17.3));
  return a * 0.56 + b * 0.30 + c * 0.14;
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.299, 0.587, 0.114));
}

fn clampUv(uv: vec2f) -> vec2f {
  return clamp(uv, vec2f(0.002), vec2f(0.998));
}

fn sampleMorphFast(uv: vec2f, t: f32) -> vec3f {
  let c = clampUv(uv);
  if (t <= 0.001) {
    return textureSampleLevel(prevTex, previewSampler, c, 0.0).rgb;
  }
  if (t >= 0.999) {
    return textureSampleLevel(currTex, previewSampler, c, 0.0).rgb;
  }
  let a = textureSampleLevel(prevTex, previewSampler, c, 0.0).rgb;
  let b = textureSampleLevel(currTex, previewSampler, c, 0.0).rgb;
  return mix(a, b, t);
}

fn computePaperBase(
  uv: vec2f,
  aspectVec: vec2f,
  paperCol: vec3f,
  isDark: f32,
  isManga: f32,
) -> vec3f {
  let fineGrain = (hash21(floor(uv * aspectVec * 420.0)) - 0.5) * mix(0.016, 0.011, isDark);
  let fiberWave = (valueNoise(uv * aspectVec * vec2f(42.0, 128.0)) - 0.5) * mix(0.012, 0.009, isDark);
  let paperTone = clamp(paperCol + vec3f(fineGrain + fiberWave), vec3f(0.0), vec3f(1.0));
  let edgeVignette = smoothstep(0.32, 0.96, length((uv - vec2f(0.5)) * vec2f(1.05, 1.0)));
  return mix(
    paperTone,
    mix(paperTone * 0.972, paperTone * 0.89, isDark),
    edgeVignette * mix(0.42, 0.28, isManga)
  );
}

fn computeStandbySheet(
  uv: vec2f,
  aspect: f32,
  aspectVec: vec2f,
  time: f32,
  standbyProg: f32,
  paperBase: vec3f,
  inkCol: vec3f,
  accentCol: vec3f,
  secondaryCol: vec3f,
  isDark: f32,
  isManga: f32,
  toneDist: f32,
  toneFw: f32,
  mangaInnerFrame: f32,
  mangaCropMarks: f32,
) -> vec3f {
  let driftA = vec2f(time * 0.040, -time * 0.028);
  let driftB = vec2f(-time * 0.030, time * 0.042);
  let wCoord = uv * aspectVec * 2.15;
  let warpOffset = vec2f(
    fbm2(wCoord + driftA) - 0.5,
    fbm2(wCoord + driftB + vec2f(4.7, 2.3)) - 0.5
  ) * 0.72;
  let washFieldA = fbm2(wCoord + warpOffset + vec2f(0.0, time * 0.018));
  let washFieldB = fbm2(wCoord * 1.35 - warpOffset * 0.65 + vec2f(8.2, 3.1));

  let standbyCenter = vec2f(0.5 + sin(time * 0.30) * 0.04, 0.45 + cos(time * 0.24) * 0.035);
  let dStandby = length((uv - standbyCenter) * vec2f(aspect * 0.92, 0.86));
  let bloomReach = mix(0.44, 0.64, standbyProg);
  let washMaskA = smoothstep(bloomReach + 0.18, 0.08, dStandby + (washFieldA - 0.5) * 0.38);
  let washMaskB = smoothstep(bloomReach + 0.24, 0.16, dStandby + (washFieldB - 0.5) * 0.44);

  let standbyBreath = 0.86 + 0.14 * sin(time * 1.05);
  var standbySheet = paperBase;
  let washAlphaA = washMaskA * mix(0.095, 0.16, isDark) * standbyBreath;
  let washAlphaB = washMaskB * mix(0.065, 0.115, isDark) * standbyBreath;
  standbySheet = mix(standbySheet, accentCol, washAlphaA * (1.0 - isManga * 0.58));
  standbySheet = mix(standbySheet, secondaryCol, washAlphaB * (1.0 - isManga * 0.68));

  let standbyDiag = uv.x * 0.58 + uv.y * 0.52;
  let standbySweep = fract(time * 0.16) * 1.70 - 0.35;
  let mangaSheenBand = exp(-pow((standbyDiag - standbySweep) * 4.2, 2.0)) * isManga;
  let mangaToneRadius = clamp((0.08 + mangaSheenBand * 0.16) * washMaskA, 0.0, 0.24);
  let standbyToneDot = (1.0 - smoothstep(mangaToneRadius - toneFw, mangaToneRadius + toneFw, toneDist))
    * smoothstep(0.04, 0.10, mangaToneRadius)
    * isManga;
  let mangaSubtleInk = mix(inkCol, accentCol, mix(0.22, 0.30, isDark));
  standbySheet = mix(standbySheet, mangaSubtleInk, standbyToneDot * mix(0.08, 0.13, isDark));
  standbySheet = mix(standbySheet, inkCol, mangaInnerFrame * mix(0.13, 0.20, isDark));
  standbySheet = mix(standbySheet, inkCol, mangaCropMarks * mix(0.22, 0.30, isDark));
  return standbySheet;
}

fn sampleOpticalFocus(tex: texture_2d<f32>, uv: vec2f, radiusUv: vec2f) -> vec3f {
  let c0 = textureSampleLevel(tex, previewSampler, clampUv(uv), 0.0).rgb;
  if (radiusUv.x <= 0.00008 && radiusUv.y <= 0.00008) {
    return c0;
  }
  let r1 = radiusUv * 0.55;
  let r2 = radiusUv;
  var acc = c0 * 0.24;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( r1.x,  0.0)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f(-r1.x,  0.0)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( 0.0,  r1.y)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( 0.0, -r1.y)), 0.0).rgb * 0.11;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( r2.x * 0.7071,  r2.y * 0.7071)), 0.0).rgb * 0.08;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f(-r2.x * 0.7071,  r2.y * 0.7071)), 0.0).rgb * 0.08;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f( r2.x * 0.7071, -r2.y * 0.7071)), 0.0).rgb * 0.08;
  acc += textureSampleLevel(tex, previewSampler, clampUv(uv + vec2f(-r2.x * 0.7071, -r2.y * 0.7071)), 0.0).rgb * 0.08;
  return acc;
}

fn sectorVariance(a: vec3f, b: vec3f, c: vec3f, d: vec3f, mean: vec3f) -> f32 {
  let da = a - mean;
  let db = b - mean;
  let dc = c - mean;
  let dd = d - mean;
  return (dot(da, da) + dot(db, db) + dot(dc, dc) + dot(dd, dd)) * 0.25;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
  let t = smoothstep(0.0, 1.0, clamp(u.p0.x, 0.0, 1.0));
  let p = clamp(u.p0.y, 0.0, 1.0);
  let time = u.p0.z;
  let aspect = max(u.p0.w, 0.25);
  let stepPulse = clamp(u.p1.x, 0.0, 1.0);
  let decodeMix = clamp(u.p1.y, 0.0, 1.0);
  let isDark = step(0.5, u.p1.z);
  let themeStyle = u.p1.w;
  let isManga = 1.0 - step(0.5, abs(themeStyle - 1.0));
  let isTerraria = step(1.5, themeStyle);
  let texel = vec2f(u.p2.x, u.p2.y);
  let decodeTime = u.p2.z;
  let reveal = smoothstep(0.0, 1.0, clamp(u.p2.w, 0.0, 1.0));
  let focalCenter = vec2f(u.p3.x, u.p3.y);
  let brushPos = vec2f(u.p3.z, u.p3.w);
  let standbyProg = clamp(u.ink.w, 0.0, 1.0);

  let aspectVec = vec2f(aspect, 1.0);
  let paperCol = u.paper.rgb;
  let inkCol = u.ink.rgb;
  let accentCol = u.accent.rgb;
  let secondaryCol = u.secondary.rgb;
  let handoverActive = step(0.5, u.accent.w);
  let handoverFromStandby = step(0.5, u.secondary.w);
  let handoverMix = clamp(u.tone.w, 0.0, 1.0);
  let handoverFade = handoverActive * smoothstep(0.0, 0.46, handoverMix);
  let earlyToneWeight = (1.0 - smoothstep(0.42, 0.78, p)) * (1.0 - decodeMix) * (1.0 - handoverFade);
  let toneGain = mix(vec3f(1.0), u.tone.rgb, earlyToneWeight);

  // Top-level screen-space derivatives (strictly uniform control flow for Dawn/Tint).
  let pHatch = in.uv * aspectVec * 112.0;
  let hHCoord = pHatch.y;
  let hVCoord = pHatch.x;
  let hD1Coord = pHatch.x * 0.7071 + pHatch.y * 0.7071;
  let hD2Coord = pHatch.x * 0.7071 - pHatch.y * 0.7071;
  let hHFw = max(fwidth(hHCoord), 0.002);
  let hVFw = max(fwidth(hVCoord), 0.002);
  let hD1Fw = max(fwidth(hD1Coord), 0.002);
  let hD2Fw = max(fwidth(hD2Coord), 0.002);
  let hHoriz = 1.0 - smoothstep(hHFw * 0.35, hHFw * 1.3, abs(fract(hHCoord - 0.5) - 0.5));
  let hVert = 1.0 - smoothstep(hVFw * 0.35, hVFw * 1.3, abs(fract(hVCoord - 0.5) - 0.5));
  let hDiag1 = 1.0 - smoothstep(hD1Fw * 0.35, hD1Fw * 1.3, abs(fract(hD1Coord - 0.5) - 0.5));
  let hDiag2 = 1.0 - smoothstep(hD2Fw * 0.35, hD2Fw * 1.3, abs(fract(hD2Coord - 0.5) - 0.5));

  // Rotated 45-degree authentic manga halftone screentone cell coordinates (top-level fwidth).
  let toneScale = mix(68.0, 56.0, isTerraria);
  let toneRot = vec2f(
    in.uv.x * aspect * 0.7071 - in.uv.y * 0.7071,
    in.uv.x * aspect * 0.7071 + in.uv.y * 0.7071
  ) * toneScale;
  let toneCell = fract(toneRot) - 0.5;
  let toneDist = length(toneCell);
  let toneFw = max(fwidth(toneDist), 0.012);

  // Subtle manga manuscript inner bleed margin & crisp corner crop marks (トンボ, top-level fwidth).
  let marginX = min(in.uv.x, 1.0 - in.uv.x) * aspect;
  let marginY = min(in.uv.y, 1.0 - in.uv.y);
  let marginDist = min(marginX, marginY);
  let marginFw = max(fwidth(marginDist), 0.0008);
  let mangaInnerFrame = (1.0 - smoothstep(marginFw * 0.4, marginFw * 1.5, abs(marginDist - 0.036))) * isManga;
  let cropLen = 0.022;
  let cropOff = 0.018;
  let cropArmH = (1.0 - smoothstep(marginFw * 0.4, marginFw * 1.5, abs(marginY - cropOff)))
    * smoothstep(cropOff - 0.002, cropOff, marginX)
    * (1.0 - smoothstep(cropOff + cropLen - 0.002, cropOff + cropLen, marginX));
  let cropArmV = (1.0 - smoothstep(marginFw * 0.4, marginFw * 1.5, abs(marginX - cropOff)))
    * smoothstep(cropOff - 0.002, cropOff, marginY)
    * (1.0 - smoothstep(cropOff + cropLen - 0.002, cropOff + cropLen, marginY));
  let mangaCropMarks = max(cropArmH, cropArmV) * isManga;

  // ── Act 0 (Standby Paper): Early-exit before any sampling/texture work ──
  if (reveal <= 0.0001 && handoverActive < 0.5) {
    let paperBase0 = computePaperBase(in.uv, aspectVec, paperCol, isDark, isManga);
    let standby0 = computeStandbySheet(
      in.uv, aspect, aspectVec, time, standbyProg,
      paperBase0, inkCol, accentCol, secondaryCol,
      isDark, isManga, toneDist, toneFw, mangaInnerFrame, mangaCropMarks
    );
    return vec4f(clamp(standby0, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  // Area-balanced organic contour wavefront coordinates (reused by sampling & optical focus handover).
  let halfSpan = max(focalCenter, vec2f(1.0) - focalCenter);
  let rel = (in.uv - focalCenter) / max(halfSpan, vec2f(0.35));
  let dEllip = length(rel);
  let dBox = max(abs(rel.x), abs(rel.y));
  let rBalanced = mix(dEllip * 0.80, dBox, 0.45);
  let flowNoise = fbm2(in.uv * aspectVec * 3.8 + vec2f(time * 0.035, -time * 0.055));

  // ── Act 4 Fast Path: Optical Rack-Focus Handover once bridge finishes or from standby ──
  var focusedTarget = vec3f(0.0);
  var bridgeT = 0.0;
  if (handoverActive > 0.5) {
    let h = clamp(handoverMix, 0.0, 1.0);
    let maxBlurUv = vec2f(0.0145 / aspect, 0.0145);
    let focusField = clamp(rBalanced * 0.64 + (flowNoise - 0.5) * 0.08, 0.0, 1.0);
    let localFocus = smoothstep(0.14 + focusField * 0.34, 0.72 + focusField * 0.26, h);
    var focusEase = localFocus * localFocus * (3.0 - 2.0 * localFocus);
    focusEase = mix(focusEase, 1.0, smoothstep(0.92, 0.996, h));
    let blurScale = pow(max(0.0, 1.0 - focusEase), 1.55);
    focusedTarget = sampleOpticalFocus(currTex, in.uv, maxBlurUv * blurScale);
    bridgeT = smoothstep(0.0, 0.46, h);
    if (bridgeT >= 0.999) {
      return vec4f(clamp(focusedTarget, vec3f(0.0), vec3f(1.0)), 1.0);
    }
    if (handoverFromStandby > 0.5) {
      let paperBaseH = computePaperBase(in.uv, aspectVec, paperCol, isDark, isManga);
      let standbyH = computeStandbySheet(
        in.uv, aspect, aspectVec, time, standbyProg,
        paperBaseH, inkCol, accentCol, secondaryCol,
        isDark, isManga, toneDist, toneFw, mangaInnerFrame, mangaCropMarks
      );
      return vec4f(clamp(mix(standbyH, focusedTarget, bridgeT), vec3f(0.0), vec3f(1.0)), 1.0);
    }
  }

  let sampleT = select(t, 0.0, handoverActive > 0.5);
  let centerUv = clampUv(in.uv);

  // ── Act 3 Fast Path: Steady VAE Decode (all sketch/Kuwahara/DoG weights are strictly 0) ──
  if (decodeMix >= 0.999 && p >= 0.99 && sampleT >= 0.999 && reveal >= 0.9999 && handoverActive < 0.5) {
    let baseRgb = textureSampleLevel(currTex, previewSampler, centerUv, 0.0).rgb;
    let sCurve = baseRgb * baseRgb * (3.0 - 2.0 * baseRgb);
    let polishedBase = mix(baseRgb, sCurve, 0.10);
    let polishedLuma = luma(polishedBase);
    var artworkColor = clamp(mix(vec3f(polishedLuma), polishedBase, 1.05), vec3f(0.0), vec3f(1.0));
    let diag = in.uv.x * 0.62 + in.uv.y * 0.54;
    let cycle = fract(decodeTime * 0.31);
    let sweep = mix(-0.32, 1.48, smoothstep(0.0, 0.82, cycle));
    let cycleEnv = smoothstep(0.0, 0.10, cycle) * (1.0 - smoothstep(0.76, 0.92, cycle));
    let sheen = exp(-pow((diag - sweep) * 7.2, 2.0)) * cycleEnv;
    let warmBreath = (0.5 + 0.5 * sin(decodeTime * 1.9)) * (0.025 + 0.035 * polishedLuma);
    let glazeTone = mix(vec3f(1.0, 0.985, 0.955), mix(accentCol, secondaryCol, 0.55), mix(0.20, 0.38, isDark));
    artworkColor = mix(artworkColor, glazeTone, clamp(sheen * mix(0.18, 0.22, isDark) + warmBreath, 0.0, 0.26));
    return vec4f(clamp(artworkColor, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  // ── Act 1 & 2 (Sampling): Pre-despeckled 3x3 Neighborhood for Optical Flow, Structure Tensor & Soft-Kuwahara ──
  // prevTex and currTex are already despeckled once at upload time on source resolution.
  let prevRgb = textureSampleLevel(prevTex, previewSampler, centerUv, 0.0).rgb;
  let currRgb = select(
    textureSampleLevel(currTex, previewSampler, centerUv, 0.0).rgb,
    prevRgb,
    handoverActive > 0.5 && stepPulse <= 0.001
  );
  let eStep = texel * mix(1.20, 0.88, p);
  let tl = sampleMorphFast(in.uv + vec2f(-eStep.x, -eStep.y), sampleT);
  let tc = sampleMorphFast(in.uv + vec2f(0.0, -eStep.y), sampleT);
  let tr = sampleMorphFast(in.uv + vec2f( eStep.x, -eStep.y), sampleT);
  let ml = sampleMorphFast(in.uv + vec2f(-eStep.x, 0.0), sampleT);
  let mr = sampleMorphFast(in.uv + vec2f( eStep.x, 0.0), sampleT);
  let bl = sampleMorphFast(in.uv + vec2f(-eStep.x,  eStep.y), sampleT);
  let bc = sampleMorphFast(in.uv + vec2f(0.0,  eStep.y), sampleT);
  let br = sampleMorphFast(in.uv + vec2f( eStep.x,  eStep.y), sampleT);

  let gxL = -luma(tl) - 2.0 * luma(ml) - luma(bl) + luma(tr) + 2.0 * luma(mr) + luma(br);
  let gyL = -luma(tl) - 2.0 * luma(tc) - luma(tr) + luma(bl) + 2.0 * luma(bc) + luma(br);
  let lumaGrad = length(vec2f(gxL, gyL));
  let chromaGrad = length(mr - ml) + length(bc - tc);
  let sobelRaw = max(lumaGrad * 1.18, chromaGrad * 0.52);

  // Invisible Craft #1: Regularized Lucas-Kanade optical-flow warp for smooth step transitions.
  var baseRgb = mix(prevRgb, currRgb, sampleT);
  if (sampleT > 0.005 && sampleT < 0.995) {
    let dt = luma(currRgb) - luma(prevRgb);
    let flowDenom = gxL * gxL + gyL * gyL + 0.055;
    let flowTex = clamp(-vec2f(gxL, gyL) * (dt / flowDenom), vec2f(-1.5), vec2f(1.5));
    let flowUv = flowTex * texel;
    let warpedPrev = textureSampleLevel(prevTex, previewSampler, clampUv(centerUv - flowUv * sampleT * 0.62), 0.0).rgb;
    let warpedCurr = textureSampleLevel(currTex, previewSampler, clampUv(centerUv + flowUv * (1.0 - sampleT) * 0.62), 0.0).rgb;
    baseRgb = mix(warpedPrev, warpedCurr, sampleT);
  }

  // Gentle early softening converging smoothly to native sharpness right through the final steps.
  let softAmt = mix(0.38, 0.0, smoothstep(0.05, 0.92, p)) * (1.0 - handoverFade);
  let crossMean = (ml + mr + tc + bc) * 0.25;
  baseRgb = mix(baseRgb, crossMean, softAmt * 0.42);
  baseRgb = clamp(baseRgb * toneGain, vec3f(0.0), vec3f(1.0));
  let baseLuma = luma(baseRgb);

  // Invisible Craft #2: 2x2 Structure Tensor for tangent-aligned strokes & coherent lineart.
  let ixC = luma(mr) - luma(ml);
  let iyC = luma(bc) - luma(tc);
  let jxx = gxL * gxL * 0.25 + ixC * ixC * 0.5;
  let jyy = gyL * gyL * 0.25 + iyC * iyC * 0.5;
  let jxy = gxL * gyL * 0.25 + ixC * iyC * 0.5;
  let jTrace = jxx + jyy;
  let jDisc = sqrt(max(0.0, (jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy));
  let lam1 = 0.5 * (jTrace + jDisc);
  let lam2 = 0.5 * (jTrace - jDisc);
  let coherence = clamp((lam1 - lam2) / (lam1 + lam2 + 0.008), 0.0, 1.0);

  let evA = vec2f(lam1 - jyy, jxy);
  let evB = vec2f(jxy, lam1 - jxx);
  let evRaw = select(evB, evA, dot(evA, evA) >= dot(evB, evB));
  let evLen = length(evRaw);
  let gradNormal = select(vec2f(0.7071, 0.7071), evRaw / max(evLen, 0.0001), evLen > 0.0005);
  let tangent = vec2f(-gradNormal.y, gradNormal.x);

  let wH = tangent.y * tangent.y * (1.0 - abs(tangent.x * tangent.y));
  let wV = tangent.x * tangent.x * (1.0 - abs(tangent.x * tangent.y));
  let wD1 = max(0.0, tangent.x * tangent.y) * 2.0;
  let wD2 = max(0.0, -tangent.x * tangent.y) * 2.0;
  let wSum = wH + wV + wD1 + wD2 + 0.0001;
  let tangentHatch = (hHoriz * wH + hVert * wV + hDiag1 * wD1 + hDiag2 * wD2) / wSum;
  let crossHatch = (hHoriz * wV + hVert * wH + hDiag1 * wD2 + hDiag2 * wD1) / wSum;

  // DoG dark-ridge + coherence-weighted Sobel genga / G-pen lineart.
  let wStep = texel * 2.35;
  let wMean = (
    baseLuma
    + luma(sampleMorphFast(in.uv + vec2f( wStep.x, 0.0), sampleT))
    + luma(sampleMorphFast(in.uv + vec2f(-wStep.x, 0.0), sampleT))
    + luma(sampleMorphFast(in.uv + vec2f(0.0,  wStep.y), sampleT))
    + luma(sampleMorphFast(in.uv + vec2f(0.0, -wStep.y), sampleT))
  ) * 0.2;
  let dogRidge = max(0.0, wMean - baseLuma);

  let strokeConf = 0.74 + 0.26 * coherence;
  let dogStroke = smoothstep(0.020, 0.128, dogRidge);
  let sobelStroke = smoothstep(0.082, 0.34, sobelRaw) * strokeConf;
  let gengaLine = max(dogStroke * 0.94, sobelStroke * 0.90);
  let fineInkLine = max(smoothstep(0.030, 0.148, dogRidge) * 0.92, smoothstep(0.112, 0.39, sobelRaw) * 0.82 * strokeConf);

  // Invisible Craft #3: Register-reused 4-sector Soft-Kuwahara gouache/watercolor painterly bridge.
  let m0 = (baseRgb + tl + tc + ml) * 0.25;
  let m1 = (baseRgb + tr + tc + mr) * 0.25;
  let m2 = (baseRgb + bl + bc + ml) * 0.25;
  let m3 = (baseRgb + br + bc + mr) * 0.25;
  let v0 = sectorVariance(baseRgb, tl, tc, ml, m0);
  let v1 = sectorVariance(baseRgb, tr, tc, mr, m1);
  let v2 = sectorVariance(baseRgb, bl, bc, ml, m2);
  let v3 = sectorVariance(baseRgb, br, bc, mr, m3);
  let kw0 = exp(-v0 * 58.0);
  let kw1 = exp(-v1 * 58.0);
  let kw2 = exp(-v2 * 58.0);
  let kw3 = exp(-v3 * 58.0);
  let kuwaharaRgb = (m0 * kw0 + m1 * kw1 + m2 * kw2 + m3 * kw3) / max(kw0 + kw1 + kw2 + kw3, 0.0001);

  let waveField = rBalanced + (baseLuma - 0.5) * 0.10 + (flowNoise - 0.5) * 0.13;

  // Slightly back-loaded curve keeps late sampling steps (including MOSS post-Spectrum tail) visibly painting to the end.
  let waveT = clamp((p - 0.03) / 0.97, 0.0, 1.0);
  let waveEase = pow(waveT, 1.08);
  let waveFront = mix(-0.10, 1.14, waveEase);
  let sd = waveField - waveFront;

  var paintedMask = 1.0 - smoothstep(-0.075, 0.075, sd);
  paintedMask = mix(paintedMask, 1.0, max(smoothstep(0.985, 1.0, p), decodeMix));
  let watercolorLead = 1.0 - smoothstep(-0.02, 0.22, sd);

  let paperBase = computePaperBase(in.uv, aspectVec, paperCol, isDark, isManga);

  // Theme-faithful hand-drawn sketch layer (Atelier pencil / Manga G-pen + screentone / Terraria sepia ink).
  let softWashTint = mix(vec3f(baseLuma), baseRgb, mix(0.46, 0.28, isManga));
  var sketchRgb = mix(paperBase, softWashTint, mix(0.11, 0.34, watercolorLead));
  let midShadow = smoothstep(0.54, 0.20, baseLuma);
  let deepShadow = smoothstep(0.30, 0.08, baseLuma);

  // Atelier & Terraria: tangent-aligned pencil hatching in shadows.
  let pencilHatch = tangentHatch * midShadow * (0.10 + 0.05 * coherence) + crossHatch * deepShadow * 0.085;
  let pencilInk = mix(inkCol, accentCol, mix(0.28, 0.18, isTerraria));

  // Manga: authentic halftone screentone dots in midtones & shadows + crisp sumi G-pen lineart.
  let toneRadius = clamp(midShadow * 0.34 + deepShadow * 0.16, 0.0, 0.46);
  let mangaTone = (1.0 - smoothstep(toneRadius - toneFw, toneRadius + toneFw, toneDist)) * smoothstep(0.06, 0.14, toneRadius);
  let mangaToneInk = mix(inkCol, accentCol, mix(0.26, 0.34, isDark));

  sketchRgb = mix(sketchRgb, pencilInk, pencilHatch * (1.0 - isManga));
  sketchRgb = mix(sketchRgb, mangaToneInk, mangaTone * isManga * mix(0.26, 0.34, isDark));
  sketchRgb = mix(sketchRgb, inkCol, mangaInnerFrame * (1.0 - smoothstep(0.20, 0.85, p)) * mix(0.14, 0.20, isDark));

  let sketchLineCol = mix(mix(inkCol, accentCol, mix(0.32, 0.10, isManga)), inkCol, smoothstep(0.18, 0.72, p));
  sketchRgb = mix(sketchRgb, sketchLineCol, clamp(gengaLine * mix(0.84, 0.76, isDark), 0.0, 0.88));

  // Painterly gouache/watercolor -> crisp native detail (finishes early enough that late steps already read clearly).
  let kuwaharaBlend = (1.0 - smoothstep(0.22, 0.86, p)) * 0.52 * (1.0 - decodeMix);
  let bridgedRgb = mix(baseRgb, kuwaharaRgb, kuwaharaBlend);
  let sCurve = bridgedRgb * bridgedRgb * (3.0 - 2.0 * bridgedRgb);
  let polishedBase = mix(bridgedRgb, sCurve, 0.10 * (1.0 - handoverFade));
  let polishedLuma = luma(polishedBase);
  let vibrantBase = clamp(mix(vec3f(polishedLuma), polishedBase, mix(1.05, 1.0, handoverFade)), vec3f(0.0), vec3f(1.0));
  let settleInkFade = (1.0 - smoothstep(0.40, 0.90, p)) * smoothstep(-0.28, -0.01, sd) * (1.0 - decodeMix);
  var paintedRgb = mix(vibrantBase, inkCol, clamp(fineInkLine * settleInkFade * mix(0.22, 0.28, isManga), 0.0, 0.30));

  // Composite hand-drawn sketch -> vibrant painted illustration across the organic wavefront.
  var artworkColor = mix(sketchRgb, paintedRgb, paintedMask);

  // Delicate wet-watercolor pigment rim along the advancing edge (no sci-fi cyan laser!).
  let waveActive = smoothstep(0.02, 0.10, p) * (1.0 - smoothstep(0.98, 1.0, p)) * (1.0 - decodeMix);
  let wetRim = exp(-abs(sd) * 42.0) * waveActive;
  let wetWash = exp(-abs(sd) * 14.0) * waveActive;
  let localPigment = clamp(mix(vibrantBase, accentCol, 0.26), vec3f(0.0), vec3f(1.0));
  let wetEdgeTone = mix(localPigment * mix(0.84, 1.12, isDark), secondaryCol, 0.18);
  artworkColor = mix(artworkColor, wetEdgeTone, clamp(wetRim * 0.34, 0.0, 0.38));
  artworkColor = artworkColor + mix(accentCol, secondaryCol, 0.45) * wetWash * mix(0.025, 0.065, isDark);

  // Subtle living brush-wash shimmer on newly refined regions each sampling step + soft ambient brush warmth.
  let stepDelta = length(currRgb - prevRgb);
  let activeBrush = smoothstep(0.04, 0.20, stepDelta)
    * stepPulse
    * (1.0 - decodeMix)
    * (0.35 + 0.65 * fineInkLine);
  let dBrush = length((in.uv - brushPos) * aspectVec);
  let brushAura = exp(-dBrush * 5.2) * (0.30 + 0.70 * stepPulse) * (1.0 - decodeMix) * (1.0 - smoothstep(0.95, 1.0, p));
  let brushTone = mix(vibrantBase, mix(accentCol, secondaryCol, 0.42), 0.48);
  artworkColor = mix(artworkColor, brushTone, clamp(activeBrush * mix(0.22, 0.30, isDark), 0.0, 0.34));
  artworkColor = artworkColor + mix(paperCol, secondaryCol, 0.55) * (brushAura * mix(0.035, 0.065, isDark));

  // Continuous living studio sunlight breath while actively finishing late steps (so slow steps never look frozen).
  let lateSampling = smoothstep(0.58, 0.92, p) * (1.0 - decodeMix);
  if (lateSampling > 0.005) {
    let liveDiag = in.uv.x * 0.58 + in.uv.y * 0.54;
    let liveSweep = fract(time * 0.22) * 1.65 - 0.30;
    let liveGlint = exp(-pow((liveDiag - liveSweep) * 6.5, 2.0)) * lateSampling * (0.35 + 0.65 * polishedLuma);
    let liveTone = mix(vec3f(1.0, 0.985, 0.96), mix(accentCol, secondaryCol, 0.5), mix(0.18, 0.36, isDark));
    artworkColor = mix(artworkColor, liveTone, clamp(liveGlint * mix(0.11, 0.14, isDark), 0.0, 0.16));
  }

  // ── Act 3 (VAE Decode & Final Polish): Continuous Meditative Sunlit Studio Glaze (Never Freezes!) ──
  let activeDecode = decodeMix * (1.0 - handoverActive * smoothstep(0.0, 0.55, handoverMix));
  if (activeDecode > 0.005) {
    let diag = in.uv.x * 0.62 + in.uv.y * 0.54;
    let cycle = fract(decodeTime * 0.31);
    let sweep = mix(-0.32, 1.48, smoothstep(0.0, 0.82, cycle));
    let cycleEnv = smoothstep(0.0, 0.10, cycle) * (1.0 - smoothstep(0.76, 0.92, cycle));
    let sheen = exp(-pow((diag - sweep) * 7.2, 2.0)) * cycleEnv * activeDecode;
    let warmBreath = (0.5 + 0.5 * sin(decodeTime * 1.9)) * activeDecode * (0.025 + 0.035 * polishedLuma);
    let glazeTone = mix(vec3f(1.0, 0.985, 0.955), mix(accentCol, secondaryCol, 0.55), mix(0.20, 0.38, isDark));
    artworkColor = mix(artworkColor, glazeTone, clamp(sheen * mix(0.18, 0.22, isDark) + warmBreath, 0.0, 0.26));
  }

  // ── Act 4 (First half of Optical Rack-Focus Handover from previous preview) ──
  if (handoverActive > 0.5) {
    artworkColor = mix(artworkColor, focusedTarget, bridgeT);
    return vec4f(clamp(artworkColor, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  // Seamless handoff from standby paper into live artwork (skip standby FBM once revealed).
  if (reveal < 0.9999) {
    let standbySheet = computeStandbySheet(
      in.uv, aspect, aspectVec, time, standbyProg,
      paperBase, inkCol, accentCol, secondaryCol,
      isDark, isManga, toneDist, toneFw, mangaInnerFrame, mangaCropMarks
    );
    artworkColor = mix(standbySheet, artworkColor, reveal);
  }
  return vec4f(clamp(artworkColor, vec3f(0.0), vec3f(1.0)), 1.0);
}
`

const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04
const GPU_TEXTURE_USAGE_COPY_DST = 0x02
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10
const GPU_BUFFER_USAGE_COPY_DST = 0x08
const GPU_BUFFER_USAGE_UNIFORM = 0x40
const UNIFORM_BYTE_LENGTH = 144
const MORPH_DURATION_MS = 260
const HANDOVER_DURATION_MS = 520
const FRAME_REVEAL_DURATION_MS = 460
const STEP_PULSE_DURATION_MS = 620
const MAX_DISPLAY_DIM = 1024
const MIN_DISPLAY_DIM = 480
const AMBIENT_SIZE = 24

const DEFAULT_LIGHT_PALETTE: SamplerPreviewPalette = {
  paper: [0.992, 0.984, 0.969],
  ink: [0.106, 0.094, 0.102],
  accent: [0.620, 0.239, 0.369],
  secondary: [0.510, 0.325, 0.078],
}

const DEFAULT_DARK_PALETTE: SamplerPreviewPalette = {
  paper: [0.082, 0.094, 0.122],
  ink: [0.957, 0.937, 0.914],
  accent: [0.922, 0.643, 0.722],
  secondary: [0.949, 0.733, 0.408],
}

interface DecodedImageSource {
  source: VideoFrame | ImageBitmap
  width: number
  height: number
  close(): void
}

async function decodeJpegZeroCopy(payload: Uint8Array): Promise<DecodedImageSource | null> {
  const Decoder = (globalThis as typeof globalThis & { ImageDecoder?: ImageDecoderCtor }).ImageDecoder
  if (typeof Decoder === 'function') {
    let decoder: ImageDecoderLike | null = null
    try {
      decoder = new Decoder({ type: 'image/jpeg', data: payload })
      const result = await decoder.decode()
      const frame = result.image
      const width = frame.displayWidth || frame.codedWidth
      const height = frame.displayHeight || frame.codedHeight
      decoder.close()
      decoder = null
      if (width > 0 && height > 0) {
        return {
          source: frame,
          width,
          height,
          close() { frame.close() },
        }
      }
      frame.close()
    } catch {
      decoder?.close()
    }
  }
  if (typeof createImageBitmap === 'function') {
    // Copy slice into a Blob only if WebCodecs ImageDecoder is absent.
    const view = new Uint8Array(payload.byteLength)
    view.set(payload)
    const bitmap = await createImageBitmap(new Blob([view], { type: 'image/jpeg' }))
    if (bitmap.width > 0 && bitmap.height > 0) {
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close() { bitmap.close() },
      }
    }
    bitmap.close()
  }
  return null
}

function themeStyleCode(style: PreviewThemeStyle): number {
  if (style === 'manga') return 1
  if (style === 'terraria') return 2
  return 0
}

function rgbTupleCss(rgb: [number, number, number], alpha?: number): string {
  const r = Math.round(Math.max(0, Math.min(1, rgb[0])) * 255)
  const g = Math.round(Math.max(0, Math.min(1, rgb[1])) * 255)
  const b = Math.round(Math.max(0, Math.min(1, rgb[2])) * 255)
  return alpha === undefined ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`
}

interface WebGpuState {
  device: GpuDeviceLike
  context: GpuCanvasContextLike
  pipeline: unknown
  despecklePipeline: unknown
  despeckleBindGroupLayout: unknown
  sampler: unknown
  bindGroupLayout: unknown
  uniformBuffer: GpuBufferLike
  rawTex: GpuTextureLike | null
  rawTexWidth: number
  rawTexHeight: number
  rawBindGroup: unknown
  texA: GpuTextureLike | null
  texB: GpuTextureLike | null
  texAWidth: number
  texAHeight: number
  texBWidth: number
  texBHeight: number
  bindGroupAB: unknown
  bindGroupBA: unknown
  activeSlot: 0 | 1
  hasTexture: boolean
  texWidth: number
  texHeight: number
}

export interface SamplerPreviewOptions {
  getAmbientCanvas?: () => HTMLCanvasElement | null
  onDimensions?: (width: number, height: number) => void
  onDominantColor?: (cssRgb: string | null) => void
}

export interface SamplerPreviewEffectState {
  clarity?: number
  progress?: number | null
  decoding?: boolean
  darkMode?: boolean
  themeStyle?: PreviewThemeStyle
  palette?: SamplerPreviewPalette
  animate?: boolean
}

export interface SamplerPreviewRenderer {
  readonly backend: 'webgpu' | 'canvas2d' | 'uninitialized'
  readonly hasFinalFrame: boolean
  renderStandby(aspect: number): Promise<boolean>
  resetStandby(aspect: number): Promise<boolean>
  renderShmFrame(payload: Uint8Array, header: ShmDecodedHeader): Promise<boolean>
  renderImageUrl(url: string): Promise<boolean>
  handoverFinalImage(source: HTMLImageElement): Promise<boolean>
  setEffectState(state: SamplerPreviewEffectState): void
  pause(): void
  clear(): void
  dispose(): void
}

const deferredPreviewDisposers = new WeakMap<Element, () => void>()

export function registerDeferredPreviewDispose(el: Element, dispose: () => void, fallbackMs = 400): () => void {
  let done = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = () => {
    if (done) return
    done = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (deferredPreviewDisposers.get(el) === run) {
      deferredPreviewDisposers.delete(el)
    }
    dispose()
  }
  deferredPreviewDisposers.get(el)?.()
  deferredPreviewDisposers.set(el, run)
  timer = setTimeout(run, fallbackMs)
  return run
}

export function flushDeferredPreviewDispose(el: Element | null | undefined): void {
  if (!el) return
  deferredPreviewDisposers.get(el)?.()
}

export function createSamplerPreviewRenderer(
  canvas: HTMLCanvasElement,
  options: SamplerPreviewOptions = {},
): SamplerPreviewRenderer {
  let disposed = false
  let paused = false
  let gpu: WebGpuState | null = null
  let ctx2d: CanvasRenderingContext2D | null = null
  let prev2dCanvas: HTMLCanvasElement | null = null
  let curr2dCanvas: HTMLCanvasElement | null = null
  let has2dFrame = false
  let hasImageFrame = false
  let standbyActive = false
  let standbyAspect = 1
  let ambientCtx: CanvasRenderingContext2D | null = null
  let scratchAmbientCanvas: HTMLCanvasElement | null = null
  let scratchAmbientCtx: CanvasRenderingContext2D | null = null
  let prevMiniPixels: Uint8ClampedArray | null = null
  let gpuInitAttempted = false
  let gpuInitPromise: Promise<WebGpuState | null> | null = null
  let currentBackend: 'webgpu' | 'canvas2d' | 'uninitialized' = 'uninitialized'

  let hasKnownProgress = false
  let targetProgress = 0
  let displayedProgress = 0
  let firstFrameProgress: number | null = null
  let decodingEnabled = false
  let decodeMix = 0
  let decodeStartMs = 0
  let darkModeEnabled = false
  let activeThemeStyle: PreviewThemeStyle = 'atelier'
  let activePalette: SamplerPreviewPalette = DEFAULT_LIGHT_PALETTE
  let hasCustomPalette = false
  let animateEnabled = true
  let blendProgress = 1
  let blendStartMs = 0
  let frameReveal = 0
  let frameRevealStartMs = 0
  let stepPulse = 0
  let stepPulseStartMs = 0
  let sourceWidth = 0
  let sourceHeight = 0

  // Dynamic subject focal centroid & live painterly brush-focus state.
  let focalX = 0.50
  let focalY = 0.42
  let targetFocalX = 0.50
  let targetFocalY = 0.42
  let brushX = 0.50
  let brushY = 0.42
  let targetBrushX = 0.50
  let targetBrushY = 0.42

  // Early-step exposure & white-balance stabilization + live dominant pigment harmony.
  let hasToneEma = false
  let emaR = 0.5
  let emaG = 0.5
  let emaB = 0.5
  let toneGainR = 1
  let toneGainG = 1
  let toneGainB = 1
  let targetToneGainR = 1
  let targetToneGainG = 1
  let targetToneGainB = 1
  let hasLiveDominant = false
  let domR = 0.5
  let domG = 0.5
  let domB = 0.5

  // Seamless final-frame optical focus handover state.
  let handoverActive = false
  let handoverFromStandby = false
  let handoverMix = 0
  let handoverStartMs = 0
  let handoverResolvers: Array<() => void> = []

  let animRaf = 0
  let lastFramePaintMs = 0
  const startedAtMs = performance.now()
  const uniformScratch = new Float32Array(36)
  let resizeObserver: ResizeObserver | null = null

  function flushHandoverResolvers(): void {
    if (handoverResolvers.length === 0) return
    const pending = handoverResolvers.splice(0)
    for (const resolve of pending) resolve()
  }

  function currentPalette(): SamplerPreviewPalette {
    if (hasCustomPalette) return activePalette
    return darkModeEnabled ? DEFAULT_DARK_PALETTE : DEFAULT_LIGHT_PALETTE
  }

  function stopAnimLoop(): void {
    if (animRaf) {
      cancelAnimationFrame(animRaf)
      animRaf = 0
    }
  }

  function destroyGpu(): void {
    stopAnimLoop()
    if (!gpu) return
    try {
      gpu.rawTex?.destroy()
      gpu.texA?.destroy()
      gpu.texB?.destroy()
      gpu.uniformBuffer.destroy()
      gpu.context.unconfigure?.()
      gpu.device.destroy()
    } catch {
      // Device may already be lost.
    }
    gpu = null
    if (currentBackend === 'webgpu') currentBackend = 'uninitialized'
  }

  function rebuildBindGroups(state: WebGpuState): void {
    if (!state.texA || !state.texB) return
    state.bindGroupAB = state.device.createBindGroup({
      layout: state.bindGroupLayout,
      entries: [
        { binding: 0, resource: state.sampler },
        { binding: 1, resource: state.texA.createView() },
        { binding: 2, resource: state.texB.createView() },
        { binding: 3, resource: { buffer: state.uniformBuffer } },
      ],
    })
    state.bindGroupBA = state.device.createBindGroup({
      layout: state.bindGroupLayout,
      entries: [
        { binding: 0, resource: state.sampler },
        { binding: 1, resource: state.texB.createView() },
        { binding: 2, resource: state.texA.createView() },
        { binding: 3, resource: { buffer: state.uniformBuffer } },
      ],
    })
  }

  function createGpuTexture(state: WebGpuState, width: number, height: number): GpuTextureLike {
    return state.device.createTexture({
      size: [width, height, 1],
      format: 'rgba8unorm',
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
    })
  }

  function ensureGpuTextures(state: WebGpuState, width: number, height: number): boolean {
    if (
      state.texA && state.texB
      && state.texAWidth === width && state.texAHeight === height
      && state.texBWidth === width && state.texBHeight === height
    ) {
      return false
    }
    state.texA?.destroy()
    state.texB?.destroy()
    state.texA = createGpuTexture(state, width, height)
    state.texB = createGpuTexture(state, width, height)
    state.texAWidth = width
    state.texAHeight = height
    state.texBWidth = width
    state.texBHeight = height
    rebuildBindGroups(state)
    state.texWidth = width
    state.texHeight = height
    state.activeSlot = 0
    state.hasTexture = false
    return true
  }

  /**
   * Allocates or reuses ONLY the next ping-pong texture slot at `(width, height)`,
   * keeping the previous slot intact even across resolution jumps (e.g. 104x152
   * latent preview -> 554x810 or 832x1216 final VAE artwork).
   */
  function prepareTargetSlot(
    state: WebGpuState,
    width: number,
    height: number,
  ): { target: GpuTextureLike; nextSlot: 0 | 1; hadPrev: boolean } {
    const canKeepPrev = hasImageFrame && state.hasTexture && Boolean(state.texA && state.texB)
    if (!canKeepPrev) {
      ensureGpuTextures(state, width, height)
      return { target: state.texA!, nextSlot: 0, hadPrev: false }
    }
    const nextSlot: 0 | 1 = state.activeSlot === 0 ? 1 : 0
    if (nextSlot === 1) {
      if (!state.texB || state.texBWidth !== width || state.texBHeight !== height) {
        state.texB?.destroy()
        state.texB = createGpuTexture(state, width, height)
        state.texBWidth = width
        state.texBHeight = height
        rebuildBindGroups(state)
      }
      state.texWidth = width
      state.texHeight = height
      return { target: state.texB!, nextSlot: 1, hadPrev: true }
    }
    if (!state.texA || state.texAWidth !== width || state.texAHeight !== height) {
      state.texA?.destroy()
      state.texA = createGpuTexture(state, width, height)
      state.texAWidth = width
      state.texAHeight = height
      rebuildBindGroups(state)
    }
    state.texWidth = width
    state.texHeight = height
    return { target: state.texA!, nextSlot: 0, hadPrev: true }
  }

  function ensureRawUploadTexture(state: WebGpuState, width: number, height: number): GpuTextureLike {
    if (state.rawTex && state.rawTexWidth === width && state.rawTexHeight === height && state.rawBindGroup) {
      return state.rawTex
    }
    state.rawTex?.destroy()
    state.rawTex = createGpuTexture(state, width, height)
    state.rawTexWidth = width
    state.rawTexHeight = height
    state.rawBindGroup = state.device.createBindGroup({
      layout: state.despeckleBindGroupLayout,
      entries: [
        { binding: 0, resource: state.sampler },
        { binding: 1, resource: state.rawTex.createView() },
      ],
    })
    return state.rawTex
  }

  function runDespecklePass(state: WebGpuState, targets: GpuTextureLike[]): void {
    if (!state.rawBindGroup || targets.length === 0) return
    const encoder = state.device.createCommandEncoder()
    for (const dst of targets) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: dst.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
      })
      pass.setPipeline(state.despecklePipeline)
      pass.setBindGroup(0, state.rawBindGroup)
      pass.draw(3)
      pass.end()
    }
    state.device.queue.submit([encoder.finish()])
  }

  function ensurePlaceholderGpuTexture(state: WebGpuState): void {
    if (state.hasTexture && state.texA && state.texB) return
    ensureGpuTextures(state, 1, 1)
    const pixel = new Uint8Array([252, 249, 244, 255])
    state.device.queue.writeTexture({ texture: state.texA! }, pixel, { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1 })
    state.device.queue.writeTexture({ texture: state.texB! }, pixel, { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1 })
    state.hasTexture = true
  }

  async function initWebGpu(): Promise<WebGpuState | null> {
    if (gpu) return gpu
    if (gpuInitAttempted || disposed) return null
    if (gpuInitPromise) return gpuInitPromise
    gpuInitPromise = (async (): Promise<WebGpuState | null> => {
      gpuInitAttempted = true
      const gpuApi = (navigator as unknown as { gpu?: GpuApiLike }).gpu
      if (!gpuApi || typeof gpuApi.requestAdapter !== 'function') return null
      try {
        const adapter = await gpuApi.requestAdapter({ powerPreference: 'high-performance' })
        if (!adapter || adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter || disposed) return null
        const device = await adapter.requestDevice()
        if (!device || disposed) {
          device?.destroy()
          return null
        }
        const context = canvas.getContext('webgpu') as GpuCanvasContextLike | null
        if (!context) {
          device.destroy()
          return null
        }
        const format = gpuApi.getPreferredCanvasFormat()
        context.configure({ device, format, alphaMode: 'opaque' })
        const module = device.createShaderModule({ code: FULLSCREEN_SHADER })
        const pipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module, entryPoint: 'vs_main' },
          fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
          primitive: { topology: 'triangle-list' },
        }) as { getBindGroupLayout(index: number): unknown }
        const despeckleModule = device.createShaderModule({ code: DESPECKLE_SHADER })
        const despecklePipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: despeckleModule, entryPoint: 'vs_main' },
          fragment: { module: despeckleModule, entryPoint: 'fs_despeckle', targets: [{ format: 'rgba8unorm' }] },
          primitive: { topology: 'triangle-list' },
        }) as { getBindGroupLayout(index: number): unknown }
        const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const uniformBuffer = device.createBuffer({
          size: UNIFORM_BYTE_LENGTH,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        })
        const state: WebGpuState = {
          device,
          context,
          pipeline,
          despecklePipeline,
          despeckleBindGroupLayout: despecklePipeline.getBindGroupLayout(0),
          sampler,
          bindGroupLayout: pipeline.getBindGroupLayout(0),
          uniformBuffer,
          rawTex: null,
          rawTexWidth: 0,
          rawTexHeight: 0,
          rawBindGroup: null,
          texA: null,
          texB: null,
          texAWidth: 0,
          texAHeight: 0,
          texBWidth: 0,
          texBHeight: 0,
          bindGroupAB: null,
          bindGroupBA: null,
          activeSlot: 0,
          hasTexture: false,
          texWidth: 0,
          texHeight: 0,
        }
        ensurePlaceholderGpuTexture(state)
        gpu = state
        currentBackend = 'webgpu'
        void device.lost.then(() => {
          if (gpu === state) destroyGpu()
        })
        return state
      } catch {
        return null
      } finally {
        gpuInitPromise = null
      }
    })()
    return gpuInitPromise
  }

  function ensureCanvas2d(): CanvasRenderingContext2D | null {
    if (disposed) return null
    if (!ctx2d) {
      ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true })
      if (ctx2d) currentBackend = 'canvas2d'
    }
    return ctx2d
  }

  function ensureOffscreen2d(existing: HTMLCanvasElement | null, width: number, height: number): HTMLCanvasElement {
    const surface = existing ?? document.createElement('canvas')
    if (surface.width !== width) surface.width = width
    if (surface.height !== height) surface.height = height
    return surface
  }

  function analyzeMiniFrame(data: Uint8ClampedArray, isFinalFrame = false): void {
    const n = AMBIENT_SIZE
    let focalW = 0
    let focalSumX = 0
    let focalSumY = 0
    let deltaW = 0
    let deltaSumX = 0
    let deltaSumY = 0
    let sumR = 0
    let sumG = 0
    let sumB = 0
    let sampleCount = 0
    let domW = 0
    let domSumR = 0
    let domSumG = 0
    let domSumB = 0

    const lumaAt = (x: number, y: number): number => {
      const idx = (y * n + x) * 4
      return (data[idx]! * 0.299 + data[idx + 1]! * 0.587 + data[idx + 2]! * 0.114) / 255
    }

    for (let y = 1; y < n - 1; y++) {
      const ny = (y + 0.5) / n
      for (let x = 1; x < n - 1; x++) {
        const nx = (x + 0.5) / n
        const idx = (y * n + x) * 4
        const r = data[idx]! / 255
        const g = data[idx + 1]! / 255
        const b = data[idx + 2]! / 255
        sumR += r
        sumG += g
        sumB += b
        sampleCount += 1
        const gx = Math.abs(lumaAt(x + 1, y) - lumaAt(x - 1, y))
        const gy = Math.abs(lumaAt(x, y + 1) - lumaAt(x, y - 1))
        const sat = Math.max(r, g, b) - Math.min(r, g, b)
        const lum = r * 0.299 + g * 0.587 + b * 0.114
        const midWeight = Math.max(0.08, 1 - Math.abs(lum - 0.52) * 1.4)
        const pigmentW = sat * sat * midWeight
        if (pigmentW > 0.002) {
          domW += pigmentW
          domSumR += r * pigmentW
          domSumG += g * pigmentW
          domSumB += b * pigmentW
        }
        const dx0 = nx - 0.5
        const dy0 = ny - 0.44
        const prior = Math.exp(-(dx0 * dx0 + dy0 * dy0) * 2.1)
        const energy = (gx + gy + sat * 0.22) * prior
        if (energy > 0.04) {
          const weight = energy * energy
          focalW += weight
          focalSumX += nx * weight
          focalSumY += ny * weight
        }
        if (prevMiniPixels) {
          const dr = (data[idx]! - prevMiniPixels[idx]!) / 255
          const dg = (data[idx + 1]! - prevMiniPixels[idx + 1]!) / 255
          const db = (data[idx + 2]! - prevMiniPixels[idx + 2]!) / 255
          const mag = Math.sqrt(dr * dr + dg * dg + db * db)
          if (mag > 0.06) {
            const dw = mag * mag * (0.4 + 0.6 * prior)
            deltaW += dw
            deltaSumX += nx * dw
            deltaSumY += ny * dw
          }
        }
      }
    }

    if (sampleCount > 0) {
      const mr = sumR / sampleCount
      const mg = sumG / sampleCount
      const mb = sumB / sampleCount
      if (isFinalFrame) {
        targetToneGainR = 1
        targetToneGainG = 1
        targetToneGainB = 1
        toneGainR = 1
        toneGainG = 1
        toneGainB = 1
      } else if (!hasToneEma) {
        emaR = mr
        emaG = mg
        emaB = mb
        hasToneEma = true
        targetToneGainR = 1
        targetToneGainG = 1
        targetToneGainB = 1
      } else {
        const visualP = effectiveVisualProgress()
        const stabStrength = Math.max(0, Math.min(1, 1 - (visualP - 0.12) / 0.58)) * 0.65
        const clampGain = (ema: number, cur: number) => {
          const ratio = (ema + 0.04) / (cur + 0.04)
          return Math.max(0.84, Math.min(1.18, 1 + (ratio - 1) * stabStrength))
        }
        targetToneGainR = clampGain(emaR, mr)
        targetToneGainG = clampGain(emaG, mg)
        targetToneGainB = clampGain(emaB, mb)
        emaR += (mr - emaR) * 0.34
        emaG += (mg - emaG) * 0.34
        emaB += (mb - emaB) * 0.34
      }
    }

    if (domW > 0.015) {
      let dr = domSumR / domW
      let dg = domSumG / domW
      let db = domSumB / domW
      const lum = dr * 0.299 + dg * 0.587 + db * 0.114
      const minLum = darkModeEnabled ? 0.52 : 0.28
      const maxLum = darkModeEnabled ? 0.80 : 0.58
      if (lum > 0.001 && lum < minLum) {
        const lift = minLum / lum
        dr = Math.min(1, dr * lift)
        dg = Math.min(1, dg * lift)
        db = Math.min(1, db * lift)
      } else if (lum > maxLum) {
        const scale = maxLum / lum
        dr *= scale
        dg *= scale
        db *= scale
      }
      if (!hasLiveDominant) {
        domR = dr
        domG = dg
        domB = db
        hasLiveDominant = true
      } else {
        domR += (dr - domR) * 0.36
        domG += (dg - domG) * 0.36
        domB += (db - domB) * 0.36
      }
      options.onDominantColor?.(rgbTupleCss([domR, domG, domB]))
    }

    if (focalW > 0.0005) {
      targetFocalX = Math.max(0.24, Math.min(0.76, focalSumX / focalW))
      targetFocalY = Math.max(0.24, Math.min(0.68, focalSumY / focalW))
      if (!prevMiniPixels) {
        focalX = targetFocalX
        focalY = targetFocalY
        brushX = targetFocalX
        brushY = targetFocalY
        targetBrushX = targetFocalX
        targetBrushY = targetFocalY
      }
    }
    if (deltaW > 0.0004) {
      targetBrushX = Math.max(0.14, Math.min(0.86, deltaSumX / deltaW))
      targetBrushY = Math.max(0.14, Math.min(0.86, deltaSumY / deltaW))
    }

    if (!prevMiniPixels || prevMiniPixels.length !== data.length) {
      prevMiniPixels = new Uint8ClampedArray(data.length)
    }
    prevMiniPixels.set(data)
  }

  let ambientCanvasBound: HTMLCanvasElement | null = null
  let ambientRgbaScratch: ImageData | null = null

  function paintAmbientFromRgbaBuffer(
    src: Uint8Array,
    width: number,
    height: number,
    stride: number,
    isFinalFrame = false,
  ): void {
    if (disposed || width <= 0 || height <= 0) return
    const n = AMBIENT_SIZE
    if (!ambientRgbaScratch) {
      ambientRgbaScratch = new ImageData(n, n)
    }
    const dst = ambientRgbaScratch.data
    for (let y = 0; y < n; y++) {
      const sy = Math.min(height - 1, Math.floor(((y + 0.5) * height) / n))
      const rowOff = sy * stride
      for (let x = 0; x < n; x++) {
        const sx = Math.min(width - 1, Math.floor(((x + 0.5) * width) / n))
        const si = rowOff + sx * 4
        const di = (y * n + x) * 4
        dst[di] = src[si]!
        dst[di + 1] = src[si + 1]!
        dst[di + 2] = src[si + 2]!
        dst[di + 3] = 255
      }
    }
    const target = options.getAmbientCanvas?.()
    if (target) {
      if (ambientCanvasBound !== target) {
        ambientCanvasBound = target
        ambientCtx = target.getContext('2d', { alpha: false, willReadFrequently: true })
      }
      if (target.width !== n) target.width = n
      if (target.height !== n) target.height = n
      ambientCtx?.putImageData(ambientRgbaScratch, 0, 0)
    }
    analyzeMiniFrame(dst, isFinalFrame)
  }

  function paintAmbientFromSource(source: CanvasImageSource | ImageData, isFinalFrame = false): void {
    if (disposed) return
    const target = options.getAmbientCanvas?.()
    let analysisCtx: CanvasRenderingContext2D | null = null
    if (target) {
      if (ambientCanvasBound !== target) {
        ambientCanvasBound = target
        ambientCtx = target.getContext('2d', { alpha: false, willReadFrequently: true })
      }
      if (target.width !== AMBIENT_SIZE) target.width = AMBIENT_SIZE
      if (target.height !== AMBIENT_SIZE) target.height = AMBIENT_SIZE
      analysisCtx = ambientCtx
    } else {
      if (!scratchAmbientCanvas) {
        scratchAmbientCanvas = document.createElement('canvas')
        scratchAmbientCanvas.width = AMBIENT_SIZE
        scratchAmbientCanvas.height = AMBIENT_SIZE
        scratchAmbientCtx = scratchAmbientCanvas.getContext('2d', { alpha: false, willReadFrequently: true })
      }
      analysisCtx = scratchAmbientCtx
    }
    if (!analysisCtx) return
    try {
      if (source instanceof ImageData) {
        const scratch = ensureOffscreen2d(curr2dCanvas, source.width, source.height)
        curr2dCanvas = scratch
        scratch.getContext('2d')?.putImageData(source, 0, 0)
        analysisCtx.drawImage(scratch, 0, 0, AMBIENT_SIZE, AMBIENT_SIZE)
      } else {
        analysisCtx.drawImage(source, 0, 0, AMBIENT_SIZE, AMBIENT_SIZE)
      }
      const mini = analysisCtx.getImageData(0, 0, AMBIENT_SIZE, AMBIENT_SIZE)
      analyzeMiniFrame(mini.data, isFinalFrame)
    } catch {
      // Ambient glow & focal tracking are purely decorative.
    }
  }

  function effectiveVisualProgress(): number {
    if (!animateEnabled) return 1
    if (!hasImageFrame) return 0
    if (decodingEnabled) return 1
    const anchor = firstFrameProgress ?? 0.30
    const span = Math.max(0.15, 0.99 - anchor)
    return Math.max(0, Math.min(0.995, (displayedProgress - anchor) / span))
  }

  function drawGpuPass(state: WebGpuState, nowMs: number): void {
    if (!state.hasTexture || !state.texA || !state.texB) return
    if (!hasImageFrame && !standbyActive) return
    const aspect = hasImageFrame && state.texHeight > 0
      ? state.texWidth / state.texHeight
      : standbyAspect
    const elapsedSec = animateEnabled ? (nowMs - startedAtMs) * 0.001 : 0
    const effectiveProgress = effectiveVisualProgress()
    const effectiveReveal = hasImageFrame ? (animateEnabled ? frameReveal : 1) : 0
    const effectiveDecodeMix = animateEnabled && hasImageFrame ? decodeMix : 0
    const standbyProg = hasKnownProgress ? Math.max(0, Math.min(1, displayedProgress / 0.30)) : 0.25
    const pal = currentPalette()

    // p0: blend, visualProgress, time, aspect
    uniformScratch[0] = animateEnabled ? blendProgress : 1
    uniformScratch[1] = effectiveProgress
    uniformScratch[2] = elapsedSec
    uniformScratch[3] = aspect
    // p1: stepPulse, decodeMix, darkMode, themeStyle
    uniformScratch[4] = animateEnabled && hasImageFrame ? stepPulse : 0
    uniformScratch[5] = effectiveDecodeMix
    uniformScratch[6] = darkModeEnabled ? 1 : 0
    uniformScratch[7] = themeStyleCode(activeThemeStyle)
    // p2: texelW, texelH, decodeTime, frameReveal
    uniformScratch[8] = state.texWidth > 0 ? 1 / state.texWidth : 1 / 256
    uniformScratch[9] = state.texHeight > 0 ? 1 / state.texHeight : 1 / 256
    uniformScratch[10] = animateEnabled && decodeStartMs > 0 && (decodingEnabled || handoverActive) ? Math.max(0, (nowMs - decodeStartMs) * 0.001) : 0
    uniformScratch[11] = effectiveReveal
    // p3: focalX, focalY, brushX, brushY
    uniformScratch[12] = focalX
    uniformScratch[13] = focalY
    uniformScratch[14] = brushX
    uniformScratch[15] = brushY
    // paper: rgb + brushEnergy
    uniformScratch[16] = pal.paper[0]
    uniformScratch[17] = pal.paper[1]
    uniformScratch[18] = pal.paper[2]
    uniformScratch[19] = stepPulse
    // ink: rgb + standbyProgress
    uniformScratch[20] = pal.ink[0]
    uniformScratch[21] = pal.ink[1]
    uniformScratch[22] = pal.ink[2]
    uniformScratch[23] = standbyProg
    // accent: rgb (gently harmonized with live artwork pigment) + handoverActive
    const domBlend = hasLiveDominant && hasImageFrame
      ? (activeThemeStyle === 'manga' ? 0.16 : 0.42)
      : 0
    uniformScratch[24] = pal.accent[0] + (domR - pal.accent[0]) * domBlend
    uniformScratch[25] = pal.accent[1] + (domG - pal.accent[1]) * domBlend
    uniformScratch[26] = pal.accent[2] + (domB - pal.accent[2]) * domBlend
    uniformScratch[27] = handoverActive ? 1 : 0
    // secondary: rgb + handoverFromStandby flag
    uniformScratch[28] = pal.secondary[0]
    uniformScratch[29] = pal.secondary[1]
    uniformScratch[30] = pal.secondary[2]
    uniformScratch[31] = handoverFromStandby ? 1 : 0
    // tone: early-step stabilization gain rgb + handoverMix
    uniformScratch[32] = toneGainR
    uniformScratch[33] = toneGainG
    uniformScratch[34] = toneGainB
    uniformScratch[35] = handoverActive ? (animateEnabled ? handoverMix : 1) : 0

    state.device.queue.writeBuffer(state.uniformBuffer, 0, uniformScratch)
    const bindGroup = state.activeSlot === 1 ? state.bindGroupAB : state.bindGroupBA
    const encoder = state.device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: state.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: pal.paper[0], g: pal.paper[1], b: pal.paper[2], a: 1 },
        },
      ],
    })
    pass.setPipeline(state.pipeline)
    pass.setBindGroup(0, bindGroup)
    pass.draw(3)
    pass.end()
    state.device.queue.submit([encoder.finish()])
  }

  function drawCanvas2dPass(nowMs = performance.now()): void {
    const ctx = ctx2d
    if (!ctx) return
    const w = canvas.width
    const h = canvas.height
    if (w <= 0 || h <= 0) return
    const pal = currentPalette()

    if (!has2dFrame) {
      if (!standbyActive) return
      ctx.fillStyle = rgbTupleCss(pal.paper)
      ctx.fillRect(0, 0, w, h)
      const elapsed = animateEnabled ? (nowMs - startedAtMs) * 0.001 : 0
      const cx = w * (0.5 + Math.sin(elapsed * 0.34) * 0.06)
      const cy = h * (0.44 + Math.cos(elapsed * 0.27) * 0.05)
      const rad = Math.max(w, h) * 0.56
      const wash = ctx.createRadialGradient(cx, cy, rad * 0.04, cx, cy, rad)
      wash.addColorStop(0, rgbTupleCss(pal.accent, darkModeEnabled ? 0.16 : 0.11))
      wash.addColorStop(0.55, rgbTupleCss(pal.secondary, darkModeEnabled ? 0.09 : 0.06))
      wash.addColorStop(1, rgbTupleCss(pal.paper, 0))
      ctx.fillStyle = wash
      ctx.fillRect(0, 0, w, h)
      if (activeThemeStyle === 'manga') {
        const inset = Math.round(Math.min(w, h) * 0.036)
        ctx.strokeStyle = rgbTupleCss(pal.ink, darkModeEnabled ? 0.20 : 0.14)
        ctx.lineWidth = 1
        ctx.strokeRect(inset + 0.5, inset + 0.5, w - inset * 2 - 1, h - inset * 2 - 1)
      }
      return
    }

    if (!curr2dCanvas) return
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.globalAlpha = 1
    if (handoverActive) {
      if (animateEnabled && prev2dCanvas && handoverMix < 0.999) {
        ctx.drawImage(prev2dCanvas, 0, 0, w, h)
        ctx.globalAlpha = handoverMix * handoverMix * (3 - 2 * handoverMix)
        ctx.drawImage(curr2dCanvas, 0, 0, w, h)
        ctx.globalAlpha = 1
      } else {
        ctx.drawImage(curr2dCanvas, 0, 0, w, h)
      }
      return
    }
    if (animateEnabled && prev2dCanvas && blendProgress < 0.999) {
      ctx.drawImage(prev2dCanvas, 0, 0, w, h)
      ctx.globalAlpha = blendProgress * blendProgress * (3 - 2 * blendProgress)
      ctx.drawImage(curr2dCanvas, 0, 0, w, h)
      ctx.globalAlpha = 1
    } else {
      ctx.drawImage(curr2dCanvas, 0, 0, w, h)
    }

    if (!animateEnabled) return
    if (decodingEnabled) {
      const decodeSec = decodeStartMs > 0 ? Math.max(0, (nowMs - decodeStartMs) * 0.001) : 0
      const cycle = (decodeSec * 0.31) % 1
      const pos = -0.3 + cycle * 1.6
      const grad = ctx.createLinearGradient(w * (pos - 0.2), 0, w * (pos + 0.2), h)
      grad.addColorStop(0, rgbTupleCss(pal.secondary, 0))
      grad.addColorStop(0.5, rgbTupleCss(pal.secondary, darkModeEnabled ? 0.14 : 0.12))
      grad.addColorStop(1, rgbTupleCss(pal.secondary, 0))
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, w, h)
      return
    }

    const p = effectiveVisualProgress()
    if (p >= 0.99) return
    const cx = w * focalX
    const cy = h * focalY
    const maxR = Math.max(
      Math.hypot(cx, cy),
      Math.hypot(w - cx, cy),
      Math.hypot(cx, h - cy),
      Math.hypot(w - cx, h - cy),
    )
    const waveT = Math.max(0, Math.min(1, (p - 0.03) / 0.97))
    const waveEase = Math.pow(waveT, 1.08)
    const frontR = Math.max(1, maxR * (-0.08 + 1.18 * waveEase))
    const washAlpha = Math.max(0, (1 - p / 0.99) * 0.56)
    if (washAlpha > 0.01) {
      const grad = ctx.createRadialGradient(cx, cy, Math.max(0, frontR - maxR * 0.10), cx, cy, Math.max(2, frontR + maxR * 0.10))
      grad.addColorStop(0, rgbTupleCss(pal.paper, 0))
      if (p > 0.04 && p < 0.98) {
        grad.addColorStop(0.5, rgbTupleCss(pal.accent, 0.20))
      }
      grad.addColorStop(1, rgbTupleCss(pal.paper, washAlpha))
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, w, h)
    }
  }

  function scheduleAnimLoop(): void {
    if (disposed || paused || animRaf || !animateEnabled) return
    const hasSurface = Boolean(gpu?.hasTexture || has2dFrame || standbyActive)
    if (!hasSurface) return
    // Keep the studio canvas continuously alive through standby, sampling, and VAE decode.
    animRaf = requestAnimationFrame(tickAnim)
  }

  function tickAnim(nowMs: number): void {
    animRaf = 0
    if (disposed || paused || !animateEnabled) return
    const handingOver = handoverActive && handoverMix < 0.999
    if (handingOver) {
      handoverMix = Math.min(1, (nowMs - handoverStartMs) / HANDOVER_DURATION_MS)
      if (handoverMix >= 0.999) {
        handoverMix = 1
        flushHandoverResolvers()
      }
    }
    const morphing = blendProgress < 0.999
    if (morphing) {
      blendProgress = Math.min(1, (nowMs - blendStartMs) / MORPH_DURATION_MS)
    }
    const revealing = hasImageFrame && frameReveal < 0.999
    if (revealing) {
      frameReveal = Math.min(1, (nowMs - frameRevealStartMs) / FRAME_REVEAL_DURATION_MS)
    }
    if (stepPulse > 0.005) {
      const pulseT = Math.min(1, (nowMs - stepPulseStartMs) / STEP_PULSE_DURATION_MS)
      stepPulse = pulseT >= 1 ? 0 : Math.pow(1 - pulseT, 1.65)
    } else {
      stepPulse = 0
    }
    const targetDecodeMix = decodingEnabled && !handoverActive ? 1 : 0
    if (Math.abs(targetDecodeMix - decodeMix) > 0.003) {
      decodeMix += (targetDecodeMix - decodeMix) * 0.12
    } else {
      decodeMix = targetDecodeMix
    }
    const progressDelta = targetProgress - displayedProgress
    if (Math.abs(progressDelta) > 0.002) {
      displayedProgress += progressDelta * 0.14
    } else {
      displayedProgress = targetProgress
    }
    focalX += (targetFocalX - focalX) * 0.09
    focalY += (targetFocalY - focalY) * 0.09
    brushX += (targetBrushX - brushX) * 0.11
    brushY += (targetBrushY - brushY) * 0.11
    toneGainR += (targetToneGainR - toneGainR) * 0.18
    toneGainG += (targetToneGainG - toneGainG) * 0.18
    toneGainB += (targetToneGainB - toneGainB) * 0.18

    // Keep active morphs, reveals & handover silky at 60fps; stop ticking once handover settled.
    if (handingOver || morphing || revealing || stepPulse > 0.05 || (!handoverActive && nowMs - lastFramePaintMs >= 32)) {
      lastFramePaintMs = nowMs
      if (gpu?.hasTexture) {
        try {
          drawGpuPass(gpu, nowMs)
        } catch {
          destroyGpu()
        }
      } else if (has2dFrame || standbyActive) {
        drawCanvas2dPass(nowMs)
      }
    }
    if (handoverActive && handoverMix >= 0.999) {
      flushHandoverResolvers()
      return
    }
    scheduleAnimLoop()
  }

  function syncDisplayCanvasSize(): boolean {
    const aspect = sourceWidth > 0 && sourceHeight > 0
      ? sourceWidth / sourceHeight
      : (standbyAspect > 0 ? standbyAspect : 1)
    if (!Number.isFinite(aspect) || aspect <= 0) return false
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
    const rect = canvas.getBoundingClientRect()
    const cssLong = Math.max(rect.width, rect.height)
    const desiredLong = cssLong > 8
      ? Math.min(MAX_DISPLAY_DIM, Math.max(MIN_DISPLAY_DIM, Math.round(cssLong * dpr)))
      : Math.min(MAX_DISPLAY_DIM, Math.max(MIN_DISPLAY_DIM, Math.max(sourceWidth, sourceHeight, MIN_DISPLAY_DIM)))
    let displayW: number
    let displayH: number
    if (aspect >= 1) {
      displayW = desiredLong
      displayH = Math.max(1, Math.round(desiredLong / aspect))
    } else {
      displayH = desiredLong
      displayW = Math.max(1, Math.round(desiredLong * aspect))
    }
    if (canvas.width === displayW && canvas.height === displayH) return false
    canvas.width = displayW
    canvas.height = displayH
    return true
  }

  function syncCanvasSize(width: number, height: number): void {
    sourceWidth = width
    sourceHeight = height
    if (height > 0) standbyAspect = width / height
    syncDisplayCanvasSize()
    options.onDimensions?.(width, height)
  }

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (disposed || paused || (!hasImageFrame && !standbyActive)) return
      if (!syncDisplayCanvasSize()) return
      const now = performance.now()
      if (gpu?.hasTexture) {
        try {
          drawGpuPass(gpu, now)
        } catch {
          destroyGpu()
        }
      } else if (has2dFrame || standbyActive) {
        drawCanvas2dPass(now)
      }
    })
    resizeObserver.observe(canvas)
  }

  function anchorFirstFrameProgress(progressVal: number): void {
    if (firstFrameProgress !== null) return
    firstFrameProgress = Math.max(0.04, Math.min(0.48, progressVal))
    if (displayedProgress < firstFrameProgress) displayedProgress = firstFrameProgress
  }

  function beginFrameTransition(hasPreviousImage: boolean, isFinalFrame = false): void {
    const now = performance.now()
    if (isFinalFrame) {
      handoverActive = true
      handoverFromStandby = !hasPreviousImage
      handoverStartMs = now
      handoverMix = animateEnabled ? 0 : 1
      frameReveal = 1
      blendProgress = 1
      stepPulse = 0
      if (!animateEnabled) {
        decodeMix = 0
        displayedProgress = 1
      }
      targetProgress = 1
      hasImageFrame = true
      standbyActive = false
      lastFramePaintMs = now
      if (handoverMix >= 0.999) flushHandoverResolvers()
      return
    }
    if (!hasPreviousImage) {
      if (hasKnownProgress) {
        anchorFirstFrameProgress(targetProgress)
      }
      frameReveal = animateEnabled ? 0 : 1
      frameRevealStartMs = now
      blendProgress = 1
      stepPulse = animateEnabled ? 0.82 : 0
      stepPulseStartMs = now
    } else if (animateEnabled) {
      frameReveal = 1
      blendProgress = 0
      blendStartMs = now
      stepPulse = 1
      stepPulseStartMs = now
    } else {
      frameReveal = 1
      blendProgress = 1
      stepPulse = 0
    }
    hasImageFrame = true
    standbyActive = false
    lastFramePaintMs = now
  }

  function resetSessionVisuals(): void {
    has2dFrame = false
    hasImageFrame = false
    frameReveal = 0
    stepPulse = 0
    blendProgress = 1
    decodeMix = 0
    decodeStartMs = 0
    hasKnownProgress = false
    targetProgress = 0
    displayedProgress = 0
    firstFrameProgress = null
    prevMiniPixels = null
    focalX = targetFocalX = 0.50
    focalY = targetFocalY = 0.42
    brushX = targetBrushX = 0.50
    brushY = targetBrushY = 0.42
    hasToneEma = false
    emaR = emaG = emaB = 0.5
    toneGainR = toneGainG = toneGainB = 1
    targetToneGainR = targetToneGainG = targetToneGainB = 1
    hasLiveDominant = false
    domR = domG = domB = 0.5
    handoverActive = false
    handoverFromStandby = false
    handoverMix = 0
    handoverStartMs = 0
    flushHandoverResolvers()
    options.onDominantColor?.(null)
    sourceWidth = 0
    sourceHeight = 0
  }

  async function renderStandbySurface(aspect: number): Promise<boolean> {
    if (disposed) return false
    standbyAspect = aspect > 0 && Number.isFinite(aspect) ? aspect : 1
    standbyActive = !hasImageFrame
    syncDisplayCanvasSize()
    const gpuState = await initWebGpu()
    if (disposed) return false
    if (hasImageFrame) return true
    if (gpuState) {
      try {
        ensurePlaceholderGpuTexture(gpuState)
        drawGpuPass(gpuState, performance.now())
        scheduleAnimLoop()
        return true
      } catch {
        destroyGpu()
      }
    }
    const ctx = ensureCanvas2d()
    if (!ctx) return false
    drawCanvas2dPass(performance.now())
    scheduleAnimLoop()
    return true
  }

  function waitForHandoverSettle(timeoutMs = HANDOVER_DURATION_MS + 180): Promise<void> {
    if (!handoverActive || handoverMix >= 0.999 || !animateEnabled || disposed) {
      return Promise.resolve()
    }
    return new Promise<void>(resolve => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      handoverResolvers.push(finish)
    })
  }

  return {
    get backend() {
      return currentBackend
    },

    get hasFinalFrame() {
      return handoverActive
    },

    setEffectState(state: SamplerPreviewEffectState): void {
      if (disposed || paused) return
      if (typeof state.animate === 'boolean') {
        animateEnabled = state.animate
        if (!animateEnabled) {
          stopAnimLoop()
          blendProgress = 1
          stepPulse = 0
          decodeMix = decodingEnabled ? 1 : 0
          if (hasImageFrame) frameReveal = 1
          displayedProgress = targetProgress
        }
      }
      if (typeof state.decoding === 'boolean') {
        if (state.decoding && !decodingEnabled) {
          decodeStartMs = performance.now()
        } else if (!state.decoding) {
          decodeStartMs = 0
        }
        decodingEnabled = state.decoding
        if (!animateEnabled) decodeMix = decodingEnabled ? 1 : 0
      }
      if (typeof state.darkMode === 'boolean') {
        darkModeEnabled = state.darkMode
      }
      if (state.themeStyle) {
        activeThemeStyle = state.themeStyle
      }
      if (state.palette) {
        activePalette = state.palette
        hasCustomPalette = true
      }
      if (typeof state.progress === 'number' && Number.isFinite(state.progress)) {
        const clamped = Math.max(0, Math.min(1, state.progress))
        hasKnownProgress = true
        targetProgress = clamped
        if (hasImageFrame && firstFrameProgress === null) {
          anchorFirstFrameProgress(clamped)
        }
        if (!animateEnabled) displayedProgress = clamped
      } else if (state.progress === null && decodingEnabled) {
        targetProgress = 1
        if (!animateEnabled) displayedProgress = 1
      }
      const now = performance.now()
      if (gpu?.hasTexture && (hasImageFrame || standbyActive)) {
        try {
          drawGpuPass(gpu, now)
        } catch {
          destroyGpu()
        }
      } else if (has2dFrame || standbyActive) {
        drawCanvas2dPass(now)
      }
      scheduleAnimLoop()
    },

    renderStandby(aspect: number): Promise<boolean> {
      return renderStandbySurface(aspect)
    },

    resetStandby(aspect: number): Promise<boolean> {
      resetSessionVisuals()
      standbyActive = true
      return renderStandbySurface(aspect)
    },

    async renderShmFrame(payload: Uint8Array, header: ShmDecodedHeader): Promise<boolean> {
      if (disposed || payload.byteLength === 0) return false
      const isFinalFrame = (header.flags & SHM_FLAG_FINAL_FRAME) !== 0
      const gpuState = await initWebGpu()
      if (disposed) return false

      if (header.payloadFormat === SHM_FORMAT_RGBA8) {
        const width = header.width
        const height = header.height
        const stride = header.stride || width * 4
        if (width === 0 || height === 0 || stride < width * 4 || payload.byteLength < stride * height) {
          return false
        }
        syncCanvasSize(width, height)
        paintAmbientFromRgbaBuffer(payload, width, height, stride, isFinalFrame)
        if (gpuState) {
          try {
            const { target, nextSlot, hadPrev } = prepareTargetSlot(gpuState, width, height)
            const view = new Uint8Array(payload.buffer as ArrayBuffer, payload.byteOffset, payload.byteLength)
            if (isFinalFrame) {
              if (!hadPrev) {
                gpuState.activeSlot = 0
                gpuState.device.queue.writeTexture({ texture: gpuState.texA! }, view, { bytesPerRow: stride, rowsPerImage: height }, { width, height })
                gpuState.device.queue.writeTexture({ texture: gpuState.texB! }, view, { bytesPerRow: stride, rowsPerImage: height }, { width, height })
                gpuState.hasTexture = true
              } else {
                gpuState.activeSlot = nextSlot
                gpuState.device.queue.writeTexture({ texture: target }, view, { bytesPerRow: stride, rowsPerImage: height }, { width, height })
              }
            } else {
              const rawTex = ensureRawUploadTexture(gpuState, width, height)
              gpuState.device.queue.writeTexture({ texture: rawTex }, view, { bytesPerRow: stride, rowsPerImage: height }, { width, height })
              if (!hadPrev) {
                gpuState.activeSlot = 0
                runDespecklePass(gpuState, [gpuState.texA!, gpuState.texB!])
                gpuState.hasTexture = true
              } else {
                gpuState.activeSlot = nextSlot
                runDespecklePass(gpuState, [target])
              }
            }
            beginFrameTransition(hadPrev, isFinalFrame)
            drawGpuPass(gpuState, performance.now())
            scheduleAnimLoop()
            return true
          } catch {
            destroyGpu()
          }
        }
        const ctx = ensureCanvas2d()
        if (!ctx || stride !== width * 4) return false
        const hadPrevImage = has2dFrame && Boolean(curr2dCanvas)
        if (hadPrevImage && curr2dCanvas) {
          prev2dCanvas = ensureOffscreen2d(prev2dCanvas, curr2dCanvas.width, curr2dCanvas.height)
          prev2dCanvas.getContext('2d')?.drawImage(curr2dCanvas, 0, 0)
        }
        curr2dCanvas = ensureOffscreen2d(curr2dCanvas, width, height)
        const clamped = new Uint8ClampedArray(payload.buffer as ArrayBuffer, payload.byteOffset, width * height * 4)
        curr2dCanvas.getContext('2d')?.putImageData(new ImageData(clamped, width, height), 0, 0)
        has2dFrame = true
        beginFrameTransition(hadPrevImage, isFinalFrame)
        drawCanvas2dPass(performance.now())
        scheduleAnimLoop()
        return true
      }

      if (header.payloadFormat === SHM_FORMAT_JPEG) {
        const decoded = await decodeJpegZeroCopy(payload)
        if (!decoded) return false
        try {
          if (disposed) return false
          syncCanvasSize(decoded.width, decoded.height)
          paintAmbientFromSource(decoded.source, isFinalFrame)
          if (gpuState) {
            try {
              const { target, nextSlot, hadPrev } = prepareTargetSlot(gpuState, decoded.width, decoded.height)
              if (isFinalFrame) {
                if (!hadPrev) {
                  gpuState.activeSlot = 0
                  gpuState.device.queue.copyExternalImageToTexture({ source: decoded.source }, { texture: gpuState.texA! }, [decoded.width, decoded.height])
                  gpuState.device.queue.copyExternalImageToTexture({ source: decoded.source }, { texture: gpuState.texB! }, [decoded.width, decoded.height])
                  gpuState.hasTexture = true
                } else {
                  gpuState.activeSlot = nextSlot
                  gpuState.device.queue.copyExternalImageToTexture({ source: decoded.source }, { texture: target }, [decoded.width, decoded.height])
                }
              } else {
                const rawTex = ensureRawUploadTexture(gpuState, decoded.width, decoded.height)
                gpuState.device.queue.copyExternalImageToTexture({ source: decoded.source }, { texture: rawTex }, [decoded.width, decoded.height])
                if (!hadPrev) {
                  gpuState.activeSlot = 0
                  runDespecklePass(gpuState, [gpuState.texA!, gpuState.texB!])
                  gpuState.hasTexture = true
                } else {
                  gpuState.activeSlot = nextSlot
                  runDespecklePass(gpuState, [target])
                }
              }
              beginFrameTransition(hadPrev, isFinalFrame)
              drawGpuPass(gpuState, performance.now())
              scheduleAnimLoop()
              return true
            } catch {
              destroyGpu()
            }
          }
          const ctx = ensureCanvas2d()
          if (!ctx) return false
          const hadPrevImage = has2dFrame && Boolean(curr2dCanvas)
          if (hadPrevImage && curr2dCanvas) {
            prev2dCanvas = ensureOffscreen2d(prev2dCanvas, curr2dCanvas.width, curr2dCanvas.height)
            prev2dCanvas.getContext('2d')?.drawImage(curr2dCanvas, 0, 0)
          }
          curr2dCanvas = ensureOffscreen2d(curr2dCanvas, decoded.width, decoded.height)
          curr2dCanvas.getContext('2d')?.drawImage(decoded.source, 0, 0, decoded.width, decoded.height)
          has2dFrame = true
          beginFrameTransition(hadPrevImage, isFinalFrame)
          drawCanvas2dPass(performance.now())
          scheduleAnimLoop()
          return true
        } finally {
          decoded.close()
        }
      }

      return false
    },

    async renderImageUrl(url: string): Promise<boolean> {
      if (disposed || !url) return false
      const img = new Image()
      img.decoding = 'async'
      img.src = url
      try {
        await img.decode()
      } catch {
        if (!img.complete || img.naturalWidth <= 0) return false
      }
      if (disposed || img.naturalWidth <= 0 || img.naturalHeight <= 0) return false
      const width = img.naturalWidth
      const height = img.naturalHeight
      const gpuState = await initWebGpu()
      if (disposed) return false
      syncCanvasSize(width, height)
      paintAmbientFromSource(img)
      if (gpuState) {
        try {
          const { target, nextSlot, hadPrev } = prepareTargetSlot(gpuState, width, height)
          const rawTex = ensureRawUploadTexture(gpuState, width, height)
          gpuState.device.queue.copyExternalImageToTexture({ source: img }, { texture: rawTex }, [width, height])
          if (!hadPrev) {
            gpuState.activeSlot = 0
            runDespecklePass(gpuState, [gpuState.texA!, gpuState.texB!])
            gpuState.hasTexture = true
          } else {
            gpuState.activeSlot = nextSlot
            runDespecklePass(gpuState, [target])
          }
          beginFrameTransition(hadPrev)
          drawGpuPass(gpuState, performance.now())
          scheduleAnimLoop()
          return true
        } catch {
          destroyGpu()
        }
      }
      const ctx = ensureCanvas2d()
      if (!ctx) return false
      try {
        const hadPrevImage = has2dFrame && Boolean(curr2dCanvas)
        if (hadPrevImage && curr2dCanvas) {
          prev2dCanvas = ensureOffscreen2d(prev2dCanvas, curr2dCanvas.width, curr2dCanvas.height)
          prev2dCanvas.getContext('2d')?.drawImage(curr2dCanvas, 0, 0)
        }
        curr2dCanvas = ensureOffscreen2d(curr2dCanvas, width, height)
        curr2dCanvas.getContext('2d')?.drawImage(img, 0, 0, width, height)
        has2dFrame = true
        beginFrameTransition(hadPrevImage)
        drawCanvas2dPass(performance.now())
        scheduleAnimLoop()
        return true
      } catch {
        return false
      }
    },

    async handoverFinalImage(source: HTMLImageElement): Promise<boolean> {
      if (disposed || (!hasImageFrame && !standbyActive)) return false
      if (!animateEnabled) return false
      // If a pre-PNG SHM final frame is already active, let its optical rack-focus
      // settle complete without restarting a second morph.
      if (handoverActive) {
        await waitForHandoverSettle()
        return !disposed
      }
      const width = source.naturalWidth
      const height = source.naturalHeight
      if (width <= 0 || height <= 0) return false
      const gpuState = await initWebGpu()
      if (disposed) return false
      syncCanvasSize(width, height)
      paintAmbientFromSource(source, true)
      if (gpuState) {
        try {
          const { target, nextSlot, hadPrev } = prepareTargetSlot(gpuState, width, height)
          if (!hadPrev) {
            gpuState.activeSlot = 0
            gpuState.device.queue.copyExternalImageToTexture({ source }, { texture: gpuState.texA! }, [width, height])
            gpuState.device.queue.copyExternalImageToTexture({ source }, { texture: gpuState.texB! }, [width, height])
            gpuState.hasTexture = true
          } else {
            gpuState.activeSlot = nextSlot
            gpuState.device.queue.copyExternalImageToTexture({ source }, { texture: target }, [width, height])
          }
          beginFrameTransition(hadPrev, true)
          drawGpuPass(gpuState, performance.now())
          scheduleAnimLoop()
          await waitForHandoverSettle()
          return !disposed
        } catch {
          destroyGpu()
        }
      }
      const ctx = ensureCanvas2d()
      if (!ctx) return false
      try {
        const hadPrevImage = has2dFrame && Boolean(curr2dCanvas)
        if (hadPrevImage && curr2dCanvas) {
          prev2dCanvas = ensureOffscreen2d(prev2dCanvas, curr2dCanvas.width, curr2dCanvas.height)
          prev2dCanvas.getContext('2d')?.drawImage(curr2dCanvas, 0, 0)
        }
        curr2dCanvas = ensureOffscreen2d(curr2dCanvas, width, height)
        curr2dCanvas.getContext('2d')?.drawImage(source, 0, 0, width, height)
        has2dFrame = true
        beginFrameTransition(hadPrevImage, true)
        drawCanvas2dPass(performance.now())
        scheduleAnimLoop()
        await waitForHandoverSettle()
        return !disposed
      } catch {
        return false
      }
    },

    pause(): void {
      if (disposed || paused) return
      paused = true
      stopAnimLoop()
      resizeObserver?.disconnect()
      resizeObserver = null
      flushHandoverResolvers()
    },

    clear(): void {
      stopAnimLoop()
      resetSessionVisuals()
      standbyActive = false
      if (gpu) gpu.hasTexture = false
      if (ctx2d && canvas.width > 0 && canvas.height > 0) {
        ctx2d.clearRect(0, 0, canvas.width, canvas.height)
      }
      const ambientTarget = options.getAmbientCanvas?.()
      if (ambientCtx && ambientTarget) {
        ambientCtx.clearRect(0, 0, ambientTarget.width, ambientTarget.height)
      }
      canvas.width = 0
      canvas.height = 0
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      stopAnimLoop()
      resizeObserver?.disconnect()
      resizeObserver = null
      destroyGpu()
      ctx2d = null
      prev2dCanvas = null
      curr2dCanvas = null
      ambientCtx = null
      ambientCanvasBound = null
      scratchAmbientCanvas = null
      scratchAmbientCtx = null
      resetSessionVisuals()
      standbyActive = false
      canvas.width = 0
      canvas.height = 0
      currentBackend = 'uninitialized'
    },
  }
}
