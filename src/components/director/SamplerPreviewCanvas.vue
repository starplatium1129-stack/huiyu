<template>
  <canvas
    v-if="useShmCanvas"
    ref="canvasEl"
    class="stage-live-preview"
    aria-hidden="true"
  />
  <img
    v-else
    :src="src"
    decoding="async"
    class="stage-live-preview"
    alt=""
  />
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { isShmPreviewToken } from '@/utils/webviewShmProtocol'
import { consumeShmPreviewFrame } from '@/platform/desktop/webviewShm'
import { createSamplerPreviewRenderer, type SamplerPreviewRenderer } from '@/utils/samplerPreviewCanvas'

const props = defineProps<{ src: string }>()

const canvasEl = ref<HTMLCanvasElement | null>(null)
const useShmCanvas = computed(() => isShmPreviewToken(props.src))

let renderer: SamplerPreviewRenderer | null = null
let rendering = false
let pendingToken = ''
let epoch = 0

function releaseRenderer(): void {
  epoch += 1
  pendingToken = ''
  renderer?.dispose()
  renderer = null
}

function ensureRenderer(): SamplerPreviewRenderer | null {
  const el = canvasEl.value
  if (!el) return null
  if (!renderer) {
    renderer = createSamplerPreviewRenderer(el)
  }
  return renderer
}

async function drainRenderQueue(): Promise<void> {
  if (rendering) return
  rendering = true
  try {
    while (pendingToken) {
      const token = pendingToken
      const currentEpoch = epoch
      pendingToken = ''
      const activeRenderer = ensureRenderer()
      if (!activeRenderer) break
      await consumeShmPreviewFrame(token, (payload, header) => {
        if (currentEpoch !== epoch) return false
        return activeRenderer.renderShmFrame(payload, header)
      })
    }
  } finally {
    rendering = false
  }
}

watch(
  [useShmCanvas, canvasEl, () => props.src],
  ([isShm, el, src]) => {
    if (!isShm || !el || !src) {
      if (!isShm) releaseRenderer()
      return
    }
    pendingToken = src
    void drainRenderQueue()
  },
  { flush: 'post', immediate: true },
)

onDeactivated(releaseRenderer)
onBeforeUnmount(releaseRenderer)
</script>
