<script lang="ts">
import { promptPreviewDetailsText } from '@/i18n/promptPreviewDetails'

import { computed, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, watch, type Ref, toRef } from 'vue'
import { catalogApi, type CatalogChange, type CatalogRecord } from '@/api/catalogApi'
import { useSceneStore } from '@/stores/sceneStore'
import { ANIMA_LORA_BY_CHARACTER } from '@/composables/generation/animaSessionContract'
import {
  parsePopularCharacter, parseSceneBlueprint, defaultOutfit, parseGeneratedRecipe,
} from '@/utils/popularContent'
import { parsePromptLoras, parsePromptScenes } from '@/utils/promptCatalog'
import { parsePresetCatalog, fillMissingModelProfiles } from '@/utils/modelProfileDefaults'
import { resolveModelProfile, tokenize, type ModelProfile } from '@/utils/promptPolicy'
import { compilePromptRecipe } from '@/utils/promptRecipe'
import { sceneDirectorSources } from '@/utils/promptPrimitives'
import { artistStyleProse, artistTagsForEngine } from '@/config/artistStyles'
import { COLOR_MOODS, EMOTION } from '@/config/promptConstants'
import type { PopularCharacter } from '@/types/character'
import { localizeBlueprintTitle, localizeCharacterName, localizeOutfitName, localizeSceneTitle } from '@/i18n/dataDisplay'

type Data = Record<string, unknown>
type Engine = 'anima' | 'krea2'
interface Context {
  character: unknown
  profile: unknown
  outfits: Array<{ data: Data; order: number }>
  loras: unknown
}
interface Source { label: string; value: string }
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' ? value : ''
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const studioIds = new Set(['nene', 'natsume', 'triad', 'none'])
const defaultModels = { anima: 'anima-miaomiao-v1.6', krea2: 'krea2-turbo-fp8' }

// Catalog patches recursively merge objects and replace arrays/scalars, including null.
function merge(base: Data, patch: Data): Data {
  const result = clone(base)
  for (const [key, value] of Object.entries(patch)) {
    Object.defineProperty(result, key, { enumerable: true, configurable: true, writable: true,
      value: object(value) && object(result[key]) ? merge(result[key], value) : clone(value) })
  }
  return result
}
function changed(base: unknown, change?: CatalogChange): unknown {
  if (!change) return base
  if (change.remove) return null
  if (change.data !== undefined) return clone(change.data)
  if (change.patch) {
    if (!object(base)) throw new Error(promptPreviewDetailsText('missingRecord'))
    return merge(base, change.patch)
  }
  return base
}

