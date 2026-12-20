<template>
  <section v-if="showEntry || state !== 'idle' || notice || open || capturing" class="companion-watch"
    :data-dock="docked || undefined" :data-state="state" :aria-label="companionCommonText('screenWatch')">
    <div class="companion-watch-controls" data-companion-interactive>
      <StudioPopover v-model:open="open" :label="companionWatchText('watchSettings')" :side="docked ? 'top' : 'bottom'" :align="docked ? 'start' : 'end'" content-class="companion-watch-popover">
        <template #trigger>
          <button class="btn btn-quiet btn-sm companion-watch-trigger" type="button" :disabled="capturing || state === 'choosing'">
            <ArchiveIcon name="eye" /><span>{{ capturing ? companionWatchText('watchingScreen') : active ? status : state === 'choosing' ? companionWatchText('choosingScreen') : companionCommonText('screenWatch') }}</span>
            <span class="sr-only">{{ companionCommonText('settings') }}</span>
          </button>
        </template>
        <div class="companion-watch-settings">
          <div class="companion-watch-heading">
            <strong>{{ companionWatchText('liveWatch') }}</strong>
            <button class="btn btn-quiet btn-sm" type="button" @click="open = false; emit('room')">{{ companionWatchText('characterRoom') }}</button>
          </div>
          <p v-if="!supported">{{ companionWatchText('unsupportedWatch', { value: desktop ? companionWatchText('useSingleCapture') : companionWatchText('useSharingBrowser') }) }}</p>
          <p v-else-if="!origin">{{ companionWatchText('connectVisionFirst') }}</p>
          <template v-else>
            <div v-if="nativeMode" class="companion-watch-source-row">
              <StudioSelect class="companion-watch-source-select" :model-value="selectedSourceId" :label="companionWatchText('watchSource')"
                :options="sourceOptions" size="sm" @update:model-value="onSelectSource" />
              <button class="btn btn-quiet btn-sm companion-watch-refresh" type="button" :disabled="loadingSources"
                @click="refreshSources">{{ loadingSources ? companionWatchText('refreshing') : companionWatchText('refresh') }}</button>
            </div>
            <p>{{ companionWatchText('watchConsentLead') }} <span class="watch-origin">{{ origin }}</span> {{ companionWatchText('watchConsentEnd') }}</p>
            <div v-if="state === 'idle'" class="companion-watch-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="busy || capturing" @click="beginWatch">
                <ArchiveIcon name="eye" />{{ nativeMode ? companionWatchText('startWatch') : companionWatchText('chooseSharedScreen') }}
              </button>
              <button v-if="desktop" class="btn btn-ghost btn-sm" type="button" :disabled="!singleReady || busy || capturing"
                @click="open = false; emit('capture')">{{ busy ? companionWatchText('waitForChat') : companionWatchText('captureOnce') }}</button>
            </div>
            <StudioSelect :model-value="pace" :label="companionWatchText('interactionFrequency')" :options="paceOptions" size="sm"
              @update:model-value="setPace" />
            <ToggleSwitch v-if="!nativeMode && state === 'idle'" v-model="listenForGaps" class="companion-watch-audio" :label="companionWatchText('waitForSilence')">
              <span>{{ companionWatchText('waitForSilence') }}</span>
            </ToggleSwitch>
            <small v-if="!nativeMode && state === 'idle' && listenForGaps">{{ companionWatchText('sharedAudioLocal') }}</small>
            <small v-if="!nativeMode && active && listenForGaps">{{ audioAvailable ? companionWatchText('detectingSharedAudio') : companionWatchText('sharedAudioMissing') }}</small>
            <small v-if="nativeMode && active && activeSourceTitle">{{ companionWatchText('currentScreen', { activeSourceTitle }) }}</small>
          </template>
          <div v-if="desktop && state === 'idle' && (!supported || !origin)" class="companion-watch-once">
            <button class="btn btn-ghost btn-sm" type="button" :disabled="!singleReady || busy || capturing"
              @click="open = false; emit('capture')"><ArchiveIcon name="eye" />{{ busy ? companionWatchText('waitForChat') : companionWatchText('captureOnce') }}</button>
          </div>
        </div>
      </StudioPopover>
      <button v-if="capturing" class="btn btn-quiet btn-sm" type="button" @click="emit('cancel')">{{ companionCommonText('cancelWatch') }}</button>
      <button v-else-if="state === 'choosing'" class="btn btn-quiet btn-sm" type="button" @click="stop">{{ companionWatchText('cancelSelection') }}</button>
      <template v-else-if="active">
        <button v-if="state === 'watching'" class="btn btn-quiet btn-sm" type="button" :disabled="!canInspect" @click="inspectNow">{{ companionWatchText('inspectNow') }}</button>
        <button class="btn btn-quiet btn-sm" type="button" @click="state === 'paused' ? resume() : pause()">
          {{ state === 'paused' ? companionWatchText('resume') : companionWatchText('pause') }}
        </button>
        <button class="btn btn-quiet btn-sm companion-watch-stop" type="button" @click="open = false; stop()">{{ companionWatchText('endWatch') }}</button>
      </template>
      <button v-else-if="notice" class="btn btn-quiet btn-sm" type="button" @click="notice = ''; open = false">{{ companionWatchText('collapse') }}</button>
    </div>
    <span v-if="active" class="sr-only" role="status">{{ status }}</span>
    <p v-if="notice" class="companion-watch-feedback" role="status">{{ notice }}</p>
    <p v-else-if="comment" class="companion-watch-comment" aria-live="polite">{{ comment }}</p>
  </section>
</template>

