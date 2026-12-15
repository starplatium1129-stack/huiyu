<template>
  <Teleport to="body">
    <FluidTransition>
    <div v-if="open" class="batch-overlay" @click.self="emit('close')">
      <section ref="panel" class="batch-panel" role="dialog" aria-modal="true" aria-label="批量出图">
        <header class="batch-head">
          <div>
            <span class="batch-step">{{ batchMode === 'scene' ? '多场景蓝图' : '多角色漫游' }}</span>
            <h2>批量出图</h2>
          </div>
          <button ref="closeButton" class="btn btn-ghost btn-icon" type="button" aria-label="关闭批量出图" @click="emit('close')"><ArchiveIcon name="close" /></button>
        </header>

        <!-- ── 配置态 ── -->
        <template v-if="phase === 'config'">
          <div v-content-motion="contentMotionKey" class="batch-body">
          <p v-if="startError" class="batch-card-error" role="alert">{{ startError }}</p>
          <p v-if="batchDraw.storageError.value" class="batch-card-error" role="alert">读取失败：{{ batchDraw.storageError.value }}</p>
          <div class="batch-config-row">
            <div class="batch-field">
              <span class="field-label">模式</span>
              <div class="batch-seg studio-segments studio-segments--compact" role="group" aria-label="选择批量模式">
                <AnimatedSelection />
                <button type="button" :aria-pressed="batchMode === 'scene'"
                  @click="batchMode = 'scene'">按场景蓝图</button>
                <button type="button" :aria-pressed="batchMode === 'character'"
                  @click="batchMode = 'character'">按多角色漫游</button>
              </div>
            </div>
            <div class="batch-field">
              <span class="field-label">引擎</span>
              <strong>{{ props.deps.animaState.value.family === 'krea2' ? 'Krea 2' : 'Anima' }}</strong>
            </div>
            <div class="batch-field">
              <span class="field-label">每项张数</span>
              <div class="batch-seg studio-segments studio-segments--compact" role="group" aria-label="每项出几张">
                <AnimatedSelection />
                <button type="button" :aria-pressed="count === 1"
                  @click="count = 1">1 张</button>
                <button type="button" :aria-pressed="count === 3"
                  @click="count = 3">3 张候选</button>
              </div>
            </div>
          </div>

          <!-- 场景蓝图选择视图 -->
          <template v-if="batchMode === 'scene'">
            <div class="batch-scene-toolbar">
              <StudioSearch v-model="filter" size="sm" label="搜索批量场景" placeholder="搜索场景 / 角色 / 地点…" :clear-on-escape="false" />
              <StudioSelect v-model="categoryFilter" size="sm" label="按分类过滤" :options="categoryOptions" />
              <button class="btn btn-ghost btn-sm" type="button" @click="toggleAllScenes">{{ allFilteredScenesSelected ? '取消全选' : '全选匹配项' }}</button>
              <button class="btn btn-ghost btn-sm" type="button" @click="clearSceneSelection">清空</button>
            </div>

            <div class="batch-scene-grid">
              <StudioTooltip
                v-for="scene in filteredScenes.slice(0, sceneLimit)"
                :key="scene.id"
                :content="scene.adult ? '包含成人分级内容' : null"
              >
                <button
                  type="button"
                  class="batch-scene-card"
                  :class="{ selected: selectedSceneSet.has(scene.id) }"
                  :aria-pressed="selectedSceneSet.has(scene.id)"
                  @click="toggleScene(scene.id)"
                >
                  <span class="batch-scene-check" aria-hidden="true"><ArchiveIcon name="success" /></span>
                  <strong class="batch-scene-title">{{ scene.title }}</strong>
                  <small class="batch-scene-meta">
                    <span>{{ sceneOwners.get(scene.characterId ?? '') }} · {{ scene.category }}<template v-if="scene.location"> · {{ scene.location }}</template></span>
                    <span v-if="scene.adult" class="batch-scene-adult-badge" aria-label="成人场景"><ArchiveIcon name="lock" class="batch-scene-adult" />成人</span>
                  </small>
                </button>
              </StudioTooltip>
              <p v-if="!filteredScenes.length" class="batch-empty">
                未找到匹配场景
              </p>
            </div>
            <button v-if="filteredScenes.length > sceneLimit" class="btn btn-ghost" type="button" @click="sceneLimit += 30">加载更多 (+30)</button>
          </template>

          <!-- 多角色漫游选择视图 -->
          <template v-else>
            <!-- 实时提示词预览与说明 -->
            <div class="batch-prompt-preview-card">
              <div class="batch-prompt-preview-head">
                <span class="batch-prompt-preview-title">
                  <ArchiveIcon name="spark" /> 工作台当前画面参考
                </span>
                <span class="batch-prompt-preview-badge">核对画面描述</span>
              </div>
              <p class="batch-prompt-preview-text" tabindex="0" role="region" aria-label="工作台当前画面参考">
                {{ currentPromptPreview || '（无当前画面描述）' }}
              </p>
            </div>
            <div class="batch-field">
              <label class="field-label" :for="descriptionId">通用画面描述（英文，可选，留空沿用原文）</label>
              <textarea :id="descriptionId" v-model="universalDescription" class="input" rows="4" lang="en"
                placeholder="Describe the shared action, composition and lighting…" spellcheck="false" autocorrect="off" autocapitalize="off"></textarea>
            </div>

            <div class="batch-scene-toolbar">
              <StudioSearch v-model="charFilter" size="sm" label="搜索批量角色" placeholder="搜索角色名 / 原作…" :clear-on-escape="false" />
              <StudioSelect v-model="franchiseFilter" size="sm" label="按作品过滤" :options="franchiseOptions" />
              <button class="btn btn-ghost btn-sm" type="button" @click="toggleAllCharacters">{{ allFilteredCharsSelected ? '取消全选' : '全选匹配项' }}</button>
              <button class="btn btn-ghost btn-sm" type="button" @click="clearCharSelection">清空</button>
            </div>

            <div class="batch-char-grid">
              <button
                v-for="char in filteredCharacters.slice(0, charLimit)"
                :key="char.id"
                type="button"
                class="batch-char-card"
                :class="{ selected: selectedCharSet.has(char.id) }"
                :aria-pressed="selectedCharSet.has(char.id)"
                @click="toggleChar(char.id)"
              >
                <div class="batch-char-avatar-wrap">
                  <img :crossorigin="runtimeResourceCors()" :src="resolveRuntimeUrl(char.avatarUrl)" :alt="char.displayName" class="batch-char-avatar" loading="lazy" decoding="async" />
                  <span class="batch-char-check" aria-hidden="true"><ArchiveIcon name="success" /></span>
                </div>
                <div class="batch-char-info">
                  <strong class="batch-char-name">{{ char.displayName }}</strong>
                  <small class="batch-char-franchise">{{ char.franchise }}</small>
                </div>
              </button>
              <p v-if="!filteredCharacters.length" class="batch-empty">
                没有匹配的角色（换个关键词试试）。
              </p>
            </div>
            <button v-if="filteredCharacters.length > charLimit" class="btn btn-ghost" type="button" @click="charLimit += 30">再显示 30 位角色（共 {{ filteredCharacters.length }} 位匹配）</button>
          </template>

          </div>
          <footer class="batch-foot">
            <span class="batch-hint">
              <template v-if="batchMode === 'scene'">
                已选 {{ selectedSceneCount }} 个场景 × {{ count }} 张 = {{ selectedSceneCount * count }} 张 · 串行执行
              </template>
              <template v-else>
                已选 {{ selectedCharCount }} 位角色 × {{ count }} 张 = {{ selectedCharCount * count }} 张 · 串行漫游
              </template>
            </span>
            <button
              class="btn btn-primary"
              type="button"
              :disabled="submitting || isRunning || batchDraw.resetting.value || !engineReady || (batchMode === 'scene' ? !selectedSceneCount : !selectedCharCount)"
              :aria-busy="submitting || undefined"
              @click="submit"
            >
              <ArchiveIcon name="spark" /> {{ submitting ? '正在启动批量…' : engineReady ? '开始批量出图' : '请选择可用的 Anima / Krea 2 引擎' }}
            </button>
          </footer>
        </template>

        <!-- ── 结果态（进行中与完成后统一，完成后不自动弹回配置）── -->
        <template v-else>
          <div v-content-motion="contentMotionKey" class="batch-body">
          <p v-if="batchDraw.storageError.value" class="batch-card-error" role="alert">批次计划保存或读取失败，请检查资料连接：{{ batchDraw.storageError.value }}</p>
          <p v-else-if="batchDraw.pauseReason.value" class="batch-card-error" role="alert">{{ batchDraw.pauseReason.value }}</p>
          <div class="batch-progress-head">
            <strong>{{ isRunning ? (batchDraw.pendingRemotePause.value ? '正在请求停止…' : batchDraw.cancelRequested.value ? '当前张完成后停止…' : '正在逐张出图…') : (batchDraw.remoteUnverified.value && batchDraw.storageError.value ? '本批待核对（连接中断）' : progress.unresolved ? '本批待核对' : progress.remaining ? '本批已暂停' : resultTitle) }}</strong>
            <span v-if="progress.total" class="batch-count-label">
              <template v-if="batchDraw.remoteUnverified.value">上次确认 {{ progress.succeeded }} / {{ progress.total }} 张成功</template>
              <template v-else>
                {{ progress.succeeded }} / {{ progress.total }} 张成功<template v-if="progress.failed"> · {{ progress.failed }} 失败</template><template v-if="progress.cancelled"> · {{ progress.cancelled }} 已取消</template><template v-if="progress.remaining"> · {{ progress.remaining }} 未执行</template><template v-if="progress.unresolved"> · {{ progress.unresolved }} 待核对</template>
              </template>
            </span>
            <span v-else class="batch-count-label">尚未取得任务明细</span>
          </div>
          <div class="batch-progress"><i :style="{ '--progress': progressPercent + '%' }"></i></div>
          <p v-if="batchDraw.restored.value" class="batch-hint">已恢复上次计划与原参数；本次尚未自动生成。核对原请求时，未查到的项会先保存取消意图，确认结算后才允许重试。</p>

          <div class="batch-result-grid">
            <figure v-for="job in jobs" :key="job.id" :ref="element => batchMedia.bindCard(job.id, element as Element | null)" class="batch-card" :data-state="job.status" :data-preview-id="job.id">
              <StudioTooltip v-if="hasBatchArtwork(job)" :content="`查看大图：${job.sceneTitle}`">
                <button
                  type="button"
                  class="batch-thumb-btn"
                  :class="{ 'is-mature': job.snapshot?.adult === true }"
                  :data-preview-id="job.id"
                  :aria-label="`查看大图：${job.sceneTitle}`"
                  @click="previewSource = ($event.currentTarget as HTMLElement).querySelector('img'); previewJob = job"
                >
                  <img v-if="batchMedia.urls.get(String(job.id))" :crossorigin="runtimeResourceCors()" class="batch-thumb" :src="batchMedia.urls.get(String(job.id))" :alt="job.sceneTitle" loading="lazy" decoding="async" />
                  <SensitivePreviewVeil v-if="job.snapshot?.adult && batchMedia.urls.get(String(job.id))" :src="batchMedia.urls.get(String(job.id))" :crossorigin="runtimeResourceCors()" />
                  <span v-if="!batchMedia.urls.get(String(job.id))" class="batch-thumb batch-thumb-placeholder"><ArchiveIcon name="image" /><span>查看作品</span></span>
                </button>
              </StudioTooltip>
              <div v-else class="batch-thumb batch-thumb-placeholder" :data-state="job.status">
                <ArchiveIcon :name="job.status === 'failed' ? 'warning' : 'spark'" />
                <span>{{ placeholderText(job) }}</span>
              </div>
              <figcaption class="batch-card-caption">
                <div class="batch-card-header-line">
                  <img :crossorigin="runtimeResourceCors()" v-if="job.avatarUrl" :src="resolveRuntimeUrl(job.avatarUrl)" :alt="job.sceneTitle" class="batch-card-avatar" />
                  <span class="batch-card-title">{{ job.sceneTitle }}<em v-if="job.variant > 0"> · {{ job.variant + 1 }}</em></span>
                </div>
                <span class="batch-card-seed">{{ job.subtitle ? job.subtitle + ' · ' : '' }}{{ job.seed >= 0 ? 'seed ' + job.seed : '随机' }}</span>
                <button v-if="hasBatchArtwork(job) && !batchMedia.urls.get(String(job.id))" class="btn btn-quiet btn-sm" type="button" @click="batchMedia.retry(job.id)">重新读取预览</button>
                <p v-if="job.error" class="batch-card-error">{{ job.error }}</p>
              </figcaption>
            </figure>
          </div>

          </div>
          <footer class="batch-foot">
            <template v-if="isRunning">
              <span class="batch-hint">后台生成中，离页保留进度</span>
              <button class="btn btn-danger" type="button" :disabled="batchDraw.cancelRequested.value" @click="batchDraw.cancel">停止</button>
            </template>
            <template v-else>
              <span class="batch-hint">{{ progress.unresolved ? '任务状态待确认，核对后继续。' : progress.remaining ? '继续时沿用原参数与种子。' : resultHint }}</span>
              <div class="batch-foot-actions">
                <button v-if="progress.remaining || progress.unresolved" class="btn btn-primary" type="button" :disabled="batchDraw.resetting.value" @click="batchDraw.resume">
                  <ArchiveIcon name="spark" /> {{ batchDraw.remoteUnverified.value ? '重新核对' : batchDraw.engine.value === 'sd' ? '核对任务' : progress.unresolved ? '核对并继续' : `继续剩余 ${progress.remaining} 张` }}
                </button>
                <RouterLink v-if="comparisonIds.length >= 2" class="btn btn-primary" :to="`/gallery?compare=${comparisonIds.join(',')}`" @click="emit('close')">{{ progress.succeeded > 4 ? '对比前 4 张' : '对比候选' }}</RouterLink>
                <button v-if="batchDraw.engine.value !== 'sd' && retryableCount && !progress.unresolved" class="btn btn-ghost" type="button" :disabled="batchDraw.resetting.value" @click="onRetryFailed">
                  <ArchiveIcon name="spark" /> {{ progress.cancelled ? '重试' : '重试失败' }} {{ retryableCount }} 张
                </button>
                <StudioTooltip anchor :content="progress.unresolved ? '先核对原任务，再开启新计划' : undefined">
                  <button class="btn btn-ghost" type="button" :disabled="Boolean(progress.unresolved) || batchDraw.resetting.value" @click="resetToConfig">{{ batchDraw.resetting.value ? '清除中…' : '再来一批' }}</button>
                </StudioTooltip>
                <button class="btn btn-primary" type="button" @click="emit('close')">完成</button>
              </div>
            </template>
          </footer>
        </template>

        <!-- 大图预览 -->
        <BatchArtworkPreview v-if="previewJob && hasBatchArtwork(previewJob)" :jobs="previewJobs" :selected-id="previewJob.id" :source="previewSource"
          :thumb-urls="batchMedia.urls" :pending-image="pendingImage" @select="previewJob = jobs.find(job => job.id === $event) || null" @close="previewJob = null" />
      </section>
    </div>
    </FluidTransition>
  </Teleport>