function useCatalogPromptPreview(
  record: Readonly<Ref<CatalogRecord>>, pending: Readonly<Ref<CatalogChange[]>>, opened: Readonly<Ref<boolean>>,
  dirty: Readonly<Ref<boolean>>,
) {
  const sceneStore = useSceneStore()
  const active = ref(true), loading = ref(false), readError = ref('')
  const modelId = ref(defaultModels.anima), outfitId = ref('')
  const profiles = shallowRef<ModelProfile[]>([]), context = shallowRef<Context | null>(null)
  const cache = new Map<string, Context>()
  let controller: AbortController | undefined, sequence = 0
  const currentChange = computed(() => pending.value.find(change => change.kind === record.value.kind && change.id === record.value.id))
  const sourceData = computed<Data>(() => {
    const data = dirty.value ? record.value.data : changed(record.value.data, currentChange.value)
    return object(data) ? data : {}
  })
  const characterId = computed(() => record.value.kind === 'character' ? record.value.id
    : record.value.kind === 'scene' ? text(sourceData.value.char) : text(sourceData.value.characterId))
  const isStudio = computed(() => record.value.kind === 'scene'
    || record.value.kind === 'character' && studioIds.has(characterId.value) && !sourceData.value.popular)
  const characterChange = computed(() => pending.value.find(change => change.kind === 'character' && change.id === characterId.value))
  const isNewCharacter = computed(() => Boolean(record.value.kind === 'character' && !record.value.revision
    || characterChange.value?.expectedRevision === 0 && characterChange.value.data !== undefined))
  const contextKey = computed(() => isStudio.value ? 'studio' : characterId.value ? `popular:${characterId.value}:${isNewCharacter.value}` : '')
  const selectedModel = computed(() => profiles.value.find(profile => profile.model_id === modelId.value))
  const engine = computed<Engine>(() => selectedModel.value?.engine === 'krea2' ? 'krea2' : 'anima')
  const modelGroups = computed(() => (['anima', 'krea2'] as const).map(family => ({
    label: family === 'anima' ? 'Anima' : 'Krea 2',
    options: profiles.value.filter(profile => profile.engine === family && profile.model_id)
      .map(profile => ({ value: profile.model_id!, label: profile.name || profile.model_id! })),
  })))
  const generated = computed(() => {
    try {
      return { recipe: sourceData.value.generatedRecipe ? parseGeneratedRecipe(sourceData.value.generatedRecipe) : null, error: '' }
    } catch (error) { return { recipe: null, error: (error as Error).message } }
  })
  watch([() => `${record.value.kind}:${record.value.id}`, () => generated.value.recipe?.engine,
    () => generated.value.recipe?.parameters.model, () => generated.value.recipe?.parameters.checkpoint], () => {
    outfitId.value = ''
    const recipe = generated.value.recipe
    modelId.value = recipe
      ? recipe.parameters.model || recipe.parameters.checkpoint || (recipe.engine === 'krea2' ? defaultModels.krea2 : defaultModels.anima)
      : defaultModels.anima
  }, { immediate: true })

  function cancel() { sequence++; controller?.abort(); controller = undefined; loading.value = false }
  async function load(refresh = false) {
    cancel()
    readError.value = ''; context.value = null
    if (!opened.value || !active.value || !contextKey.value) return
    const key = contextKey.value, seq = sequence, signalController = new AbortController()
    controller = signalController
    loading.value = true
    if (refresh) cache.delete(key)
    const current = () => seq === sequence && key === contextKey.value && opened.value && active.value && !signalController.signal.aborted
    const readContext = async (): Promise<Context> => {
      const saved = cache.get(key)
      if (saved) return saved
      if (isStudio.value) {
        const { record: loras } = await catalogApi.record('document', 'loras', undefined, signalController.signal)
        return { character: null, profile: null, outfits: [], loras: loras.data }
      }
      if (isNewCharacter.value) return { character: null, profile: null, outfits: [], loras: [] }
      const id = characterId.value
      const [bundle, first] = await Promise.all([
        catalogApi.character(id, signalController.signal),
        catalogApi.query({ kind: 'outfit', character: id, pageSize: 100, sort: 'order' }, signalController.signal),
      ])
      const summaries = [...first.items]
      for (let page = 2; summaries.length < first.total; page++) {
        const next = await catalogApi.query({ kind: 'outfit', character: id, page, pageSize: first.pageSize, sort: 'order' }, signalController.signal)
        if (!next.items.length) break
        summaries.push(...next.items)
      }
      const rawOutfits = object(bundle.character) && Array.isArray(bundle.character.outfits) ? bundle.character.outfits : []
      return { ...bundle, loras: [], outfits: rawOutfits.filter(object).map(outfit => ({
        data: { characterId: id, outfit },
        order: summaries.find(item => item.id === `${id}/${text(outfit.id)}`)?.sortOrder ?? 0,
      })) }
    }
    try {
      const [loaded, modelProfiles] = await Promise.all([
        readContext(),
        sceneStore.loadPresetCatalog().then(() => fillMissingModelProfiles(parsePresetCatalog(sceneStore.presets).modelProfiles)),
      ])
      if (!current()) return
      cache.set(key, loaded); context.value = loaded; profiles.value = modelProfiles
    } catch (error) {
      if (current()) readError.value = promptPreviewDetailsText('loadFailed', { value: (error as Error).message })
      signalController.abort()
    } finally { if (seq === sequence) { loading.value = false; controller = undefined } }
  }
  watch([opened, active, contextKey, () => sceneStore.version], () => { void load() }, { immediate: true })
  watch(() => sceneStore.version, () => cache.clear(), { flush: 'sync' })
  onDeactivated(() => { active.value = false; cancel() })
  onActivated(() => { active.value = true })
  onScopeDispose(() => { active.value = false; cancel(); cache.clear() })

  const merged = computed(() => {
    try {
      if (!context.value || isStudio.value) return { character: null, error: '' }
      const id = characterId.value
      let characterData = changed({ popular: context.value.character, profile: context.value.profile }, characterChange.value)
      if (record.value.kind === 'character') characterData = clone(sourceData.value)
      if (!object(characterData)) throw new Error(promptPreviewDetailsText('archivedCharacter'))
      if (!object(characterData.popular)) throw new Error(promptPreviewDetailsText('missingIdentity'))
      const outfits = new Map(context.value.outfits.map(item => [text((item.data.outfit as Data).id), clone(item)]))
      for (const change of pending.value.filter(item => item.kind === 'outfit' && item.id.startsWith(`${id}/`))) {
        const outfitKey = change.id.slice(id.length + 1)
        const before = outfits.get(outfitKey)
        const data = changed(before?.data, change)
        if (!data) outfits.delete(outfitKey)
        else if (object(data)) outfits.set(outfitKey, { data, order: change.sortOrder ?? before?.order ?? 0 })
      }
      if (record.value.kind === 'outfit') {
        const outfit = sourceData.value.outfit
        if (!object(outfit)) throw new Error(promptPreviewDetailsText('missingOutfit'))
        outfits.set(text(outfit.id), { data: clone(sourceData.value),
          order: !dirty.value ? currentChange.value?.sortOrder ?? record.value.sortOrder : record.value.sortOrder })
      }
      const ordered = [...outfits.values()].sort((a, b) => a.order - b.order
        || text((a.data.outfit as Data)?.id).localeCompare(text((b.data.outfit as Data)?.id)))
      if (!ordered.length) throw new Error(promptPreviewDetailsText('noOutfits'))
      const character = parsePopularCharacter({ ...characterData.popular, id, outfits: ordered.map(item => item.data.outfit) })
      if (!character) throw new Error(promptPreviewDetailsText('incomplete'))
      return { character, error: '' }
    } catch (error) { return { character: null, error: (error as Error).message } }
  })
  const outfitOptions = computed(() => [{ value: '', label: promptPreviewDetailsText('identityOnly') },
    ...(merged.value.character?.outfits || []).map(outfit => ({ value: outfit.id, label: outfit.name }))])
  const provenance = computed(() => {
    const recipe = generated.value.recipe
    if (!recipe) return ''
    const model = recipe.parameters.model || recipe.parameters.checkpoint
    return promptPreviewDetailsText('provenance', { value: model || recipe.engine, value2: model ? '' : promptPreviewDetailsText('baseMissing') })
  })
  function sourceLabel(kind: CatalogRecord['kind'], id: string) {
    return record.value.kind === kind && record.value.id === id ? promptPreviewDetailsText('editing')
      : pending.value.some(change => change.kind === kind && change.id === id) ? promptPreviewDetailsText('staged') : promptPreviewDetailsText('saved')
  }
  function commonParameters() {
    const recipe = generated.value.recipe
    if (!recipe) return {}
    const params = recipe.parameters
    return {
      kreaStyleRecipeId: params.kreaStyleRecipeId,
      shot: params.shot || null, lighting: params.lighting || null, composition: params.composition || null,
      directorSources: sceneDirectorSources(),
      emotion: (params.emotion || []).map(id => EMOTION.find(item => item.id === id)?.prompt || id),
      palette: tokenize(COLOR_MOODS.find(item => item.id === params.colorMood)?.prompt || ''),
      artistTags: artistTagsForEngine(params.artistStyleIds || [], engine.value),
      artistProse: artistStyleProse(params.artistStyleIds || [], engine.value),
    }
  }
  const preview = computed(() => {
    const sources: Source[] = []
    try {
      if (!opened.value || !active.value || loading.value || readError.value) return { result: null, sources, error: '' }
      if (!dirty.value && currentChange.value?.remove) throw new Error(promptPreviewDetailsText('archived'))
      if (generated.value.error) throw new Error(generated.value.error)
      if (generated.value.recipe?.engine === 'sd') throw new Error(promptPreviewDetailsText('sdRecipe'))
      if (!characterId.value) throw new Error(promptPreviewDetailsText('selectCharacter'))
      if (!context.value) return { result: null, sources, error: '' }
      const profile = resolveModelProfile(profiles.value, modelId.value, engine.value)
      if (!profile) throw new Error(promptPreviewDetailsText('unknownModel', { modelId: modelId.value }))
      sources.push({ label: promptPreviewDetailsText('sourceModel'), value: `${profile.name || modelId.value} · ${engine.value === 'anima' ? 'Anima' : 'Krea 2'}` })
      const id = characterId.value
      if (isStudio.value) {
        if (!studioIds.has(id)) throw new Error(promptPreviewDetailsText('unknownCharacter'))
        const scene = record.value.kind === 'scene' ? parsePromptScenes([{ ...sourceData.value, id: record.value.id }])[0] : null
        const recipe = generated.value.recipe
        const savedCharacter = recipe?.parameters.characterId || recipe?.parameters.character
        if (savedCharacter && savedCharacter !== id) throw new Error(promptPreviewDetailsText('differentCharacter'))
        const loras = changed(context.value.loras, pending.value.find(change => change.kind === 'document' && change.id === 'loras'))
        const loraMeta = parsePromptLoras(loras)
        const activeLoras = id === 'nene' || id === 'natsume'
          ? { [id]: recipe ? recipe.parameters.loraId || '' : ANIMA_LORA_BY_CHARACTER[id] } : {}
        sources.push({ label: promptPreviewDetailsText('person'), value: id === 'nene' ? promptPreviewDetailsText('neneIdentity') : id === 'natsume' ? promptPreviewDetailsText('natsumeIdentity') : id === 'triad' ? promptPreviewDetailsText('both') : promptPreviewDetailsText('unspecified') })
        sources.push({ label: promptPreviewDetailsText('appearance'), value: scene ? promptPreviewDetailsText('editingTitle', { title: localizeSceneTitle(scene.id, scene.title) }) : promptPreviewDetailsText('noOutfit') })
        if (engine.value === 'anima' && Object.values(activeLoras).some(Boolean))
          sources.push({ label: promptPreviewDetailsText('characterLora'), value: Object.values(activeLoras).filter(Boolean).join('、') })
        const result = compilePromptRecipe({ kind: 'studio', character: id, scene, engine: engine.value, profile, activeLoras, loraMeta, ...commonParameters() })
        return { result, sources, error: '' }
      }
      if (merged.value.error) throw new Error(merged.value.error)
      const character = merged.value.character as PopularCharacter
      const blueprint = record.value.kind === 'blueprint' ? parseSceneBlueprint({ ...sourceData.value, id: record.value.id }) : null
      const selectedOutfit = record.value.kind === 'outfit' ? text((sourceData.value.outfit as Data)?.id)
        : blueprint?.outfitId || outfitId.value
      const outfit = selectedOutfit ? character.outfits.find(item => item.id === selectedOutfit) : defaultOutfit(character)
      if (!outfit) throw new Error(promptPreviewDetailsText('invalidOutfit'))
      sources.push({ label: promptPreviewDetailsText('person'), value: `${localizeCharacterName(id, character.displayName)} · ${sourceLabel('character', id)}` })
      sources.push({ label: promptPreviewDetailsText('sourceOutfit'), value: blueprint?.adult ? promptPreviewDetailsText('blueprintOutfit')
        : record.value.kind === 'character' && !outfitId.value ? promptPreviewDetailsText('noOutfit')
          : `${localizeOutfitName(id, outfit.id, outfit.name)} · ${sourceLabel('outfit', `${id}/${outfit.id}`)}${!selectedOutfit ? promptPreviewDetailsText('defaultOutfit') : ''}` })
      if (blueprint) sources.push({ label: promptPreviewDetailsText('image'), value: promptPreviewDetailsText('editingTitle', { title: localizeBlueprintTitle(blueprint.id, blueprint.title) }) })
      const result = compilePromptRecipe({ kind: 'popular', character, outfit, blueprint, engine: engine.value, profile,
        outfitExplicit: record.value.kind === 'outfit' || !!outfitId.value, ...commonParameters() })
      return { result, sources, error: '' }
    } catch (error) { return { result: null, sources, error: promptPreviewDetailsText('compileError', { value: (error as Error).message }) } }
  })
  return { modelId, modelGroups, engine, outfitId, outfitOptions, isStudio, loading, readError, preview, provenance,
    reload: () => load(true) }
}
</script>

