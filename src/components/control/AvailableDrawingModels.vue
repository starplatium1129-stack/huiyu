<template>
  <section v-if="remote || models.length || loading || Boolean(statusNote)" class="available-models" :aria-labelledby="titleId" :aria-busy="loading">
    <header class="available-models-head">
      <div class="available-models-title">
        <h3 :id="titleId">{{ remote ? '远程绘图模型' : provider === 'comfy' ? 'ComfyUI 可用模型' : '已就绪模型' }}</h3>
        <span v-if="groupedModels.length" class="available-models-count">{{ groupedModels.length }}</span>
      </div>
      <div class="available-model-actions">
        <button class="btn btn-quiet btn-sm" type="button" :disabled="loading" @click="refresh">
          <ArchiveIcon name="refresh" />
          {{ loading ? '检查中…' : '刷新' }}
        </button>
        <button v-if="remote" class="btn btn-quiet btn-sm" type="button" @click="emit('local')">准备本机</button>
        <button v-if="provider !== 'comfy'" class="btn btn-quiet btn-sm" type="button" @click="emit('manage')">管理模型</button>
        <RouterLink v-if="selected && !loading" class="btn btn-primary btn-sm" :to="firstDrawingRoute(selected.value, selected.family)">
          <ArchiveIcon name="spark" />
          去画室
        </RouterLink>
      </div>
    </header>

    <fieldset v-if="groupedModels.length" class="available-model-fieldset" :disabled="loading">
      <legend class="sr-only">选择绘图模型</legend>
      <div class="available-model-grid">
        <div
          v-for="group in groupedModels"
          :key="group.baseId"
          class="available-model-card"
          :class="{ 'is-selected': isGroupSelected(group) }"
          role="radio"
          :aria-checked="isGroupSelected(group)"
          tabindex="0"
          @click="selectGroup(group)"
          @keydown.enter.prevent="selectGroup(group)"
          @keydown.space.prevent="selectGroup(group)"
        >
          <span class="available-model-name">{{ group.label }}</span>
          <span class="available-model-meta">
            <span class="available-model-family">{{ familyLabel(group.family) }}</span>
            <span class="available-model-modes">
              <template v-if="group.sdcpp && group.python">
                <button
                  type="button"
                  class="available-model-mode available-model-mode-btn"
                  :class="{ 'is-active': modelId === group.sdcpp.value }"
                  :aria-pressed="modelId === group.sdcpp.value"
                  :disabled="loading"
                  @click.stop="selectVariant(group.sdcpp.value)"
                >
                  零 Python
                </button>
                <button
                  type="button"
                  class="available-model-mode available-model-mode-btn"
                  :class="{ 'is-active': modelId === group.python.value }"
                  :aria-pressed="modelId === group.python.value"
                  :disabled="loading"
                  @click.stop="selectVariant(group.python.value)"
                >
                  Python
                </button>
              </template>
              <span v-else class="available-model-mode">{{ group.sdcpp ? '零 Python' : 'Python' }}</span>
            </span>
            <ArchiveIcon name="success" class="available-model-check" />
          </span>
        </div>
      </div>
    </fieldset>

    <p v-if="statusNote" role="status" class="available-models-note">{{ statusNote }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, useId, watch } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { apiClient } from '@/api/client'
import { mossStatus, qwenStatus } from '@/api/directModelApi'
import { mossModels, qwenModels } from '@/config/directImageModels'
import type { AnimaStatusResponse } from '@/composables/generation/animaSessionContract'
import { stripSdCppLabelSuffix, syncNativeRunnerModeFromModel } from '@/storage/nativeRunnerMode'
import { firstDrawingRoute, type SetupDrawingFamily } from '@/utils/localSetupPreparation'

interface ReadyModel { value: string; label: string; family: SetupDrawingFamily; zeroPython: boolean }
interface GroupedReadyModel {
  baseId: string
  label: string
  family: SetupDrawingFamily
  sdcpp?: ReadyModel
  python?: ReadyModel
}
const props = defineProps<{ provider: 'native' | 'remote' | 'comfy'; revision?: number }>()
const remote = computed(() => props.provider === 'remote')
const providerLabel = { native: '本机绘图引擎', remote: '远端绘遇', comfy: '本机 ComfyUI' } as const
const titleId = useId()
const emit = defineEmits<{ local: []; manage: [] }>()
const route = useRoute()
const models = shallowRef<ReadyModel[]>([])
const modelId = ref(''), loading = ref(true), statusNote = ref('')
const selected = computed(() => models.value.find(model => model.value === modelId.value))
const groupedModels = computed<GroupedReadyModel[]>(() => {
  const byBase = new Map<string, GroupedReadyModel>()
  for (const model of models.value) {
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
        label: cleanLabel,
        family: model.family,
        ...(model.zeroPython ? { sdcpp: model } : { python: model }),
      })
    }
  }
  return [...byBase.values()]
})
function isGroupSelected(group: GroupedReadyModel): boolean {
  return modelId.value === group.sdcpp?.value || modelId.value === group.python?.value
}
function selectVariant(id: string) {
  if (loading.value) return
  modelId.value = id
  syncNativeRunnerModeFromModel(id, true)
}
function selectGroup(group: GroupedReadyModel) {
  if (loading.value || isGroupSelected(group)) return
  const preferred = group.sdcpp?.value ?? group.python?.value
  if (preferred) selectVariant(preferred)
}
let controller: AbortController | null = null