</template>

<script setup lang="ts">
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'

import FluidTransition from "@/components/visual/FluidTransition.vue"
import BatchArtworkPreview from '@/components/gallery/BatchArtworkPreview.vue'
import { popularPortraitSrc } from '@/utils/popularPortraitSource'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import type { StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import { computed, reactive, ref, shallowRef, useId, watch, onDeactivated, onUnmounted, type DeepReadonly } from 'vue'
import { useFocusTrap } from '@/composables/useFocusTrap'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import { usePromptBatchRunners, type PromptBatchRunnersDeps } from '@/composables/prompt/usePromptBatchRunners'
import type { BatchDrawJob } from '@/composables/generation/useBatchDraw'
import { hasBatchArtwork, useBatchArtworkThumbnails } from '@/composables/generation/useBatchArtworkMedia'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import type { SceneBlueprint } from '@/utils/popularContent'

/**
 * 批量出图面板（支持「多场景蓝图」与「多角色漫游」双模）。
 */
const props = defineProps<{
  open: boolean
  scenes: SceneBlueprint[]
  animaAvailable: boolean
  deps: PromptBatchRunnersDeps
}>()

const emit = defineEmits<{
  close: []
  'running-change': [running: boolean]
}>()

const panel = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const batchMode = ref<'scene' | 'character'>('scene')
const count = ref<1 | 3>(1)
const universalDescription = ref(''), descriptionId = useId()
const phase = ref<'config' | 'results'>('config')
const contentMotionKey = ref<string | false>(false)
const previewJob = shallowRef<DeepReadonly<BatchDrawJob> | null>(null)
const previewSource = ref<HTMLImageElement | null>(null)
useFocusTrap(panel, () => props.open && !previewJob.value, { onEscape: () => emit('close'), initialFocus: closeButton })

// ── 场景选择态 ──
const sceneLimit = ref(30), charLimit = ref(30)
const filter = ref('')
const categoryFilter = ref('')
const selectedSceneSet = reactive(new Set<string>())

// ── 角色选择态 ──
const charFilter = ref('')
const franchiseFilter = ref('')
const selectedCharSet = reactive(new Set<string>())

const { batchDraw, startError, onBatchStart, onBatchStartCharacters, onRetryFailed, pendingImage } = usePromptBatchRunners(props.deps)

const currentPromptPreview = computed(() => {
  return props.deps.currentLivePrompt?.() || props.deps.currentBasePrompt?.() || props.deps.pb.story || props.deps.pb.visualDescription || ''
})

const engineReady = computed(() => props.animaAvailable)
const isRunning = computed(() => batchDraw.running.value)
const jobs = computed(() => batchDraw.jobs.value)
const previewJobs = jobs
const batchMedia = useBatchArtworkThumbnails({ jobs: previewJobs, active: computed(() => props.open),
  selectedId: computed(() => previewJob.value?.id || ''), pendingImage })
const comparisonIds = computed(() => jobs.value.filter(job => job.historyId != null).slice(0, 4).map(job => encodeURIComponent(String(job.historyId))))
const progress = computed(() => batchDraw.progress.value)
const resultTitle = computed(() => {
  const { total, succeeded, cancelled } = progress.value
  if (!total) return '等待批次回执'
  if (cancelled === total) return '本批已取消'
  return succeeded === total ? '本批完成' : '本批已结束'
})
const resultHint = computed(() => {
  const { total, succeeded } = progress.value
  if (!total) return '正在读取原计划。'
  if (!succeeded) return '本批没有新作品入册。'
  return succeeded === total ? '成片已入册。' : `已入册 ${succeeded} 张。`
})
const retryableCount = computed(() => progress.value.failed + progress.value.cancelled)
const progressPercent = computed(() => {
  if (!progress.value.total) return 0
  return Math.min(100, Math.round((progress.value.done / progress.value.total) * 100))
})

// ── 场景蓝图筛选 ──
const categories = computed(() =>
  [...new Set(props.scenes.map(scene => scene.category).filter(Boolean))].sort())
const sceneOwners = computed(() => new Map(props.deps.pb.popularCharacters.map(character => [character.id, character.displayName])))
const sceneSearchIndex = computed(() => props.scenes.map(scene => ({
  scene,
  terms: [scene.title, scene.location, scene.category, sceneOwners.value.get(scene.characterId ?? '')]
    .map(text => String(text || '').toLowerCase()),
})))
const filteredScenes = computed(() => {
  const keyword = filter.value.trim().toLowerCase()
  const category = categoryFilter.value
  if (!keyword) return props.scenes.filter(scene => !category || scene.category === category)
  const matches: SceneBlueprint[] = []
  for (const { scene, terms } of sceneSearchIndex.value) {
    if (category && scene.category !== category) continue
    if (terms.some(text => text.includes(keyword))) matches.push(scene)
  }
  return matches
})
const selectedSceneCount = computed(() => selectedSceneSet.size)
const allFilteredScenesSelected = computed(() =>
  filteredScenes.value.length > 0 && filteredScenes.value.every(scene => selectedSceneSet.has(scene.id)))

function toggleScene(id: string) {
  if (selectedSceneSet.has(id)) selectedSceneSet.delete(id)
  else selectedSceneSet.add(id)
}
function toggleAllScenes() {
  const clear = allFilteredScenesSelected.value
  filteredScenes.value.forEach(scene => {
    if (clear) selectedSceneSet.delete(scene.id)
    else selectedSceneSet.add(scene.id)
  })
}
function clearSceneSelection() {
  selectedSceneSet.clear()
  filter.value = ''
  categoryFilter.value = ''
}

// ── 多角色列表构建与筛选 ──
interface CharacterOption {
  id: string
  displayName: string
  franchise: string
  avatarUrl: string
}

const allCharacters = computed<CharacterOption[]>(() => {
  const populars = props.deps.popularCharacters?.() || props.deps.pb.popularCharacters || []
  const list: CharacterOption[] = [
    { id: 'nene', displayName: '绫地宁宁', franchise: '星光咖啡馆与死神之蝶', avatarUrl: '/assets/characters/thumbs/popular-nene.webp' },
    { id: 'natsume', displayName: '四季夏目', franchise: '星光咖啡馆与死神之蝶', avatarUrl: '/assets/characters/thumbs/popular-natsume.webp' },
  ]
  populars.forEach(pop => {
    if (pop.id !== 'nene' && pop.id !== 'natsume') {
      list.push({
        id: pop.id,
        displayName: pop.displayName,
        franchise: pop.franchise || '其他',
        avatarUrl: popularPortraitSrc(pop.id),
      })
    }
  })
  return list
})

const franchises = computed(() =>
  [...new Set(allCharacters.value.map(c => c.franchise).filter(Boolean))].sort())

const characterSearchIndex = computed(() => allCharacters.value.map(char => ({
  char,
  terms: [char.displayName, char.franchise, char.id].map(text => String(text || '').toLowerCase()),
})))
const filteredCharacters = computed(() => {
  const keyword = charFilter.value.trim().toLowerCase()
  const franchise = franchiseFilter.value
  if (!keyword) return allCharacters.value.filter(char => !franchise || char.franchise === franchise)
  const matches: CharacterOption[] = []
  for (const { char, terms } of characterSearchIndex.value) {
    if (franchise && char.franchise !== franchise) continue
    if (terms.some(text => text.includes(keyword))) matches.push(char)
  }
  return matches
})
const selectedCharCount = computed(() => selectedCharSet.size)
const allFilteredCharsSelected = computed(() =>
  filteredCharacters.value.length > 0 && filteredCharacters.value.every(char => selectedCharSet.has(char.id)))

function toggleChar(id: string) {
  if (selectedCharSet.has(id)) selectedCharSet.delete(id)
  else selectedCharSet.add(id)
}
function toggleAllCharacters() {
  const clear = allFilteredCharsSelected.value
  filteredCharacters.value.forEach(char => {
    if (clear) selectedCharSet.delete(char.id)
    else selectedCharSet.add(char.id)
  })
}
function clearCharSelection() {
  selectedCharSet.clear()
  charFilter.value = ''
  franchiseFilter.value = ''
}

const submitting = ref(false)

async function submit() {
  if (submitting.value || isRunning.value || !engineReady.value) return
  submitting.value = true
  try {
    let started = false
    if (batchMode.value === 'scene') {
      const sceneIds = props.scenes.map(s => s.id).filter(id => selectedSceneSet.has(id))
      if (!sceneIds.length) return
      started = await onBatchStart({ sceneIds, count: count.value }) === true
    } else {
      const characterIds = allCharacters.value.map(c => c.id).filter(id => selectedCharSet.has(id))
      if (!characterIds.length) return
      started = await onBatchStartCharacters({ characterIds, count: count.value, basePrompt: universalDescription.value.trim() || undefined }) === true
    }
    if (started && jobs.value.length) phase.value = 'results'
  } finally {
    submitting.value = false
  }
}

async function resetToConfig() {
  await batchDraw.reset()
  if (jobs.value.length) return
  previewJob.value = null
  phase.value = 'config'
}

// —— 原生 <select> → StudioSelect 选项构造（2026-09-22 去原生化）——
const categoryOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: '全部分类' },
  ...categories.value.map(name => ({ value: name, label: name })),
])
const franchiseOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: '全部作品' },
  ...franchises.value.map(name => ({ value: name, label: name })),
])