<script setup lang="ts">
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import PromptPreviewContent from '@/components/director/PromptPreviewContent.vue'
import { promptPreviewScopes } from '@/utils/animaPromptOrder'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import { copyText } from '@/utils/clipboard'

const props = defineProps<{ record: CatalogRecord; pending: CatalogChange[]; dirty: boolean; opened: boolean }>()
const opened = toRef(props, 'opened')
const { modelId, modelGroups, engine, outfitId, outfitOptions, isStudio, loading, readError, preview, provenance, reload }
  = useCatalogPromptPreview(toRef(props, 'record'), toRef(props, 'pending'), opened, toRef(props, 'dirty'))
const result = computed(() => preview.value.result)
const capabilities = computed(() => resolveDrawCapabilities(engine.value, result.value?.profile))
const scopes = computed(() => result.value ? promptPreviewScopes(result.value.prompt, {
  format: capabilities.value.promptFormat,
  characterTokens: result.value.plan.characterTokens,
  copyrightTokens: result.value.plan.copyrightTokens,
  qualityTokens: result.value.plan.quality,
  artists: result.value.plan.artists,
}) : [])
const positiveCount = computed(() => tokenize(result.value?.prompt || '').length)
const negativeCount = computed(() => tokenize(result.value?.negative || '').length)
</script>

