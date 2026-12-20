<template>
  <section class="panel-card" :aria-label="gpuQueueStatusText('title')">
    <div class="overview-heading">
      <div>
        <h2>{{ gpuQueueStatusText('title') }}</h2>
        <p role="status">{{ status }}</p>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" :disabled="reading" @click="refresh">
        <ArchiveIcon name="refresh" />{{ gpuQueueStatusText('refresh') }}</button>
    </div>
    <dl v-if="queue" class="queue-readings">
      <div v-if="queue.slotWaitMs != null"><dt>{{ gpuQueueStatusText('waitingGpu') }}</dt><dd>{{ queue.activeModel }}{{ duration(queue.slotWaitMs) }}</dd></div>
      <div v-else><dt>{{ gpuQueueStatusText('processing') }}</dt><dd>{{ queue.activeModel || (queue.comfyLeased ? 'ComfyUI' : queue.prewarming ? gpuQueueStatusText('warming') : gpuQueueStatusText('idle')) }}{{ duration(queue.activeRunMs) }}</dd></div>
      <div><dt>{{ gpuQueueStatusText('next') }}</dt><dd>{{ queue.nextModel || '—' }}</dd></div>
      <div><dt>{{ gpuQueueStatusText('waiting') }}</dt><dd>{{ gpuQueueStatusText('count', { waiting: queue.waiting, value: duration(queue.oldestWaitMs, gpuQueueStatusText('longest')) }) }}</dd></div>
      <div><dt>{{ gpuQueueStatusText('resident') }}</dt><dd>{{ queue.residentModel || gpuQueueStatusText('none') }}</dd></div>
      <div><dt>{{ gpuQueueStatusText('lastQueue') }}</dt><dd>{{ duration(queue.lastWaitMs, '', '') || '—' }}</dd></div>
      <div><dt>{{ gpuQueueStatusText('lastRun') }}</dt><dd>{{ duration(queue.lastRunMs, '', '') || '—' }}</dd></div>
    </dl>
  </section>
</template>

<script setup lang="ts">
import { gpuQueueStatusText } from '@/i18n/gpuQueueStatus'

import { computed, onActivated, onDeactivated, ref, shallowRef, watch } from 'vue'
import { useDocumentVisibility } from '@vueuse/core'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { gpuQueue, type GpuQueue } from '@/api/gpuQueue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'

const visibility = useDocumentVisibility()
const queue = shallowRef<GpuQueue>()
const reading = ref(false)
const revision = ref(0)
const status = computed(() => {
  const current = queue.value
  if (!current) return reading.value ? gpuQueueStatusText('reading') : gpuQueueStatusText('unavailable')
  if (current.blocked) return gpuQueueStatusText('checkingRelease')
  if (current.slotWaitMs != null) {
    const owner = current.comfyLeased ? gpuQueueStatusText('comfy') : current.prewarming ? gpuQueueStatusText('warmingModel') : gpuQueueStatusText('waitingPrevious')
    return current.slotWaitMs >= 60_000 ? owner + gpuQueueStatusText('longWait') : owner + gpuQueueStatusText('afterRelease')
  }
  if (current.comfyLeased) return gpuQueueStatusText('comfyRelease')
  if (current.paused) return gpuQueueStatusText('paused')
  return gpuQueueStatusText('policy')
})
function duration(ms?: number | null, label = '', separator = ' · ') {
  if (ms == null) return ''
  const seconds = Math.floor(ms / 1000)
  const time = seconds < 1 ? gpuQueueStatusText('subSecond') : seconds < 60 ? seconds + gpuQueueStatusText('seconds') : Math.floor(seconds / 60) + gpuQueueStatusText('minutes') + (seconds % 60) + gpuQueueStatusText('seconds')
  return separator + label + time
}
function refresh() {
  revision.value++
}
watch(runtimeResourceIdentity, () => {
  queue.value = undefined
  refresh()
}, { flush: 'sync' })
const active = ref(true)
onActivated(() => { active.value = true })
onDeactivated(() => { active.value = false })
watch([visibility, revision, active], (_, __, cleanup) => {
  if (!active.value || visibility.value !== 'visible') return
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => {
    controller.abort()
    clearTimeout(timer)
  })
  reading.value = true
  gpuQueue(controller.signal)
    .then((value) => {
      if (!controller.signal.aborted) queue.value = value
    })
    .catch(() => {
      if (!controller.signal.aborted) queue.value = undefined
    })
    .finally(() => {
      if (controller.signal.aborted) return
      reading.value = false
      const current = queue.value
      timer = setTimeout(refresh, current?.activeModel || current?.prewarming || current?.comfyLeased || current?.waiting ? 2500 : 15000)
    })
}, { immediate: true, flush: 'sync' })
</script>

<style scoped>
.queue-readings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  gap: 1rem;
  margin: 1rem 0 0;
}
dt { font-size: 0.8rem; opacity: 0.75; }
dd { margin: 0.3rem 0 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
</style>
