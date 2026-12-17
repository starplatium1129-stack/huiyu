import type { SamplerPreviewOptions } from './types.ts'
import type { PreviewMotion } from './motion.ts'
import { rgbTupleCss } from './palette.ts'

const AMBIENT_SIZE = 24

export type PreviewPigment = Pick<PreviewFrameAnalysis,
  | 'focalX' | 'focalY' | 'brushX' | 'brushY' | 'toneGainR' | 'toneGainG' | 'toneGainB'
  | 'hasLiveDominant' | 'domR' | 'domG' | 'domB'>

export class PreviewFrameAnalysis {
  private readonly options: SamplerPreviewOptions
  private readonly motion: PreviewMotion
  private readonly isDisposed: () => boolean

  constructor(options: SamplerPreviewOptions, motion: PreviewMotion, isDisposed: () => boolean) {
    this.options = options
    this.motion = motion
    this.isDisposed = isDisposed
  }

  private ambientCtx: CanvasRenderingContext2D | null = null
  private scratchAmbientCanvas: HTMLCanvasElement | null = null
  private scratchAmbientCtx: CanvasRenderingContext2D | null = null
  private prevMiniPixels: Uint8ClampedArray | null = null
  // Dynamic subject focal centroid & live painterly brush-focus state.
  focalX = 0.50
  focalY = 0.42
  private targetFocalX = 0.50
  private targetFocalY = 0.42
  brushX = 0.50
  brushY = 0.42
  private targetBrushX = 0.50
  private targetBrushY = 0.42

  // Early-step exposure & white-balance stabilization + live dominant pigment harmony.
  private hasToneEma = false
  private emaR = 0.5
  private emaG = 0.5
  private emaB = 0.5
  toneGainR = 1
  toneGainG = 1
  toneGainB = 1
  private targetToneGainR = 1
  private targetToneGainG = 1
  private targetToneGainB = 1
  hasLiveDominant = false
  domR = 0.5
  domG = 0.5
  domB = 0.5
  private ambientCanvasBound: HTMLCanvasElement | null = null
  private ambientRgbaScratch: ImageData | null = null

  private analyzeMiniFrame(data: Uint8ClampedArray, isFinalFrame = false): void {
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
        if (this.prevMiniPixels) {
          const dr = (data[idx]! - this.prevMiniPixels[idx]!) / 255
          const dg = (data[idx + 1]! - this.prevMiniPixels[idx + 1]!) / 255
          const db = (data[idx + 2]! - this.prevMiniPixels[idx + 2]!) / 255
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
        this.targetToneGainR = 1
        this.targetToneGainG = 1
        this.targetToneGainB = 1
        this.toneGainR = 1
        this.toneGainG = 1
        this.toneGainB = 1
      } else if (!this.hasToneEma) {
        this.emaR = mr
        this.emaG = mg
        this.emaB = mb
        this.hasToneEma = true
        this.targetToneGainR = 1
        this.targetToneGainG = 1
        this.targetToneGainB = 1
      } else {
        const visualP = this.motion.effectiveVisualProgress()
        const stabStrength = Math.max(0, Math.min(1, 1 - (visualP - 0.12) / 0.58)) * 0.65
        const clampGain = (ema: number, cur: number) => {
          const ratio = (ema + 0.04) / (cur + 0.04)
          return Math.max(0.84, Math.min(1.18, 1 + (ratio - 1) * stabStrength))
        }
        this.targetToneGainR = clampGain(this.emaR, mr)
        this.targetToneGainG = clampGain(this.emaG, mg)
        this.targetToneGainB = clampGain(this.emaB, mb)
        this.emaR += (mr - this.emaR) * 0.34
        this.emaG += (mg - this.emaG) * 0.34
        this.emaB += (mb - this.emaB) * 0.34
      }
    }

    if (domW > 0.015) {
      let dr = domSumR / domW
      let dg = domSumG / domW
      let db = domSumB / domW
      const lum = dr * 0.299 + dg * 0.587 + db * 0.114
      const minLum = this.motion.darkModeEnabled ? 0.52 : 0.28
      const maxLum = this.motion.darkModeEnabled ? 0.80 : 0.58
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
      if (!this.hasLiveDominant) {
        this.domR = dr
        this.domG = dg
        this.domB = db
        this.hasLiveDominant = true
      } else {
        this.domR += (dr - this.domR) * 0.36
        this.domG += (dg - this.domG) * 0.36
        this.domB += (db - this.domB) * 0.36
      }
      this.options.onDominantColor?.(rgbTupleCss([this.domR, this.domG, this.domB]))
    }

