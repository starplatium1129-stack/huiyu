<template>
  <Teleport to="body">
    <dialog ref="dialog" class="history-reuse-dialog" aria-labelledby="history-reuse-title" :aria-busy="busy || loading" @cancel.prevent="cancel" @click="backdropClose">
      <header><div><h2 id="history-reuse-title">{{ panelText('remix') }}</h2><p>{{ record.sceneTitle || record.id }}</p></div><button ref="closeButton" class="btn btn-ghost btn-icon" type="button" :aria-label="panelText('cancelReuse')" :disabled="busy" @click="cancel"><ArchiveIcon name="close" /></button></header>
      <div class="reuse-body">
        <div v-if="loading || error" class="reuse-feedback" :role="error ? 'alert' : 'status'">
          <ArchiveIcon :name="error ? 'warning' : 'gallery'" />
          <p>{{ error || panelText('loadingRecipe') }}</p>
          <button v-if="error" class="btn btn-ghost" type="button" @click="retry">{{ panelText('retry') }}</button>
        </div>
        <template v-else>
        <fieldset><legend>{{ panelText('reuseScope') }}</legend>
          <label><input v-model="mode" type="radio" value="full" name="recipe-reuse-mode" :disabled="busy">{{ panelText('fullRecipe') }} <small>{{ panelText('restoreAll') }}</small></label>
          <label><input v-model="mode" type="radio" value="parts" name="recipe-reuse-mode" :disabled="busy">{{ panelText('selective') }} <small>{{ panelText('keepCurrent') }}</small></label>
        </fieldset>
        <fieldset v-show="mode === 'parts'" v-content-motion:down="mode === 'parts'"><legend>{{ panelText('replace') }}</legend>
          <label><input v-model="parts.style" type="checkbox" :disabled="busy">{{ panelText('styleLighting') }} <small>{{ panelText('styleHelp') }}</small></label>
          <label><input v-model="parts.camera" type="checkbox" :disabled="busy">{{ panelText('camera') }}</label>
          <label><input v-model="parts.prompts" type="checkbox" :disabled="busy">{{ panelText('promptScene') }} <small>{{ panelText('recompile') }}</small></label>
          <label><input v-model="parts.parameters" type="checkbox" :disabled="busy">{{ panelText('parameters') }} <small>{{ panelText('parameterHelp') }}</small></label>
        </fieldset>
        <p id="history-reuse-help">{{ panelText('loadHint') }}</p>
        </template>
      </div>
      <footer><button class="btn btn-ghost" type="button" :disabled="busy" @click="cancel">{{ panelText('cancel') }}</button><button v-if="!loading && !error" class="btn btn-primary" type="button" :disabled="busy || mode === 'parts' && !Object.values(parts).some(Boolean)" aria-describedby="history-reuse-help" @click="apply">{{ busy ? panelText('loading') : panelText('load') }}</button></footer>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import { drawingHistoryText as panelText } from '@/i18n/drawingHistory'
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { contentMotion as vContentMotion } from '@/directives/contentMotion'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import type { ArtworkRecord } from '@/types/artwork'
import type { HistoryRecipeParts, HistoryReuseSelection } from '@/types/prompt'
const props = defineProps<{ record: ArtworkRecord; busy: boolean; loading: boolean; error: string }>()
const emit = defineEmits<{ apply: [selection: HistoryReuseSelection]; cancel: []; retry: [] }>()
const dialog = ref<HTMLDialogElement | null>(null), mode = ref<'full' | 'parts'>('full')
const closeButton = ref<HTMLButtonElement | null>(null)
const parts = reactive<HistoryRecipeParts>({ style: true, camera: true, prompts: false, parameters: false })
const motion = useFluidDialog(dialog)
const shifts = new Set<Animation>()
let revision = 0
function settle() {
  revision++
  for (const animation of shifts) animation.cancel()
  shifts.clear()
}
watch(mode, async () => {
  const token = ++revision
  if (document.hidden || prefersReducedMotion() || !dialog.value?.open) { settle(); return }
  const elements = Array.from(dialog.value.querySelectorAll<HTMLElement>('#history-reuse-help, footer'))
  const before = elements.map(element => element.getBoundingClientRect().top)
  await nextTick()
  if (token !== revision || !dialog.value?.open) return
  const offsets = elements.map((element, index) => before[index] - element.getBoundingClientRect().top)
  settle()
  elements.forEach((element, index) => {
    if (Math.abs(offsets[index]) < 1 || typeof element.animate !== 'function') return
    const offset = Math.max(-8, Math.min(8, offsets[index]))
    const animation = element.animate([{ transform:`translateY(${offset}px)` }, { transform:'none' }], { duration:200, easing:'cubic-bezier(.23,1,.32,1)' })
    shifts.add(animation)
    const release = () => { shifts.delete(animation); animation.cancel() }
    void animation.finished.then(release, release)
  })
})
const stopListening = listenMotionChanges(() => { if (document.hidden || prefersReducedMotion()) settle() })
onBeforeUnmount(() => { settle(); stopListening() })
function cancel() { if (!props.busy) { settle(); motion.close(() => emit('cancel')) } }
function backdropClose(event: MouseEvent) { if (isBackdropClick(event, dialog.value)) cancel() }
function retry() { closeButton.value?.focus({ preventScroll: true }); emit('retry') }
function apply() { if (!props.busy && !props.loading && !props.error) emit('apply', mode.value === 'full' ? 'full' : { ...parts }) }
onMounted(() => motion.open())
</script>
<style scoped>
.history-reuse-dialog { position:fixed; inset:var(--desktop-chrome-height,0px) 0 0; margin:auto; width:min(620px,calc(100vw - 48px)); height:min(560px,calc(100dvh - var(--desktop-chrome-height,0px) - 2 * var(--s-4))); max-height:calc(100dvh - var(--desktop-chrome-height,0px) - 2 * var(--s-4)); padding:var(--s-5); overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-xl); background:var(--bg-surface); color:var(--text-primary); }
.history-reuse-dialog[open] { display:flex; flex-direction:column; gap:var(--s-4); }
.history-reuse-dialog::backdrop { background:var(--art-scrim); }
header { display:flex; flex:none; align-items:flex-start; justify-content:space-between; gap:var(--s-3); }
header > div { min-width:0; }
header > button { flex:none; }
header p { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
h2 { margin:0; font-size:var(--fs-title-xs); }
p { color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); margin:var(--s-2) 0 0; overflow-wrap:anywhere; }
.reuse-body { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; scroll-padding-block:var(--s-2); }
.reuse-feedback { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--s-3); min-height:100%; padding:var(--s-3); text-align:center; }
.reuse-feedback > .archive-icon { width:32px; height:32px; flex:none; color:var(--accent); --icon-stroke:var(--icon-stroke-lg); }
fieldset { border:1px solid var(--border-soft); border-radius:var(--r-md); padding:var(--s-3); margin:0 0 var(--s-3); }
legend { font-size:var(--fs-label); font-weight:600; padding-inline:var(--s-1); }
label { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); min-height:40px; font-size:var(--fs-label); cursor:pointer; }
small { color:var(--text-secondary); font-size:var(--fs-label-xs); }
input { accent-color:var(--accent); }
input:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
input:disabled, button:disabled { color:var(--text-disabled); }
footer { display:flex; flex:none; flex-wrap:wrap; justify-content:flex-end; gap:var(--s-2); }
</style>
