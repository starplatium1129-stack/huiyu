<template>
  <Teleport v-if="companion" to="body">
    <dialog ref="dialog" class="character-settings-dialog open-character-stage" :data-character="characterId" :aria-label="tStageAvatarControls('stageTitle')"
      @cancel.prevent.stop="close" @click="onBackdrop" @keydown.esc.stop>
      <header class="character-settings-heading">
        <h2>{{ tStageAvatarControls('stageTitle') }}</h2>
        <button type="button" class="character-settings-close" :aria-label="tStageAvatarControls('closeStageSettings')" autofocus @click="close"><ArchiveIcon name="close" /></button>
      </header>
      <div class="character-controls-panel"><slot v-if="revealed" /></div>
    </dialog>
  </Teleport>
  <details v-else ref="details" class="character-controls" @toggle="onToggle" @keydown.esc.stop="close">
    <StudioDisclosureSummary><ArchiveIcon name="gear" /><span>{{ tStageAvatarControls('stageSummary') }}</span></StudioDisclosureSummary>
    <div data-disclosure-content class="character-controls-panel"><slot v-if="revealed" /></div>
  </details>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import { tStageAvatarControls } from '@/i18n/stageAvatarControls'

defineProps<{ companion: boolean; characterId: string }>()
const dialog = ref<HTMLDialogElement | null>(null)
const details = ref<HTMLDetailsElement | null>(null)
// Mount settings on their first visit, then retain controls and nested disclosures.
const revealed = ref(false)
const fluid = useFluidDialog(dialog)
function open() {
  revealed.value = true
  if (dialog.value) {
    const source = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // The menu item disappears when it opens this dialog; return to its persistent launcher.
    const launcher = document.querySelector<HTMLElement>('.orbit-settings-trigger')
      ?? source?.closest('.companion-page')?.querySelector<HTMLElement>('.companion-settings-btn')
    fluid.open(launcher ?? source)
  } else if (details.value) {
    details.value.open = true
    details.value.querySelector('summary')?.focus()
  }
}
function onToggle() { if (details.value?.open) revealed.value = true }
function close() {
  if (dialog.value) fluid.close()
  else if (details.value) {
    details.value.open = false
    details.value.querySelector('summary')?.focus()
  }
}
function onBackdrop(event: MouseEvent) { if (isBackdropClick(event, dialog.value)) close() }
defineExpose({ open, close })
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.character-controls > summary { @apply tw:flex tw:items-center tw:justify-end tw:gap-s-2 tw:text-primary tw:cursor-pointer tw:text-label-sm; min-height:var(--control-height-sm); list-style: none; }
.character-controls > summary svg { @apply tw:w-[16px] tw:h-[16px]; }
/* This disclosure floats above the character-info row, rather than expanding
   in flow. The shared accordion clip/contain would hide it in a zero-height box
   and anchor it to the narrow summary instead of the character-info row. */
.character-controls::details-content { overflow: visible; contain: none; }
.character-controls-panel { @apply tw:absolute tw:left-s-3 tw:right-s-3; z-index: var(--z-popover); bottom:calc(100% + var(--s-2)); max-height:min(520px,65dvh); @apply tw:overflow-auto tw:p-s-4; border:1px solid var(--border-soft); @apply tw:rounded-lg; background:var(--bg-elevated); box-shadow:var(--shadow-lg); }
.character-settings-dialog { @apply tw:box-border; width: min(440px, calc(100vw - 24px)); max-width: none; max-height: calc(100dvh - 24px); @apply tw:m-auto tw:p-0 tw:overflow-hidden tw:text-primary; background: var(--bg-elevated); border: 1px solid var(--border-soft); @apply tw:rounded-lg; box-shadow: var(--shadow-lg); }
.character-settings-dialog[open] { @apply tw:flex tw:flex-col; }
.character-settings-dialog::backdrop { background: var(--art-backdrop); }
.character-settings-heading { @apply tw:flex; flex: 0 0 auto; @apply tw:items-center tw:justify-between tw:gap-s-3 tw:p-s-3; border-bottom: 1px solid var(--border-soft); }
.character-settings-heading h2 { @apply tw:m-0 tw:text-body tw:leading-body; }
.character-settings-close { @apply tw:grid; place-items: center; flex: 0 0 44px; @apply tw:h-[44px]; border: 1px solid var(--border-soft); @apply tw:rounded-md; background: var(--bg-surface); @apply tw:text-primary tw:cursor-pointer; }
.character-settings-close svg { @apply tw:w-[20px] tw:h-[20px]; }
.character-settings-dialog .character-controls-panel { @apply tw:static tw:min-h-0; max-height: none; @apply tw:overflow-auto; overscroll-behavior: contain; @apply tw:p-s-4; border: 0; border-radius: 0; box-shadow: none; }
.character-controls-panel :deep(.stage-settings-stack) { display: grid; gap: var(--s-3); }
.character-controls-panel :deep(.stage-settings-card) { display: grid; gap: var(--s-3); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-surface); margin: 0; }
.character-controls-panel :deep(.stage-settings-card .live2d-quality-control) { margin: 0; }
.character-controls-panel :deep(.stage-settings-row-actions) { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.character-settings-dialog :focus-visible { outline: none; box-shadow: var(--focus-shadow); }
</style>
