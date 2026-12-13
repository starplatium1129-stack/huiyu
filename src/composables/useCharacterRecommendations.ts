import { computed, nextTick, onDeactivated, onScopeDispose, readonly, ref, shallowRef, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useIntersectionObserver } from '@vueuse/core'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import { runtimeResourceCors, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { useSceneStore } from '@/stores/sceneStore'
import type { CharacterProfile as ArchiveCharacterProfile } from '@/types/character'
import {
  parseCharacterProfiles,
  parseCharacterScenes,
  type CharacterScene,
} from '@/utils/characterProfiles'
import { captureScrollAnchor, restoreScrollAnchor, watchForUserScroll, type ScrollAnchor } from '@/utils/scrollAnchor'

interface PortraitSources { id: string; main: string; thumb: string }
interface PortraitFrame {
  id: string; identity: string; src: string; source: string; token: string
  state: 'main' | 'fallback' | 'missing'; reason: 'empty' | 'broken' | 'nothumb'
  crossorigin?: 'anonymous'; continued?: boolean
}

/** Each source configuration gets one bounded attempt chain; event tokens exclude stale DOM events. */
export function usePortraitFallback(sources: Readonly<Ref<PortraitSources>>) {
  const generation = ref(0), retryVersion = ref(0)
  const failed = ref(new Set<string>())
  const painted = shallowRef<PortraitFrame | null>(null)
  let alive = true
  onScopeDispose(() => { alive = false; painted.value = null })
  function reset(manual = false) {
    generation.value += 1
    failed.value = new Set()
    retryVersion.value = manual ? generation.value : 0
  }
  watch([() => sources.value.id, () => sources.value.main, () => sources.value.thumb, runtimeResourceIdentity], ([id, main, thumb, identity], previous) => {
    if (id !== previous?.[0] || identity !== previous?.[3] || (!main && !thumb)) painted.value = null
    reset()
  }, { immediate: true, flush: 'sync' })

  const view = computed<PortraitFrame>(() => {
    const { main, thumb } = sources.value
    const fallback = thumb && thumb !== main ? thumb : ''
    const state = main && !failed.value.has(main) ? 'main'
      : fallback && !failed.value.has(fallback) ? 'fallback' : 'missing'
    const source = state === 'main' ? main : state === 'fallback' ? fallback : ''
    let src = source
    if (src && retryVersion.value && !/^(data:|blob:)/.test(src)) {
      try { const url = new URL(src, location.href); url.searchParams.set('_portraitRetry', String(retryVersion.value)); src = url.href }
      catch { /* Invalid URLs still reach the bounded native image-error path. */ }
    }
    const reason = !main && !fallback ? 'empty' : fallback ? 'broken' : 'nothumb'
    return { id: sources.value.id, identity: runtimeResourceIdentity(), state, src, source, reason,
      crossorigin: runtimeResourceCors(), token: `${generation.value}:${state}:${src}` }
  })
  const frames = computed(() => [
    ...(painted.value ? [painted.value] : []),
    ...(view.value.src && view.value.token !== painted.value?.token ? [view.value] : []),
  ])
  const pending = computed(() => !!view.value.src && view.value.token !== painted.value?.token)
  const error = computed(() => view.value.state === 'missing' && view.value.reason !== 'empty')
  function current(token: string, image: HTMLImageElement) {
    const frame = frames.value.find(item => item.token === token)
    return alive && frame && frame.id === sources.value.id && frame.identity === runtimeResourceIdentity()
      && image.isConnected && image.dataset.attemptToken === token && image.getAttribute('src') === frame.src ? frame : null
  }
  function fail(token: string, image: HTMLImageElement) {
    if (!current(token, image)) return
    if (painted.value?.token === token) painted.value = null
    if (token === view.value.token && view.value.state !== 'missing')
      failed.value = new Set(failed.value).add(view.value.source)
  }
  async function loaded(token: string, image: HTMLImageElement) {
    if (token !== view.value.token || painted.value?.token === token || !current(token, image) || !image.naturalWidth || !image.naturalHeight) return
    try { if (typeof image.decode === 'function') await image.decode() }
    catch { fail(token, image); return }
    if (token === view.value.token && current(token, image) && image.complete && image.naturalWidth && image.naturalHeight) {
      painted.value = { ...view.value, continued: !!painted.value }
    }
  }
  function retry() { if (alive) reset(true) }
  return { view, frames, painted: readonly(painted), pending, error, fail, loaded, retry }
}

/** The URL owns the open profile; the shelf keeps its own browsing position. */
export function useCharacterArchiveNavigation(
  characters: Ref<ArchiveCharacterProfile[]>,
  profileAnchor: Ref<HTMLElement | null>,
  restoreShelfFocus: () => void,
) {
  const route = useRoute()
  const router = useRouter()
  // KeepAlive leaves this view mounted. Only archive URLs own its selection:
  // other pages may omit `character` or use it to select a different subject.
  const requestedId = computed<string>(previous => {
    if (route.name !== 'character') return previous ?? ''
    return typeof route.query.character === 'string' ? route.query.character : ''
  })
  const current = computed(() => characters.value.find(character => character.id === requestedId.value) ?? null)
  const showShelf = computed(() => !current.value)
  const lastViewedId = ref('')
  let shelfAnchor: ScrollAnchor | null = null
  let cancelRestore = () => {}
  let stopUserScroll = () => {}
  let revision = 0
  let enteringFromShelf = false
  function cancel() { revision++; cancelRestore(); stopUserScroll() }
  onDeactivated(cancel)
  onScopeDispose(cancel)

  watch(current, character => {
    if (character) lastViewedId.value = character.id
  }, { immediate: true })

  watch(requestedId, async (id, previous) => {
    cancel()
    const version = revision
    await nextTick()
    if (version !== revision || id !== requestedId.value || route.path !== '/character') return
    if (showShelf.value) {
      if (previous) {
        restoreShelfFocus()
        if (shelfAnchor) {
          stopUserScroll = watchForUserScroll(cancel)
          cancelRestore = restoreScrollAnchor(shelfAnchor, {
            immediate: true,
            shouldContinue: () => version === revision && showShelf.value && route.path === '/character',
            onRestored: () => stopUserScroll(),
            onAbandoned: () => stopUserScroll(),
          })
        }
      }
      return
    }
    const anchor = profileAnchor.value
    if (!anchor) return
    if (enteringFromShelf) { enteringFromShelf = false; anchor.focus({ preventScroll: true }) }
    const rect = anchor.getBoundingClientRect()
    if (rect.top < 70 || rect.top >= window.innerHeight * 0.9) {
      anchor.scrollIntoView({ behavior: 'instant', block: 'start' })
    }
  }, { flush: 'post' })

  function selectCharacter(id: string) {
    if (id === requestedId.value || !characters.value.some(character => character.id === id)) return
    if (showShelf.value) { shelfAnchor = captureScrollAnchor(); enteringFromShelf = true }
    const target = { query: { ...route.query, character: id }, hash: route.hash }
    void (showShelf.value ? router.push(target) : router.replace(target))
  }

  function showBookshelf() {
    const query = { ...route.query }
    delete query.character
    void router.push({ query, hash: route.hash })
  }

  return { current, showShelf, lastViewedId, selectCharacter, showBookshelf }
}

type CharacterProfile = ReturnType<typeof parseCharacterProfiles>[number]

interface RecommendationScene extends CharacterScene {
  rating?: string
  mature?: boolean
}

export function useCharacterRecommendations(options: {
  current: Readonly<Ref<CharacterProfile | null>>
  showShelf: Readonly<Ref<boolean>>
  isPopular: Readonly<Ref<boolean>>
}) {
  const { current, showShelf, isPopular } = options
  const sceneStore = useSceneStore()
  const scenes = ref<CharacterScene[]>([])
  const sceneRatings = ref<ReadonlyMap<string, { rating?: string; mature?: boolean }>>(new Map())
  const route = useRoute()
  const recommendationRoot = ref<HTMLElement | null>(null)
  const recommendationsRequested = ref(false)
  const requestedProfile = computed(() => recommendationsRequested.value && !showShelf.value ? current.value : null)
  function requestRecommendations() {
    if (route.name === 'character' && recommendationRoot.value?.isConnected) recommendationsRequested.value = true
  }
  // Do not pull scene shards, blueprints or the sample manifest for a reader
  // who stays on the portrait. Once revealed, keep the cards and their height.
  const { isSupported } = useIntersectionObserver(
    () => route.name === 'character' && !recommendationsRequested.value ? recommendationRoot.value : null,
    entries => {
      if (entries.some(entry => entry.target === recommendationRoot.value && entry.isIntersecting)) requestRecommendations()
    },
    { rootMargin: '160px 0px' },
  )
  watch([() => current.value?.id, () => sceneStore.version], () => {
    recommendationsRequested.value = !isSupported.value
  }, { immediate: true, flush: 'sync' })
  const { entryFor: sampleEntryFor, thumbUrl: sampleThumbUrl } = useShowcaseAssets(
    undefined,
    () => !!requestedProfile.value,
  )

  function recommendArchiveCode(id: string): string {
    const safe = String(id || '').toLowerCase().replace(/[^a-z0-9_-]/g, '')
    return safe.replace(/^sc(?=\d)/, 'sc-').toUpperCase()
  }

  function recommendThumbSrc(id: string): string {
    const manifestThumb = sampleThumbUrl(id)
    if (manifestThumb) return manifestThumb
    const safe = String(id || '').toLowerCase().replace(/[^a-z0-9_-]/g, '')
    return safe ? `/scene-showcase/thumbs/${safe}.jpg` : ''
  }

  function isRecommendSensitive(scene: RecommendationScene): boolean {
    const sampleRating = sampleEntryFor(scene.id)?.rating
    return sampleRating === 'R18' || scene.rating === 'R18' || Boolean(scene.mature)
  }

  const recommendationsLoading = ref(false)
  const recommendationsError = ref(false)
  const recommendationReload = ref(0)

  function retryRecommendations() {
    recommendationRoot.value?.focus({ preventScroll: true })
    recommendationReload.value++
  }

  const recommendations = computed<RecommendationScene[]>(() => {
    if (!current.value) return []
    if (current.value.type === 'popular') {
      // 热门角色：人设核心场景 = 该角色的原型场景（scene-blueprints 按 characterId）
      return sceneStore.sceneBlueprints
        .filter(bp => bp.characterId === current.value?.id)
        .slice(0, 6)
        .map(bp => ({
          id: bp.id,
          title: bp.title,
          story: bp.description,
          char: current.value?.id ?? '',
          rating: bp.sampleRating || (bp.adult ? 'R18' : 'All'),
          mature: bp.adult,
        }))
    }
    const core = sceneStore.curation.personaCoreSceneIds
    const ids = Array.isArray(core) && core.length ? core : current.value.lora?.recommended_scene
    if (!Array.isArray(ids)) return []
    return ids
      .map((id: string) => scenes.value.find(s => s.id === id))
      .filter((scene): scene is CharacterScene =>
        Boolean(scene && [current.value?.id, 'triad', 'both'].includes(scene.char)))
      .slice(0, 6)
      .map(scene => {
        const meta = sceneRatings.value.get(scene.id)
        return { ...scene, rating: meta?.rating, mature: meta?.mature }
      })
  })

  const officialProfileUrl = computed(() => current.value?.id === 'nene'
    ? 'https://www.yuzu-soft.com/products/sothewitch/character.html'
    : current.value?.id === 'natsume'
      ? 'https://www.yuzu-soft.com/products/stella/character.html'
      : '')

  function recommendationReason(id: string) {
    return sceneStore.curation.personaCoreReasons?.[id] || ''
  }

  function recommendationDrawUrl(scene: CharacterScene) {
    return isPopular.value && current.value
      ? `/prompt-builder?popular=${encodeURIComponent(current.value.id)}&blueprint=${encodeURIComponent(scene.id)}`
      : `/prompt-builder?scene=${encodeURIComponent(scene.id)}`
  }

  const activeStory = ref<CharacterScene | null>(null)
  const recommendationDialog = ref<HTMLDialogElement | null>(null)
  const recommendationStoryBody = ref<HTMLElement | null>(null)
  const recommendationStoryDialog = useFluidDialog(recommendationDialog)

  async function openRecommendationStory(scene: CharacterScene, event: MouseEvent) {
    const source = event.currentTarget as HTMLElement
    activeStory.value = scene
    await nextTick()
    recommendationStoryDialog.open(source)
    // Reset after showModal restores the body's layout box, including same-story revisits.
    if (recommendationStoryBody.value) recommendationStoryBody.value.scrollTop = 0
  }

  function closeRecommendationBackdrop(event: MouseEvent) {
    if (isBackdropClick(event, recommendationDialog.value)) recommendationStoryDialog.close()
  }

  watch([() => requestedProfile.value?.id, recommendationReload, () => sceneStore.version], async (_current, _previous, onCleanup) => {
    const profile = requestedProfile.value
    let active = true
    onCleanup(() => { active = false })
    recommendationsLoading.value = Boolean(profile)
    recommendationsError.value = false
    scenes.value = []
    if (!profile) return
    try {
      // Metadata alone does not load blueprints; each profile owns its scene request.
      if (profile.type === 'popular') await sceneStore.loadBlueprintCharacter(profile.id)
      else {
        const catalog = await sceneStore.loadBrowserScenes('all')
        if (active) {
          scenes.value = parseCharacterScenes(catalog.scenes)
          sceneRatings.value = new Map(
            catalog.scenes.map(scene => [
              scene.id,
              {
                rating: typeof scene.rating === 'string' ? scene.rating : undefined,
                mature: typeof scene.mature === 'boolean' ? scene.mature : undefined,
              },
            ]),
          )
        }
      }
    } catch (error) {
      if (active) recommendationsError.value = true
      console.warn('character scene data load failed', error)
    } finally {
      if (active) recommendationsLoading.value = false
    }
  }, { immediate: true })

  return {
    recommendArchiveCode,
    recommendThumbSrc,
    isRecommendSensitive,
    recommendationsLoading,
    recommendationsError,
    recommendationsRequested,
    requestRecommendations,
    recommendationRoot,
    retryRecommendations,
    recommendations,
    officialProfileUrl,
    recommendationReason,
    recommendationDrawUrl,
    activeStory,
    recommendationDialog,
    recommendationStoryBody,
    recommendationStoryDialog,
    openRecommendationStory,
    closeRecommendationBackdrop,
  }
}
