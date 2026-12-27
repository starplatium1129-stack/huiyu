import { shallowRef, watch } from 'vue'
import type { UiLocale } from './locales.ts'
import { uiLocale } from './runtime.ts'

type DataDisplayFetcher = (input: string, init?: RequestInit) => Promise<Response>
const defaultDataDisplayFetch: DataDisplayFetcher = (input, init) => globalThis.fetch(input, init)
let dataDisplayFetch: DataDisplayFetcher = defaultDataDisplayFetch

export type DataDisplayFetchOutcome<T> = { ok: true; status?: number; data: T } | { ok: false; status: number }

export interface DataDisplayRuntimeOptions {
  dataVersion?: number | null
  canUseWorker?: () => boolean
  parseJson?: <T>(text: string) => Promise<T>
  fetchJson?: <T>(url: string, init?: { cache?: RequestCache }) => Promise<DataDisplayFetchOutcome<T>>
}

let dataDisplayRuntime: DataDisplayRuntimeOptions = {}

export function setDataDisplayFetch(fetcher: DataDisplayFetcher): void {
  dataDisplayFetch = fetcher
  if (dataDisplayRuntime.fetchJson) {
    dataDisplayRuntime = { ...dataDisplayRuntime, fetchJson: undefined }
  }
}

export function setDataDisplayRuntime(options: DataDisplayRuntimeOptions): void {
  dataDisplayRuntime = { ...dataDisplayRuntime, ...options }
}

const WORKER_PARSED_L10N_DOMAINS = new Set(['blueprints', 'profiles'])

export interface DataDisplayPack {
  version: 1
  locale: 'en' | 'ja'
  franchises: Record<string, string>
  characters: Record<string, string>
  scenes: Record<string, string>
  sceneCategories: Record<string, string>
  tagCategories: Record<string, string>
}

export interface TagL10nPack {
  version: 1
  locale: 'en' | 'ja'
  tags: Record<string, string>
}

export interface OutfitL10nPack {
  version: 1
  locale: 'en' | 'ja'
  outfits: Record<string, string>
  byOutfitId: Record<string, string>
  categories: Record<string, string>
}

export interface CharacterProfileL10n {
  identity?: {
    role?: string
    age?: string
    occupation?: string
    faction?: string
    school?: string
    region?: string
    race?: string
  }
  voice?: string
  tags?: string[]
  bg_story?: string
  personality?: string[]
  likes?: string[]
  traits?: string[]
  palette?: string[]
  weather?: string[]
}

export interface CoreSceneDetailL10n {
  story?: string
  location?: string
  time?: string
  season?: string
  weather?: string
  lighting?: string
  camera?: string
  emotion?: string
}

export interface ProfileL10nPack {
  version: 1
  locale: 'en' | 'ja'
  characters: Record<string, CharacterProfileL10n>
  coreScenes: Record<string, CoreSceneDetailL10n>
  curation: {
    personaCoreReasons: Record<string, string>
    recommendationReasons: Record<string, string>
  }
}

export interface BlueprintL10nEntry {
  t: string
  d: string
  l?: string
}

export interface BlueprintL10nPack {
  version: 1
  locale: 'en' | 'ja'
  blueprints: Record<string, BlueprintL10nEntry>
}

export interface StudioCatalogL10nPack {
  version: 1
  locale: 'en' | 'ja'
  artistStyles: {
    traitFilters: Record<string, string>
    traitLabels: Record<string, string>
    artists: Record<string, { name?: string; description?: string; masterpiece?: string; bestFor?: string }>
  }
  videoPrompts: {
    presetCategories: Record<string, string>
    slots: Record<string, { label?: string; options?: Record<string, string> }>
    sounds: Record<string, string>
    music: Record<string, string>
    presets: Record<string, { title?: string; summary?: string }>
  }
  setupModels: Record<string, { label?: string; purpose?: string }>
  loras: Record<string, { name?: string; description?: string; notes?: string }>
}

type LazyLocale = Exclude<UiLocale, 'zh-CN'>

interface DomainStore<T> {
  filePrefix: string
  packs: Record<LazyLocale, ReturnType<typeof shallowRef<T | undefined>>>
  pending: Map<LazyLocale, Promise<void>>
  activated: boolean
}

function createDomainStore<T>(filePrefix: string): DomainStore<T> {
  return {
    filePrefix,
    packs: {
      en: shallowRef<T | undefined>(undefined),
      ja: shallowRef<T | undefined>(undefined),
    },
    pending: new Map<LazyLocale, Promise<void>>(),
    activated: false,
  }
}

const displayStore = createDomainStore<DataDisplayPack>('display')
const tagStore = createDomainStore<TagL10nPack>('tags')
const outfitStore = createDomainStore<OutfitL10nPack>('outfits')
const profileStore = createDomainStore<ProfileL10nPack>('profiles')
const blueprintStore = createDomainStore<BlueprintL10nPack>('blueprints')
const studioStore = createDomainStore<StudioCatalogL10nPack>('studio')

