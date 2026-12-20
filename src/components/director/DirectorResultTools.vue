<template>
  <div ref="actions" class="result-image-actions" role="group" :aria-label="panelText('canvasActions')">
    <span v-if="hasResult && generationBusy" class="stage-result-status sr-only" role="status">{{ panelText('developing') }}</span>
    <RouterLink v-if="hasResult && resultArchived" class="btn btn-quiet result-archive-action" :aria-label="panelText('viewWork')" to="/gallery"><span v-content-motion:up="archivePhase" class="archive-action-content"><ArchiveIcon name="gallery" /><span>{{ panelText('viewWork') }}</span></span></RouterLink>
    <button v-else class="btn result-archive-action" :class="hasResult ? 'btn-primary' : 'btn-quiet'" type="button" :disabled="savingResult || !hasResult" :aria-busy="savingResult" :aria-label="savingResult ? panelText('archiving') : panelText('archive')" @click="requestSave"><span v-content-motion:up="archivePhase" class="archive-action-content"><ArchiveIcon :name="savingResult ? 'refresh' : 'gallery'" /><span>{{ savingResult ? panelText('archiving') : panelText('archive') }}</span></span></button>
    <component :is="placeholder ? 'span' : StudioTooltip" :class="{ 'result-action-placeholder': placeholder }" v-bind="placeholder ? {} : { anchor: true, content: canSaveScene === false ? panelText('sceneUnsupported') : panelText('saveScene') }">
      <button class="btn btn-quiet canvas-secondary-action" type="button" :aria-label="capturingScene ? panelText('saving') : panelText('saveSceneShort')" :disabled="!hasResult || generationBusy || capturingScene || canSaveScene === false" @click="$emit('saveScene')"><ArchiveIcon name="scene" /><span>{{ capturingScene ? panelText('saving') : panelText('saveSceneShort') }}</span></button>
    </component>
    <component :is="placeholder ? 'span' : StudioTooltip" :class="{ 'result-action-placeholder': placeholder }" v-bind="placeholder ? {} : { anchor: true, content: hasPrevResult ? panelText('comparePrevious') : panelText('noPrevious') }">
      <button class="btn btn-quiet canvas-secondary-action" type="button" :aria-label="panelText('compareLast')" :disabled="!hasResult || !hasPrevResult" @click="$emit('openCompare')"><ArchiveIcon name="compare" /><span>{{ panelText('compareLast') }}</span></button>
    </component>
    <StudioTooltip v-if="tiltAvailable" :content="panelText('orbitView')">
      <button class="btn btn-quiet canvas-secondary-action" type="button" :aria-label="panelText('orbitView')" :aria-pressed="tiltEnabled" @click="$emit('toggleTilt')"><ArchiveIcon name="eye" /><span>{{ panelText('orbitView') }}</span></button>
    </StudioTooltip>
    <button class="btn btn-quiet canvas-clear-action" type="button" :aria-label="panelText('clearResult')" :disabled="!hasResult || generationBusy || savingResult" @click="$emit('clearResult')"><ArchiveIcon name="close" /><span>{{ panelText('clear') }}</span></button>
    <div v-if="(hasResult && resultArchived !== null) || size" class="result-image-details">
      <span v-if="hasResult && resultArchived !== null" class="stage-archive-badge" :data-archived="resultArchived" :data-saving="savingResult || undefined" role="status" aria-live="polite" aria-atomic="true">
        <ArchiveIcon :name="resultArchived ? 'success' : 'gallery'" />
        <span>{{ savingResult ? panelText('archiving') : resultArchived ? panelText('added') : resultTemporary ? panelText('temporary') : panelText('notArchived') }}</span>
      </span>
      <span v-if="size" class="canvas-size">{{ size }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { drawingImageToolsText as panelText } from '@/i18n/drawingImageTools'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { RouterLink } from 'vue-router'
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue'
import { contentMotion as vContentMotion } from '@/directives/contentMotion'

// The inert canvas placeholder keeps its geometry without loading tooltip behavior.
const StudioTooltip = defineAsyncComponent(() => import('@/components/ui/StudioTooltip.vue'))
const props = withDefaults(defineProps<{
  placeholder?: boolean
  generationBusy: boolean
  hasPrevResult: boolean
  resultArchived?: boolean | null
  capturingScene?: boolean
  canSaveScene?: boolean
  savingResult?: boolean
  resultTemporary?: boolean
  hasResult?: boolean
  size?: string
  tiltEnabled?: boolean
  tiltAvailable?: boolean
}>(), { hasResult: true })
const actions = ref<HTMLElement | null>(null)
let saveHadFocus = false
const archivePhase = computed(() => props.savingResult ? 'saving' : props.resultArchived ? 'saved' : 'pending')
function requestSave() {
  saveHadFocus = !!actions.value?.contains(document.activeElement) && !!document.activeElement?.matches('.result-archive-action')
  emit('saveResult')
}
// Saving replaces the action with a link. Keep keyboard focus on its continuation.
watch(() => props.resultArchived, async (archived, previous) => {
  if (!archived || previous) return
  const shouldFocus = !!actions.value?.contains(document.activeElement) && !!document.activeElement?.matches('.result-archive-action') || saveHadFocus && document.activeElement === document.body
  saveHadFocus = false
  if (!shouldFocus) return
  await nextTick()
  const continuation = actions.value?.querySelector<HTMLElement>('.result-archive-action')
  if (continuation?.isConnected) continuation.focus({ preventScroll:true })
})
const emit = defineEmits<{
  saveScene: []
  saveResult: []
  openCompare: []
  clearResult: []
  toggleTilt: []
}>()
</script>

<style scoped>
.result-action-placeholder { display:inline-flex; align-items:center; min-width:0; max-width:100%; }
.result-archive-action { min-inline-size:8em; justify-content:center; }
.archive-action-content { display:inline-flex; align-items:center; justify-content:center; gap:var(--s-2); white-space:nowrap; }
</style>
