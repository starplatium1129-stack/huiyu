<script setup lang="ts">
import { setupTransferProgressText } from '@/i18n/setupTransferProgress'

import { computed, useId } from 'vue'
import StudioOrbitSpinner from '@/components/ui/StudioOrbitSpinner.vue'
import { formatSetupBytes } from '@/utils/localSetupPreparation'

// Read-only presentation: the owning setup flow keeps cancellation and recovery.
// These counters include cache checks and verification, so they are not network speed.
const props = withDefaults(defineProps<{
  title: string
  phase?: string
  received?: number
  total?: number
  currentFile?: string
  message?: string
  completedFiles?: number
  totalFiles?: number
  scope?: 'file' | 'manifest' | 'conversion'
}>(), { scope: 'manifest' })
const headingId = useId()
const phases = computed<Record<string, string>>(() => ({
  checking: setupTransferProgressText('checkExisting'), connecting: setupTransferProgressText('connect'), downloading: setupTransferProgressText('download'), retrying: setupTransferProgressText('retry'), verifying: setupTransferProgressText('verify'),
  'download-progress': setupTransferProgressText('download'), 'copy-progress': setupTransferProgressText('copy'),
  extracting: setupTransferProgressText('extract'), installing: setupTransferProgressText('install'), activating: setupTransferProgressText('activate'),
  validating: setupTransferProgressText('validate'), converting: setupTransferProgressText('convert'), preparing: setupTransferProgressText('prepare'),
  prepared: setupTransferProgressText('prepared'), environment: setupTransferProgressText('runtime'), models: setupTransferProgressText('models'),
  service: setupTransferProgressText('service'), validation: setupTransferProgressText('settings'),
}))
const phaseLabel = computed(() => phases.value[props.phase ?? ''] || setupTransferProgressText('processing'))
const totalBytes = computed(() => props.total && Number.isFinite(props.total) && props.total > 0 ? props.total : null)
const bytePhase = computed(() => !props.phase || (props.scope === 'conversion' && totalBytes.value !== null)
  || ['checking', 'connecting', 'downloading', 'retrying', 'verifying', 'download-progress', 'copy-progress'].includes(props.phase))
const receivedBytes = computed(() => Number.isFinite(props.received) ? Math.max(0, props.received ?? 0) : 0)
const fileProgress = computed(() => !bytePhase.value && (props.totalFiles ?? 0) > 0)
const percent = computed(() => fileProgress.value ? Math.min(100, Math.floor((props.completedFiles ?? 0) / props.totalFiles! * 100))
  : bytePhase.value && totalBytes.value !== null ? Math.min(100, Math.floor(receivedBytes.value / totalBytes.value * 100)) : null)
const progressLabel = computed(() => props.phase === 'converting' ? setupTransferProgressText('conversionProgress') : props.scope === 'file' ? setupTransferProgressText('currentProgress') : setupTransferProgressText('fileProgress'))
</script>

<template>
  <section class="transfer-progress" :aria-labelledby="headingId">
    <div class="transfer-heading">
      <StudioOrbitSpinner />
      <div role="status" aria-live="polite" aria-atomic="true"><strong :id="headingId">{{ title }}</strong><span>{{ phaseLabel }}</span></div>
      <div v-if="percent !== null" class="transfer-percent" aria-hidden="true">{{ percent }}<small>%</small></div>
    </div>
    <div v-if="bytePhase || fileProgress" class="transfer-track" role="progressbar" :aria-label="fileProgress ? setupTransferProgressText('fileChecks') : progressLabel"
      :aria-valuemin="0" :aria-valuemax="100" :aria-valuenow="percent ?? undefined"
      :aria-valuetext="percent === null ? setupTransferProgressText('checkingSize') : `${percent}%`">
      <span v-if="percent !== null" :style="{ transform: `scaleX(${percent / 100})` }" />
    </div>
    <div v-if="fileProgress" class="transfer-volume"><span>{{ setupTransferProgressText('environmentFiles') }}</span><strong>{{ completedFiles ?? 0 }} / {{ totalFiles }}</strong></div>
    <div v-if="bytePhase" class="transfer-volume">
      <span>{{ phase === 'converting' ? setupTransferProgressText('converted') : scope === 'file' ? setupTransferProgressText('currentFile') : setupTransferProgressText('processed') }}</span>
      <strong>{{ formatSetupBytes(receivedBytes) }} <span>/ {{ totalBytes === null ? setupTransferProgressText('totalUnknown') : formatSetupBytes(totalBytes) }}</span></strong>
    </div>
    <p v-if="message" class="transfer-message">{{ message }}</p>
    <div v-if="currentFile && bytePhase" class="transfer-file"><span>{{ setupTransferProgressText('currentFile') }}</span><code>{{ currentFile }}</code></div>
    <div v-if="$slots.default" class="transfer-actions"><slot /></div>
  </section>
</template>

<style scoped>
.transfer-progress { display:grid; gap:var(--s-3); min-width:0; padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-elevated); color:var(--text-primary); }
.transfer-heading { display:flex; align-items:center; gap:var(--s-3); }
.transfer-heading > .studio-orbit-spinner { width:32px; height:32px; }
.transfer-heading > div:first-of-type { display:grid; gap:var(--s-1); min-width:0; flex:1; }
.transfer-heading strong { font-size:var(--fs-body); overflow-wrap:anywhere; }
.transfer-heading > div > span { color:var(--text-secondary); font-size:var(--fs-label-sm); }
.transfer-percent { font-size:var(--fs-title); font-variant-numeric:tabular-nums; line-height:1; min-inline-size:4ch; text-align:end; }
.transfer-percent small { margin-left:2px; font-size:var(--fs-label); color:var(--text-secondary); }
.transfer-track { height:8px; overflow:hidden; border-radius:var(--r-pill); background:var(--border-soft); }
.transfer-track > span { display:block; width:100%; height:100%; background:var(--accent); transform-origin:left; }
.transfer-volume { display:flex; flex-wrap:wrap; justify-content:space-between; gap:var(--s-2); font-size:var(--fs-label-sm); color:var(--text-secondary); }
.transfer-volume strong { color:var(--text-primary); font-weight:500; font-variant-numeric:tabular-nums; }
.transfer-volume strong span { color:var(--text-secondary); }
.transfer-progress .transfer-message { margin:0; line-height:var(--lh-loose); color:var(--text-secondary); overflow-wrap:anywhere; }
.transfer-message { font-size:var(--fs-label); }
.transfer-file { display:grid; gap:var(--s-1); font-size:var(--fs-label-sm); color:var(--text-secondary); }
.transfer-file code { font-family:var(--font-mono); overflow-wrap:anywhere; }
.transfer-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-3); }
@media (forced-colors:active) {
  .transfer-track { border:1px solid CanvasText; }
  .transfer-track > span { background:Highlight; }
}
</style>