function familyLabel(family: SetupDrawingFamily): string {
  switch (family) {
    case 'anima': return 'Anima'
    case 'moss-image': return 'MOSS'
    case 'qwen-image': return 'Qwen'
    case 'krea2': return 'Krea 2'
    case 'keyframe': return '关键帧'
    default: return family
  }
}

async function refresh() {
  if (controller) return
  controller = new AbortController()
  const { signal } = controller
  const provider = props.provider
  const label = providerLabel[provider]
  const expectedRequests = provider === 'comfy' ? 1 : 3
  loading.value = true
  statusNote.value = models.value.length ? '' : `正在检查${label}的模型…`
  const results = await Promise.allSettled([
    apiClient.request<AnimaStatusResponse>('/api/creative/status', { signal, timeoutMs: 10_000, cachePolicy: 'bypass',
      validate: value => value.ok === true && value.provider === (provider === 'comfy' ? 'comfy' : 'native')
        && value.online === true && Array.isArray(value.models) }),
    ...(provider === 'comfy' ? [] : [qwenStatus(signal), mossStatus(signal)] as const),
  ] as const)
  const [creative, qwen, moss] = results
  if (signal.aborted) return
  controller = null
  const ready: ReadyModel[] = []
  if (creative.status === 'fulfilled') {
    for (const model of creative.value.models ?? []) {
      if (model?.available === true && typeof model.id === 'string' && model.id
        && (model.family === 'anima' || model.family === 'krea2')) {
        ready.push({ value: model.id, label: model.label || model.id, family: model.family, zeroPython: model.zeroPython === true })
      }
    }
  }
  if (qwen?.status === 'fulfilled') {
    for (const model of qwenModels) {
      const status = qwen.value.find(status => status.id === model.value && status.available)
      if (status) ready.push({ ...model, family: 'qwen-image', zeroPython: status.zeroPython === true })
    }
  }
  if (moss?.status === 'fulfilled') {
    for (const model of mossModels) {
      const status = moss.value.find(status => status.id === model.value && status.available)
      if (status) ready.push({ value: model.value, label: model.label, family: 'moss-image', zeroPython: status.zeroPython === true })
    }
  }
  models.value = ready
  const requested = route.query.model
  modelId.value = [modelId.value, typeof requested === 'string' ? requested : '', 'anima-miaomiao-v1.6-sdcpp', 'anima-miaomiao-v1.6']
    .find(id => ready.some(model => model.value === id)) ?? ready[0]?.value ?? ''
  const failures = results.filter(result => result.status === 'rejected').length
  if (failures === expectedRequests) {
    statusNote.value = provider === 'remote'
      ? '暂未读取到远端状态，请确认远端绘遇运行中且密钥正确。'
      : `暂未读取到${label}的状态，请确认服务已启动后刷新。`
  } else if (failures) {
    statusNote.value = `${label}的部分模型清单暂未读取，可点刷新重试。`
  } else {
    statusNote.value = ready.length ? '' : `${label}尚无可用的绘图模型。`
  }
  loading.value = false
}
onMounted(refresh)
watch([() => props.provider, () => props.revision], ([provider], [previousProvider]) => {
  controller?.abort()
  controller = null
  if (provider !== previousProvider) models.value = []
  void refresh()
})
onScopeDispose(() => controller?.abort())
</script>

<style scoped>
.available-models {
  container-type: inline-size;
  display: grid;
  gap: var(--s-3);
  margin-block-start: var(--s-4);
  padding: var(--s-4);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.available-models-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.available-models-title { display: flex; align-items: center; gap: var(--s-2); }
.available-models-title h3 { margin: 0; font-size: var(--fs-label); font-weight: 600; color: var(--text-primary); }
.available-models-count {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-variant-numeric: tabular-nums;
}
.available-model-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.available-model-fieldset { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
.available-model-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 15.5rem), 1fr));
  gap: var(--s-2);
}
.available-model-card {
  display: grid;
  gap: var(--s-1);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  color: var(--text-primary);
  cursor: pointer;
  min-inline-size: 0;
}
.available-model-card.is-selected {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-sm);
}
.available-model-card:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.available-model-fieldset:disabled .available-model-card { color: var(--text-disabled); cursor: not-allowed; }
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
.available-models-note { margin: 0; color: var(--text-secondary); font-size: var(--fs-label-xs); }
@media (hover: hover) and (pointer: fine) {
  .available-model-card:hover { border-color: var(--border-strong); }
  .available-model-mode-btn:hover { border-color: var(--border-strong); color: var(--text-primary); }
}
@container (max-width: 480px) {
  .available-model-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
