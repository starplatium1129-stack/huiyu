<template>
  <section class="panel-card" aria-label="本机生成队列">
    <div class="overview-heading">
      <div>
        <h2>本机生成队列</h2>
        <p role="status">{{ status }}</p>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" :disabled="reading" @click="refresh">
        <ArchiveIcon name="refresh" />刷新
      </button>
    </div>
    <dl v-if="queue" class="queue-readings">
      <div v-if="queue.slotWaitMs != null"><dt>正在等待显卡</dt><dd>{{ queue.activeModel }}{{ duration(queue.slotWaitMs) }}</dd></div>
      <div v-else><dt>正在处理</dt><dd>{{ queue.activeModel || (queue.comfyLeased ? 'ComfyUI' : queue.prewarming ? '预热中' : '空闲') }}{{ duration(queue.activeRunMs) }}</dd></div>
      <div><dt>预计下一项</dt><dd>{{ queue.nextModel || '—' }}</dd></div>
      <div><dt>等待中</dt><dd>{{ queue.waiting }} 项{{ duration(queue.oldestWaitMs, '最久 ') }}</dd></div>
      <div><dt>已驻留模型</dt><dd>{{ queue.residentModel || '无' }}</dd></div>
      <div><dt>最近一次排队</dt><dd>{{ duration(queue.lastWaitMs, '', '') || '—' }}</dd></div>
      <div><dt>上一次执行</dt><dd>{{ duration(queue.lastRunMs, '', '') || '—' }}</dd></div>
    </dl>
  </section>
</template>

<script setup lang="ts">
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
  if (!current) return reading.value ? '正在读取队列…' : '暂时无法读取本机队列，请检查服务连接。'
  if (current.blocked) return '等待确认上一个任务已释放显卡。'
  if (current.slotWaitMs != null) {
    const owner = current.comfyLeased ? 'ComfyUI 正在使用显卡' : current.prewarming ? '模型正在预热' : '正在等待上一个任务释放显卡'
    return current.slotWaitMs >= 60_000 ? owner + '，已等待至少 1 分钟。请在任务中心核对进度，避免重复提交。' : owner + '，释放后开始执行。'
  }
  if (current.comfyLeased) return 'ComfyUI 正在使用显卡，释放后可接续本机任务。'
  if (current.paused) return '队列已暂停，正在执行的任务会继续。'
  return '本机图片与视频共用一个执行位置。优先处理手动任务，等待过久的任务会提前。'
})
function duration(ms?: number | null, label = '', separator = ' · ') {
  if (ms == null) return ''
  const seconds = Math.floor(ms / 1000)
  const time = seconds < 1 ? '不足 1 秒' : seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒'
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
