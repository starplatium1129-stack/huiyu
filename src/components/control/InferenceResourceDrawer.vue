<template>
  <div class="inference-resource-panel">
    <div class="inference-resource-head">
      <h4 class="inference-resource-title">{{ inferenceResourceDrawerText('title') }}</h4>
      <span v-if="resourceSummaryMeta" class="inference-chip">{{ resourceSummaryMeta }}</span>
    </div>
    <div class="inference-drawer-body">
      <section v-if="discovery" class="inference-scan" aria-labelledby="inference-reuse-title">
        <div class="inference-scan-copy">
          <h4 id="inference-reuse-title">{{ inferenceResourceDrawerText('localScan') }}</h4>
          <span class="inference-chip">{{ inferenceResourceDrawerText('modelCount', { modelCount: discovery.modelCount }) }}</span>
          <span class="inference-chip">{{ discovery.loraCount }} LoRA</span>
        </div>
        <div class="inference-inline-actions">
          <button class="btn btn-quiet btn-sm" type="button" :disabled="busy" @click="emit('refresh')">{{ inferenceResourceDrawerText('scan') }}</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="busy || dirty || !discovery.canAdopt || !adoptionChanges" @click="emit('adopt')">
            {{ saving ? inferenceResourceDrawerText('saving') : !discovery.canAdopt ? inferenceResourceDrawerText('incomplete') : adoptionChanges ? inferenceResourceDrawerText('usePath') : inferenceResourceDrawerText('inUse') }}
          </button>
        </div>
        <p v-if="discovery.missing.length" class="inference-missing">{{ inferenceResourceDrawerText('missingList', { value: discovery.missing.join(' · ') }) }}</p>
      </section>

      <form class="inference-path-grid" :aria-label="inferenceResourceDrawerText('absolutePath')" @submit.prevent="emit('save')">
        <fieldset v-for="group in pathGroups" :key="group.fields[0].key" class="inference-path-card">
          <legend>{{ group.title }}</legend>
          <div v-for="field in group.fields" :key="field.key" class="inference-field">
            <label :for="field.id">
              <span>{{ field.label }}</span>
              <span v-if="diagnostics && field.key !== 'adapterPython'" class="inference-dot" :data-ok="diagnostics.files[field.key]">
                {{ diagnostics.files[field.key] ? inferenceResourceDrawerText('ready') : inferenceResourceDrawerText('missing') }}
              </span>
            </label>
            <input :id="field.id" v-model="field.model.value" class="input input-mono" type="text"
              :disabled="controlsLocked || overrides.includes(field.key)" spellcheck="false" autocomplete="off" />
          </div>
        </fieldset>
        <button v-if="pathDirty" class="inference-path-save btn btn-primary btn-sm" type="submit" :disabled="controlsLocked">
          {{ saving ? inferenceResourceDrawerText('saving') : inferenceResourceDrawerText('save') }}
        </button>
      </form>

      <details v-if="discovery?.pythonCandidates?.length" class="inference-python-reuse">
        <StudioDisclosureSummary>{{ inferenceResourceDrawerText('existingPython') }}</StudioDisclosureSummary>
        <div class="inference-python-list" data-disclosure-content>
          <p class="inference-missing">{{ inferenceResourceDrawerText('trust') }}</p>
          <div v-for="candidate in discovery.pythonCandidates" :key="candidate.python" class="inference-python-row">
            <div class="inference-address">
              <strong>{{ candidate.anima && candidate.adapters ? inferenceResourceDrawerText('animaAdapters') : candidate.anima ? 'Anima' : candidate.adapters ? inferenceResourceDrawerText('adapters') : inferenceResourceDrawerText('depsMissing') }}</strong>
              <code>{{ candidate.python }}</code>
            </div>
            <button v-if="candidate.anima || candidate.adapters" class="btn btn-quiet btn-sm" type="button"
              :disabled="busy || dirty || !canAdoptPython(candidate)" @click="emit('adoptPython', candidate)">{{ inferenceResourceDrawerText('usePython') }}</button>
          </div>
        </div>
      </details>
    </div>
  </div>
</template>

<script setup lang="ts">
import { inferenceResourceDrawerText } from '@/i18n/inferenceResourceDrawer'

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
      ? inferenceResourceDrawerText('scanMissing', { modelCount: props.discovery.modelCount, length: props.discovery.missing.length })
      : inferenceResourceDrawerText('scanComplete', { modelCount: props.discovery.modelCount, loraCount: props.discovery.loraCount })
  }
  return ''
})

function path(key: PathKey, id: string, label: string) {
  return {
    key, id, label,
    model: computed({ get: () => props.draft[key] ?? '', set: (value: string) => emit('edit', { [key]: value }) }),
  }
}

const pathGroups = computed(() => [
  { title: inferenceResourceDrawerText('modelDir'), fields: [
    path('modelsRoot', 'inference-modelsRoot', inferenceResourceDrawerText('modelRoot')),
    path('lorasRoot', 'inference-lorasRoot', inferenceResourceDrawerText('loraDir')),
  ] },
  { title: inferenceResourceDrawerText('environment'), fields: [
    path('python', 'inference-python', 'Anima Python'),
    path('adapterPython', 'inference-adapter-python', inferenceResourceDrawerText('adapterPython')),
    path('worker', 'inference-worker', inferenceResourceDrawerText('worker')),
  ] },
])
</script>

<style scoped>
.inference-resource-panel { display: grid; gap: var(--s-2); min-inline-size: 0; }
.inference-resource-panel .inference-drawer-body { padding-block: var(--s-2) 0; }
.inference-resource-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2); }
.inference-resource-title { margin: 0; font-size: var(--fs-label); font-weight: 600; color: var(--text-primary); }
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
