<template>
  <section v-if="showEntry || state !== 'idle' || notice || open || capturing" class="companion-watch"
    :data-dock="docked || undefined" :data-state="state" aria-label="看屏">
    <div class="companion-watch-controls" data-companion-interactive>
      <StudioPopover v-model:open="open" label="看屏设置" :side="docked ? 'top' : 'bottom'" :align="docked ? 'start' : 'end'" content-class="companion-watch-popover">
        <template #trigger>
          <button class="btn btn-quiet btn-sm companion-watch-trigger" type="button" :disabled="capturing || state === 'choosing'">
            <ArchiveIcon name="eye" /><span>{{ capturing ? '正在看屏' : active ? status : state === 'choosing' ? '正在选画面' : '看屏' }}</span>
            <span class="sr-only">设置</span>
          </button>
        </template>
        <div class="companion-watch-settings">
          <div class="companion-watch-heading">
            <strong>实时看屏</strong>
            <button class="btn btn-quiet btn-sm" type="button" @click="open = false; emit('room')">角色房间</button>
          </div>
          <p v-if="!supported">当前窗口不支持实时看屏。{{ desktop ? '可改用单次截图。' : '请使用支持共享屏幕的浏览器。' }}</p>
          <p v-else-if="!origin">请先在角色房间连接支持图片的聊天模型。</p>
          <template v-else>
            <div v-if="nativeMode" class="companion-watch-source-row">
              <StudioSelect class="companion-watch-source-select" :model-value="selectedSourceId" label="观看目标"
                :options="sourceOptions" size="sm" @update:model-value="onSelectSource" />
              <button class="btn btn-quiet btn-sm companion-watch-refresh" type="button" :disabled="loadingSources"
                @click="refreshSources">{{ loadingSources ? '刷新中' : '刷新' }}</button>
            </div>
            <p>开启后桌宠会持续留意画面变化，自动发一帧给 <span class="watch-origin">{{ origin }}</span> 并回应。结束后立即停止抓取。</p>
            <div v-if="state === 'idle'" class="companion-watch-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="busy || capturing" @click="beginWatch">
                <ArchiveIcon name="eye" />{{ nativeMode ? '开始实时看屏' : '选择共享画面' }}
              </button>
              <button v-if="desktop" class="btn btn-ghost btn-sm" type="button" :disabled="!singleReady || busy || capturing"
                @click="open = false; emit('capture')">{{ busy ? '等待对话完成' : '只看一次' }}</button>
            </div>
            <StudioSelect :model-value="pace" label="互动频率" :options="paceOptions" size="sm"
              @update:model-value="setPace" />
            <ToggleSwitch v-if="!nativeMode && state === 'idle'" v-model="listenForGaps" class="companion-watch-audio" label="等共享声音停下再开口">
              <span>等共享声音停下再开口</span>
            </ToggleSwitch>
            <small v-if="!nativeMode && state === 'idle' && listenForGaps">在共享选择器中开启声音。声音只在本机用来判断空档。</small>
            <small v-if="!nativeMode && active && listenForGaps">{{ audioAvailable ? '正在本机检测共享声音' : '此来源暂未提供可检测的共享声音' }}</small>
            <small v-if="nativeMode && active && activeSourceTitle">当前画面：{{ activeSourceTitle }}</small>
          </template>
          <div v-if="desktop && state === 'idle' && (!supported || !origin)" class="companion-watch-once">
            <button class="btn btn-ghost btn-sm" type="button" :disabled="!singleReady || busy || capturing"
              @click="open = false; emit('capture')"><ArchiveIcon name="eye" />{{ busy ? '等待对话完成' : '只看一次' }}</button>
          </div>
        </div>
      </StudioPopover>
      <button v-if="capturing" class="btn btn-quiet btn-sm" type="button" @click="emit('cancel')">取消看屏</button>
      <button v-else-if="state === 'choosing'" class="btn btn-quiet btn-sm" type="button" @click="stop">取消选择</button>
      <template v-else-if="active">
        <button v-if="state === 'watching'" class="btn btn-quiet btn-sm" type="button" :disabled="!canInspect" @click="inspectNow">看现在</button>
        <button class="btn btn-quiet btn-sm" type="button" @click="state === 'paused' ? resume() : pause()">
          {{ state === 'paused' ? '继续' : '暂停' }}
        </button>
        <button class="btn btn-quiet btn-sm companion-watch-stop" type="button" @click="open = false; stop()">结束看屏</button>
      </template>
      <button v-else-if="notice" class="btn btn-quiet btn-sm" type="button" @click="notice = ''; open = false">收起</button>
    </div>
    <span v-if="active" class="sr-only" role="status">{{ status }}</span>
    <p v-if="notice" class="companion-watch-feedback" role="status">{{ notice }}</p>
    <p v-else-if="comment" class="companion-watch-comment" aria-live="polite">{{ comment }}</p>
  </section>
</template>

<script setup lang="ts">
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
const paceOptions = [
  { value: 'live', label: '实时积极（约 12 秒）' },
  { value: 'balanced', label: '适中（约 24 秒）' },
  { value: 'quiet', label: '安静（约 45 秒）' },
]
const sourceOptions = computed(() => {
  if (!sources.value.length) return [{ value: 'monitor:0', label: '主屏幕' }]
  return sources.value.map(item => ({
    value: item.id,
    label: item.kind === 'monitor' ? item.title : `窗口 · ${item.title}`,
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
