<template>
  <div ref="surface" class="generation-particles" :class="{ 'is-reduced': reducedMotion }" aria-hidden="true">
    <div ref="host" class="generation-particle-surface">
      <div v-if="!lowEffects" class="generation-particle-mist" :class="{ 'is-running': canAnimate }" :style="mistStyle">
        <span class="mist-band mist-band-pink"></span>
        <span class="mist-band mist-band-cyan"></span>
        <span class="mist-band mist-band-violet"></span>
      </div>
      <canvas ref="canvas"></canvas>
      <span class="generation-particle-palette"><i class="tone-pink"></i><i class="tone-cyan"></i><i class="tone-violet"></i><i class="tone-highlight"></i></span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { useVisualActivity } from '@/composables/useVisualActivity'
import { registerParticleFrame } from '@/utils/particleScheduler'
import { generationOrbitPose, type GenerationOrbitPose, visibleGenerationPigment } from '@/utils/generationPalette'

const props = defineProps<{ progress: number | null; palette?: readonly string[] }>()
const host = ref<HTMLElement | null>(null)
const surface = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const { canPresent, canAnimate, reducedMotion, lowEffects, appearanceRevision } = useVisualActivity(host)
const mistStyle = computed(() => {
  const { formed, finishing } = generationOrbitPose(0, 0, props.progress ?? 0, 0, 0)
  return {
    '--mist-scale': (1 - formed * .14 - finishing * .28) * (.92 - finishing * .18),
    '--mist-strength': .85 + formed * .25 + finishing * .18,
  }
})

const moteCount = 168
const gatheringFlag = 1
const sparkleFlag = 2
const fullTurn = Math.PI * 2
const baseAngles = new Float32Array(moteCount)
const radials = new Float32Array(moteCount)
const phases = new Float32Array(moteCount)
const sizes = new Float32Array(moteCount)
const driftSpeeds = new Float32Array(moteCount)
const shimmerSpeeds = new Float32Array(moteCount)
const tones = new Uint8Array(moteCount)
const flags = new Uint8Array(moteCount)
let colors: string[] = []
let moteSprites: HTMLCanvasElement[] = []
let sparkleSprites: HTMLCanvasElement[] = []
let isLightTheme = false
let context: CanvasRenderingContext2D | null = null
let width = 0, height = 0
let clock = 1500
let driftClock = 1.5
let rotation = .27
let concentration = props.progress ?? 0
let stopFrames: (() => void) | null = null
const drawPose = generationOrbitPose(0, 0, concentration, clock / 1000, rotation)

function hash(n: number) {
  const s = Math.sin(n * 127.13 + 19.7) * 43758.5453
  return s - Math.floor(s)
}

function stop() {
  stopFrames?.()
  stopFrames = null
}

function releaseSprites() {
  for (const sprite of moteSprites) sprite.width = sprite.height = 0
  for (const sprite of sparkleSprites) sprite.width = sprite.height = 0
  moteSprites = []
  sparkleSprites = []
}

function createSoftDotSprite(color: string) {
  const sprite = document.createElement('canvas')
  sprite.width = sprite.height = 16
  const paint = sprite.getContext('2d')
  if (paint) {
    // Matches the feathered circular edge of the WebGL2 clear-image dust motes.
    const dot = paint.createRadialGradient(8, 8, 0, 8, 8, 7.2)
    dot.addColorStop(0, color)
    dot.addColorStop(.56, color)
    dot.addColorStop(1, 'transparent')
    paint.fillStyle = dot
    paint.fillRect(0, 0, 16, 16)
  }
  return sprite
}

function createSparkleSprite(color: string) {
  const sprite = document.createElement('canvas')
  sprite.width = sprite.height = 48
  const paint = sprite.getContext('2d')
  if (paint) {
    const glow = paint.createRadialGradient(24, 24, 0, 24, 24, 24)
    glow.addColorStop(0, color)
    glow.addColorStop(.42, color)
    glow.addColorStop(1, 'transparent')
    paint.fillStyle = glow
    paint.fillRect(0, 0, 48, 48)
  }
  return sprite
}

function preparePalette() {
  const element = host.value
  if (!canPresent.value || !element) return
  isLightTheme = element.closest('[data-theme]')?.getAttribute('data-theme') === 'light'
  const palette = props.palette
  const next = Array.from(element.querySelectorAll<HTMLElement>('.generation-particle-palette i'), (item, index) =>
    palette?.length === 3 && index < 3 ? `rgb(${visibleGenerationPigment(palette[index], isLightTheme)})` : getComputedStyle(item).color)
  element.style.setProperty('--mist-alpha', isLightTheme ? '.042' : '.082')
  if (next.every((color, index) => color === colors[index])) return
  colors = next
  element.style.setProperty('--mist-c0', colors[0])
  element.style.setProperty('--mist-c1', colors[1])
  element.style.setProperty('--mist-c2', colors[2])
  releaseSprites()
  moteSprites = colors.map(createSoftDotSprite)
  sparkleSprites = colors.slice(0, 3).map(createSparkleSprite)
}

