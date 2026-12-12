<template>
  <aside id="studio-dock" class="studio-dock" aria-labelledby="studio-dock-title">
    <div class="studio-dock-resize" role="separator" tabindex="0" aria-label="调节副面板宽度" aria-orientation="vertical"
      aria-controls="studio-dock" :aria-valuemin="dock.limits.value.min" :aria-valuemax="dock.limits.value.max"
      :aria-valuenow="dock.width.value" :aria-valuetext="dock.width.value + ' 像素'"
      @pointerdown="begin" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish" @keydown="keyResize" />
    <section class="studio-dock-surface">
      <header class="studio-dock-header">
        <div><small>创作侧栏</small><h2 id="studio-dock-title">手边工作区</h2></div>
        <button class="btn btn-ghost btn-sm" type="button" aria-label="关闭创作副面板" @click="emit('close')"><ArchiveIcon name="close" /></button>
      </header>
      <div class="studio-dock-tabs" role="group" aria-label="切换副面板视图">
        <button v-for="item in tabs" :key="item.id" class="btn btn-ghost btn-sm" type="button"
          :aria-pressed="dock.tab.value === item.id" @click="dock.chooseTab(item.id)">{{ item.label }}</button>
      </div>
      <div class="studio-dock-content">
        <p v-if="dock.tab.value !== 'companion'" class="studio-dock-hint">点击填入，或把卡片拖到左侧工作区。不会自动生成。</p>
        <component :is="panels[dock.tab.value]" />
      </div>
      <p class="studio-dock-feedback" role="status">{{ dock.busy.value ? '正在读取并填入配方…' : dock.notice.value }}</p>
    </section>
  </aside>
</template>

<script setup lang="ts">
import { defineAsyncComponent, onScopeDispose } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useStudioDock } from './useStudioDock'
import type { StudioDockTab } from './studioDockContract'

const emit = defineEmits<{ close: [] }>()
const dock = useStudioDock()!
const tabs: Array<{ id: StudioDockTab; label: string }> = [
  { id: 'inspiration', label: '灵感速选' }, { id: 'recent', label: '近期作品' }, { id: 'companion', label: '角色互动' },
]
const panels = {
  inspiration: defineAsyncComponent(() => import('./StudioDockInspiration.vue')),
  recent: defineAsyncComponent(() => import('./StudioDockRecent.vue')),
  companion: defineAsyncComponent(() => import('./StudioDockCompanion.vue')),
}
let pointer: { id: number; x: number; width: number; element: HTMLElement; moved: boolean } | null = null
let frame = 0, pending: number | undefined
function paint() {
  frame = 0
  if (pending !== undefined) dock.resize(pending)
  pending = undefined
}
function begin(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return
  const element = event.currentTarget
  element.setPointerCapture(event.pointerId)
  pointer = { id: event.pointerId, x: event.clientX, width: dock.width.value, element, moved: false }
}
function move(event: PointerEvent) {
  if (!pointer || event.pointerId !== pointer.id) return
  if (!pointer.moved && Math.abs(pointer.x - event.clientX) < 3) return
  pointer.moved = true
  pending = pointer.width + pointer.x - event.clientX
  if (!frame) frame = requestAnimationFrame(paint)
}
function finish(event?: PointerEvent) {
  if (!pointer || event && event.pointerId !== pointer.id) return
  const active = pointer
  pointer = null
  if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
  if (frame) cancelAnimationFrame(frame)
  paint()
  if (active.moved) dock.save()
}
function keyResize(event: KeyboardEvent) {
  const step = event.shiftKey ? 32 : 12
  const value = event.key === 'ArrowLeft' ? dock.width.value + step
    : event.key === 'ArrowRight' ? dock.width.value - step
      : event.key === 'Home' ? dock.limits.value.min : event.key === 'End' ? dock.limits.value.max : null
  if (value === null) return
  event.preventDefault()
  dock.resize(value); dock.save()
}
onScopeDispose(() => finish())
</script>

<style scoped>
.studio-dock { color:var(--text-primary); min-width:0; padding:var(--s-2) var(--s-2) var(--s-2) 0; position:relative; }
.studio-dock-surface { position:sticky; top:calc(var(--desktop-chrome-height, 0px) + var(--app-navigation-visible-height, 0px) + var(--s-2)); display:grid; grid-template-rows:auto auto minmax(0,1fr) auto; max-height:calc(100dvh - var(--desktop-chrome-height, 0px) - var(--app-navigation-visible-height, 0px) - var(--s-4)); min-height:15rem; background:var(--glass-fill, var(--bg-surface)); border:1px solid var(--glass-edge, var(--border-soft)); border-radius:var(--r-lg); box-shadow:var(--shadow-glass-md); }
.studio-dock-header { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); padding:var(--s-4) var(--s-3) var(--s-2); }
.studio-dock-header h2,.studio-dock-hint,.studio-dock-feedback { margin:0; }
.studio-dock-header h2 { font-size:var(--fs-title-sm); line-height:var(--lh-tight); }
.studio-dock-header small,.studio-dock-hint { color:var(--text-secondary); font-size:var(--fs-label); }
.studio-dock-tabs { display:flex; flex-wrap:wrap; gap:var(--s-1); padding:var(--s-2) var(--s-3); border-bottom:1px solid var(--border-soft); }
.studio-dock-tabs button[aria-pressed="true"] { background:var(--bg-elevated, var(--bg-surface)); border-color:var(--border-strong); color:var(--text-primary); }
.studio-dock-content { overflow:auto; overscroll-behavior:contain; padding:var(--s-3); }
.studio-dock-hint { margin-block-end:var(--s-2); }
.studio-dock-feedback { color:var(--text-secondary); font-size:var(--fs-label); padding-inline:var(--s-3); }
.studio-dock-feedback:not(:empty) { padding-block:var(--s-2); border-top:1px solid var(--border-soft); }
.studio-dock-resize { position:absolute; z-index:var(--z-raised); inset:0 auto 0 -6px; width:12px; cursor:col-resize; touch-action:none; }
.studio-dock-resize:focus-visible { outline:0; box-shadow:inset 0 0 0 2px var(--focus-color); border-radius:var(--r-sm); }
@media (hover:hover) { .studio-dock-resize:hover { background:var(--border-soft); } }
/* Pixel-only furniture uses the existing paper and wood tokens; neither theme
   relies on a backdrop blur, including nested popup/tab controls. */
:root[data-theme-style='terraria'] .studio-dock-surface { background-color:var(--bg-surface); background-image:var(--terraria-paper); background-size:auto,256px 256px; border:2px solid var(--terraria-soil); box-shadow:var(--shadow-md); border-radius:var(--r-sm); }
@media (forced-colors:active) {
  .studio-dock-tabs button[aria-pressed="true"] { border-color:SelectedItem; color:SelectedItem; }
  .studio-dock-resize:focus-visible { outline:2px solid Highlight; }
}
</style>
