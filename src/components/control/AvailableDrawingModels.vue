<template>
  <section class="available-models" :aria-labelledby="titleId" :aria-busy="loading && !available.length">
    <header class="available-models-head">
      <div class="available-models-title">
        <h3 :id="titleId" ref="title" tabindex="-1">{{ remote ? availableDrawingModelsText('remoteModels') : provider === 'comfy' ? availableDrawingModelsText('comfyModels') : availableDrawingModelsText('readyModels') }}</h3>
        <span v-if="readyCount" class="available-models-count">{{ readyCount }}</span>
      </div>
      <div class="available-model-actions">
        <button class="btn btn-quiet btn-sm" type="button" :disabled="loading" @click="requestRefresh($event)">
          <ArchiveIcon name="refresh" />
          {{ loading ? availableDrawingModelsText('checking') : availableDrawingModelsText('refresh') }}
        </button>
        <button v-if="remote" class="btn btn-quiet btn-sm" type="button" @click="emit('local')">{{ availableDrawingModelsText('setupLocal') }}</button>
        <button v-if="provider !== 'comfy'" class="btn btn-quiet btn-sm" type="button" @click="emit('manage')">{{ availableDrawingModelsText('manage') }}</button>
        <RouterLink v-if="selected" class="btn btn-primary btn-sm" :to="firstDrawingRoute(selected.value, selected.family)">
          <ArchiveIcon name="spark" />{{ availableDrawingModelsText('openStudio') }}</RouterLink>
      </div>
    </header>

    <fieldset v-if="groupedModels.length" class="available-model-fieldset">
      <legend class="sr-only">{{ availableDrawingModelsText('choose') }}</legend>
      <div class="available-model-grid">
        <div
          v-for="(group, index) in groupedModels"
          :key="group.baseId"
          class="available-model-card"
          :class="{ 'is-selected': isGroupSelected(group) }"
          :aria-busy="group.checking"
        >
          <input class="available-model-select" type="radio" :name="titleId" :value="group.baseId"
            :aria-labelledby="titleId + '-' + index" :checked="isGroupSelected(group)" :disabled="group.checking"
            @change="selectGroup(group)" @keydown.enter.prevent="selectGroup(group)" />
          <span :id="titleId + '-' + index" class="available-model-name">{{ group.label }}</span>
          <span class="available-model-meta">
            <span class="available-model-family">{{ familyLabel(group.family) }}</span>
            <span class="available-model-modes">
              <template v-if="group.sdcpp && group.python">
                <button
                  type="button"
                  class="available-model-mode available-model-mode-btn"
                  :class="{ 'is-active': modelId === group.sdcpp.value }"
                  :aria-pressed="modelId === group.sdcpp.value"
                  :aria-describedby="titleId + '-' + index"
                  :disabled="group.checking"
                  @click="selectVariant(group.sdcpp.value)"
                >{{ availableDrawingModelsText('native') }}</button>
                <button
                  type="button"
                  class="available-model-mode available-model-mode-btn"
                  :class="{ 'is-active': modelId === group.python.value }"
                  :aria-pressed="modelId === group.python.value"
                  :aria-describedby="titleId + '-' + index"
                  :disabled="group.checking"
                  @click="selectVariant(group.python.value)"
                >
                  Python
                </button>
              </template>
              <span v-else class="available-model-mode">{{ group.sdcpp ? availableDrawingModelsText('native') : 'Python' }}</span>
            </span>
            <ArchiveIcon name="success" class="available-model-check" />
          </span>
        </div>
      </div>
    </fieldset>

    <div v-if="statusNote" class="available-models-note">
      <span role="status">{{ statusNote }}</span>
      <button v-if="!loading && failures.length && failures.length < lists.length" type="button" class="btn btn-quiet btn-sm" @click="requestRefresh($event, true)">{{ availableDrawingModelsText('retryLists') }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { availableDrawingModelsText } from '@/i18n/availableDrawingModels'

import { computed, onScopeDispose, ref, shallowRef, useId, watch } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { apiClient } from '@/api/client'
import { mossStatus, qwenStatus } from '@/api/directModelApi'
import { mossModels, qwenModels } from '@/config/directImageModels'
import type { AnimaStatusResponse } from '@/composables/generation/animaSessionContract'
import { nativeRunnerMode, stripSdCppLabelSuffix, syncNativeRunnerModeFromModel } from '@/storage/nativeRunnerMode'
import { firstDrawingRoute, type SetupDrawingFamily } from '@/utils/localSetupPreparation'

interface ReadyModel { value: string; label: string; family: SetupDrawingFamily; zeroPython: boolean }
interface ModelList {
  label: string
  state: 'checking' | 'ready' | 'failed'
  models: ReadyModel[]
}
interface GroupedReadyModel {
  checking: boolean
  baseId: string
  label: string
  family: SetupDrawingFamily
  sdcpp?: ReadyModel
  python?: ReadyModel
}
const props = defineProps<{ active: boolean; provider: 'native' | 'remote' | 'comfy'; revision?: number }>()
const remote = computed(() => props.provider === 'remote')
const providerLabel = computed(() => ({ native: availableDrawingModelsText('localProvider'), remote: availableDrawingModelsText('remoteProvider'), comfy: availableDrawingModelsText('comfyProvider') } as const))
const titleId = useId()
const title = ref<HTMLElement | null>(null)
const emit = defineEmits<{ local: []; manage: [] }>()
const route = useRoute()
const lists = shallowRef<ModelList[]>([])
const checking = computed(() => lists.value.filter(list => list.state === 'checking'))
const loading = computed(() => !lists.value.length || checking.value.length > 0)
const failures = computed(() => lists.value.filter(list => list.state === 'failed'))
const available = computed(() => lists.value.filter(list => list.state === 'ready').flatMap(list => list.models))
const rememberedDefault = ref('')
const explicitModel = ref('')
// Drawing recovery links also request a specific model. Preserve the last
// target across section navigation, but let an explicit choice replace it.
watch(() => route.query.model, model => {
  if (route.path === '/control' && typeof model === 'string' && model) explicitModel.value = model
}, { immediate: true })
const selected = computed(() => {
  // A manual choice is an exact target, not a hint. Never send a different
  // model or runner to the studio while that card is absent or still checking.
  if (explicitModel.value) return available.value.find(model => model.value === explicitModel.value)
  if (rememberedDefault.value) {
    const match = available.value.find(model => model.value === rememberedDefault.value)
    if (match || loading.value) return match
  }
  const first = lists.value.find(list => list.state === 'checking' || list.models.length)
  if (!first || first.state === 'checking') return
  const group = groupedModels.value.find(item => item.baseId === 'anima-miaomiao-v1.6') ?? groupedModels.value[0]
  return group && !group.checking ? preferredVariant(group) : undefined
})
const modelId = computed(() => selected.value?.value ?? '')
const statusNote = computed(() => {
  const label = providerLabel.value[props.provider]
  if (loading.value) return available.value.length
    ? availableDrawingModelsText('stillChecking', { value: checking.value.map(list => list.label).join('、') }) : availableDrawingModelsText('checkingModels', { label })
  if (failures.value.length === lists.value.length) return remote.value
    ? availableDrawingModelsText('remoteUnavailable')
    : availableDrawingModelsText('statusUnavailable', { label })
  const missing = explicitModel.value && !selected.value
  if (failures.value.length) return availableDrawingModelsText('listUnavailable', { label, value: failures.value.map(list => list.label).join('、') })
    + (missing ? availableDrawingModelsText('retryModel') : '')
  if (missing) return availableDrawingModelsText('refreshModel')
  return available.value.length ? '' : availableDrawingModelsText('noModels', { label })
})
const groupedModels = computed<GroupedReadyModel[]>(() => {
  const byBase = new Map<string, GroupedReadyModel>()
  for (const list of lists.value) for (const model of list.models) {
    const baseId = model.value.replace(/-sdcpp$/, '')
    const cleanLabel = stripSdCppLabelSuffix(model.label)
    const existing = byBase.get(baseId)
    if (existing) {
      if (model.zeroPython) existing.sdcpp = model
      else {
        existing.python = model
        // Prefer the canonical non-suffixed display name when both variants exist.
        existing.label = cleanLabel
      }
    } else {
      byBase.set(baseId, {
        baseId,
        checking: list.state === 'checking',
        label: cleanLabel,
        family: model.family,
        ...(model.zeroPython ? { sdcpp: model } : { python: model }),
      })
    }
  }
  return [...byBase.values()]
})
const readyCount = computed(() => groupedModels.value.filter(group => !group.checking).length)
function isGroupSelected(group: GroupedReadyModel): boolean {
  return modelId.value === group.sdcpp?.value || modelId.value === group.python?.value
}
function selectVariant(id: string) {
  if (!available.value.some(model => model.value === id)) return
  explicitModel.value = id
  // Only the runner buttons express a mode change. A ComfyUI model ID can
  // look like a native Python ID and must not overwrite the local preference.
  if (props.provider !== 'comfy') syncNativeRunnerModeFromModel(id, true)
}
function preferredVariant(group: GroupedReadyModel) {
  if (props.provider === 'native' && nativeRunnerMode.value === 'python' && group.python) return group.python
  return group.sdcpp ?? group.python
}
function selectGroup(group: GroupedReadyModel) {
  if (group.checking || isGroupSelected(group)) return
  const model = preferredVariant(group)
  if (model) explicitModel.value = model.value
}
let controller: AbortController | null = null

function familyLabel(family: SetupDrawingFamily): string {
  switch (family) {
    case 'anima': return 'Anima'
    case 'moss-image': return 'MOSS'
    case 'qwen-image': return 'Qwen'
    case 'krea2': return 'Krea 2'
    case 'keyframe': return availableDrawingModelsText('keyframe')
    default: return family
  }
}

async function readCreative(signal: AbortSignal): Promise<ReadyModel[]> {
  const provider = props.provider === 'comfy' ? 'comfy' : 'native'
  const response = await apiClient.request<AnimaStatusResponse>('/api/creative/status', {
    signal, timeoutMs: 10_000, cachePolicy: 'bypass',
    validate: value => value.ok === true && value.provider === provider && value.online === true && Array.isArray(value.models),
  })
  const ready: ReadyModel[] = []
  for (const model of response.models ?? []) {
    if (model?.available === true && typeof model.id === 'string' && model.id
      && (model.family === 'anima' || model.family === 'krea2')) {
      ready.push({ value: model.id, label: model.label || model.id, family: model.family, zeroPython: model.zeroPython === true })
    }
  }
  return ready
}

async function readDirect(family: 'qwen-image' | 'moss-image', signal: AbortSignal): Promise<ReadyModel[]> {
  const qwen = family === 'qwen-image'
  const results = await (qwen ? qwenStatus : mossStatus)(signal)
  return (qwen ? qwenModels : mossModels).flatMap(({ value, label }) => {
    const status = results.find(item => item.id === value && item.available)
    return status ? [{ value, label, family, zeroPython: status.zeroPython === true }] : []
  })
}

function requestRefresh(event: MouseEvent, failedOnly = false) {
  // The triggering button disappears or becomes disabled while checking.
  if (event.detail === 0) title.value?.focus({ preventScroll: true })
  void refresh(failedOnly)
}

async function refresh(failedOnly = false) {
  if (!props.active || controller) return
  controller = new AbortController()
  const { signal } = controller
  const sources = [{ label: 'Anima / Krea 2', read: readCreative }]
  if (props.provider !== 'comfy') sources.push(
    { label: 'Qwen', read: signal => readDirect('qwen-image', signal) },
    { label: 'MOSS', read: signal => readDirect('moss-image', signal) },
  )
  // Keep the catalogue order and old card positions, but unlock each list only on its own fresh response.
  if (!explicitModel.value && !rememberedDefault.value && selected.value) rememberedDefault.value = selected.value.value
  lists.value = sources.map(({ label }, index) => {
    const previous = lists.value[index]
    if (failedOnly && previous?.state === 'ready') return previous
    return { label, state: 'checking', models: previous?.models ?? [] }
  })
  await Promise.all(sources.map(async ({ label, read }, index) => {
    if (lists.value[index].state !== 'checking') return
    const models = await read(signal).catch(() => null)
    if (signal.aborted) return
    const next = [...lists.value]
    next[index] = { label, state: models ? 'ready' : 'failed', models: models ?? [] }
    lists.value = next
  }))
  if (!signal.aborted) controller = null
}
// A model can disappear while the panel is closed. Recheck on entry and
// discard any reply from the previous visit, even for the same provider.
watch([() => props.provider, () => props.revision, () => props.active], ([provider, , active], [previousProvider]) => {
  controller?.abort()
  controller = null
  if (provider !== previousProvider) {
    lists.value = []
    rememberedDefault.value = ''
    if (previousProvider) explicitModel.value = ''
  }
  if (active) void refresh()
}, { immediate: true })
onScopeDispose(() => controller?.abort())
</script>

<style scoped>
.available-models {
  container-type: inline-size;
  display: grid;
  gap: var(--s-2);
  margin-block-start: var(--s-3);
  padding: 0 0 var(--s-3);
  border-bottom: 1px solid var(--border-soft);
}
.available-models-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.available-models-title { display: flex; align-items: center; gap: var(--s-2); }
.available-models-title h3 { margin: 0; font-size: var(--fs-body); font-weight: 600; color: var(--text-primary); }
.available-models-title h3:focus-visible { outline: 2px solid var(--focus-color, var(--text-secondary)); outline-offset: 2px; }
.available-models-count {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-base);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-variant-numeric: tabular-nums;
}
.available-model-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.available-model-fieldset { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
.available-model-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr));
  gap: var(--s-3);
}
.available-model-card {
  position: relative;
  display: grid;
  gap: var(--s-2);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-base);
  color: var(--text-primary);
  cursor: pointer;
  min-inline-size: 0;
  transition: transform var(--motion-hover) var(--ease-out), border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.available-model-card.is-selected {
  border-color: color-mix(in srgb, var(--accent) 48%, var(--border-strong));
  background: color-mix(in srgb, var(--accent) 7%, var(--bg-elevated));
  box-shadow: var(--shadow-sm);
}
.available-model-select { position: absolute; inset: 0; width: 100%; height: 100%; border-radius: inherit; opacity: 0; }
.available-model-card:has(.available-model-select:focus-visible) { box-shadow: var(--focus-shadow); }
.available-model-card[aria-busy='true'] { color: var(--text-disabled); cursor: not-allowed; }
@media (forced-colors: active) {
  .available-model-card:has(.available-model-select:focus-visible) { outline: 2px solid Highlight; }
}
.available-model-name {
  font-size: var(--fs-label-sm);
  font-weight: 600;
  line-height: var(--lh-tight);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-clamp: 2;
  overflow: clip;
  overflow-wrap: anywhere;
}
.available-model-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
}
.available-model-family { font-family: var(--font-mono); }
.available-model-modes {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  margin-inline-end: auto;
  flex-wrap: wrap;
}
.available-model-mode { padding-inline: var(--s-2); border: 1px solid var(--border-soft); border-radius: var(--r-pill); }
.available-model-mode-btn {
  position: relative;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  line-height: var(--lh-label);
  cursor: pointer;
}
.available-model-mode-btn.is-active {
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.available-model-mode-btn:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.available-model-check { width: 15px; height: 15px; opacity: 0; color: var(--success-text); flex-shrink: 0; }
.available-model-card.is-selected .available-model-check { opacity: 1; }
.available-models-note { display: flex; gap: var(--s-2); align-items: center; flex-wrap: wrap; color: var(--text-secondary); font-size: var(--fs-label-xs); }
@media (hover: hover) and (pointer: fine) {
  .available-model-card[aria-busy='false']:hover { transform: translateY(-1px); border-color: var(--border-strong); background: var(--bg-elevated); }
  .available-model-mode-btn:hover:not(:disabled) { border-color: var(--border-strong); color: var(--text-primary); }
}
@media (prefers-reduced-motion: reduce) {
  .available-model-card { transition: none; }
  .available-model-card[aria-busy='false']:hover { transform: none; }
}
@media (pointer: coarse) {
  .available-model-mode-btn { min-height: 44px; }
}
@container (max-width: 480px) {
  .available-model-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
