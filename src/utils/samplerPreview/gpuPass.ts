import type { WebGpuState } from './gpuDevice.ts'
import type { PreviewMotion } from './motion.ts'
import type { PreviewPigment } from './frameAnalysis.ts'
import { themeStyleCode } from './palette.ts'

export function drawGpuPass(
  state: WebGpuState, motion: PreviewMotion, pigment: PreviewPigment, nowMs: number,
): void {
  const uniformScratch = state.uniforms
  if (!state.hasTexture || !state.texA || !state.texB) return
  if (!motion.hasImageFrame && !motion.standbyActive) return
  const aspect = motion.hasImageFrame && state.texHeight > 0
    ? state.texWidth / state.texHeight
    : motion.standbyAspect
  const elapsedSec = motion.animateEnabled ? (nowMs - motion.startedAtMs) * 0.001 : 0
  const effectiveProgress = motion.effectiveVisualProgress()
  const effectiveReveal = motion.hasImageFrame ? (motion.animateEnabled ? motion.frameReveal : 1) : 0
  const effectiveDecodeMix = motion.animateEnabled && motion.hasImageFrame ? motion.decodeMix : 0
  const standbyProg = motion.hasKnownProgress ? Math.max(0, Math.min(1, motion.displayedProgress / 0.30)) : 0.25
  const pal = motion.currentPalette()

  // p0: blend, visualProgress, time, aspect
  uniformScratch[0] = motion.animateEnabled ? motion.blendProgress : 1
  uniformScratch[1] = effectiveProgress
  uniformScratch[2] = elapsedSec
  uniformScratch[3] = aspect
  // p1: stepPulse, decodeMix, darkMode, themeStyle
  uniformScratch[4] = motion.animateEnabled && motion.hasImageFrame ? motion.stepPulse : 0
  uniformScratch[5] = effectiveDecodeMix
  uniformScratch[6] = motion.darkModeEnabled ? 1 : 0
  uniformScratch[7] = themeStyleCode(motion.activeThemeStyle)
  // p2: texelW, texelH, decodeTime, frameReveal
  uniformScratch[8] = state.texWidth > 0 ? 1 / state.texWidth : 1 / 256
  uniformScratch[9] = state.texHeight > 0 ? 1 / state.texHeight : 1 / 256
  uniformScratch[10] = motion.animateEnabled && motion.decodeStartMs > 0 && (motion.decodingEnabled || motion.handoverActive) ? Math.max(0, (nowMs - motion.decodeStartMs) * 0.001) : 0
  uniformScratch[11] = effectiveReveal
  // p3: focalX, focalY, brushX, brushY
  uniformScratch[12] = pigment.focalX
  uniformScratch[13] = pigment.focalY
  uniformScratch[14] = pigment.brushX
  uniformScratch[15] = pigment.brushY
  // paper: rgb + brushEnergy
  uniformScratch[16] = pal.paper[0]
  uniformScratch[17] = pal.paper[1]
  uniformScratch[18] = pal.paper[2]
  uniformScratch[19] = motion.stepPulse
  // ink: rgb + standbyProgress
  uniformScratch[20] = pal.ink[0]
  uniformScratch[21] = pal.ink[1]
  uniformScratch[22] = pal.ink[2]
  uniformScratch[23] = standbyProg
  // accent: rgb (gently harmonized with live artwork pigment) + handoverActive
  const domBlend = pigment.hasLiveDominant && motion.hasImageFrame
    ? (motion.activeThemeStyle === 'manga' ? 0.16 : 0.42)
    : 0
  uniformScratch[24] = pal.accent[0] + (pigment.domR - pal.accent[0]) * domBlend
  uniformScratch[25] = pal.accent[1] + (pigment.domG - pal.accent[1]) * domBlend
  uniformScratch[26] = pal.accent[2] + (pigment.domB - pal.accent[2]) * domBlend
  uniformScratch[27] = motion.handoverActive ? 1 : 0
  // secondary: rgb + handoverFromStandby flag
  uniformScratch[28] = pal.secondary[0]
  uniformScratch[29] = pal.secondary[1]
  uniformScratch[30] = pal.secondary[2]
  uniformScratch[31] = motion.handoverFromStandby ? 1 : 0
  // tone: early-step stabilization gain rgb + handoverMix
  uniformScratch[32] = pigment.toneGainR
  uniformScratch[33] = pigment.toneGainG
  uniformScratch[34] = pigment.toneGainB
  uniformScratch[35] = motion.handoverActive ? (motion.animateEnabled ? motion.handoverMix : 1) : 0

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
