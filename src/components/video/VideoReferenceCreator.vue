<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { apiClient } from '@/api/client'
import type { AnimaStatusResponse } from '@/composables/generation/animaSessionContract'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { useSceneStore } from '@/stores/sceneStore'
import { useVideoStore, type VideoReferenceImage } from '@/stores/videoStore'
import { characterSelectGroups } from './shotListEditorOptions'
import { readReferenceCharacter, type ReferenceCharacter } from './referenceCharacter'
import { makeReferenceRecipe, referenceKey, referenceViews } from './videoReferenceRecipe'
import { MAX_VIDEO_REFERENCES } from './useVideoReferences'
import { useVideoReferenceRequest } from './useVideoReferenceRequest'
import ArtworkHistoryThumbnails from '@/components/gallery/ArtworkHistoryThumbnails.vue'

const emit = defineEmits<{ recovered: [notice: string] }>()
const props = defineProps<{
  images: VideoReferenceImage[]
  modelId: string
  disabled: boolean
  open: boolean
  append(expected: VideoReferenceImage[], entry: VideoReferenceImage, validated: Blob): Promise<void>
}>()
const scenes = useSceneStore(), video = useVideoStore(), route = useRoute()
const characterId = ref('nene'), outfitId = ref(''), viewId = ref('ref_03_full_dynamic'), extra = ref('')
const profile = shallowRef<ReferenceCharacter>(), status = shallowRef<AnimaStatusResponse | null>(null)
const groups = computed(() => characterSelectGroups(scenes.directoryCharacters))
const names = computed(() => ['nene', 'natsume', 'ayachi_nene', 'shiki_natsume', ...scenes.directoryCharacters
  .flatMap(item => [item.id, item.displayName, item.originalName, ...item.aliases, ...(item.characterTokens || [])])])
const outfits = computed(() => profile.value?.outfits.map(o => ({ value: o.id, label: o.name })) ?? [])
const recipe = computed(() => {
  const outfit = profile.value?.outfits.find(o => o.id === outfitId.value)
  if (!outfit || !profile.value) return null
  return makeReferenceRecipe(characterId.value, profile.value, outfit, viewId.value, extra.value, names.value, status.value)
})
const key = ref(''), keyIssue = ref(''), setupIssue = ref(''), profileIssue = ref(''), checking = ref(false), reload = ref(0)
const confirmStop = ref(false), historyOpen = ref(false), shown = ref(6), directoryReady = ref(false)
let revision = 0
const { signal, check, busy, stopArchiving, recoveringDirect, blocked, cancelling, pending, settled, progress, issue, notice,
  history, historyIssue, loading, refresh, reuse, run, cancel, restore } = useVideoReferenceRequest({
  revision: () => revision, append: (entry, validated) => props.append(props.images, entry, validated),
})
watch([pending, busy, cancelling], ([stillPending, reading, stopping]) => {
  confirmStop.value = false
  if (recoveringDirect && !stillPending && !reading && !stopping && !blocked.value)
    emit('recovered', issue.value || notice.value || '原直连请求已核对。')
})
const match = computed(() => history.value.find(entry => key.value && entry.matchesProvider && entry.key === key.value))
const visibleHistory = computed(() => history.value.slice(0, shown.value))
const thumbnails = computed(() => visibleHistory.value.map(item => ({ id: item.id, image_id: item.imageId })))
const full = computed(() => props.images.length >= MAX_VIDEO_REFERENCES)
const locked = computed(() => full.value || props.disabled || busy.value || cancelling.value || blocked.value)
const unavailable = computed(() => setupIssue.value || profileIssue.value || keyIssue.value || recipe.value?.issue)
const added = (id: string) => props.images.findIndex(image => image.imageId === id) + 1
const canGenerate = computed(() => !locked.value && !pending.value && !checking.value && !loading.value
  && !!key.value && !!recipe.value && !unavailable.value && (!extra.value.trim() || directoryReady.value))

watch([characterId, outfitId, viewId, extra, () => props.modelId, () => props.images, () => props.disabled,
  () => video.videoReloadVersion, () => route.fullPath], () => { revision++; notice.value = '' }, { flush: 'sync' })

