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
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'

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
    emit('recovered', issue.value || notice.value || t('refCreatorDirectVerified'))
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
    if (!outfitId.value) profileIssue.value = t('refCreatorNoOutfits')
  } catch { if (!controller.signal.aborted && !signal.aborted) profileIssue.value = t('refCreatorProfileFailed') }
}, { immediate: true, flush: 'sync' })

watch(recipe, async (value, _, invalidate) => {
  key.value = ''; keyIssue.value = ''
  if (!value || !value.provider) return
  let current = true
  invalidate(() => { current = false })
  try {
    const signature = await referenceKey(value)
    if (current) key.value = signature
  } catch { if (current) keyIssue.value = t('refCreatorRecipeCheckFailed') }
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
  } catch { if (!signal.aborted) setupIssue.value = t('refCreatorServiceOffline') }
  finally { checking.value = false }
}

function loadDirectory() {
  void scenes.loadCharacterDirectory().then(() => { directoryReady.value = true })
    .catch(() => { if (!signal.aborted) profileIssue.value = t('refCreatorDirectoryFailed') })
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
        <label class="field-label" for="reference-person">{{ t('refCreatorCharacter') }}</label>
        <StudioSelect id="reference-person" v-model="characterId" :groups="groups" :label="t('refCreatorCharacterAria')" size="sm" searchable />
      </div>
      <div class="field">
        <label class="field-label" for="reference-outfit">{{ t('refCreatorOutfit') }}</label>
        <StudioSelect id="reference-outfit" v-model="outfitId" :options="outfits" :label="t('refCreatorOutfitAria')" size="sm"
          :disabled="!outfits.length" :placeholder="characterId && !profileIssue ? t('commonLoading') : t('refCreatorSelectCharacterFirst')" />
      </div>
      <div class="field">
        <label class="field-label" for="reference-view">{{ t('refCreatorViewTemplate') }}</label>
        <StudioSelect id="reference-view" v-model="viewId" :options="referenceViews" :label="t('refCreatorViewTemplate')" size="sm" />
      </div>
    </div>
    <details>
      <StudioDisclosureSummary>{{ t('refCreatorAdjustPrompts') }}</StudioDisclosureSummary>
      <div class="reference-prompts" data-disclosure-content>
        <label class="field-label" for="reference-tags">{{ t('refCreatorExtraTagsLabel') }}</label>
        <textarea id="reference-tags" v-model="extra" class="textarea input-mono" rows="2" maxlength="1600" spellcheck="false"
          :placeholder="t('refCreatorExtraTagsPlaceholder')" />
        <p class="field-hint">{{ t('refCreatorExtraTagsHint') }}</p>
        <template v-if="recipe">
          <p v-if="recipe.removed.length" class="field-hint">{{ t('refCreatorExcludedTags', { tags: recipe.removed.join(t('listSeparator')) }) }}</p>
          <textarea readonly :aria-label="t('refCreatorPositivePromptAria')" class="textarea input-mono" rows="4" :value="recipe.input.prompt" />
          <textarea readonly :aria-label="t('refCreatorNegativePromptAria')" class="textarea input-mono" rows="2" :value="recipe.input.negative" />
        </template>
      </div>
    </details>
    <p class="field-hint">
      {{ recipe
        ? t('refCreatorModelMetaWithRecipe', { width: recipe.input.width, height: recipe.input.height, steps: recipe.input.steps })
        : t('refCreatorModelMeta') }}
    </p>
    <div v-if="unavailable && !blocked" class="reference-actions">
      <span class="field-hint">{{ unavailable }}</span>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="checking || busy" @click="reload++; loadDirectory(); prepare()">{{ t('commonReload') }}</button>
    </div>
    <p v-if="status?.provider === 'comfy' && !status.online && status.managedStartAvailable" class="field-hint">{{ t('refCreatorManagedComfyHint') }}</p>
    <p v-if="full" class="field-hint">{{ t('refCreatorLimitReached', { max: MAX_VIDEO_REFERENCES }) }}</p>
    <div class="reference-actions">
      <template v-if="pending">
        <button v-if="!busy" class="btn btn-primary btn-sm" type="button" :disabled="blocked || cancelling" @click="run()">{{ t('refCreatorCheckTask') }}</button>
        <button v-if="!settled" class="btn btn-quiet btn-sm" type="button" :disabled="blocked || cancelling" @click="cancel()">{{ t('refCreatorCancelGenerate') }}</button>
        <template v-else-if="!busy && !cancelling && issue && !blocked">
          <button v-if="!confirmStop" class="btn btn-quiet btn-sm" type="button" @click="confirmStop = true">{{ t('refCreatorStopArchiving') }}</button>
          <template v-else>
            <span class="field-hint">{{ t('refCreatorStopArchivingHint') }}</span>
            <button class="btn btn-quiet btn-sm" type="button" @click="confirmStop = false">{{ t('commonBack') }}</button>
            <button class="btn btn-ghost btn-sm" type="button" @click="stopArchiving">{{ t('refCreatorConfirmStopArchiving') }}</button>
          </template>
        </template>
      </template>
      <template v-else>
        <button v-if="match" class="btn btn-primary btn-sm" type="button" :disabled="locked || !!added(match.imageId)" @click="reuse(match)">
          {{ added(match.imageId) ? t('refCreatorSameRecipeAdded', { index: added(match.imageId) }) : t('refCreatorReuseSameRecipe') }}
        </button>
        <button type="button" class="btn btn-sm" :class="match ? 'btn-ghost' : 'btn-primary'" :disabled="!canGenerate" @click="generate">
          {{ match ? t('refCreatorGenerateAnother') : t('refCreatorGenerateAndAdd') }}
        </button>
      </template>
    </div>
    <p v-if="cancelling || busy || notice" class="field-hint" role="status">
      {{ cancelling ? t('refCreatorConfirmingCancel') : busy ? pending ? progress : t('refCreatorSaving') : notice }}
    </p>
    <p v-if="issue" class="reference-error" role="alert">{{ issue }}</p>
    <details @toggle="historyOpen = ($event.currentTarget as HTMLDetailsElement).open">
      <StudioDisclosureSummary>{{ loading ? t('refCreatorHistoryLoading') : t('refCreatorHistoryCount', { count: history.length }) }}</StudioDisclosureSummary>
      <div v-if="historyOpen && open" class="reference-prompts" data-disclosure-content>
        <p v-if="!history.length && !loading && !historyIssue" class="field-hint">{{ t('refCreatorHistoryEmpty') }}</p>
        <div v-if="history.length" class="reference-history">
          <ArtworkHistoryThumbnails :items="thumbnails" :active="historyOpen && open" v-slot="{ thumbs }">
            <button v-for="item in visibleHistory" :key="item.id" class="btn btn-quiet history-card" type="button"
              :disabled="locked || !!added(item.imageId)" @click="reuse(item)">
              <img v-if="thumbs.has(String(item.id))" :src="thumbs.get(String(item.id))" alt="" decoding="async" loading="lazy" />
              <span>{{ item.name }}</span>
              <small>{{ added(item.imageId) ? t('refCreatorHistoryAddedAt', { index: added(item.imageId) }) : t('refCreatorAddToEnd') }}</small>
            </button>
          </ArtworkHistoryThumbnails>
        </div>
        <div class="reference-actions">
          <button v-if="shown < history.length" type="button" class="btn btn-ghost btn-sm" @click="shown += 6">{{ t('refCreatorShowMore') }}</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="loading || busy" @click="refresh">{{ t('refCreatorRefreshHistory') }}</button>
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
