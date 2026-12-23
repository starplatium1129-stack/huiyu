<script setup lang="ts">
import { computed } from 'vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import type { Live2DAdapterCapabilityItem, Live2DCapabilityStatus, Live2DAdapterCapabilityReport } from '@/live2d/adapterProfile'
import { tStageAvatarControls } from '@/i18n/stageAvatarControls'

const props = defineProps<{ report: Live2DAdapterCapabilityReport }>()
const capabilityLabels = computed((): Record<Live2DAdapterCapabilityItem['id'], string> => ({
  mouth: tStageAvatarControls('capMouth'),
  blink: tStageAvatarControls('capBlink'),
  focus: tStageAvatarControls('capFocus'),
  emotions: tStageAvatarControls('capEmotions'),
  interactions: tStageAvatarControls('capInteractions'),
  'hit-areas': tStageAvatarControls('capHitAreas'),
  'overlay-reset': tStageAvatarControls('capOverlayReset'),
}))
const capabilityStatusLabels = computed((): Record<Live2DCapabilityStatus, string> => ({
  detected: tStageAvatarControls('capDetected'),
  'needs-confirmation': tStageAvatarControls('capNeedsConfirmation'),
  verified: tStageAvatarControls('capVerified'),
  unsupported: tStageAvatarControls('capUnsupported'),
  invalid: tStageAvatarControls('capInvalid'),
}))
const capabilitySummary = computed(() => {
  const report = props.report
  const unavailable = report.items.filter(item => item.status === 'unsupported' || item.status === 'invalid').length
  const pending = report.items.filter(item => item.status === 'detected' || item.status === 'needs-confirmation').length
  if (report.status === 'invalid') return tStageAvatarControls('capSummaryInvalid')
  if (unavailable || pending) {
    const parts = [
      unavailable ? tStageAvatarControls('capSummaryUnavailable', { count: unavailable }) : '',
      pending ? tStageAvatarControls('capSummaryPending', { count: pending }) : '',
    ].filter(Boolean)
    return tStageAvatarControls('capSummaryParts', { parts: parts.join(' · ') })
  }
  return tStageAvatarControls('capSummaryVerified')
})
</script>

<template>
  <details class="live2d-capability-report">
    <StudioDisclosureSummary>{{ capabilitySummary }}</StudioDisclosureSummary>
    <ul>
      <li v-for="item in report.items" :key="item.id" :data-state="item.status">
        <span>{{ capabilityLabels[item.id] }}</span>
        <strong>{{ capabilityStatusLabels[item.status] }}</strong>
        <small>{{ item.reason }}</small>
      </li>
    </ul>
  </details>
</template>

<style scoped>
@reference "../assets/css/tailwind.css";
.live2d-capability-report { @apply tw:mt-s-2 tw:text-secondary; font-size:var(--fs-label-xs); }
.live2d-capability-report summary { @apply tw:min-h-[32px] tw:cursor-pointer tw:text-primary; }
.live2d-capability-report ul { @apply tw:grid tw:gap-[6px]; margin: 6px 0 0; @apply tw:p-0; list-style: none; }
.live2d-capability-report li { @apply tw:grid; grid-template-columns: minmax(4em, auto) auto; gap: 2px 8px; }
.live2d-capability-report strong { @apply tw:text-primary; font-weight: 650; }
.live2d-capability-report small { grid-column: 1 / -1; @apply tw:text-secondary; overflow-wrap: anywhere; }
</style>
