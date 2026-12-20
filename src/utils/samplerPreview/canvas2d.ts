import type { PreviewMotion } from './motion.ts'
import type { PreviewPigment } from './frameAnalysis.ts'
import { rgbTupleCss } from './palette.ts'

function ensureOffscreen2d(existing: HTMLCanvasElement | null, width: number, height: number): HTMLCanvasElement {
  const surface = existing ?? document.createElement('canvas')
  if (surface.width !== width) surface.width = width
  if (surface.height !== height) surface.height = height
  return surface
}

export function createPreviewCanvas2d(
  canvas: HTMLCanvasElement, motion: PreviewMotion, pigment: PreviewPigment,
  isDisposed: () => boolean, onReady: () => void,
) {
  let ctx2d: CanvasRenderingContext2D | null = null
  let prev2dCanvas: HTMLCanvasElement | null = null
  let curr2dCanvas: HTMLCanvasElement | null = null
  let has2dFrame = false

  function ensureCanvas2d(): CanvasRenderingContext2D | null {
    if (isDisposed()) return null
    if (!ctx2d) {
      ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true })
      if (ctx2d) onReady()
    }
    return ctx2d
  }

  function upload(width: number, height: number, paint: (ctx: CanvasRenderingContext2D) => void): boolean {
    const hadPrevious = has2dFrame && Boolean(curr2dCanvas)
    if (hadPrevious && curr2dCanvas) {
      prev2dCanvas = ensureOffscreen2d(prev2dCanvas, curr2dCanvas.width, curr2dCanvas.height)
      prev2dCanvas.getContext('2d')?.drawImage(curr2dCanvas, 0, 0)
    }
    curr2dCanvas = ensureOffscreen2d(curr2dCanvas, width, height)
    const target = curr2dCanvas.getContext('2d')
    if (target) paint(target)
    has2dFrame = true
    return hadPrevious
  }

  function drawCanvas2dPass(nowMs = performance.now()): void {
    const ctx = ctx2d
    if (!ctx) return
    const w = canvas.width
    const h = canvas.height
    if (w <= 0 || h <= 0) return
    const pal = motion.currentPalette()

    if (!has2dFrame) {
      if (!motion.standbyActive) return
      ctx.fillStyle = rgbTupleCss(pal.paper)
      ctx.fillRect(0, 0, w, h)
      const elapsed = motion.animateEnabled ? (nowMs - motion.startedAtMs) * 0.001 : 0
      const cx = w * (0.5 + Math.sin(elapsed * 0.34) * 0.06)
      const cy = h * (0.44 + Math.cos(elapsed * 0.27) * 0.05)
      const rad = Math.max(w, h) * 0.56
      const wash = ctx.createRadialGradient(cx, cy, rad * 0.04, cx, cy, rad)
      wash.addColorStop(0, rgbTupleCss(pal.accent, motion.darkModeEnabled ? 0.16 : 0.11))
      wash.addColorStop(0.55, rgbTupleCss(pal.secondary, motion.darkModeEnabled ? 0.09 : 0.06))
      wash.addColorStop(1, rgbTupleCss(pal.paper, 0))
      ctx.fillStyle = wash
      ctx.fillRect(0, 0, w, h)
      if (motion.activeThemeStyle === 'manga') {
        const inset = Math.round(Math.min(w, h) * 0.036)
        ctx.strokeStyle = rgbTupleCss(pal.ink, motion.darkModeEnabled ? 0.20 : 0.14)
        ctx.lineWidth = 1
        ctx.strokeRect(inset + 0.5, inset + 0.5, w - inset * 2 - 1, h - inset * 2 - 1)
      }
      return
    }

    if (!curr2dCanvas) return
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.globalAlpha = 1
    if (motion.handoverActive) {
      if (motion.animateEnabled && prev2dCanvas && motion.handoverMix < 0.999) {
        ctx.drawImage(prev2dCanvas, 0, 0, w, h)
        ctx.globalAlpha = motion.handoverMix * motion.handoverMix * (3 - 2 * motion.handoverMix)
        ctx.drawImage(curr2dCanvas, 0, 0, w, h)
        ctx.globalAlpha = 1
      } else {
        ctx.drawImage(curr2dCanvas, 0, 0, w, h)
      }
      return
    }
    if (motion.animateEnabled && prev2dCanvas && motion.blendProgress < 0.999) {
      ctx.drawImage(prev2dCanvas, 0, 0, w, h)
      ctx.globalAlpha = motion.blendProgress * motion.blendProgress * (3 - 2 * motion.blendProgress)
      ctx.drawImage(curr2dCanvas, 0, 0, w, h)
      ctx.globalAlpha = 1
    } else {
      ctx.drawImage(curr2dCanvas, 0, 0, w, h)
    }

    if (!motion.animateEnabled) return
    if (motion.decodingEnabled) {
      const decodeSec = motion.decodeStartMs > 0 ? Math.max(0, (nowMs - motion.decodeStartMs) * 0.001) : 0
      const cycle = (decodeSec * 0.31) % 1
      const pos = -0.3 + cycle * 1.6
      const grad = ctx.createLinearGradient(w * (pos - 0.2), 0, w * (pos + 0.2), h)
      grad.addColorStop(0, rgbTupleCss(pal.secondary, 0))
      grad.addColorStop(0.5, rgbTupleCss(pal.secondary, motion.darkModeEnabled ? 0.14 : 0.12))
      grad.addColorStop(1, rgbTupleCss(pal.secondary, 0))
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, w, h)
      return
    }

    const p = motion.effectiveVisualProgress()
    if (p >= 0.99) return
    const cx = w * pigment.focalX
    const cy = h * pigment.focalY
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

  return {
    ensure: ensureCanvas2d, upload, draw: drawCanvas2dPass,
    get hasFrame() { return has2dFrame },
    resetFrame() { has2dFrame = false },
    clearCanvas() {
      if (ctx2d && canvas.width > 0 && canvas.height > 0) ctx2d.clearRect(0, 0, canvas.width, canvas.height)
    },
    dispose() {
      // Return both full-size backing stores now rather than waiting for GC.
      if (prev2dCanvas) prev2dCanvas.width = prev2dCanvas.height = 0
      if (curr2dCanvas) curr2dCanvas.width = curr2dCanvas.height = 0
      ctx2d = null
      prev2dCanvas = null
      curr2dCanvas = null
    },
  }
}
