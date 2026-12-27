<template>
  <figure
    ref="host"
    class="semantic-particle-field"
    :class="[`density-${density}`, `signal-${signal}`, { 'is-static': reduceMotion, 'has-canvas': canvasAvailable, 'is-bare': bare, 'has-portrait': portraitActive }]"
    :role="decorative ? undefined : 'img'"
    :aria-label="decorative ? undefined : label"
    :aria-hidden="decorative ? 'true' : undefined"
    :data-particle-count="sampling.count"
    :data-particle-spacing="sampling.spacing"
    :data-particle-quality="sampling.quality"
    @pointermove="onPointerMove"
    @pointerleave="onPointerLeave"
  >
    <canvas ref="gpuCanvas" :key="gpuRevision" v-show="gpuAvailable" aria-hidden="true"></canvas>
    <canvas ref="canvas" aria-hidden="true"></canvas>
    <div class="particle-fallback" aria-hidden="true">
      <span v-for="index in 18" :key="index" :style="{ '--fallback-index': String(index) }"></span>
    </div>
    <figcaption v-if="caption" class="particle-caption">{{ caption }}</figcaption>
  </figure>
</template>

<script setup lang="ts">
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { createParticleSnapshot, drawParticleBody, preferredParticleCount, retargetParticles, simulateParticles, type ParticleBodyStyle, type PortraitReferenceSize, type RuntimeParticle } from '@/utils/particleSimulation'
import {
  createParticleShape, type ParticlePoint, type ParticleShapeId, createParticleGpuRenderer,
} from '@/utils/particleField'
import { loadPortraitCloud, portraitCloudIdentity, samplePortraitPoints, portraitParticleColor, type PortraitCloud } from '@/utils/particlePortrait'
import { registerParticleFrame } from '@/utils/particleScheduler'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { prefersReducedMotion } from '@/utils/motionPreference'

const props = withDefaults(defineProps<{
  shape: ParticleShapeId
  label: string
  caption?: string
  density?: 'backdrop' | 'ambient' | 'hero'
  interactive?: boolean
  bare?: boolean
  decorative?: boolean
  signal?: 'idle' | 'active' | 'success' | 'warning'
  /** 角色形象粒子：提供且有预生成点云时，粒子重组为该角色的剪影（缺省回落 shape）。 */
  portraitId?: string
  /** Preserve the old portrait's screen spacing when this display is enlarged. */
  portraitReferenceSize?: PortraitReferenceSize
}>(), {
  caption: '',
  density: 'hero',
  interactive: true,
  bare: false,
  decorative: false,
  signal: 'idle',
  portraitId: '',
})

interface Palette {
  primary: string
  secondary: string
  accent: string
}

const host = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const gpuCanvas = ref<HTMLCanvasElement | null>(null)
const gpuAvailable = ref(false)
const gpuRevision = ref(0)
let bodyDirty = true, particlesMoving = false
const canvasAvailable = ref(true)
let darkTheme = true
let particleSurface = '#f0edf4'
let particleOutline = '#3c3548'

/** 角色形象点云：null = 用抽象形状。异步加载由 token 防竞态。 */
let portraitCloud: PortraitCloud | null = null
/** Theme palettes are prepared with the cloud so a theme switch only needs a redraw. */
let portraitPaints: string[] = []
let portraitLight: string[] = []
/** 半调点阵：每个调色板色的网点半径（剪影模式统一点径，见 setShape）。 */
let portraitRadii: number[] = []
let portraitToken = 0
/** 图片点阵激活标记（模板用，隐藏画布中央的装饰菱形标记）。 */
const portraitActive = ref(false)

/** 逸散/浮动粒子（优化点 ③）：缓慢漂移、闪烁淡出的发光碎屑，打破纯静态点阵
    的呆板感；hero/ambient 密度启用，backdrop 不启用（保持省电与静止背景）。 */
interface AmbientParticle {
  x: number
  y: number
  vx: number
  vy: number
  phase: number
  size: number
  paint: number
}
let ambient: AmbientParticle[] = []