<template>
    <div v-if="opened" data-disclosure-content class="catalog-prompt-body" :aria-busy="loading">
      <p class="catalog-note">{{ promptPreviewDetailsText('intro') }}</p>
      <div class="catalog-prompt-controls">
        <label class="form-group">
          <span class="field-label">{{ promptPreviewDetailsText('model') }}</span>
          <StudioSelect v-model="modelId" :label="promptPreviewDetailsText('model')" :groups="modelGroups" :disabled="loading || !modelGroups.some(group => group.options.length)" />
        </label>
        <label v-if="record.kind === 'character' && !isStudio && outfitOptions.length > 1" class="form-group">
          <span class="field-label">{{ promptPreviewDetailsText('outfit') }}</span>
          <StudioSelect v-model="outfitId" :label="promptPreviewDetailsText('outfit')" :options="outfitOptions" :disabled="loading" />
        </label>
      </div>
      <p v-if="provenance" class="catalog-note">{{ provenance }}</p>
      <p v-if="record.kind === 'character' && isStudio" class="catalog-note">{{ promptPreviewDetailsText('identityNote') }}</p>
      <p v-if="loading" class="catalog-note" role="status">{{ promptPreviewDetailsText('loading') }}</p>
      <p v-else-if="readError" class="catalog-error" role="alert">{{ readError }}</p>
      <p v-else-if="preview.error" class="catalog-error" role="alert">{{ preview.error }}</p>
      <div class="catalog-actions">
        <button class="btn btn-quiet btn-sm" type="button" :disabled="loading" @click="reload">{{ readError ? promptPreviewDetailsText('reload') : promptPreviewDetailsText('reloadRelated') }}</button>
      </div>
      <template v-if="result">
        <dl class="catalog-prompt-sources" :aria-label="promptPreviewDetailsText('sources')">
          <div v-for="source in preview.sources" :key="source.label"><dt>{{ source.label }}</dt><dd>{{ source.value }}</dd></div>
        </dl>
        <div class="catalog-actions">
          <StudioCopyButton class="btn btn-ghost btn-sm" :label="promptPreviewDetailsText('copyPositive')" :action="() => copyText(result?.prompt || '')" :content-key="result.prompt" />
          <StudioCopyButton v-if="result.negative" class="btn btn-ghost btn-sm" :label="promptPreviewDetailsText('copyNegative')" :action="() => copyText(result?.negative || '')" :content-key="result.negative" />
        </div>
        <PromptPreviewContent :prompt="result.prompt" :scopes="scopes" :negative-text="result.negative" :positive-count="positiveCount" :negative-count="negativeCount" />
        <p v-if="!capabilities.negative" class="catalog-note">{{ promptPreviewDetailsText('noNegative') }}</p>
        <details class="catalog-prompt-raw">
          <StudioDisclosureSummary>{{ promptPreviewDetailsText('fullText') }}</StudioDisclosureSummary>
          <textarea class="input" rows="8" readonly :value="result.prompt" :aria-label="promptPreviewDetailsText('compiled')" spellcheck="false" autocorrect="off" autocapitalize="off"></textarea>
        </details>
      </template>
    </div>
</template>

<style scoped>
.catalog-prompt-body { display:grid; gap:var(--s-4); min-width:0; padding-bottom:var(--s-5); }
.catalog-prompt-body > p,.catalog-prompt-body .catalog-actions { margin:0; }
.catalog-prompt-controls { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:var(--s-4); }
.catalog-prompt-sources,.catalog-prompt-raw { min-width:0; color:var(--text-secondary); font-size:var(--fs-body-sm); }
.catalog-prompt-raw summary { padding-block:var(--s-2); cursor:pointer; }
.catalog-prompt-sources { display:grid; gap:var(--s-3); margin:0; }
.catalog-prompt-sources > div { display:grid; grid-template-columns:5em minmax(0,1fr); gap:var(--s-3); }
.catalog-prompt-sources dt { color:var(--text-secondary); }
.catalog-prompt-sources dd { margin:0; color:var(--text-primary); overflow-wrap:anywhere; }
.catalog-prompt-raw textarea { display:block; width:100%; margin-top:var(--s-2); font-family:var(--font-mono); }
</style>