watch([characterId, reload], async ([id], _, invalidate) => {
  const controller = new AbortController()
  invalidate(() => controller.abort())
  profile.value = undefined; profileIssue.value = ''; outfitId.value = ''
  if (!id) return
  try {
    const result = await readReferenceCharacter(id, AbortSignal.any([signal, controller.signal]))
    check()
    if (controller.signal.aborted) return
    profile.value = result
    outfitId.value = (result.outfits.find(o => o.default) || result.outfits[0])?.id || ''
    if (!outfitId.value) profileIssue.value = '当前人物没有可选服装，请换一个人物。'
  } catch { if (!controller.signal.aborted && !signal.aborted) profileIssue.value = '人物资料读取失败，请重新读取或更换人物。' }
}, { immediate: true, flush: 'sync' })

watch(recipe, async (value, _, invalidate) => {
  key.value = ''; keyIssue.value = ''
  if (!value || !value.provider) return
  let current = true
  invalidate(() => { current = false })
  try {
    const signature = await referenceKey(value)
    if (current) key.value = signature
  } catch { if (current) keyIssue.value = '无法核对参考图配方，请重新读取。' }
}, { immediate: true, flush: 'sync' })

async function prepare() {
  if (checking.value || blocked.value) return
  checking.value = true; setupIssue.value = ''
  try {
    check()
    const data = await apiClient.request<AnimaStatusResponse>('/api/creative/status', {
      signal, timeoutMs: 10_000, cachePolicy: 'bypass', validate: data => data.ok === true && Array.isArray(data.models),
    })
    check()
    status.value = data
  } catch { if (!signal.aborted) setupIssue.value = '暂时无法连接绘图服务，仍可添加历史图或上传。' }
  finally { checking.value = false }
}

function loadDirectory() {
  void scenes.loadCharacterDirectory().then(() => { directoryReady.value = true })
    .catch(() => { if (!signal.aborted) profileIssue.value = '人物目录读取失败，请重新读取。' })
}
function generate() {
  if (canGenerate.value && recipe.value) void run(recipe.value, key.value)
}

watch(() => props.open, open => { if (open && !busy.value) void refresh() })
onMounted(() => {
  if (restore() && !blocked.value) void run()
  if (blocked.value) return
  void refresh(); void prepare(); loadDirectory()
})
</script>