<script setup lang="ts">
import { companionCommonText } from '@/i18n/companionCommon'
import { companionWatchText } from '@/i18n/companionWatch'
import { computed, defineAsyncComponent, watch } from 'vue'
import { ToggleSwitch } from '@/components/chatSettingsControls'
import StudioPopover from '@/components/ui/StudioPopover.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { ScreenWatchPace, useCompanionScreenWatch } from '@/composables/chat/useCompanionScreenWatch'

const props = defineProps<{
  controller: ReturnType<typeof useCompanionScreenWatch>; showEntry: boolean; docked?: boolean
  desktop: boolean; singleReady: boolean; busy: boolean; capturing: boolean
}>()
const emit = defineEmits<{ capture: []; cancel: []; room: [] }>()
const open = defineModel<boolean>('open', { required: true })
const StudioSelect = defineAsyncComponent(() => import('@/components/ui/StudioSelect.vue'))
const {
  state, pace, listenForGaps, audioAvailable, comment, notice, supported, nativeMode,
  sources, loadingSources, selectedSourceId, activeSourceTitle, origin, canInspect, status,
  refreshSources, selectSource, start, pause, resume, inspectNow, stop,
} = props.controller
const active = computed(() => state.value === 'watching' || state.value === 'paused')
const paceOptions = computed(() => [
  { value: 'live', label: companionWatchText('paceLive') },
  { value: 'balanced', label: companionWatchText('paceBalanced') },
  { value: 'quiet', label: companionWatchText('paceQuiet') },
])
const sourceOptions = computed(() => {
  if (!sources.value.length) return [{ value: 'monitor:0', label: companionWatchText('mainScreen') }]
  return sources.value.map(item => ({
    value: item.id,
    label: item.kind === 'monitor' ? item.title : companionWatchText('windowTitle', { title: item.title }),
  }))
})
function setPace(value: unknown) {
  if (value === 'live' || value === 'balanced' || value === 'quiet') pace.value = value as ScreenWatchPace
}
function onSelectSource(value: unknown) {
  if (typeof value === 'string' && value) selectSource(value)
}
function beginWatch() {
  open.value = false
  void start()
}
watch(state, next => { if (next === 'choosing') open.value = false })
watch(open, shown => {
  if (shown) {
    if (state.value === 'idle') notice.value = ''
    if (nativeMode.value) void refreshSources()
  }
}, { immediate: true })
</script>

<style scoped>
.companion-watch { position:absolute; z-index:var(--z-overlay); inset-block-start:var(--s-2); inset-inline-start:var(--s-2); max-inline-size:calc(100% - 2 * var(--s-2)); display:grid; gap:var(--s-1); justify-items:start; pointer-events:none; }
.companion-watch-controls { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1); pointer-events:auto; }
.companion-watch:not([data-dock]) .companion-watch-controls { background:var(--bg-surface); border:1px solid var(--border-soft); border-radius:var(--r-md); box-shadow:var(--shadow-sm); }
.companion-watch[data-dock] { display:contents; }
.companion-watch[data-dock] :is(.companion-watch-feedback,.companion-watch-comment) {
  order:-1; flex:1 1 100%; max-inline-size:none; padding:var(--s-1) var(--s-2);
  border:0; background:var(--bg-elevated); border-radius:var(--r-md);
}
.companion-watch-controls .btn { padding-inline:var(--s-2); min-block-size:var(--control-height-sm); }
.companion-watch-trigger { gap:var(--s-1); }
.companion-watch[data-state="watching"] .companion-watch-trigger { color:var(--accent); background:var(--bg-hover); }
.companion-watch-stop { color:var(--danger-text); }
.companion-watch-once { display:flex; padding-block-start:var(--s-2); border-top:1px solid var(--border-soft); }
.companion-watch-heading { display:flex; align-items:center; justify-content:space-between; }
.companion-watch-heading .btn-quiet { padding-inline:var(--s-1); color:var(--accent); }
.companion-watch-actions { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.companion-watch-actions .btn-primary { gap:var(--s-1); }
.companion-watch-actions svg { inline-size:16px; block-size:16px; }
.companion-watch-source-row { display:flex; align-items:flex-end; gap:var(--s-1); }
.companion-watch-source-select { flex:1; min-inline-size:0; }
.companion-watch-refresh { flex:none; min-block-size:var(--control-height-sm); }
.companion-watch-trigger svg { inline-size:16px; block-size:16px; }
.companion-watch-controls .btn:focus-visible { outline:2px solid var(--focus-color); outline-offset:-2px; box-shadow:none; }
.companion-watch-feedback,.companion-watch-comment { margin:0; max-inline-size:32ch; padding:var(--s-2) var(--s-3); background:var(--bg-elevated); border:1px solid var(--border-soft); border-radius:var(--r-lg); color:var(--text-primary); overflow-wrap:anywhere; font-size:var(--fs-body-sm); }
.companion-watch-settings { display:grid; gap:var(--s-2); color:var(--text-primary); font-size:var(--fs-body-sm); }
:global(:root body .studio-popover.companion-watch-popover[data-fluid-glass]) {
  --material-fill:var(--bg-surface);
  inline-size:min(328px,calc(100vw - 32px));
  padding:var(--s-3);
  background:var(--bg-surface);
}
.companion-watch-settings p { margin:0; color:var(--text-secondary); line-height:var(--lh-body); }
.companion-watch-audio { display:flex; align-items:center; gap:var(--s-2); }
.companion-watch-settings small { color:var(--text-secondary); }
.watch-origin { color:var(--text-primary); overflow-wrap:anywhere; }
@media (max-height:420px) {
  .companion-watch-settings,.companion-watch-once { gap:var(--s-1); }
  .companion-watch-settings p { line-height:var(--lh-label); }
}
</style>