const allStores: DomainStore<unknown>[] = [
  displayStore as DomainStore<unknown>,
  tagStore as DomainStore<unknown>,
  outfitStore as DomainStore<unknown>,
  profileStore as DomainStore<unknown>,
  blueprintStore as DomainStore<unknown>,
  studioStore as DomainStore<unknown>,
]

function loadDomainPack<T>(store: DomainStore<T>, locale: LazyLocale): Promise<void> {
  store.activated = true
  if (store.packs[locale].value) return Promise.resolve()
  const existing = store.pending.get(locale)
  if (existing) return existing
  const baseUrl = `/data/l10n/${store.filePrefix}-${locale}.json`
  const workerEnabled = WORKER_PARSED_L10N_DOMAINS.has(store.filePrefix) && Boolean(dataDisplayRuntime.canUseWorker?.())
  const task = (async () => {
    const dataVersion = typeof dataDisplayRuntime.dataVersion === 'number' ? dataDisplayRuntime.dataVersion : null
    const url = dataVersion !== null ? `${baseUrl}?v=${dataVersion}` : baseUrl
    const cacheMode: RequestCache = dataVersion !== null ? 'force-cache' : 'no-cache'
    if (workerEnabled && dataDisplayRuntime.fetchJson) {
      const outcome = await dataDisplayRuntime.fetchJson<T>(url, { cache: cacheMode })
      if (!outcome.ok) throw new Error(`HTTP ${outcome.status} for ${url}`)
      store.packs[locale].value = outcome.data
      return
    }
    const response = await dataDisplayFetch(url, { cache: cacheMode })
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
    if (workerEnabled && dataDisplayRuntime.parseJson && typeof response.text === 'function') {
      const text = await response.text()
      store.packs[locale].value = text.length >= 64_000
        ? await dataDisplayRuntime.parseJson<T>(text)
        : (JSON.parse(text) as T)
      return
    }
    store.packs[locale].value = (await response.json()) as T
  })()
    .catch(error => {
      console.warn(`[i18n] ${store.filePrefix}/${locale} unavailable; falling back to source labels.`, error)
    })
    .finally(() => {
      store.pending.delete(locale)
    })
  store.pending.set(locale, task)
  return task
}

function currentDomainPack<T>(store: DomainStore<T>): T | undefined {
  const locale = uiLocale.value
  if (locale === 'zh-CN') return undefined
  store.activated = true
  const pack = store.packs[locale].value
  if (!pack && !store.pending.has(locale)) void loadDomainPack(store, locale)
  return pack
}

// When the user switches UI locale, automatically preload any domain packs already activated in this session.
export function reloadPendingDataDisplay(locale: UiLocale = uiLocale.value): void {
  if (locale === 'zh-CN') return
  for (const store of allStores) {
    if (store.activated && !store.packs[locale].value && !store.pending.has(locale)) {
      void loadDomainPack(store, locale)
    }
  }
}

watch(uiLocale, locale => {
  reloadPendingDataDisplay(locale)
})

export function preloadDataDisplay(locale: UiLocale = uiLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  return loadDomainPack(displayStore, locale)
}

export function preloadTagL10n(locale: UiLocale = uiLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  return loadDomainPack(tagStore, locale)
}

export function preloadOutfitL10n(locale: UiLocale = uiLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  return loadDomainPack(outfitStore, locale)
}

export function preloadProfileL10n(locale: UiLocale = uiLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  return loadDomainPack(profileStore, locale)
}

export function preloadBlueprintL10n(locale: UiLocale = uiLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  return loadDomainPack(blueprintStore, locale)
}

export function preloadStudioCatalogL10n(locale: UiLocale = uiLocale.value): Promise<void> {
  if (locale === 'zh-CN') return Promise.resolve()
  return loadDomainPack(studioStore, locale)
}

/** Reactive localized display name for a franchise; falls back to source franchise name. */
export function localizeFranchiseName(franchise: string): string {
  const pack = currentDomainPack(displayStore)
  return (pack && pack.franchises[franchise]) || franchise
}

/** Reactive localized display name for a character ID; preserves canonical IDs & falls back to source name. */
export function localizeCharacterName(id: string, zhFallback: string): string {
  const pack = currentDomainPack(displayStore)
  return (pack && pack.characters[id]) || zhFallback
}

/** Reactive localized display title for a core scene ID; falls back to source title. */
export function localizeSceneTitle(id: string, zhFallback: string): string {
  const pack = currentDomainPack(displayStore)
  return (pack && pack.scenes[id]) || zhFallback
}