    if (focalW > 0.0005) {
      this.targetFocalX = Math.max(0.24, Math.min(0.76, focalSumX / focalW))
      this.targetFocalY = Math.max(0.24, Math.min(0.68, focalSumY / focalW))
      if (!this.prevMiniPixels) {
        this.focalX = this.targetFocalX
        this.focalY = this.targetFocalY
        this.brushX = this.targetFocalX
        this.brushY = this.targetFocalY
        this.targetBrushX = this.targetFocalX
        this.targetBrushY = this.targetFocalY
      }
    }
    if (deltaW > 0.0004) {
      this.targetBrushX = Math.max(0.14, Math.min(0.86, deltaSumX / deltaW))
      this.targetBrushY = Math.max(0.14, Math.min(0.86, deltaSumY / deltaW))
    }

    if (!this.prevMiniPixels || this.prevMiniPixels.length !== data.length) {
      this.prevMiniPixels = new Uint8ClampedArray(data.length)
    }
    this.prevMiniPixels.set(data)
  }

  paintAmbientFromRgbaBuffer(
    src: Uint8Array,
    width: number,
    height: number,
    stride: number,
    isFinalFrame = false,
  ): void {
    if (this.isDisposed() || width <= 0 || height <= 0) return
    const n = AMBIENT_SIZE
    if (!this.ambientRgbaScratch) {
      this.ambientRgbaScratch = new ImageData(n, n)
    }
    const dst = this.ambientRgbaScratch.data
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
    const target = this.options.getAmbientCanvas?.()
    if (target) {
      if (this.ambientCanvasBound !== target) {
        this.ambientCanvasBound = target
        this.ambientCtx = target.getContext('2d', { alpha: false, willReadFrequently: true })
      }
      if (target.width !== n) target.width = n
      if (target.height !== n) target.height = n
      this.ambientCtx?.putImageData(this.ambientRgbaScratch, 0, 0)
    }
    this.analyzeMiniFrame(dst, isFinalFrame)
  }

  paintAmbientFromSource(source: CanvasImageSource, isFinalFrame = false): void {
    if (this.isDisposed()) return
    const target = this.options.getAmbientCanvas?.()
    let analysisCtx: CanvasRenderingContext2D | null = null
    if (target) {
      if (this.ambientCanvasBound !== target) {
        this.ambientCanvasBound = target
        this.ambientCtx = target.getContext('2d', { alpha: false, willReadFrequently: true })
      }
      if (target.width !== AMBIENT_SIZE) target.width = AMBIENT_SIZE
      if (target.height !== AMBIENT_SIZE) target.height = AMBIENT_SIZE
      analysisCtx = this.ambientCtx
    } else {
      if (!this.scratchAmbientCanvas) {
        this.scratchAmbientCanvas = document.createElement('canvas')
        this.scratchAmbientCanvas.width = AMBIENT_SIZE
        this.scratchAmbientCanvas.height = AMBIENT_SIZE
        this.scratchAmbientCtx = this.scratchAmbientCanvas.getContext('2d', { alpha: false, willReadFrequently: true })
      }
      analysisCtx = this.scratchAmbientCtx
    }
    if (!analysisCtx) return
    try {
      analysisCtx.drawImage(source, 0, 0, AMBIENT_SIZE, AMBIENT_SIZE)
      const mini = analysisCtx.getImageData(0, 0, AMBIENT_SIZE, AMBIENT_SIZE)
      this.analyzeMiniFrame(mini.data, isFinalFrame)
    } catch {
      // Ambient glow & focal tracking are purely decorative.
    }
  }

  advance(): void {
    this.focalX += (this.targetFocalX - this.focalX) * 0.09
    this.focalY += (this.targetFocalY - this.focalY) * 0.09
    this.brushX += (this.targetBrushX - this.brushX) * 0.11
    this.brushY += (this.targetBrushY - this.brushY) * 0.11
    this.toneGainR += (this.targetToneGainR - this.toneGainR) * 0.18
    this.toneGainG += (this.targetToneGainG - this.toneGainG) * 0.18
    this.toneGainB += (this.targetToneGainB - this.toneGainB) * 0.18
  }

  reset(): void {
    this.prevMiniPixels = null
    this.focalX = this.targetFocalX = 0.50
    this.focalY = this.targetFocalY = 0.42
    this.brushX = this.targetBrushX = 0.50
    this.brushY = this.targetBrushY = 0.42
    this.hasToneEma = false
    this.emaR = this.emaG = this.emaB = 0.5
    this.toneGainR = this.toneGainG = this.toneGainB = 1
    this.targetToneGainR = this.targetToneGainG = this.targetToneGainB = 1
    this.hasLiveDominant = false
    this.domR = this.domG = this.domB = 0.5
  }

  clearCanvas(): void {
    const ambientTarget = this.options.getAmbientCanvas?.()
    if (this.ambientCtx && ambientTarget) {
      this.ambientCtx.clearRect(0, 0, ambientTarget.width, ambientTarget.height)
    }
  }

  dispose(): void {
    this.ambientRgbaScratch = null
    this.ambientCtx = null
    this.ambientCanvasBound = null
    this.scratchAmbientCanvas = null
    this.scratchAmbientCtx = null
  }
}
