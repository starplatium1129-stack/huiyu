import { IkiMotion, IkiPlayer } from '@ikijs/engine'
import { loadIkiModel, StandardParameter } from '@ikijs/format'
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
  const loadResult = await player.load(model)
  if (loadResult.superseded) {
    player.destroy()
    throw new Error('模型加载已被新请求中断。')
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
  let rafId = 0
  let lastTick = 0
  let lastCapture = 0

  function resize() {
    const rect = host.getBoundingClientRect()
    const dpr = Math.min(window.devicePixelRatio || 1, onBattery ? 1.5 : 2)
    const w = Math.max(64, Math.round(rect.width * dpr))
    const h = Math.max(64, Math.round(rect.height * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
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
  }

  function syncLoop() {
    if (!active) return
    const shouldRun = visible && !reducedMotion
    if (shouldRun) {
      player.start()
      if (!rafId) {
        lastTick = 0
        rafId = requestAnimationFrame(tick)
      }
    } else {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      // Render one calm frame when reducedMotion is enabled while visible, then pause.
      if (visible && reducedMotion) {
        motion.update(performance.now())
        player.start()
        requestAnimationFrame(() => {
          if (active && reducedMotion) {
            player.stop()
            if (callbacks.captureFrame) callbacks.captureFrame(canvas)
          }
        })
      } else {
        player.stop()
      }
    }
  }

  const onContextLost = (event: Event) => {
    event.preventDefault()
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    player.stop()
    callbacks.onContextLost?.()
  }

  const onContextRestored = () => {
    callbacks.onContextRestored?.()
  }

  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null
  observer?.observe(host)
  resize()
  syncLoop()

  return {
    expressions,
    motions,
    setVisible(next) {
      visible = Boolean(next)
      syncLoop()
    },
    setBattery(next) {
      const changed = onBattery !== Boolean(next)
      onBattery = Boolean(next)
      if (changed) resize()
    },
    setReducedMotion(next) {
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
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      observer?.disconnect()
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      player.stop()
      player.destroy()
    },
  }
}