let context: CanvasRenderingContext2D | null = null
let resizeObserver: ResizeObserver | null = null
let intersectionObserver: IntersectionObserver | null = null
let themeObserver: MutationObserver | null = null
let motionMedia: MediaQueryList | null = null
let stopScheduledFrame: (() => void) | null = null
let paletteFrame = 0
let width = 0
let height = 0
let dpr = 1
let particles: RuntimeParticle[] = []
let palette: Palette = { primary: '#d9d5df', secondary: '#77717f', accent: '#ff8fc4' }
let visible = true
let windowVisible = !document.hidden
let stopWindowVisibility: (() => void) | undefined
let pointerX = -10000
let pointerY = -10000
let pointerClientX = 0, pointerClientY = 0, pointerDirty = false
let pointerActive = false
let lastFrame = 0
let lastPhysicsFrame = 0
let lastAmbientFrame = 0
let frameLimit: number | undefined
const AMBIENT_FPS = 12
const GPU_SETTLE_MS = 4500
let slowFrames = 0
let qualityScale = 1
const sampling = ref({ count: 0, spacing: 0, quality: 1 })
const snapshot = createParticleSnapshot()
let gpuRenderer: ReturnType<typeof createParticleGpuRenderer> | undefined
let gpuPhysicsActive = false
let settleDeadlineMs = 0
let lastDrawReport = 0
const active = ref(true)
const lowEffects = ref(false)
const reduceMotion = ref(false)

function currentPortraitPaints(): string[] | null {
  return portraitCloud && portraitPaints.length
    ? (darkTheme ? portraitPaints : (portraitLight.length ? portraitLight : portraitPaints))
    : null
}

function updatePreference(preference: Ref<boolean>, value: boolean, rebuild: boolean) {
  if (preference.value === value) return
  preference.value = value
  if (rebuild && active.value) {
    stopLoop()
    setShape(false)
    startLoop()
  }
}

function syncEffectsPreference(rebuild = true) {
  const { fluidEffects, reducedGlass, themeStyle } = document.documentElement.dataset
  updatePreference(lowEffects, fluidEffects === 'low' || (reducedGlass === 'true' && (!themeStyle || themeStyle === 'atelier')), rebuild)
}

function onMotionPreference() { updatePreference(reduceMotion, prefersReducedMotion(), true) }
function onRootPreferenceChanged() {
  onMotionPreference()
  syncEffectsPreference()
  if (active.value) schedulePaletteRead()
}

onActivated(() => {
  active.value = true
  updatePreference(reduceMotion, prefersReducedMotion(), false)
  syncEffectsPreference(false)
  resize()
  startLoop()
})
onDeactivated(() => {
  active.value = false
  stopLoop(true)
  if (paletteFrame) { cancelAnimationFrame(paletteFrame); paletteFrame = 0 }
  gpuRenderer?.release()
  gpuRenderer = undefined
  gpuAvailable.value = false
  gpuPhysicsActive = false
  settleDeadlineMs = 0
  gpuRevision.value++
  bodyDirty = true
})

function preferredCount(): number {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  return preferredParticleCount({ density: props.density, compact: window.matchMedia('(max-width: 768px)').matches,
    lowMemory: memory !== undefined && memory <= 4, reduceMotion: reduceMotion.value, lowEffects: lowEffects.value,
    quality: qualityScale, portraitAspect: portraitCloud?.aspect, width, height, reference: props.portraitReferenceSize })
}

function readPalette() {
  bodyDirty = true
  snapshot.invalidate()
  if (!host.value) return
  darkTheme = (document.documentElement.dataset.theme || 'dark') !== 'light'
  const style = getComputedStyle(host.value)
  particleSurface = style.getPropertyValue('--particle-surface').trim() || '#f0edf4'
  particleOutline = style.getPropertyValue('--particle-outline').trim() || '#3c3548'
  palette = {
    primary: style.getPropertyValue('--text-primary').trim() || '#d9d5df',
    secondary: style.getPropertyValue('--text-muted').trim() || '#77717f',
    accent: style.getPropertyValue('--particle-accent').trim() || style.getPropertyValue('--accent').trim() || '#ff8fc4',
  }
  draw()
}

