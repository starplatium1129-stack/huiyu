<template>
  <div
    ref="rootEl"
    class="stage-live-preview"
    :class="{
      'is-animated': animate,
      'is-standby': !hasFrame,
      'is-decoding': isDecoding && !isHandingOver,
      'is-handover': isHandingOver,
      'is-webgpu': rendererBackend === 'webgpu',
    }"
    :style="stageStyle"
    aria-hidden="true"
  >
    <div v-if="animate && paintSurface" class="stage-preview-ambient">
      <canvas v-if="useCanvas" ref="ambientCanvasEl" class="stage-preview-ambient-layer" />
      <img v-else-if="currImgSrc" :src="currImgSrc" decoding="async" class="stage-preview-ambient-layer" alt="" />
    </div>

    <div class="stage-preview-frame">
      <div class="stage-preview-media">
        <canvas
          v-if="paintSurface && useCanvas"
          ref="canvasEl"
          class="stage-preview-surface"
        />
        <template v-else-if="paintSurface && currImgSrc">
          <img
            v-if="prevImgSrc"
            :src="prevImgSrc"
            decoding="async"
            class="stage-preview-surface stage-preview-surface--prev"
            alt=""
          />
          <img
            :key="imgFadeKey"
            :src="currImgSrc"
            decoding="async"
            class="stage-preview-surface stage-preview-surface--curr"
            :class="{ 'is-morphing': animate && Boolean(prevImgSrc) }"
            alt=""
            @load="onImgLoad"
          />
        </template>

        <span v-if="animate" class="stage-preview-veil" />
      </div>

      <div
        class="stage-preview-progress"
        :class="{ 'is-indeterminate': !isDecoding && clampedProgress === null, 'is-decoding': isDecoding }"
        aria-hidden="true"
      >
        <span class="stage-preview-progress-bar" :style="progressBarStyle" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { observeWindowResourceIdle } from '@/platform/windowVisibility'
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useTheme } from '@/composables/useTheme'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
import { isShmPreviewToken } from '@/utils/webviewShmProtocol'
import { consumeShmPreviewFrame } from '@/platform/desktop/webviewShm'
import {
  createSamplerPreviewRenderer,
  registerDeferredPreviewDispose,
  type PreviewThemeStyle,
  type SamplerPreviewPalette,
  type SamplerPreviewRenderer,
} from '@/utils/samplerPreviewCanvas'

const props = withDefaults(defineProps<{
  src?: string
  aspect?: number
  progress?: number | null
  waiting?: boolean
  status?: string
  animate?: boolean
  themeKey?: string
}>(), {
  src: '',
  aspect: 1,
  progress: null,
  waiting: false,
  status: '',
  animate: true,
  themeKey: '',
})

const { displayTheme } = useTheme()
const { themeStyle, themePalette } = useDesktopPreferences()
const isDarkMode = computed(() => displayTheme.value === 'dark')
const activeThemeStyle = computed<PreviewThemeStyle>(() => (
  themeStyle.value === 'manga' || themeStyle.value === 'terraria' ? themeStyle.value : 'atelier'
))

const rootEl = ref<HTMLElement | null>(null)
const canvasEl = ref<HTMLCanvasElement | null>(null)
const ambientCanvasEl = ref<HTMLCanvasElement | null>(null)
const urlCanvasFailed = ref(false)
const hasFrame = computed(() => Boolean(props.src))
const useCanvas = computed(() => !props.src || isShmPreviewToken(props.src) || !urlCanvasFailed.value)
const resourceIdle = ref(false)
const viewActive = ref(true)
const paintSurface = computed(() => !resourceIdle.value && viewActive.value)
let stopIdle: (() => void) | undefined
const rendererBackend = ref<'webgpu' | 'canvas2d' | 'uninitialized'>('uninitialized')
const frameAspect = ref<number | null>(null)
const liveDominantColor = ref<string | null>(null)
const isHandingOver = ref(false)

const prevImgSrc = ref('')
const currImgSrc = ref(props.src)
const imgFadeKey = ref(0)

watch(() => props.src, (next, prev) => {
  if (!next || isShmPreviewToken(next)) {
    urlCanvasFailed.value = false
    prevImgSrc.value = ''
    currImgSrc.value = ''
    return
  }
  if (prev && !isShmPreviewToken(prev) && prev !== next) {
    prevImgSrc.value = prev
    imgFadeKey.value += 1
  }
  currImgSrc.value = next
}, { flush: 'sync' })