function resize([entry]: ResizeObserverEntry[]) {
  if (!host.value || !canvas.value) return
  const bounds = entry?.contentRect
  if (!bounds?.width || !bounds.height) return
  width = bounds.width; height = bounds.height
  host.value.style.setProperty('--mist-diameter', `${Math.min(width * .68, height * .76, 272)}px`)
  const ratio = Math.min(window.devicePixelRatio || 1, 1.25, Math.sqrt(180_000 / (width * height)))
  const pixelWidth = Math.max(1, Math.floor(width * ratio)), pixelHeight = Math.max(1, Math.floor(height * ratio))
  if (canvas.value.width !== pixelWidth || canvas.value.height !== pixelHeight) {
    canvas.value.width = pixelWidth
    canvas.value.height = pixelHeight
  }
  context ??= canvas.value.getContext('2d')
  context?.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0)
  if (canPresent.value) {
    if (stopFrames) draw()
    else reconcile()
  }
}

function prepareMotes() {
  for (let index = 0; index < moteCount; index++) {
    const s1 = hash(index + 1.3)
    const s2 = hash(index + 31.7)
    const s3 = hash(index + 73.1)
    const gathering = index % 5 < 2
    baseAngles[index] = index * 2.39996323 + (index % 3) * 2.0943951
    radials[index] = Math.pow(s2, .72)
    tones[index] = index % 3
    phases[index] = s3 * fullTurn
    sizes[index] = gathering ? 1.15 + s1 * 1.45 : 1.05 + s1 * 1.65
    driftSpeeds[index] = .11 + s1 * .09
    shimmerSpeeds[index] = .7 + s2 * 1.05
    flags[index] = gathering ? gatheringFlag : s3 > .84 ? sparkleFlag : 0
  }
}
prepareMotes()

function draw() {
  if (!context || !width || !height || moteSprites.length < 4) return
  const ctx = context, time = clock / 1000
  ctx.clearRect(0, 0, width, height)
  const centerX = width / 2, centerY = height / 2
  const { radius, formed, finishing } = generationOrbitPose(width, height, concentration, time, rotation, drawPose)
  const aspectX = 1.14 - finishing * .12, aspectY = .84 + finishing * .1
  const fullEffects = !lowEffects.value
  const count = fullEffects ? moteCount : 56
  for (let index = 0; index < count; index++) {
    const tone = tones[index], phase = phases[index], size = sizes[index]
    const sparkle = (flags[index] & sparkleFlag) !== 0
    let x: number, y: number, alpha: number, drawSize: number
    if (flags[index] & gatheringFlag) {
      // Mirror of the clear-image breeze: soft dust wisps drift inward from the rim into the cloud.
      const cycle = (driftClock * driftSpeeds[index] + phase / fullTurn) % 1
      const inward = 1 - Math.pow(1 - cycle, 1.72)
      const distance = radius * (1.46 - inward * 1.2)
      const arcAngle = baseAngles[index] + rotation * .55 + inward * .82
      const flutter = (1 - inward * .65) * 6.5
      x = centerX + Math.cos(arcAngle) * distance * 1.12 + Math.sin(time * .9 + phase) * flutter
      y = centerY + Math.sin(arcAngle) * distance * .86 + Math.cos(time * .72 + phase * 1.2) * flutter
      const fadeIn = Math.min(1, cycle / .22)
      const fadeOut = Math.min(1, (1 - cycle) / .24)
      alpha = fadeIn * fadeOut * (.48 + inward * .38)
      drawSize = size * (.72 + Math.sin(cycle * Math.PI) * .45)
    } else {
      const radial = radials[index]
      const swirl = rotation * (1.15 - radial * .45) * (tone === 1 ? -.72 : .92)
      const angle = baseAngles[index] + swirl + radial * 1.15
      const distance = radius * (.14 + radial * .92)
      const flutter = (3.2 + radial * 5.2) * (1 - finishing * .45)
      x = centerX + Math.cos(angle) * distance * aspectX + Math.sin(time * .75 + phase + radial * 3) * flutter
      y = centerY + Math.sin(angle) * distance * aspectY + Math.cos(time * .58 + phase * 1.3 - radial * 2.4) * flutter
      const shimmer = .56 + .34 * Math.sin(time * shimmerSpeeds[index] + phase) + finishing * .14
      const radialFade = 1 - radial * .44
      alpha = Math.min(1, shimmer * radialFade * (.88 + formed * .16))
      drawSize = size * (.86 + shimmer * .24)
    }

    if (alpha <= .01) continue
    if (fullEffects && sparkle) {
      const halo = drawSize * 3.4 + 2.2
      ctx.globalAlpha = alpha * (isLightTheme ? .11 : .18)
      ctx.drawImage(sparkleSprites[tone], x - halo, y - halo, halo * 2, halo * 2)
    }
    const spread = drawSize * 1.35
    ctx.globalAlpha = alpha * (isLightTheme ? .86 : .94)
    ctx.drawImage(moteSprites[tone], x - spread, y - spread, spread * 2, spread * 2)
    if (sparkle) {
      const core = Math.max(.9, drawSize * .62)
      ctx.globalAlpha = alpha * (isLightTheme ? .55 : .78)
      ctx.drawImage(moteSprites[3], x - core, y - core, core * 2, core * 2)
    }
  }
  ctx.globalAlpha = 1
}