function placeholderText(job: DeepReadonly<BatchDrawJob>): string {
  if (job.status === 'failed') return job.error || '生成失败'
  if (job.status === 'running') return job.message || '生成中…'
  if (job.status === 'accepted') return job.message || '已接收，等待结果…'
  if (job.status === 'unknown') return '待核对原任务'
  if (job.status === 'pending') return '排队中'
  if (job.status === 'cancelled') return job.taskId || job.submitted !== false ? '原请求已安全取消' : '未执行（已停止）'
  return '已入册'
}

watch([filter, categoryFilter], () => { sceneLimit.value = 30 })
watch([charFilter, franchiseFilter], () => { charLimit.value = 30 })
watch(() => props.open, open => { if (!open) { previewJob.value = null; previewSource.value = null; contentMotionKey.value = false } })
watch(isRunning, running => { if (running) phase.value = 'results'; emit('running-change', running) }, { immediate: true })
if (jobs.value.length) { phase.value = 'results'; batchMode.value = jobs.value[0].kind === 'character' ? 'character' : 'scene' }
// The surface spring owns opening; only later mode/phase changes reveal this body.
watch([batchMode, phase], () => { if (props.open) contentMotionKey.value = `${batchMode.value}:${phase.value}` })
onDeactivated(() => { if (!batchDraw.background()) batchDraw.cancel(); previewJob.value = null; previewSource.value = null })
onUnmounted(() => batchDraw.dispose())
</script>

<style scoped src="@/assets/css/batch-scene-draw-panel.css"></style>
