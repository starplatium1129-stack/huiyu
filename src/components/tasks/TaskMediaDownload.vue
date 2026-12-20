<template><component :is="privateResult ? 'button' : 'a'" :href="privateResult ? undefined : resolveRuntimeUrl(src)" :download="privateResult ? undefined : downloadName" :type="privateResult ? 'button' : undefined" :aria-disabled="busy || undefined" :aria-busy="busy" @click="download"><slot />{{ busy ? t('downloading') : '' }}<span v-if="error" role="status"> · {{ toValue(error) }}</span></component></template>
<script setup lang="ts">
import { taskResultsText as t } from '@/i18n/taskResults'
import { computed, onDeactivated, onScopeDispose, ref, toValue, watch } from 'vue'
import { isRuntimeResultPath } from '@/application/artwork/taskResultIdentity'
import { downloadTaskMedia } from '@/api/runtimeTasks'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
const props = defineProps<{ src: string; filename?: string }>()
const downloadName = computed(() => props.filename ?? t('videoFilename'))
const privateResult = computed(() => isRuntimeResultPath(props.src)), busy = ref(false), error = ref<string | (() => string)>('')
let revision = 0, controller: AbortController | undefined
function stop() { revision++; controller?.abort(); controller = undefined; busy.value = false; error.value = '' }
watch(() => props.src, stop, { flush: 'sync' })
onDeactivated(stop)
onScopeDispose(stop)
async function download() {
  if (!privateResult.value || busy.value) return
  const request = revision
  const current = new AbortController(); controller = current
  busy.value = true; error.value = ''
  try { await downloadTaskMedia(props.src, downloadName.value, current.signal) }
  catch (cause) { if (request === revision && !current.signal.aborted) error.value = cause instanceof Error ? cause.message : () => t('downloadRetry') }
  finally { if (controller === current) controller = undefined; if (request === revision) busy.value = false }
}
</script>