function snapshot(out?: GenerationOrbitPose) { return generationOrbitPose(width, height, concentration, clock / 1000, rotation, out) }
function setOpacity(opacity: number) {
  const target = surface.value
  if (!target) return
  const value = String(opacity)
  if (target.style.opacity !== value) target.style.opacity = value
}
defineExpose({ snapshot, setOpacity })

function reconcile() {
  stop()
  if (!canPresent.value || !context) return
  if (!canAnimate.value && props.progress !== null) concentration = props.progress
  draw()
  if (canAnimate.value) stopFrames = registerParticleFrame((_now, delta = 0) => {
    clock += delta
    if (props.progress !== null) concentration += (props.progress - concentration) * (1 - Math.exp(-delta / 420))
    const step = delta / 1000
    driftClock += step * (1 + concentration * .65)
    rotation += step * (.14 + concentration * .24)
    draw()
  }, lowEffects.value ? 20 : 30)
}

useResizeObserver(host, resize)
watch([canPresent, appearanceRevision, () => props.palette], () => {
  preparePalette()
  if (canPresent.value && !canAnimate.value) draw()
}, { flush: 'post' })
watch([canPresent, canAnimate, lowEffects], reconcile, { flush: 'post' })
watch(() => props.progress, progress => {
  if (!canAnimate.value && canPresent.value) {
    if (progress !== null) concentration = progress
    draw()
  }
}, { flush: 'post' })
onBeforeUnmount(() => {
  stop()
  releaseSprites()
  context = null
  // Vue retains this DOM during the parent's leave transition. Keep its last
  // bitmap for the collapse/fade; the DOM releases it when that transition ends.
})
</script>

<style scoped>
.generation-particles { position:relative; contain:layout paint; width:100%; height:100%; pointer-events:none; }
.generation-particle-surface { position:relative; width:100%; height:100%; animation:generation-dust-arrival 420ms var(--ease-out) both; }
@keyframes generation-dust-arrival { from { opacity:0; } to { opacity:1; } }
.is-reduced .generation-particle-surface { animation:none; }
.generation-particle-mist {
  position:absolute;
  inset:0;
  margin:auto;
  width:var(--mist-diameter, 0px);
  height:calc(var(--mist-diameter, 0px) * .86);
  transform:scale(var(--mist-scale));
}
.generation-particle-mist.is-running { transition:transform 1s var(--ease-out); }
.mist-band {
  position:absolute;
  inset:0;
  opacity:calc(var(--mist-alpha, .082) * var(--mist-strength));
  background:radial-gradient(ellipse closest-side, var(--mist-color) 42%, transparent 100%);
  animation:generation-mist-drift 28.56s linear infinite paused;
}
.mist-band-pink { --mist-color:var(--mist-c0, var(--accent)); }
.mist-band-cyan { --mist-color:var(--mist-c1, var(--archive-cyan)); animation-delay:-9.52s; }
.mist-band-violet { --mist-color:var(--mist-c2, var(--accent-violet)); animation-delay:-19.04s; }
.generation-particle-mist.is-running .mist-band { animation-play-state:running; transition:opacity 1s var(--ease-out); }
@keyframes generation-mist-drift {
  0%, 100% { transform:translate(7.6%, 0) scale(.88); }
  8.333% { transform:translate(6.6%, 3.15%) scale(1); }
  16.667% { transform:translate(3.8%, 5.46%) scale(.88); }
  25% { transform:translate(0, 6.3%) scale(.76); }
  33.333% { transform:translate(-3.8%, 5.46%) scale(.88); }
  41.667% { transform:translate(-6.6%, 3.15%) scale(1); }
  50% { transform:translate(-7.6%, 0) scale(.88); }
  58.333% { transform:translate(-6.6%, -3.15%) scale(.76); }
  66.667% { transform:translate(-3.8%, -5.46%) scale(.88); }
  75% { transform:translate(0, -6.3%) scale(1); }
  83.333% { transform:translate(3.8%, -5.46%) scale(.88); }
  91.667% { transform:translate(6.6%, -3.15%) scale(.76); }
}
@media (forced-colors:active) { .generation-particle-mist { display:none; } }
/* compositor-exempt: A bounded Canvas renders stardust depth; cached radial sprites avoid per-frame blur. */
.generation-particle-surface > canvas { position:relative; display:block; width:100%; height:100%; }
.generation-particle-palette { position:absolute; width:0; height:0; overflow:hidden; visibility:hidden; }
.tone-pink { color:var(--accent); }
.tone-cyan { color:var(--archive-cyan); }
.tone-violet { color:var(--accent-violet,var(--accent)); }
.tone-highlight { color:var(--text-primary); }
</style>
