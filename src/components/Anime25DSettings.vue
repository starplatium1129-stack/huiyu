<script setup lang="ts">
import { ref } from 'vue'
import type { useAnime25DStage } from '@/composables/useAnime25DStage'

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
  <section class="anime25d-settings" aria-label="Iki 2.5D 立绘">
    <input
      ref="input"
      type="file"
      accept=".iki,.psd,application/json,image/vnd.adobe.photoshop"
      hidden
    />
    <input ref="folderInput" type="file" webkitdirectory multiple hidden />
    <p>导入 Iki 编辑器导出的 .iki 模型，或带标准分层命名的 .psd 文件，由本地 WebGL2 引擎实时驱动眨眼、眼神追踪与口型同步。</p>
    <div class="anime25d-actions">
      <button
        class="btn btn-ghost"
        type="button"
        :disabled="runtime.busy.value"
        @click="choose(input)"
      >{{ runtime.operation.value === 'upload' ? '正在解析与绑骨…' : (runtime.selected.value ? '更换 .iki / PSD' : '导入 .iki / 分层 PSD') }}</button>
      <button class="btn btn-ghost" type="button" :disabled="runtime.busy.value" @click="choose(folderInput)">导入 Banana 3 拆件包</button>
      <button
        v-if="runtime.selected.value"
        class="btn btn-ghost"
        type="button"
        :disabled="runtime.busy.value"
        @click="runtime.remove()"
      >{{ runtime.operation.value === 'remove' ? '正在切回…' : '切回原立绘' }}</button>
    </div>
    <span v-if="runtime.modelName.value" class="anime25d-filename">
      {{ runtime.modelName.value }}
      <template v-if="runtime.layerCount.value">（{{ runtime.sourceKind.value === 'banana' ? '拆件包自动绑骨 · ' : runtime.sourceKind.value === 'psd' ? 'PSD 自动绑骨 · ' : '' }}{{ runtime.layerCount.value }} 个部件）</template>
    </span>
    <p v-for="(warn, idx) in runtime.warnings.value" :key="idx" class="anime25d-warning">{{ warn }}</p>
    <p v-if="runtime.settingsError.value || runtime.error.value" role="alert">{{ runtime.settingsError.value || runtime.error.value }}</p>
    <p class="anime25d-hint">
      可在 <a href="https://zeikar.dev/iki/" target="_blank" rel="noopener noreferrer">Iki 在线编辑器</a> 精调网格与物理参数后导出 .iki 直接导入。
    </p>
  </section>
</template>

<style scoped>
.anime25d-settings { display: grid; gap: var(--s-2); padding-block: var(--s-3); color: var(--text-primary); font-size: var(--fs-label-sm); }
.anime25d-settings p { margin: 0; color: var(--text-secondary); line-height: var(--lh-body); }
.anime25d-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.anime25d-filename { overflow-wrap: anywhere; }
.anime25d-warning { color: var(--text-secondary); }
.anime25d-settings [role="alert"] { color: var(--danger); }
.anime25d-settings button:disabled { color: var(--text-disabled); }
.anime25d-settings a { color: var(--text-primary); text-decoration: underline; }
</style>
