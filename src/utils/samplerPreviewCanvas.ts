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

import { SHM_FLAG_FINAL_FRAME, SHM_FORMAT_JPEG, SHM_FORMAT_RGBA8 } from './webviewShmProtocol.ts'
import type { SamplerPreviewOptions, SamplerPreviewRenderer } from './samplerPreview/types.ts'
import { createPreviewGpuSession, ensurePlaceholderGpuTexture, uploadPreviewTexture, type GpuTextureLike, type WebGpuState } from './samplerPreview/gpuDevice.ts'
import { createPreviewCanvas2d } from './samplerPreview/canvas2d.ts'
import { drawGpuPass } from './samplerPreview/gpuPass.ts'
import { decodeJpegZeroCopy } from './samplerPreview/decodeJpeg.ts'
import { PreviewFrameAnalysis } from './samplerPreview/frameAnalysis.ts'
import { PreviewMotion } from './samplerPreview/motion.ts'

export type { PreviewThemeStyle, SamplerPreviewPalette, SamplerPreviewOptions, SamplerPreviewEffectState, SamplerPreviewRenderer } from './samplerPreview/types.ts'
export { registerDeferredPreviewDispose, flushDeferredPreviewDispose } from './samplerPreview/deferredDisposal.ts'

const MAX_DISPLAY_DIM = 1024
const MIN_DISPLAY_DIM = 480