/**
 * 主题切换时所有粒子场会同时触发 MutationObserver。
 * 直接同步 readPalette 会在切换瞬间做 N 次 getComputedStyle（强制 reflow），
 * 这正是深色/浅色切换卡顿的来源之一：合并到下一帧批量执行一次。
 */
function schedulePaletteRead() {
  if (!active.value || paletteFrame) return
  paletteFrame = requestAnimationFrame(() => {
    paletteFrame = 0
    readPalette()
  })
}

function setShape(animate = true) {
  bodyDirty = true
  const wasSettledOnGpu = gpuPhysicsActive && !particlesMoving
  particlesMoving = animate && !reduceMotion.value
  settleDeadlineMs = particlesMoving ? globalThis.performance.now() + GPU_SETTLE_MS : 0
  snapshot.invalidate()
  if (!width || !height) return
  if (wasSettledOnGpu) {
    // Sync settled GPU silhouette positions on CPU before retargeting (zero GPU readback).
    for (const particle of particles) {
      particle.x = particle.targetX
      particle.y = particle.targetY
      particle.prevX = particle.targetX
      particle.prevY = particle.targetY
      particle.velocityX = 0
      particle.velocityY = 0
    }
  }
  gpuPhysicsActive = false
  const count = Math.max(props.density === 'backdrop' ? 80 : 120, preferredCount())
  let shape: ParticlePoint[]
  if (portraitCloud) {
    const sample = samplePortraitPoints(portraitCloud, count, width, height)
    shape = sample.points
    sampling.value = { count: shape.length, spacing: sample.spacing, quality: qualityScale }
    // 统一点径 = 0.37×点距（面积占空比 ~43%，保留约 26% 清晰点间负空间）：
    // 既维持离散点阵的空气感，又让原图的五官、发色与红丝带色彩足够饱满可读。
    portraitRadii = portraitPaints.map(() => sample.spacing * 0.37)
  } else {
    shape = createParticleShape(props.shape, count)
  }
  if (!shape.length) return
  particles = retargetParticles(particles, shape, width, height, animate, Boolean(portraitCloud))
  ensureAmbient()

  if (!animate || reduceMotion.value) {
    particles.forEach((particle) => {
      particle.x = particle.targetX
      particle.y = particle.targetY
      particle.prevX = particle.x
      particle.prevY = particle.y
      particle.velocityX = 0
      particle.velocityY = 0
    })
    draw()
  } else {
    startLoop()
  }
}

/**
 * 逸散粒子：hero/ambient 密度各 40/24 颗，随机方向缓慢漂移 + 正弦闪烁；
 * backdrop 与 reduced-motion 不启用（保持静止背景与省电）。
 */
function ensureAmbient() {
  if (reduceMotion.value || props.density === 'backdrop' || !width || !height) {
    ambient = []
    return
  }
  const target = props.density === 'hero' ? 40 : 24
  const paints = portraitCloud && portraitPaints.length ? portraitPaints : null
  while (ambient.length < target) {
    const angle = Math.random() * Math.PI * 2
    const speed = 0.06 + Math.random() * 0.16
    ambient.push({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      phase: Math.random() * Math.PI * 2,
      size: 0.7 + Math.random() * 1.1,
      paint: paints ? Math.floor(Math.random() * paints.length) : (Math.random() < 0.25 ? 2 : 0),
    })
  }
}

function updateAmbient(step: number) {
  const margin = 24
  for (const dot of ambient) {
    dot.x += dot.vx * step
    dot.y += dot.vy * step
    dot.phase += 0.035 * step
    if (dot.x < -margin || dot.x > width + margin || dot.y < -margin || dot.y > height + margin) {
      dot.x = Math.random() * width
      dot.y = Math.random() * height
      const angle = Math.random() * Math.PI * 2
      const speed = 0.06 + Math.random() * 0.16
      dot.vx = Math.cos(angle) * speed
      dot.vy = Math.sin(angle) * speed
    }
  }
}