function onImgLoad(event: Event): void {
  const img = event.target as HTMLImageElement | null
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    frameAspect.value = img.naturalWidth / img.naturalHeight
  }
}

const effectiveAspect = computed(() => {
  if (frameAspect.value && Number.isFinite(frameAspect.value) && frameAspect.value > 0) {
    return frameAspect.value
  }
  return props.aspect && Number.isFinite(props.aspect) && props.aspect > 0 ? props.aspect : 1
})

const parsedStatusProgress = computed(() => {
  const match = /\b(\d+)\s*\/\s*(\d+)\b/.exec(props.status || '')
  if (!match) return null
  const current = Number(match[1])
  const total = Number(match[2])
  if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return null
  return Math.max(0, Math.min(1, current / total))
})

const clampedProgress = computed(() => {
  if (typeof props.progress === 'number' && Number.isFinite(props.progress)) {
    return Math.max(0, Math.min(1, props.progress))
  }
  return parsedStatusProgress.value
})

const statusSignalsDecode = computed(() => /解码|保存|呈现|读取/.test(props.status || ''))

const isDecoding = computed(() => props.waiting
  || (hasFrame.value && ((clampedProgress.value !== null && clampedProgress.value >= 0.99) || statusSignalsDecode.value)))

const effectiveProgress = computed(() => {
  if (isDecoding.value) return 1
  if (clampedProgress.value === null) return hasFrame.value ? 0.14 : 0
  return clampedProgress.value
})

const clarity = computed(() => {
  if (isDecoding.value) return 1
  if (clampedProgress.value === null) return 0.24
  const normalized = Math.min(1, clampedProgress.value / 0.92)
  return 0.08 + 0.92 * Math.pow(normalized, 1.15)
})

const mist = computed(() => {
  const value = Math.pow(Math.max(0, 1 - clarity.value), 1.35)
  return Math.round(value * 1000) / 1000
})

const sketchWeight = computed(() => {
  if (isDecoding.value) return 0
  const p = effectiveProgress.value
  const fade = Math.max(0, Math.min(1, 1 - (p - 0.14) / 0.78))
  return Math.round(fade * 1000) / 1000
})

const stageStyle = computed(() => ({
  '--preview-aspect': String(effectiveAspect.value),
  '--preview-mist': String(props.animate ? mist.value : 0),
  '--preview-clarity': String(clarity.value),
  '--preview-progress': String(effectiveProgress.value),
  '--preview-sketch': String(props.animate ? sketchWeight.value : 0),
  ...(liveDominantColor.value ? { '--preview-live-accent': liveDominantColor.value } : {}),
}))

const progressBarStyle = computed(() => {
  if (!isDecoding.value && clampedProgress.value === null) return undefined
  const scale = isDecoding.value ? 1 : Math.max(0.03, clampedProgress.value!)
  return { transform: `scaleX(${scale.toFixed(4)})` }
})

function parseCssRgb(raw: string, fallback: [number, number, number]): [number, number, number] {
  const value = raw.trim()
  if (!value) return fallback
  const rgbMatch = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value)
  if (rgbMatch) {
    return [
      Math.max(0, Math.min(1, Number(rgbMatch[1]) / 255)),
      Math.max(0, Math.min(1, Number(rgbMatch[2]) / 255)),
      Math.max(0, Math.min(1, Number(rgbMatch[3]) / 255)),
    ]
  }
  const srgbMatch = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(value)
  if (srgbMatch) {
    return [
      Math.max(0, Math.min(1, Number(srgbMatch[1]))),
      Math.max(0, Math.min(1, Number(srgbMatch[2]))),
      Math.max(0, Math.min(1, Number(srgbMatch[3]))),
    ]
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)
  if (hex) {
    const h = hex[1]!
    if (h.length === 3) {
      return [
        parseInt(h[0]! + h[0]!, 16) / 255,
        parseInt(h[1]! + h[1]!, 16) / 255,
        parseInt(h[2]! + h[2]!, 16) / 255,
      ]
    }
    return [
      parseInt(h.slice(0, 2), 16) / 255,
      parseInt(h.slice(2, 4), 16) / 255,
      parseInt(h.slice(4, 6), 16) / 255,
    ]
  }
  return fallback
}