<template>
  <div class="reference-creator">
    <div class="reference-fields">
      <div class="field">
        <label class="field-label" for="reference-person">人物</label>
        <StudioSelect id="reference-person" v-model="characterId" :groups="groups" label="参考图人物" size="sm" searchable />
      </div>
      <div class="field">
        <label class="field-label" for="reference-outfit">服装</label>
        <StudioSelect id="reference-outfit" v-model="outfitId" :options="outfits" label="参考图服装" size="sm"
          :disabled="!outfits.length" :placeholder="characterId && !profileIssue ? '读取中…' : '请先选择人物'" />
      </div>
      <div class="field">
        <label class="field-label" for="reference-view">视角模板</label>
        <StudioSelect id="reference-view" v-model="viewId" :options="referenceViews" label="视角模板" size="sm" />
      </div>
    </div>
    <details>
      <StudioDisclosureSummary>调整场景与反推词 · 查看提示词</StudioDisclosureSummary>
      <div class="reference-prompts" data-disclosure-content>
        <label class="field-label" for="reference-tags">补充构图、动作和背景（可选）</label>
        <textarea id="reference-tags" v-model="extra" class="textarea input-mono" rows="2" maxlength="1600" spellcheck="false"
          placeholder="粘贴逗号分隔的反推标签，例如 looking_at_viewer, river, evening" />
        <p class="field-hint">人物和服装以当前选择为准，切换时保留场景标签。</p>
        <template v-if="recipe">
          <p v-if="recipe.removed.length" class="field-hint">已排除身份、服饰、重复或无法确认的标签：{{ recipe.removed.join('、') }}</p>
          <textarea readonly aria-label="参考图正向提示词" class="textarea input-mono" rows="4" :value="recipe.input.prompt" />
          <textarea readonly aria-label="参考图负向提示词" class="textarea input-mono" rows="2" :value="recipe.input.negative" />
        </template>
      </div>
    </details>
    <p class="field-hint">Anima · MiaoMiao 1.6
      <template v-if="recipe"> · {{ recipe.input.width }} × {{ recipe.input.height }} · {{ recipe.input.steps }} 步</template>
      · 仅生成一张图，保存到作品册并追加到视频参考图。</p>
    <div v-if="unavailable && !blocked" class="reference-actions">
      <span class="field-hint">{{ unavailable }}</span>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="checking || busy" @click="reload++; loadDirectory(); prepare()">重新读取</button>
    </div>
    <p v-if="status?.provider === 'comfy' && !status.online && status.managedStartAvailable" class="field-hint">生成时将启动受管 ComfyUI。</p>
    <p v-if="full" class="field-hint">已满 9 张，移除一张后再添加。</p>
    <div class="reference-actions">
      <template v-if="pending">
        <button v-if="!busy" class="btn btn-primary btn-sm" type="button" :disabled="blocked || cancelling" @click="run()">核对原任务</button>
        <button v-if="!settled" class="btn btn-quiet btn-sm" type="button" :disabled="blocked || cancelling" @click="cancel()">取消生成参考图</button>
        <template v-else-if="!busy && !cancelling && issue && !blocked">
          <button v-if="!confirmStop" class="btn btn-quiet btn-sm" type="button" @click="confirmStop = true">停止自动入册</button>
          <template v-else>
            <span class="field-hint">不删除原图，但未入册的结果可能过期，此页将不能再取回。</span>
            <button class="btn btn-quiet btn-sm" type="button" @click="confirmStop = false">返回</button>
            <button class="btn btn-ghost btn-sm" type="button" @click="stopArchiving">确认停止入册</button>
          </template>
        </template>
      </template>
      <template v-else>
        <button v-if="match" class="btn btn-primary btn-sm" type="button" :disabled="locked || !!added(match.imageId)" @click="reuse(match)">
          {{ added(match.imageId) ? '同配方已在图 ' + added(match.imageId) : '复用同配方参考图' }}
        </button>
        <button type="button" class="btn btn-sm" :class="match ? 'btn-ghost' : 'btn-primary'" :disabled="!canGenerate" @click="generate">
          {{ match ? '另生成一张' : '生成参考图并添加' }}
        </button>
      </template>
    </div>
    <p v-if="cancelling || busy || notice" class="field-hint" role="status">
      {{ cancelling ? '正在确认取消…' : busy ? pending ? progress : '正在保存参考图…' : notice }}
    </p>
    <p v-if="issue" class="reference-error" role="alert">{{ issue }}</p>
    <details @toggle="historyOpen = ($event.currentTarget as HTMLDetailsElement).open">
      <StudioDisclosureSummary>历史参考图 · {{ loading ? '读取中…' : history.length }}</StudioDisclosureSummary>
      <div v-if="historyOpen && open" class="reference-prompts" data-disclosure-content>
        <p v-if="!history.length && !loading && !historyIssue" class="field-hint">还没有生成的参考图，也可以直接上传图片。</p>
        <div v-if="history.length" class="reference-history">
          <ArtworkHistoryThumbnails :items="thumbnails" :active="historyOpen && open" v-slot="{ thumbs }">
            <button v-for="item in visibleHistory" :key="item.id" class="btn btn-quiet history-card" type="button"
              :disabled="locked || !!added(item.imageId)" @click="reuse(item)">
              <img v-if="thumbs.has(String(item.id))" :src="thumbs.get(String(item.id))" alt="" decoding="async" loading="lazy" />
              <span>{{ item.name }}</span>
              <small>{{ added(item.imageId) ? '已在图 ' + added(item.imageId) : '添加到末尾' }}</small>
            </button>
          </ArtworkHistoryThumbnails>
        </div>
        <div class="reference-actions">
          <button v-if="shown < history.length" type="button" class="btn btn-ghost btn-sm" @click="shown += 6">显示更多</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="loading || busy" @click="refresh">刷新历史</button>
        </div>
      </div>
    </details>
    <p v-if="historyIssue" class="reference-error" role="alert">{{ historyIssue }}</p>
  </div>
</template>

<style scoped>
.reference-creator, .reference-prompts { display:grid; gap:var(--s-2); padding-block:var(--s-2); min-width:0; }
.reference-creator p { margin:0; overflow-wrap:anywhere; }
.reference-creator summary { color:var(--text-secondary); font-size:var(--fs-label); }
.reference-prompts textarea { resize:vertical; background:var(--bg-base); }
.reference-fields, .reference-history { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr)); gap:var(--s-2); }
.reference-fields .field { min-width:0; margin:0; }
.reference-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); align-items:center; }
.reference-error { font-size:var(--fs-label); color:var(--danger-text); }
.reference-history { grid-template-columns:repeat(auto-fill,minmax(min(100%,8rem),1fr)); }
.reference-history .history-card { display:grid; align-content:start; min-width:0; height:auto; padding:var(--s-2); white-space:normal; font-size:var(--fs-label); }
.history-card img { width:100%; height:7rem; object-fit:contain; border-radius:var(--r-sm); }
.history-card small { color:var(--text-secondary); font-size:var(--fs-label-xs); }
</style>
