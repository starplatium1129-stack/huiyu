<script setup lang="ts">
import { ref } from 'vue'
import type { useAnime25DStage } from '@/composables/useAnime25DStage'
import { tStageAvatarControls } from '@/i18n/stageAvatarControls'

const props = defineProps<{ runtime: ReturnType<typeof useAnime25DStage> }>()
const input = ref<HTMLInputElement | null>(null)
const folderInput = ref<HTMLInputElement | null>(null)

function choose(el: HTMLInputElement | null) {
  if (!el) return
  // The character can change while the native picker is open.
  const { current } = props.runtime.captureTarget()
  el.onchange = () => {
    el.onchange = null
    const files = Array.from(el.files ?? [])
    el.value = ''
    if (!current() || !files.length) return
    if (el === folderInput.value) void props.runtime.uploadBananaFolder(files)
    else if (el === input.value) void props.runtime.upload(files[0])
  }
  el.click()
}
</script>

<template>
  <section class="anime25d-settings" :aria-label="tStageAvatarControls('ikiAria')">
    <input
      ref="input"
      type="file"
      accept=".iki,.psd,application/json,image/vnd.adobe.photoshop"
      hidden
    />
    <input ref="folderInput" type="file" webkitdirectory multiple hidden />
    <header class="anime25d-head">
      <strong class="anime25d-title">{{ tStageAvatarControls('ikiAria') }}</strong>
      <a class="anime25d-link" href="https://zeikar.dev/iki/" target="_blank" rel="noopener noreferrer">{{ tStageAvatarControls('ikiEditorLink') }} ↗</a>
    </header>
    <div v-if="runtime.modelName.value" class="anime25d-status">
      <span class="anime25d-filename">{{ runtime.modelName.value }}</span>
      <span v-if="runtime.layerCount.value" class="anime25d-badge">{{ tStageAvatarControls('ikiLayerCount', { source: runtime.sourceKind.value === 'banana' ? tStageAvatarControls('ikiSourceBanana') : runtime.sourceKind.value === 'psd' ? tStageAvatarControls('ikiSourcePsd') : '', count: runtime.layerCount.value }) }}</span>
    </div>
    <div class="anime25d-actions">
      <button
        class="btn btn-ghost btn-sm"
        type="button"
        :disabled="runtime.busy.value"
        @click="choose(input)"
      >{{ runtime.operation.value === 'upload' ? tStageAvatarControls('ikiParsing') : (runtime.selected.value ? tStageAvatarControls('ikiReplace') : tStageAvatarControls('ikiImport')) }}</button>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="runtime.busy.value" @click="choose(folderInput)">{{ tStageAvatarControls('ikiImportBanana') }}</button>
      <button
        v-if="runtime.selected.value"
        class="btn btn-quiet btn-sm"
        type="button"
        :disabled="runtime.busy.value"
        @click="runtime.remove()"
      >{{ runtime.operation.value === 'remove' ? tStageAvatarControls('ikiRemoving') : tStageAvatarControls('ikiRemove') }}</button>
    </div>
    <p v-for="(warn, idx) in runtime.warnings.value" :key="idx" class="anime25d-warning">{{ warn }}</p>
    <p v-if="runtime.settingsError.value || runtime.error.value" role="alert">{{ runtime.settingsError.value || runtime.error.value }}</p>
  </section>
</template>

<style scoped>
.anime25d-settings { display: grid; gap: var(--s-2); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-surface); color: var(--text-primary); font-size: var(--fs-label-sm); }
.anime25d-head { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); }
.anime25d-title { font-size: var(--fs-label-sm); font-weight: 600; color: var(--text-primary); }
.anime25d-link { font-size: var(--fs-label-xs); color: var(--text-secondary); text-decoration: none; white-space: nowrap; }
.anime25d-link:hover { color: var(--text-primary); text-decoration: underline; }
.anime25d-status { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); padding: var(--s-1) var(--s-2); border-radius: var(--r-sm); background: var(--bg-elevated); font-size: var(--fs-label-xs); }
.anime25d-filename { overflow-wrap: anywhere; color: var(--text-primary); }
.anime25d-badge { margin-inline-start: auto; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.anime25d-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.anime25d-actions .btn { flex: 1 1 auto; }
.anime25d-settings p { margin: 0; color: var(--text-secondary); line-height: var(--lh-body); font-size: var(--fs-label-xs); }
.anime25d-warning { color: var(--text-secondary); }
.anime25d-settings [role="alert"] { color: var(--danger-text, var(--danger)); }
.anime25d-settings button:disabled { color: var(--text-disabled); }
</style>