/* compositor-exempt: DESIGN.md 要求交互粒子形象，Canvas/WebGL 须重绘点阵。
 * 交互保留原生刷新率，低效果 20fps，静止漂浮点 12fps，无漂浮点时停表。 */
let frameStyle: ParticleBodyStyle | undefined
function draw(freeze = false) {
  if (!context || !canvas.value || (!freeze && (!windowVisible || !active.value))) return
  const ctx = context
  ctx.clearRect(0, 0, width, height)
  // Batch portrait colors, retaining distinct points in both themes.
  const paints = currentPortraitPaints()
  const energyScale = props.signal === 'active' ? 1.16 : props.signal === 'warning' ? 1.08 : 1
  const style = frameStyle ??= { paints, radii: portraitRadii, darkTheme, energyScale,
    surface: particleSurface, outline: particleOutline, palette }
  style.paints = paints; style.radii = portraitRadii; style.darkTheme = darkTheme
  style.energyScale = energyScale; style.surface = particleSurface; style.outline = particleOutline; style.palette = palette
  let accelerated = false
  let drawnCount = 0
  if (freeze && gpuAvailable.value && gpuRenderer && paints) {
    // Re-render current resident GPU state in the same turn and blit to 2D before releasing WebGL.
    const blitted = gpuRenderer.draw(width, height, dpr, particles, style, true, particlesMoving)
    if (blitted) {
      ctx.drawImage(gpuRenderer.canvas, 0, 0, width, height)
      drawnCount = particles.length
    } else {
      drawnCount = snapshot.draw(ctx, width, height, dpr, particles, style)
    }
    gpuAvailable.value = false
  } else {
    if (!freeze && paints && gpuRenderer === undefined && gpuCanvas.value) gpuRenderer = createParticleGpuRenderer(gpuCanvas.value)
    accelerated = !freeze && !!paints && !!gpuRenderer?.draw(width, height, dpr, particles, style, bodyDirty, particlesMoving)
    gpuAvailable.value = accelerated
    if (accelerated) gpuPhysicsActive = true
    drawnCount = accelerated ? particles.length : paints
      ? snapshot.draw(ctx, width, height, dpr, particles, style)
      : (drawParticleBody(ctx, particles, style), particles.length)
  }
  bodyDirty = false
  const reportTime = globalThis.performance.now()
  if (host.value && reportTime - lastDrawReport >= 1000) {
    host.value.dataset.particleDrawCount = String(drawnCount)
    host.value.dataset.particleRenderer = accelerated ? 'webgl2' : 'canvas2d'
    host.value.dataset.particleFrameLimit = String(frameLimit ?? 0)
    lastDrawReport = reportTime
  }
  // 逸散发光碎屑（优化点 ③）：缓慢漂移 + 正弦闪烁；主粒子静止时它们仍微微
  // 浮动，给点阵加呼吸感（backdrop 不生成，reduced-motion 不生成）。
  if (ambient.length) {
    for (const dot of ambient) {
      const pulse = 0.5 + 0.5 * Math.sin(dot.phase)
      const color = paints
        ? paints[dot.paint % paints.length]
        : (dot.paint === 2 ? palette.accent : palette.primary)
      // 无衬点：浅色主题下亮色碎屑自然淡出（与深色主题下暗色碎屑淡出对称），
      // 垫衬点实测变成背景上的「屏幕灰尘/噪点」（2026-08-16 vision 三轮）。
      ctx.globalAlpha = (darkTheme ? 0.14 + 0.24 * pulse : 0.06 + 0.12 * pulse) * energyScale
      ctx.fillStyle = darkTheme ? color : palette.accent
      ctx.beginPath()
      ctx.arc(dot.x, dot.y, dot.size, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  ctx.globalAlpha = 1
}

function renderFrame(now: number) {
  if (!visible || !windowVisible || document.hidden || reduceMotion.value) return
  const simulate = particlesMoving || pointerActive
  if (lastFrame && simulate) {
    const elapsed = now - lastFrame
    slowFrames = elapsed > (lowEffects.value ? 75 : 28) ? slowFrames + 1 : Math.max(0, slowFrames - 2)
    if (!props.portraitReferenceSize && slowFrames >= 20 && qualityScale > 0.48) {
      qualityScale = Math.max(0.48, qualityScale * 0.7)
      slowFrames = 0
      setShape(false)
    }
  }
  lastFrame = simulate ? now : 0
  if (pointerDirty && host.value) {
    const rect = host.value.getBoundingClientRect()
    pointerX = pointerClientX - rect.left; pointerY = pointerClientY - rect.top
    pointerDirty = false
  }
  const physicsElapsed = lastPhysicsFrame ? Math.min(32, Math.max(1, now - lastPhysicsFrame)) : 16.67
  const paints = currentPortraitPaints()
  if (paints && gpuRenderer === undefined && gpuCanvas.value) gpuRenderer = createParticleGpuRenderer(gpuCanvas.value)
  let moving = false
  if (paints && gpuRenderer && gpuRenderer.upload(particles, paints.length)) {
    gpuPhysicsActive = true
    if (simulate) {
      if (gpuRenderer.step(physicsElapsed, props.interactive, pointerActive, pointerX, pointerY)) {
        if (pointerActive) settleDeadlineMs = now + GPU_SETTLE_MS
        moving = pointerActive || now < settleDeadlineMs
        bodyDirty = true
      } else {
        gpuPhysicsActive = false
        moving = simulateParticles(particles, physicsElapsed, props.interactive, pointerActive, pointerX, pointerY)
        bodyDirty = true
      }
    }
  } else {
    gpuPhysicsActive = false
    moving = simulate && simulateParticles(particles, physicsElapsed, props.interactive, pointerActive, pointerX, pointerY)
    if (simulate) bodyDirty = true
  }
  lastPhysicsFrame = now
  particlesMoving = moving
  const ambientElapsed = lastAmbientFrame ? Math.min(110, Math.max(1, now - lastAmbientFrame)) : 16.67
  lastAmbientFrame = now
  updateAmbient(ambientElapsed / 16.67)
  draw()
  if (!moving) startLoop()
}

function startLoop() {
  if (!width || !height || !active.value || !visible || !windowVisible || document.hidden || reduceMotion.value) return
  const nextFps = particlesMoving || pointerActive ? (lowEffects.value ? 20 : 0) : ambient.length ? AMBIENT_FPS : undefined
  if (nextFps === frameLimit && stopScheduledFrame) return
  stopScheduledFrame?.()
  stopScheduledFrame = null
  frameLimit = nextFps
  if (nextFps === undefined) return
  lastFrame = 0
  lastPhysicsFrame = 0
  stopScheduledFrame = registerParticleFrame(renderFrame, nextFps)
}

function stopLoop(freeze = false) {
  stopScheduledFrame?.()
  stopScheduledFrame = null
  frameLimit = undefined
  lastFrame = lastPhysicsFrame = lastAmbientFrame = 0
  // Vue can keep a leaving root visible after GPU disposal; retain its body on the existing 2D canvas.
  if (freeze && gpuAvailable.value) draw(true)
}

function resize(entries?: ResizeObserverEntry[]) {
  if (!host.value || !canvas.value || !active.value) return
  const rect = entries?.find(entry => entry.target === host.value)?.contentRect ?? host.value.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const nextWidth = Math.max(1, Math.round(rect.width)), nextHeight = Math.max(1, Math.round(rect.height))
  // Portraits retain HiDPI detail; abstract fields keep their existing density caps.
  const dprLimit = portraitCloud
    ? 2
    : props.density === 'hero' ? 1.5 : props.density === 'ambient' ? 1.35 : 1.2
  const nextDpr = Math.min(window.devicePixelRatio || 1, dprLimit)
  // The first observer delivery can follow KeepAlive activation's explicit resize.
  if (entries && context && width === nextWidth && height === nextHeight && dpr === nextDpr) return
  width = nextWidth; height = nextHeight; dpr = nextDpr
  canvas.value.width = Math.round(width * dpr)
  canvas.value.height = Math.round(height * dpr)
  canvas.value.style.width = `${width}px`
  canvas.value.style.height = `${height}px`
  try {
    // Keep the normal 2D context: desynchronized previously rendered black on WebView2.
    context = canvas.value.getContext('2d')
  } catch {
    context = null
  }
  canvasAvailable.value = context !== null
  if (!context) {
    stopLoop()
    return
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0)
  setShape(false)
  startLoop()
}

function onPointerMove(event: PointerEvent) {
  if (!props.interactive || !host.value || event.pointerType === 'touch') return
  pointerClientX = event.clientX; pointerClientY = event.clientY
  pointerDirty = true
  pointerActive = true
  settleDeadlineMs = globalThis.performance.now() + GPU_SETTLE_MS
  startLoop()
}

function onPointerLeave() {
  if (pointerActive || particlesMoving) settleDeadlineMs = globalThis.performance.now() + GPU_SETTLE_MS
  pointerActive = pointerDirty = false
  startLoop()
}

watch(() => props.shape, () => { if (!portraitCloud) setShape(true) })
watch(() => portraitCloudIdentity(props.portraitId), () => { void applyPortrait(props.portraitId) })
watch(() => props.density, () => {
  stopLoop()
  resize()
  startLoop()
})
watch(() => props.signal, () => { bodyDirty = true; snapshot.invalidate(); draw(); startLoop() })

/** 角色剪影点云异步接管：加载完成前维持现有形状，完成后平滑形变成人物轮廓。 */
async function applyPortrait(id: string) {
  const token = ++portraitToken
  if (!id) {
    portraitCloud = null
    portraitPaints = []
    portraitLight = []
    portraitRadii = []
    portraitActive.value = false
    setShape(true)
    return
  }
  const cloud = await loadPortraitCloud(id)
  if (token !== portraitToken) return
  portraitCloud = cloud
  portraitPaints = cloud ? cloud.palette.map(color => portraitParticleColor(color, 'dark')) : []
  portraitLight = cloud ? cloud.palette.map(color => portraitParticleColor(color, 'light')) : []
  // 网点半径在 setShape 里按「点距 × 明暗」自适应计算（依赖粒子数与场域尺寸）
  portraitRadii = portraitPaints.map(() => 1)
  portraitActive.value = cloud !== null
  setShape(true)
}

onMounted(() => {
  if (!host.value || !canvas.value) return
  active.value = true
  syncEffectsPreference(false)
  motionMedia = window.matchMedia('(prefers-reduced-motion: reduce)')
  onMotionPreference()
  motionMedia.addEventListener('change', onMotionPreference)
  resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(host.value)
  intersectionObserver = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? true
    if (visible) startLoop()
    else stopLoop()
  }, { rootMargin: '120px' })
  intersectionObserver.observe(host.value)
  themeObserver = new MutationObserver(onRootPreferenceChanged)
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-style', 'data-fluid-effects', 'data-reduced-glass', 'data-motion'] })
  stopWindowVisibility = observeWindowVisibility(value => {
    windowVisible = value
    if (value) { if (bodyDirty) draw(); startLoop() }
    else { pointerActive = pointerDirty = false; stopLoop() }
  })
  readPalette()
  if (props.portraitId) void applyPortrait(props.portraitId)
})

onBeforeUnmount(() => stopLoop(true))
onUnmounted(() => {
  portraitToken++; gpuRenderer?.release()
  snapshot.release()
  active.value = false
  stopLoop()
  if (paletteFrame) cancelAnimationFrame(paletteFrame)
  resizeObserver?.disconnect()
  intersectionObserver?.disconnect()
  themeObserver?.disconnect()
  motionMedia?.removeEventListener('change', onMotionPreference)
  stopWindowVisibility?.()
})
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.semantic-particle-field {
  --particle-primary: var(--text-primary);
  --particle-accent: var(--archive-blue);
  @apply tw:relative tw:min-w-0 tw:min-h-[260px] tw:overflow-hidden tw:isolate tw:m-0;
  background:
    linear-gradient(90deg,color-mix(in srgb,var(--border-soft) 54%,transparent) 1px,transparent 1px),
    linear-gradient(color-mix(in srgb,var(--border-soft) 54%,transparent) 1px,transparent 1px),
    radial-gradient(circle at 50% 48%,color-mix(in srgb,var(--particle-accent) 10%,transparent),transparent 55%);
  background-size:42px 42px,42px 42px,auto;
}
.semantic-particle-field::before,
.semantic-particle-field::after {
  content:"";
  @apply tw:absolute tw:pointer-events-none;
  z-index:var(--z-base);
}
.semantic-particle-field::before {
  inset:var(--s-3);
  border:1px solid color-mix(in srgb,var(--border-soft) 76%,transparent);
  clip-path:polygon(0 0,24% 0,24% 1px,76% 1px,76% 0,100% 0,100% 100%,76% 100%,76% calc(100% - 1px),24% calc(100% - 1px),24% 100%,0 100%);
}
.semantic-particle-field::after {
  @apply tw:left-[50%] tw:top-[50%] tw:w-[5px] tw:h-[5px];
  border:1px solid var(--particle-accent);
  transform:translate(-50%,-50%) rotate(45deg);
  opacity:.7;
}
/* 图片点阵成像时隐藏中央菱形标记：它透在图片上会读成"幽灵图元" */
.has-portrait::before,.has-portrait::after { @apply tw:hidden; }
.semantic-particle-field.has-portrait {
  background:
    radial-gradient(ellipse at 50% 42%, color-mix(in srgb,var(--particle-accent) 8%,transparent),transparent 68%),
    var(--bg-base);
}
canvas { @apply tw:hidden tw:absolute; inset:0; @apply tw:w-full tw:h-full; z-index:var(--z-base); }
.has-canvas canvas { @apply tw:block; }
.particle-fallback { @apply tw:grid tw:absolute; inset:0; place-items:center; }
.has-canvas .particle-fallback { @apply tw:hidden; }
.particle-fallback span { @apply tw:absolute tw:w-[3px] tw:h-[3px]; border-radius:50%; background:var(--particle-primary); transform:rotate(calc(var(--fallback-index,1) * 20deg)) translateX(72px); }
.particle-fallback span:nth-child(3n) { background:var(--particle-accent); }
.particle-caption {
  @apply tw:absolute; z-index:var(--z-raised); @apply tw:right-s-4 tw:bottom-s-3 tw:text-muted; font:650 var(--fs-mono-xs) var(--font-mono);
  letter-spacing:.12em; @apply tw:uppercase;
}
.density-ambient { @apply tw:min-h-full; background-size:56px 56px,56px 56px,auto; }
.density-backdrop { @apply tw:min-h-full; background-size:64px 64px,64px 64px,auto; }
.is-bare { @apply tw:min-h-full; background:none; }
.is-bare::before,.is-bare::after,.is-bare .particle-caption { @apply tw:hidden; }
.signal-active canvas { opacity:.92; }
.signal-warning canvas { opacity:.86; }
@media (max-width: 768px) {
  .semantic-particle-field { @apply tw:min-h-[240px]; background-size:34px 34px,34px 34px,auto; }
  .particle-caption { @apply tw:right-s-3; }
}
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .semantic-particle-field { background-image:radial-gradient(circle at 50% 48%,color-mix(in srgb,var(--particle-accent) 12%,transparent),transparent 55%); }
}
</style>