function readThemePalette(): SamplerPreviewPalette {
  const dark = isDarkMode.value
  const fallbackPaper: [number, number, number] = dark ? [0.082, 0.094, 0.122] : [0.992, 0.984, 0.969]
  const fallbackInk: [number, number, number] = dark ? [0.957, 0.937, 0.914] : [0.106, 0.094, 0.102]
  const fallbackAccent: [number, number, number] = dark ? [0.922, 0.643, 0.722] : [0.620, 0.239, 0.369]
  const fallbackSecondary: [number, number, number] = dark ? [0.949, 0.733, 0.408] : [0.510, 0.325, 0.078]
  const el = rootEl.value
  if (!el || typeof window === 'undefined') {
    return { paper: fallbackPaper, ink: fallbackInk, accent: fallbackAccent, secondary: fallbackSecondary }
  }
  const style = window.getComputedStyle(el)
  return {
    paper: parseCssRgb(style.backgroundColor, fallbackPaper),
    ink: parseCssRgb(style.color, fallbackInk),
    accent: parseCssRgb(style.accentColor, fallbackAccent),
    secondary: parseCssRgb(style.caretColor, fallbackSecondary),
  }
}

const resolvedPalette = ref<SamplerPreviewPalette>(readThemePalette())
let themeRefreshRaf = 0

function schedulePaletteSync(): void {
  if (typeof window === 'undefined') return
  if (themeRefreshRaf) cancelAnimationFrame(themeRefreshRaf)
  void nextTick(() => {
    themeRefreshRaf = requestAnimationFrame(() => {
      themeRefreshRaf = 0
      resolvedPalette.value = readThemePalette()
      pushEffectState()
    })
  })
}

let renderer: SamplerPreviewRenderer | null = null
let rendering = false
let pendingSource = ''
let lastRenderedSource = ''
let epoch = 0
let hadRenderedFrame = false
let deferredDisposeTarget: Element | null = null
let runDeferredDispose: (() => void) | null = null

function pushEffectState(target: SamplerPreviewRenderer | null = renderer): void {
  target?.setEffectState({
    clarity: clarity.value,
    progress: clampedProgress.value,
    decoding: isDecoding.value,
    darkMode: isDarkMode.value,
    themeStyle: activeThemeStyle.value,
    palette: resolvedPalette.value,
    animate: props.animate,
  })
}

function releaseRenderer(): void {
  if (themeRefreshRaf) {
    cancelAnimationFrame(themeRefreshRaf)
    themeRefreshRaf = 0
  }
  runDeferredDispose?.()
  runDeferredDispose = null
  deferredDisposeTarget = null
  epoch += 1
  pendingSource = ''
  lastRenderedSource = ''
  hadRenderedFrame = false
  liveDominantColor.value = null
  isHandingOver.value = false
  renderer?.dispose()
  renderer = null
  rendererBackend.value = 'uninitialized'
}

/**
 * Pause GPU/animation work on unmount without zeroing the canvas dimensions so
 * the last rendered frame remains visible until Vue removes the element from DOM.
 */
function pauseAndDeferRelease(): void {
  if (themeRefreshRaf) {
    cancelAnimationFrame(themeRefreshRaf)
    themeRefreshRaf = 0
  }
  epoch += 1
  pendingSource = ''
  lastRenderedSource = ''
  hadRenderedFrame = false
  const active = renderer
  renderer = null
  if (!active) return
  active.pause()
  const el = rootEl.value
  if (!el || !el.isConnected) {
    active.dispose()
    return
  }
  deferredDisposeTarget = el
  runDeferredDispose = registerDeferredPreviewDispose(el, () => {
    deferredDisposeTarget = null
    runDeferredDispose = null
    active.dispose()
  })
}

function ensureRenderer(): SamplerPreviewRenderer | null {
  const el = canvasEl.value
  if (!el || !paintSurface.value) return null
  if (!renderer) {
    resolvedPalette.value = readThemePalette()
    renderer = createSamplerPreviewRenderer(el, {
      getAmbientCanvas: () => ambientCanvasEl.value,
      onDimensions(width, height) {
        if (width > 0 && height > 0) frameAspect.value = width / height
      },
      onDominantColor(cssRgb) {
        liveDominantColor.value = cssRgb
      },
    })
    pushEffectState(renderer)
  }
  return renderer
}

