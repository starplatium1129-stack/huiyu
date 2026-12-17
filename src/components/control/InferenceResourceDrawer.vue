<template>
  <details class="inference-drawer inference-resource-drawer" :open="open" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <StudioDisclosureSummary>
      <span>本机资源与路径</span>
      <span v-if="resourceSummaryMeta" class="inference-summary-meta">{{ resourceSummaryMeta }}</span>
    </StudioDisclosureSummary>
    <div class="inference-drawer-body" data-disclosure-content>
      <section v-if="discovery" class="inference-scan" aria-labelledby="inference-reuse-title">
        <div class="inference-scan-copy">
          <h4 id="inference-reuse-title">本机扫描</h4>
          <span class="inference-chip">{{ discovery.modelCount }} 底模</span>
          <span class="inference-chip">{{ discovery.loraCount }} LoRA</span>
        </div>
        <div class="inference-inline-actions">
          <button class="btn btn-quiet btn-sm" type="button" :disabled="busy" @click="emit('refresh')">重新扫描</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="busy || dirty || !discovery.canAdopt || !adoptionChanges" @click="emit('adopt')">
            {{ saving ? '保存中…' : !discovery.canAdopt ? '待补齐' : adoptionChanges ? '采用路径' : '已采用' }}
          </button>
        </div>
        <p v-if="discovery.missing.length" class="inference-missing">尚缺：{{ discovery.missing.join(' · ') }}</p>
      </section>

      <form class="inference-path-grid" aria-label="本机绝对路径" @submit.prevent="emit('save')">
        <fieldset v-for="group in pathGroups" :key="group.title" class="inference-path-card">
          <legend>{{ group.title }}</legend>
          <div v-for="field in group.fields" :key="field.key" class="inference-field">
            <label :for="field.id">
              <span>{{ field.label }}</span>
              <span v-if="diagnostics && field.key !== 'adapterPython'" class="inference-dot" :data-ok="diagnostics.files[field.key]">
                {{ diagnostics.files[field.key] ? '就绪' : '缺失' }}
              </span>
            </label>
            <input :id="field.id" v-model="field.model.value" class="input input-mono" type="text"
              :disabled="controlsLocked || overrides.includes(field.key)" spellcheck="false" autocomplete="off" />
          </div>
        </fieldset>
        <button v-if="pathDirty" class="inference-path-save btn btn-primary btn-sm" type="submit" :disabled="controlsLocked">
          {{ saving ? '保存中…' : '保存设置' }}
        </button>
      </form>

      <details v-if="discovery?.pythonCandidates?.length" class="inference-python-reuse">
        <StudioDisclosureSummary>使用已有 Python 环境</StudioDisclosureSummary>
        <div class="inference-python-list" data-disclosure-content>
          <p class="inference-missing">仅采用信任的环境。采用后重启运行时。</p>
          <div v-for="candidate in discovery.pythonCandidates" :key="candidate.python" class="inference-python-row">
            <div class="inference-address">
              <strong>{{ candidate.anima && candidate.adapters ? 'Anima · 图像与视频适配器' : candidate.anima ? 'Anima' : candidate.adapters ? '图像与视频适配器' : 'CUDA PyTorch · 缺少扩展依赖' }}</strong>
              <code>{{ candidate.python }}</code>
            </div>
            <button v-if="candidate.anima || candidate.adapters" class="btn btn-quiet btn-sm" type="button"
              :disabled="busy || dirty || !canAdoptPython(candidate)" @click="emit('adoptPython', candidate)">
              采用此 Python
            </button>
          </div>
        </div>
      </details>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { InferenceDiagnostics, InferenceDiscovery, InferenceSettings, LocalPythonCandidate } from '@/types/generation'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'

type PathKey = 'modelsRoot' | 'lorasRoot' | 'python' | 'adapterPython' | 'worker'
const props = defineProps<{
  draft: InferenceSettings
  diagnostics: InferenceDiagnostics | null
  discovery: InferenceDiscovery | null
  busy: boolean
  saving: boolean
  dirty: boolean
  controlsLocked: boolean
  overrides: string[]
  pathDirty: boolean
  adoptionChanges: boolean
  canAdoptPython: (candidate: LocalPythonCandidate) => boolean
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{
  edit: [patch: Partial<InferenceSettings>]
  refresh: []
  save: []
  adopt: []
  adoptPython: [candidate: LocalPythonCandidate]
}>()

const resourceSummaryMeta = computed(() => {
  if (props.discovery) {
    return props.discovery.missing.length
      ? `${props.discovery.modelCount} 底模 · 尚缺 ${props.discovery.missing.length} 项`
      : `${props.discovery.modelCount} 底模 · ${props.discovery.loraCount} LoRA`
  }
  return ''
})

function path(key: PathKey, id: string, label: string) {
  return {
    key, id, label,
    model: computed({ get: () => props.draft[key] ?? '', set: (value: string) => emit('edit', { [key]: value }) }),
  }
}

const pathGroups = [
  { title: '模型目录', fields: [
    path('modelsRoot', 'inference-modelsRoot', '模型根目录'),
    path('lorasRoot', 'inference-lorasRoot', 'LoRA 目录'),
  ] },
  { title: '推理环境', fields: [
    path('python', 'inference-python', 'Anima Python'),
    path('adapterPython', 'inference-adapter-python', '适配器 Python（MOSS / Krea / Qwen / 视频）'),
    path('worker', 'inference-worker', '推理 Worker'),
  ] },
]
</script>

<style scoped>
.inference-resource-drawer[open] .inference-summary-meta { display: none; }
.inference-resource-drawer[open] .inference-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: auto; }
.inference-dot { font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-dot[data-ok='true'] { color: var(--success-text); }

.inference-scan, .inference-scan-copy, .inference-python-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.inference-scan, .inference-python-row { justify-content: space-between; }
.inference-scan { padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-elevated); }
.inference-scan h4 { margin: 0 var(--s-1) 0 0; font-size: var(--fs-label-sm); }
.inference-scan > .inference-missing { flex-basis: 100%; }
.inference-missing { margin: 0; font-size: var(--fs-label-xs); color: var(--text-secondary); }
.inference-path-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-3); }
.inference-path-card { display: grid; align-content: start; gap: var(--s-3); min-inline-size: 0; margin: 0; padding: var(--s-2) var(--s-4) var(--s-4); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-base); }
.inference-path-card legend { padding-inline: var(--s-1); font-size: var(--fs-label-sm); font-weight: 600; }
.inference-path-card .inference-dot { flex-shrink: 0; }
.inference-path-card .inference-dot[data-ok='false'] { color: var(--warning-text); }
.inference-path-save { grid-column: 1 / -1; justify-self: end; }
.inference-python-reuse { border-block-start: 1px solid var(--border-soft); }
.inference-python-reuse > :deep(summary) { color: var(--text-secondary); font-size: var(--fs-label-sm); }
.inference-python-list { display: grid; gap: var(--s-2); padding-block: var(--s-2); }
.inference-python-row { padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-sm); background: var(--bg-base); }
.inference-python-row > .inference-address { flex: 1 1 18rem; font-size: var(--fs-label-sm); }
.inference-python-row code { color: var(--text-secondary); font-size: var(--fs-label-xs); }

summary { cursor: pointer; min-height: var(--control-height); align-content: center; color: var(--text-primary); }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }

@container (max-width: 640px) {
  .inference-path-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
