<script setup lang="ts">
import { taskResultsText as t } from '@/i18n/taskResults'
import { onScopeDispose, toValue, shallowRef, ref, watch } from 'vue'
import { getRuntimeTask, type TaskRecord } from '@/api/runtimeTasks'
import RuntimeTaskResult from './RuntimeTaskResult.vue'

const props = defineProps<{ taskId: string; revision: number }>()
const task = shallowRef<TaskRecord | null>(null), error = ref<string | (() => string)>(''), retry = ref(0)
const host = ref<HTMLElement | null>(null), loading = ref(false)
function retryRead(event: MouseEvent) {
  if (document.activeElement === event.currentTarget) host.value?.focus({ preventScroll: true })
  retry.value++
}
let controller: AbortController | undefined
watch(() => [props.taskId, props.revision, retry.value], async () => {
  controller?.abort(); const request = new AbortController(); controller = request
  // A delivery-state update must not remount the same media preview and fetch its pixels again.
  if (task.value?.taskId !== props.taskId) task.value = null
  error.value = ''; loading.value = true
  try {
    const result = await getRuntimeTask(props.taskId, request.signal)
    if (!request.signal.aborted) task.value = result
  } catch (reason) {
    if (!request.signal.aborted) error.value = reason instanceof Error ? reason.message : () => t('readFailed')
  } finally { if (controller === request) loading.value = false }
}, { immediate: true })
onScopeDispose(() => controller?.abort())
</script>

<template>
  <section ref="host" class="runtime-task-preview" :aria-label="t('resultDetails')" :aria-busy="loading" tabindex="-1">
  <RuntimeTaskResult v-if="task" :task="task" />
  <p v-if="error" role="status">{{ toValue(error) }} <button class="btn btn-ghost" type="button" @click="retryRead">{{ t('retryRead') }}</button></p>
  <p v-else-if="!task" role="status">{{ t('readDetails') }}</p>
  </section>
</template>

<style scoped>
.runtime-task-preview { min-width:0; }
.runtime-task-preview:focus-visible { outline:none; border-radius:var(--r-md); box-shadow:var(--focus-shadow); }
@media (forced-colors:active) { .runtime-task-preview:focus-visible { outline:2px solid Highlight; box-shadow:none; } }
</style>