export function createSamplerPreviewRenderer(
  canvas: HTMLCanvasElement,
  options: SamplerPreviewOptions = {},
): SamplerPreviewRenderer {
  let disposed = false
  let paused = false
  let sourceWidth = 0
  let sourceHeight = 0
  let animRaf = 0
  let resizeObserver: ResizeObserver | null = null
  let currentBackend: SamplerPreviewRenderer['backend'] = 'uninitialized'

  const isDisposed = () => disposed
  const motion = new PreviewMotion()
  const analysis = new PreviewFrameAnalysis(options, motion, isDisposed)
  const gpu = createPreviewGpuSession(canvas, isDisposed, () => { currentBackend = 'webgpu' }, destroyGpu)
  const surface = createPreviewCanvas2d(canvas, motion, analysis, isDisposed, () => { currentBackend = 'canvas2d' })

  function destroyGpu(): void {
    stopAnimLoop()
    gpu.destroy()
    if (currentBackend === 'webgpu') currentBackend = 'uninitialized'
  }

  function stopAnimLoop(): void {
    if (animRaf) {
      cancelAnimationFrame(animRaf)
      animRaf = 0
    }
  }

  function paint(nowMs: number): void {
    const state = gpu.state
    if (state?.hasTexture && (motion.hasImageFrame || motion.standbyActive)) {
      try {
        drawGpuPass(state, motion, analysis, nowMs)
      } catch {
        destroyGpu()
      }
    } else if (surface.hasFrame || motion.standbyActive) {
      surface.draw(nowMs)
    }
  }

  function scheduleAnimLoop(): void {
    if (disposed || paused || animRaf || !motion.animateEnabled) return
    if (!gpu.state?.hasTexture && !surface.hasFrame && !motion.standbyActive) return
    animRaf = requestAnimationFrame(tickAnim)
  }

  function tickAnim(nowMs: number): void {
    animRaf = 0
    if (disposed || paused || !motion.animateEnabled) return
    const repaint = motion.tick(nowMs)
    analysis.advance()
    if (repaint) paint(nowMs)
    if (motion.handoverActive && motion.handoverMix >= 0.999) {
      motion.flushHandoverResolvers()
      return
    }
    scheduleAnimLoop()
  }

  function syncDisplayCanvasSize(): boolean {
    const aspect = sourceWidth > 0 && sourceHeight > 0
      ? sourceWidth / sourceHeight
      : (motion.standbyAspect > 0 ? motion.standbyAspect : 1)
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
    if (height > 0) motion.standbyAspect = width / height
    syncDisplayCanvasSize()
    options.onDimensions?.(width, height)
  }

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (disposed || paused || (!motion.hasImageFrame && !motion.standbyActive)) return
      if (syncDisplayCanvasSize()) paint(performance.now())
    })
    resizeObserver.observe(canvas)
  }

  function resetSessionVisuals(): void {
    surface.resetFrame()
    analysis.reset()
    motion.reset()
    options.onDominantColor?.(null)
    sourceWidth = 0
    sourceHeight = 0
  }

  async function renderStandbySurface(aspect: number): Promise<boolean> {
    if (disposed) return false
    motion.standbyAspect = aspect > 0 && Number.isFinite(aspect) ? aspect : 1
    motion.standbyActive = !motion.hasImageFrame
    syncDisplayCanvasSize()
    const gpuState = await gpu.init()
    if (disposed) return false
    if (motion.hasImageFrame) return true
    if (gpuState) {
      try {
        ensurePlaceholderGpuTexture(gpuState)
        drawGpuPass(gpuState, motion, analysis, performance.now())
        scheduleAnimLoop()
        return true
      } catch {
        destroyGpu()
      }
    }
    const ctx = surface.ensure()
    if (!ctx) return false
    surface.draw(performance.now())
    scheduleAnimLoop()
    return true
  }

  function presentGpuFrame(
    state: WebGpuState | null, width: number, height: number, final: boolean,
    write: (destination: GpuTextureLike) => void,
  ): boolean {
    if (!state) return false
    try {
      const previous = uploadPreviewTexture(state, width, height, motion.hasImageFrame, final, write)
      motion.beginFrameTransition(previous, final)
      drawGpuPass(state, motion, analysis, performance.now())
      scheduleAnimLoop()
      return true
    } catch {
      destroyGpu()
      return false
    }
  }

  function presentCanvasFrame(
    width: number, height: number, final: boolean, write: (ctx: CanvasRenderingContext2D) => void,
  ): boolean {
    const previous = surface.upload(width, height, write)
    motion.beginFrameTransition(previous, final)
    surface.draw(performance.now())
    scheduleAnimLoop()
    return true
  }

  function presentImage(
    state: WebGpuState | null, source: HTMLImageElement | VideoFrame | ImageBitmap,
    width: number, height: number, final = false,
  ): boolean {
    if (state && presentGpuFrame(state, width, height, final, texture => {
      state.device.queue.copyExternalImageToTexture({ source }, { texture }, [width, height])
    })) return true
    if (!surface.ensure()) return false
    return presentCanvasFrame(width, height, final, ctx => ctx.drawImage(source, 0, 0, width, height))
  }

  return {
    get backend() { return currentBackend },
    get hasFinalFrame() { return motion.handoverActive },

    setEffectState(state) {
      if (disposed || paused) return
      motion.setEffects(state, stopAnimLoop)
      paint(performance.now())
      scheduleAnimLoop()
    },

    renderStandby: renderStandbySurface,

    resetStandby(aspect) {
      resetSessionVisuals()
      motion.standbyActive = true
      return renderStandbySurface(aspect)
    },

    async renderShmFrame(payload, header) {
      if (disposed || payload.byteLength === 0) return false
      const final = (header.flags & SHM_FLAG_FINAL_FRAME) !== 0
      const state = await gpu.init()
      if (disposed) return false

      if (header.payloadFormat === SHM_FORMAT_RGBA8) {
        const { width, height } = header
        const stride = header.stride || width * 4
        if (width === 0 || height === 0 || stride < width * 4 || payload.byteLength < stride * height) return false
        syncCanvasSize(width, height)
        analysis.paintAmbientFromRgbaBuffer(payload, width, height, stride, final)
        if (state) {
          const view = new Uint8Array(payload.buffer as ArrayBuffer, payload.byteOffset, payload.byteLength)
          if (presentGpuFrame(state, width, height, final, texture => {
            state.device.queue.writeTexture({ texture }, view, { bytesPerRow: stride, rowsPerImage: height }, { width, height })
          })) return true
        }
        if (!surface.ensure() || stride !== width * 4) return false
        return presentCanvasFrame(width, height, final, ctx => {
          const clamped = new Uint8ClampedArray(payload.buffer as ArrayBuffer, payload.byteOffset, width * height * 4)
          ctx.putImageData(new ImageData(clamped, width, height), 0, 0)
        })
      }

      if (header.payloadFormat === SHM_FORMAT_JPEG) {
        const decoded = await decodeJpegZeroCopy(payload)
        if (!decoded) return false
        try {
          if (disposed) return false
          syncCanvasSize(decoded.width, decoded.height)
          analysis.paintAmbientFromSource(decoded.source, final)
          return presentImage(state, decoded.source, decoded.width, decoded.height, final)
        } finally {
          decoded.close()
        }
      }
      return false
    },

    async renderImageUrl(url) {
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
      const state = await gpu.init()
      if (disposed) return false
      syncCanvasSize(img.naturalWidth, img.naturalHeight)
      analysis.paintAmbientFromSource(img)
      try {
        return presentImage(state, img, img.naturalWidth, img.naturalHeight)
      } catch {
        return false
      }
    },

    async handoverFinalImage(source) {
      if (disposed || (!motion.hasImageFrame && !motion.standbyActive) || !motion.animateEnabled) return false
      // A pre-PNG SHM final already started the handover. Do not restart its morph.
      if (motion.handoverActive) {
        await motion.waitForHandoverSettle(disposed)
        return !disposed
      }
      const width = source.naturalWidth
      const height = source.naturalHeight
      if (width <= 0 || height <= 0) return false
      const state = await gpu.init()
      if (disposed) return false
      syncCanvasSize(width, height)
      analysis.paintAmbientFromSource(source, true)
      try {
        if (!presentImage(state, source, width, height, true)) return false
        await motion.waitForHandoverSettle(disposed)
        return !disposed
      } catch {
        return false
      }
    },

    pause() {
      if (disposed || paused) return
      paused = true
      stopAnimLoop()
      resizeObserver?.disconnect()
      resizeObserver = null
      motion.flushHandoverResolvers()
    },

    clear() {
      stopAnimLoop()
      resetSessionVisuals()
      motion.standbyActive = false
      if (gpu.state) gpu.state.hasTexture = false
      surface.clearCanvas()
      analysis.clearCanvas()
      canvas.width = 0
      canvas.height = 0
    },

    dispose() {
      if (disposed) return
      disposed = true
      stopAnimLoop()
      resizeObserver?.disconnect()
      resizeObserver = null
      destroyGpu()
      surface.dispose()
      analysis.dispose()
      resetSessionVisuals()
      motion.standbyActive = false
      canvas.width = 0
      canvas.height = 0
      currentBackend = 'uninitialized'
    },
  }
}
