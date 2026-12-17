import type { PreviewThemeStyle, SamplerPreviewEffectState, SamplerPreviewPalette } from './types.ts'
import { DEFAULT_DARK_PALETTE, DEFAULT_LIGHT_PALETTE } from './palette.ts'

const MORPH_DURATION_MS = 260
const HANDOVER_DURATION_MS = 520
const FRAME_REVEAL_DURATION_MS = 460
const STEP_PULSE_DURATION_MS = 620

export class PreviewMotion {
  hasImageFrame = false
  standbyActive = false
  standbyAspect = 1
  hasKnownProgress = false
  private targetProgress = 0
  displayedProgress = 0
  private firstFrameProgress: number | null = null
  decodingEnabled = false
  decodeMix = 0
  decodeStartMs = 0
  darkModeEnabled = false
  activeThemeStyle: PreviewThemeStyle = 'atelier'
  private activePalette: SamplerPreviewPalette = DEFAULT_LIGHT_PALETTE
  private hasCustomPalette = false
  animateEnabled = true
  blendProgress = 1
  private blendStartMs = 0
  frameReveal = 0
  private frameRevealStartMs = 0
  stepPulse = 0
  private stepPulseStartMs = 0
  // Seamless final-frame optical focus handover state.
  handoverActive = false
  handoverFromStandby = false
  handoverMix = 0
  private handoverStartMs = 0
  private handoverResolvers: Array<() => void> = []
  private lastFramePaintMs = 0
  readonly startedAtMs = performance.now()

  flushHandoverResolvers(): void {
    if (this.handoverResolvers.length === 0) return
    const pending = this.handoverResolvers.splice(0)
    for (const resolve of pending) resolve()
  }

  currentPalette(): SamplerPreviewPalette {
    if (this.hasCustomPalette) return this.activePalette
    return this.darkModeEnabled ? DEFAULT_DARK_PALETTE : DEFAULT_LIGHT_PALETTE
  }

  effectiveVisualProgress(): number {
    if (!this.animateEnabled) return 1
    if (!this.hasImageFrame) return 0
    if (this.decodingEnabled) return 1
    const anchor = this.firstFrameProgress ?? 0.30
    const span = Math.max(0.15, 0.99 - anchor)
    return Math.max(0, Math.min(0.995, (this.displayedProgress - anchor) / span))
  }

  private anchorFirstFrameProgress(progressVal: number): void {
    if (this.firstFrameProgress !== null) return
    this.firstFrameProgress = Math.max(0.04, Math.min(0.48, progressVal))
    if (this.displayedProgress < this.firstFrameProgress) this.displayedProgress = this.firstFrameProgress
  }

  beginFrameTransition(hasPreviousImage: boolean, isFinalFrame = false): void {
    const now = performance.now()
    if (isFinalFrame) {
      this.handoverActive = true
      this.handoverFromStandby = !hasPreviousImage
      this.handoverStartMs = now
      this.handoverMix = this.animateEnabled ? 0 : 1
      this.frameReveal = 1
      this.blendProgress = 1
      this.stepPulse = 0
      if (!this.animateEnabled) {
        this.decodeMix = 0
        this.displayedProgress = 1
      }
      this.targetProgress = 1
      this.hasImageFrame = true
      this.standbyActive = false
      this.lastFramePaintMs = now
      if (this.handoverMix >= 0.999) this.flushHandoverResolvers()
      return
    }
    if (!hasPreviousImage) {
      if (this.hasKnownProgress) {
        this.anchorFirstFrameProgress(this.targetProgress)
      }
      this.frameReveal = this.animateEnabled ? 0 : 1
      this.frameRevealStartMs = now
      this.blendProgress = 1
      this.stepPulse = this.animateEnabled ? 0.82 : 0
      this.stepPulseStartMs = now
    } else if (this.animateEnabled) {
      this.frameReveal = 1
      this.blendProgress = 0
      this.blendStartMs = now
      this.stepPulse = 1
      this.stepPulseStartMs = now
    } else {
      this.frameReveal = 1
      this.blendProgress = 1
      this.stepPulse = 0
    }
    this.hasImageFrame = true
    this.standbyActive = false
    this.lastFramePaintMs = now
  }

  reset(): void {
    this.hasImageFrame = false
    this.frameReveal = 0
    this.stepPulse = 0
    this.blendProgress = 1
    this.decodeMix = 0
    this.decodeStartMs = 0
    this.hasKnownProgress = false
    this.targetProgress = 0
    this.displayedProgress = 0
    this.firstFrameProgress = null
    this.handoverActive = false
    this.handoverFromStandby = false
    this.handoverMix = 0
    this.handoverStartMs = 0
    this.flushHandoverResolvers()
  }