/** Reactive localized display label for a scene/blueprint category; falls back to source category. */
export function localizeSceneCategory(category: string): string {
  const pack = currentDomainPack(displayStore)
  return (pack && pack.sceneCategories[category]) || category
}

/** Reactive localized display label for a tag category (`Character`, `Clothing`, etc.). */
export function localizeTagCategory(cat: string): string {
  const pack = currentDomainPack(displayStore)
  return (pack && pack.tagCategories[cat]) || cat
}

/** Reactive localized display label for a Gelbooru/Danbooru tag; preserves canonical tag key. */
export function localizeTagMeaning(canonicalTag: string, zhFallback: string): string {
  const pack = currentDomainPack(tagStore)
  if (!pack) return zhFallback
  const key = canonicalTag.trim().toLowerCase()
  return pack.tags[canonicalTag] || pack.tags[key] || pack.tags[key.replace(/\s+/g, '_')] || zhFallback
}

/** Reactive localized display name for an official outfit. */
export function localizeOutfitName(characterId: string | undefined, outfitId: string | undefined, zhFallback: string): string {
  if (!outfitId) return zhFallback
  const pack = currentDomainPack(outfitStore)
  if (!pack) return zhFallback
  if (characterId) {
    const exact = pack.outfits[`${characterId}:${outfitId}`]
    if (exact) return exact
  }
  return pack.byOutfitId[outfitId] || zhFallback
}


/** Reactive localized character profile fields (identity, voice, tags, bg_story, personality, likes). */
export function localizeCharacterProfile(characterId: string): CharacterProfileL10n | undefined {
  const pack = currentDomainPack(profileStore)
  return pack?.characters[characterId]
}

/** Reactive localized core scene details (story, location, time, season, weather, lighting, camera, emotion). */
export function localizeCoreSceneDetail(sceneId: string): CoreSceneDetailL10n | undefined {
  const pack = currentDomainPack(profileStore)
  return pack?.coreScenes[sceneId]
}

/** Reactive localized curation recommendation/persona reason for a core scene. */
export function localizeCurationReason(kind: 'personaCore' | 'recommendation', sceneId: string, zhFallback: string): string {
  const pack = currentDomainPack(profileStore)
  if (!pack) return zhFallback
  const map = kind === 'personaCore' ? pack.curation.personaCoreReasons : pack.curation.recommendationReasons
  return map[sceneId] || zhFallback
}

/** Reactive localized blueprint title, description, and location. */
export function localizeBlueprint(blueprintId: string): BlueprintL10nEntry | undefined {
  const pack = currentDomainPack(blueprintStore)
  return pack?.blueprints[blueprintId]
}

export function localizeBlueprintTitle(blueprintId: string, zhFallback: string): string {
  return localizeBlueprint(blueprintId)?.t || zhFallback
}

export function localizeBlueprintDescription(blueprintId: string, zhFallback: string): string {
  return localizeBlueprint(blueprintId)?.d || zhFallback
}

export function localizeBlueprintLocation(blueprintId: string, zhFallback: string): string {
  return localizeBlueprint(blueprintId)?.l || zhFallback
}

/** Reactive localized artist style catalog fields. */
export function localizeArtistTraitFilter(id: string, zhFallback: string): string {
  const pack = currentDomainPack(studioStore)
  return pack?.artistStyles.traitFilters[id] || zhFallback
}

export function localizeArtistTraitLabel(id: string, zhFallback: string): string {
  const pack = currentDomainPack(studioStore)
  return pack?.artistStyles.traitLabels[id] || zhFallback
}

export function localizeArtistEntry(id: string): { name?: string; description?: string; masterpiece?: string; bestFor?: string } | undefined {
  const pack = currentDomainPack(studioStore)
  return pack?.artistStyles.artists[id]
}

/** Reactive localized video prompt library labels. */

export function localizeVideoOptionLabel(slotKey: string, optionId: string, zhFallback: string): string {
  const pack = currentDomainPack(studioStore)
  return pack?.videoPrompts.slots[slotKey]?.options?.[optionId] || zhFallback
}

export function localizeVideoAudioLabel(kind: 'sounds' | 'music', id: string, zhFallback: string): string {
  const pack = currentDomainPack(studioStore)
  return pack?.videoPrompts[kind][id] || zhFallback
}

export function localizeVideoPreset(id: string): { title?: string; summary?: string } | undefined {
  const pack = currentDomainPack(studioStore)
  return pack?.videoPrompts.presets[id]
}

/** Reactive localized setup model & LoRA display fields. */
export function localizeSetupModel(id: string): { label?: string; purpose?: string } | undefined {
  const pack = currentDomainPack(studioStore)
  return pack?.setupModels[id]
}

export function localizeLoraEntry(id: string): { name?: string; description?: string; notes?: string } | undefined {
  const pack = currentDomainPack(studioStore)
  return pack?.loras[id]
}
