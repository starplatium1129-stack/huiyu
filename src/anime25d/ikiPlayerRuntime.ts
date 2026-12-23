import { IkiMotion, IkiPlayer } from '@ikijs/engine'
import { loadIkiModel, StandardParameter } from '@ikijs/format'
import { tAnime25d } from '../i18n/anime25d'
import {
  formatIkiExpressionLabel,
  formatIkiMotionLabel,
  mapChatEmotionToIki,
} from './capabilities'
import type { Anime25DCapabilityItem, IkiRuntimeHandle } from './types'

export interface IkiRuntimeCallbacks {
  captureFrame?: (canvas: HTMLCanvasElement) => void
  onContextLost?: () => void
  onContextRestored?: () => void
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

export async function createIkiStageRuntime(
  canvas: HTMLCanvasElement,
  host: HTMLElement,
  ikiJson: string,
  callbacks: IkiRuntimeCallbacks = {},
): Promise<IkiRuntimeHandle> {
  const model = loadIkiModel(ikiJson)

  if (callbacks.captureFrame) {
    // Pre-acquire WebGL2 with preserveDrawingBuffer so desktop companion hit-test capture reads valid alpha.
    canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      stencil: true,
      antialias: true,
      preserveDrawingBuffer: true,
    })
  }

  const player = new IkiPlayer(canvas)
  const gl = canvas.getContext('webgl2')
  try {
    const loadResult = await player.load(model)
    if (loadResult.superseded) throw new Error(tAnime25d('loadSuperseded'))
    if (loadResult.failedTextures.length) throw new Error(tAnime25d('atlasLoadFailed'))
  } catch (error) {
    player.destroy()
    throw error
  }

  const motion = new IkiMotion(
    model,
    id => player.getParameter(id),
    (id, value) => player.setParameter(id, value),
  )

  const expressions: Anime25DCapabilityItem[] = (model.expressions ?? []).map(exp => ({
    id: exp.id,
    label: formatIkiExpressionLabel(exp.id),
  }))

  const motions: Anime25DCapabilityItem[] = Object.keys(model.motions ?? {})
    .filter(group => group !== 'Idle' && (model.motions?.[group]?.length ?? 0) > 0)
    .map(group => ({
      id: group,
      label: formatIkiMotionLabel(group),
    }))

  let visible = true
  let onBattery = false
  let reducedMotion = false
  let speaking = false
  let mouthTarget = 0
  let mouthSmooth = 0
  let audioLevel = 0
  let active = true
  let contextLost = false
  let rafId: number | undefined
  let singleFrameId: number | undefined
  let hasStillFrame = false
  let resolutionQuery: MediaQueryList | undefined
  let lastTick = 0
  let lastCapture = 0

  function resize() {
    if (!active || contextLost || !visible || !reducedMotion || singleFrameId !== undefined || gl?.isContextLost()) return
    const { clientWidth, clientHeight } = canvas
    if (!clientWidth || !clientHeight) return
    // Iki owns the backing store and uses the device DPR. Writing canvas size
    // here both clears a paused frame and can't cap the next Iki render.
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.floor(clientWidth * dpr))
    const h = Math.max(1, Math.floor(clientHeight * dpr))
    if (hasStillFrame && canvas.width === w && canvas.height === h) return
    // start() registers Iki's frame first. Stop its next frame before it can
    // run, leaving the current pose unchanged and capturing the new bitmap.
    drawOnce(() => {
      hasStillFrame = true
      callbacks.captureFrame?.(canvas)
    })
  }

  function drawOnce(afterDraw?: () => void) {
    if (singleFrameId !== undefined) return
    player.start()
    singleFrameId = requestAnimationFrame(() => {
      singleFrameId = undefined
      player.stop()
      if (!gl?.isContextLost()) afterDraw?.()
    })
  }

  function cancelSingleFrame() {
    if (singleFrameId === undefined) return
    cancelAnimationFrame(singleFrameId)
    singleFrameId = undefined
  }

  function watchResolution() {
    // A display or zoom change can affect DPR without resizing the host.
    if (!active || contextLost || typeof window.matchMedia !== 'function') return
    resolutionQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
    resolutionQuery.addEventListener('change', watchResolution, { once: true })
    resize()
  }

  function stopMotion() {
    if (rafId === undefined) return
    cancelAnimationFrame(rafId)
    rafId = undefined
  }

  function applyMouth(now: number) {
    const target = speaking
      ? clamp(Math.max(mouthTarget, audioLevel * 1.15), 0, 1)
      : 0
    mouthSmooth += (target - mouthSmooth) * (target > mouthSmooth ? 0.45 : 0.28)
    if (mouthSmooth < 0.005 && !speaking) mouthSmooth = 0
    if (speaking || mouthSmooth > 0) {
      player.setParameter(StandardParameter.MouthOpen, mouthSmooth)
    } else if (target === 0 && player.getParameter(StandardParameter.MouthOpen) > 0) {
      player.setParameter(StandardParameter.MouthOpen, 0)
    }
    if (callbacks.captureFrame && now - lastCapture >= 450) {
      lastCapture = now
      callbacks.captureFrame(canvas)
    }
  }

  function tick(now: number) {
    if (!active) return
    rafId = requestAnimationFrame(tick)
    const minInterval = onBattery ? 33 : 0
    if (minInterval && now - lastTick < minInterval) return
    lastTick = now
    motion.update(now)
    applyMouth(now)
    if (onBattery) drawOnce()
  }

  function syncLoop() {
    if (!active || contextLost || gl?.isContextLost()) return
    hasStillFrame = false
    if (visible && !reducedMotion) {
      cancelSingleFrame()
      // Match actual WebGL draws to the existing battery motion budget.
      if (onBattery) player.stop()
      else player.start()
      if (rafId === undefined) {
        lastTick = 0
        rafId = requestAnimationFrame(tick)
      }
    } else {
      cancelSingleFrame()
      stopMotion()
      player.stop()
      if (visible) resize()
    }
  }

  const onContextLost = (event: Event) => {
    event.preventDefault()
    contextLost = true
    cancelSingleFrame()
    stopMotion()
    player.stop()
    callbacks.onContextLost?.()
  }

  const onContextRestored = () => {
    // The host remounts the player to reload its invalidated GPU resources.
    callbacks.onContextRestored?.()
  }

  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null
  observer?.observe(host)
  watchResolution()
  window.addEventListener('resize', resize)
  syncLoop()

  return {
    expressions,
    motions,
    setVisible(next) {
      if (visible === Boolean(next)) return
      visible = Boolean(next)
      syncLoop()
    },
    setBattery(next) {
      const changed = onBattery !== Boolean(next)
      onBattery = Boolean(next)
      if (!changed) return
      if (visible && !reducedMotion) {
        // Restart the motion callback after the renderer on the normal path,
        // preserving the existing pose/render order after plugging back in.
        if (!onBattery) stopMotion()
        syncLoop()
      } else resize()
    },
    setReducedMotion(next) {
      if (reducedMotion === Boolean(next)) return
      reducedMotion = Boolean(next)
      syncLoop()
    },
    setSpeaking(next) {
      speaking = Boolean(next)
      if (!speaking) {
        mouthTarget = 0
        audioLevel = 0
      }
    },
    setMouth(value) {
      mouthTarget = clamp(Number.isFinite(value) ? value : 0, 0, 1)
    },
    setAudioLevel(level, peak = level) {
      const v = Math.max(Number.isFinite(level) ? level : 0, Number.isFinite(peak) ? peak : 0)
      audioLevel = clamp(v, 0, 1)
    },
    setEmotion(emotion) {
      const mapped = mapChatEmotionToIki(emotion)
      if (!mapped) {
        motion.stopExpression()
        return
      }
      if (!motion.playExpression(mapped)) {
        motion.stopExpression()
      }
    },
    setExpression(id) {
      if (!id) {
        motion.stopExpression()
        return true
      }
      return motion.playExpression(id)
    },
    playMotion(group) {
      if (motion.playMotion(group, 0)) return true
      // Friendly fallbacks for legacy action ids
      if (group === 'headpat') return motion.playMotion('Bounce', 0) || motion.playMotion('Nod', 0)
      if (group === 'nod') return motion.playMotion('Nod', 0)
      if (group === 'look-around') return motion.playMotion('Tilt', 0) || motion.playMotion('Shake', 0)
      return false
    },
    setGazeTarget(nx, ny) {
      // Iki EyeballY is +y up; screen coordinates are +y down.
      motion.setGazeTarget(clamp(nx, -1, 1), clamp(-ny, -1, 1))
    },
    clearGazeTarget() {
      motion.clearGazeTarget()
    },
    resize,
    destroy() {
      active = false
      cancelSingleFrame()
      stopMotion()
      observer?.disconnect()
      resolutionQuery?.removeEventListener('change', watchResolution)
      window.removeEventListener('resize', resize)
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      player.stop()
      player.destroy()
    },
  }
}