  /** Apply external UI state before the coordinator repaints or requests a frame. */
  setEffects(state: SamplerPreviewEffectState, stopAnimLoop: () => void): void {
    if (typeof state.animate === 'boolean') {
      this.animateEnabled = state.animate
      if (!this.animateEnabled) {
        stopAnimLoop()
        this.blendProgress = 1
        this.stepPulse = 0
        this.decodeMix = this.decodingEnabled ? 1 : 0
        if (this.hasImageFrame) this.frameReveal = 1
        this.displayedProgress = this.targetProgress
      }
    }
    if (typeof state.decoding === 'boolean') {
      if (state.decoding && !this.decodingEnabled) {
        this.decodeStartMs = performance.now()
      } else if (!state.decoding) {
        this.decodeStartMs = 0
      }
      this.decodingEnabled = state.decoding
      if (!this.animateEnabled) this.decodeMix = this.decodingEnabled ? 1 : 0
    }
    if (typeof state.darkMode === 'boolean') {
      this.darkModeEnabled = state.darkMode
    }
    if (state.themeStyle) {
      this.activeThemeStyle = state.themeStyle
    }
    if (state.palette) {
      this.activePalette = state.palette
      this.hasCustomPalette = true
    }
    if (typeof state.progress === 'number' && Number.isFinite(state.progress)) {
      const clamped = Math.max(0, Math.min(1, state.progress))
      this.hasKnownProgress = true
      this.targetProgress = clamped
      if (this.hasImageFrame && this.firstFrameProgress === null) {
        this.anchorFirstFrameProgress(clamped)
      }
      if (!this.animateEnabled) this.displayedProgress = clamped
    } else if (state.progress === null && this.decodingEnabled) {
      this.targetProgress = 1
      if (!this.animateEnabled) this.displayedProgress = 1
    }
  }

  /** Advance the clock and report whether the surface needs repainting on this tick. */
  tick(nowMs: number): boolean {
    const handingOver = this.handoverActive && this.handoverMix < 0.999
    if (handingOver) {
      this.handoverMix = Math.min(1, (nowMs - this.handoverStartMs) / HANDOVER_DURATION_MS)
      if (this.handoverMix >= 0.999) {
        this.handoverMix = 1
        this.flushHandoverResolvers()
      }
    }
    const morphing = this.blendProgress < 0.999
    if (morphing) {
      this.blendProgress = Math.min(1, (nowMs - this.blendStartMs) / MORPH_DURATION_MS)
    }
    const revealing = this.hasImageFrame && this.frameReveal < 0.999
    if (revealing) {
      this.frameReveal = Math.min(1, (nowMs - this.frameRevealStartMs) / FRAME_REVEAL_DURATION_MS)
    }
    if (this.stepPulse > 0.005) {
      const pulseT = Math.min(1, (nowMs - this.stepPulseStartMs) / STEP_PULSE_DURATION_MS)
      this.stepPulse = pulseT >= 1 ? 0 : Math.pow(1 - pulseT, 1.65)
    } else {
      this.stepPulse = 0
    }
    const targetDecodeMix = this.decodingEnabled && !this.handoverActive ? 1 : 0
    if (Math.abs(targetDecodeMix - this.decodeMix) > 0.003) {
      this.decodeMix += (targetDecodeMix - this.decodeMix) * 0.12
    } else {
      this.decodeMix = targetDecodeMix
    }
    const progressDelta = this.targetProgress - this.displayedProgress
    if (Math.abs(progressDelta) > 0.002) {
      this.displayedProgress += progressDelta * 0.14
    } else {
      this.displayedProgress = this.targetProgress
    }
    // Keep active morphs, reveals & handover silky at 60fps; stop ticking once handover settled.
    if (handingOver || morphing || revealing || this.stepPulse > 0.05 || (!this.handoverActive && nowMs - this.lastFramePaintMs >= 32)) {
      this.lastFramePaintMs = nowMs
      return true
    }
    return false
  }

  waitForHandoverSettle(disposed: boolean, timeoutMs = HANDOVER_DURATION_MS + 180): Promise<void> {
    if (!this.handoverActive || this.handoverMix >= 0.999 || !this.animateEnabled || disposed) {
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
      this.handoverResolvers.push(finish)
    })
  }
}