async function drainRenderQueue(): Promise<void> {
  if (rendering) return
  rendering = true
  try {
    while (pendingSource) {
      const source = pendingSource
      const currentEpoch = epoch
      pendingSource = ''
      if (source === lastRenderedSource) continue
      const activeRenderer = ensureRenderer()
      if (!activeRenderer) break
      // Never let a stale non-final preview frame overwrite an active final-frame handover.
      if (activeRenderer.hasFinalFrame && isHandingOver.value) continue
      // Sync live progress and palette before beginning a frame transition so the first frame anchors accurately.
      pushEffectState(activeRenderer)
      if (isShmPreviewToken(source)) {
        const rendered = await consumeShmPreviewFrame(source, (payload, header) => {
          if (currentEpoch !== epoch) return false
          return activeRenderer.renderShmFrame(payload, header)
        })
        if (currentEpoch !== epoch) continue
        if (rendered.ok && rendered.value) {
          lastRenderedSource = source
          hadRenderedFrame = true
          if (activeRenderer.hasFinalFrame) isHandingOver.value = true
        }
      } else {
        const rendered = await activeRenderer.renderImageUrl(source)
        if (currentEpoch !== epoch) continue
        if (rendered) {
          lastRenderedSource = source
          hadRenderedFrame = true
        } else if (currentEpoch === epoch) {
          urlCanvasFailed.value = true
          releaseRenderer()
          break
        }
      }
      if (currentEpoch === epoch && renderer) {
        rendererBackend.value = renderer.backend
      }
    }
  } finally {
    rendering = false
  }
}

watch(
  [clarity, clampedProgress, isDecoding, isDarkMode, activeThemeStyle, () => props.animate],
  () => {
    pushEffectState()
  },
  { flush: 'post' },
)

watch(
  [rootEl, displayTheme, activeThemeStyle, themePalette, () => props.themeKey],
  () => {
    schedulePaletteSync()
  },
  { flush: 'post', immediate: true },
)

async function syncStandbySurface(reset: boolean): Promise<void> {
  const activeRenderer = ensureRenderer()
  if (!activeRenderer) return
  const currentEpoch = epoch
  pushEffectState(activeRenderer)
  if (reset) {
    hadRenderedFrame = false
    lastRenderedSource = ''
    frameAspect.value = null
    liveDominantColor.value = null
    isHandingOver.value = false
    await activeRenderer.resetStandby(effectiveAspect.value)
  } else {
    await activeRenderer.renderStandby(effectiveAspect.value)
  }
  if (currentEpoch === epoch && renderer) {
    rendererBackend.value = renderer.backend
  }
}

watch(
  [useCanvas, canvasEl, () => props.src],
  ([enabled, el, src]) => {
    if (!enabled || !el) {
      if (!enabled) releaseRenderer()
      return
    }
    if (!src) {
      if (isHandingOver.value) return
      void syncStandbySurface(hadRenderedFrame)
      return
    }
    if (src === lastRenderedSource || isHandingOver.value) return
    pendingSource = src
    void drainRenderQueue()
  },
  { flush: 'post', immediate: true },
)

watch(
  effectiveAspect,
  () => {
    if (!useCanvas.value || !canvasEl.value || props.src || hadRenderedFrame || isHandingOver.value) return
    void syncStandbySurface(false)
  },
  { flush: 'post' },
)

async function handoverFinalImage(source: HTMLImageElement): Promise<boolean> {
  const activeRenderer = renderer
  if (!activeRenderer || !useCanvas.value || !props.animate) return false
  isHandingOver.value = true
  if (source.naturalWidth > 0 && source.naturalHeight > 0) {
    frameAspect.value = source.naturalWidth / source.naturalHeight
  }
  return activeRenderer.handoverFinalImage(source)
}

function resetSession(): void {
  isHandingOver.value = false
  lastRenderedSource = ''
  pendingSource = ''
  if (useCanvas.value && canvasEl.value && !props.src) {
    void syncStandbySurface(true)
  }
}

defineExpose({ handoverFinalImage, resetSession })

onMounted(() => {
  stopIdle = observeWindowResourceIdle(idle => {
    resourceIdle.value = idle
    if (idle) releaseRenderer()
    // Remounting the owned canvases replays only the current source.
  })
})
onActivated(() => { viewActive.value = true })
onDeactivated(() => { viewActive.value = false; releaseRenderer() })
onBeforeUnmount(() => { stopIdle?.(); pauseAndDeferRelease() })
onUnmounted(() => {
  if (deferredDisposeTarget && !deferredDisposeTarget.isConnected) {
    runDeferredDispose?.()
  }
})
</script>
