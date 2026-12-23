import { homeText as t } from '@/i18n/home'
import { useDevicePixelRatio, useIntersectionObserver, useResizeObserver } from '@vueuse/core'
import { artworkRepository } from '@/storage/artworkRepository'
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onScopeDispose, shallowRef, toRaw, watch, nextTick, onUnmounted, reactive, readonly, ref, type Ref } from 'vue'
import { apiClient } from '@/api/client'
import { catalogApi } from '@/api/catalogApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { profileLocalStorage } from '@/platform/web/profileStorage'
import { SCENE_DATA_TIMEOUT_MS, useSceneStore, type CurationData, type Scene, type SceneIndex } from '@/stores/sceneStore'
import { readRecent } from '@/utils/sceneUX'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import type { ShowcaseEntry } from '@/utils/showcaseManifest'
import { readShowcaseDetails, readShowcaseEntries } from './scene/useShowcaseAssets'
import { tComposablesRoot } from '@/i18n/composablesRoot'

// Seed returning cards only after the repository has confirmed their current IDs.
// The three bounded strings need no Blob URL lease while the home page is closed.
let lastCovers = { owner: artworkRepository, session: imageMediaSession(), urls: new Map<string, string>() }

/** Three home cards own display-sized previews, with cancellable original fallback. */
export function useHomeRecentWorks(grid: Ref<HTMLElement | null>, foreground: Ref<boolean>) {
  const recentWorks = ref<ArtworkRecord[]>([])
  const loading = ref(true)
  const error = ref('')
  const coverUrls = reactive(new Map<string, string>())
  const paintedUrls = reactive(new Map<string, string>())
  const sourceRevision = ref(0)
  let repositoryOwner = artworkRepository, mediaSession = imageMediaSession()
  let request: AbortController | null = null
  const recentCovers = ref<HTMLElement[]>([])
  const pending = new Map<string, { width: number; controller: AbortController }>()
  const prepared = new Map<string, number>()
  let near = new WeakSet<Element>()
  let disposed = false, initialized = false
  const { pixelRatio } = useDevicePixelRatio()
  const retired = new Set<string>()
  function releaseUnusedCovers() {
    if (!retired.size) return
    const visible = new Set(Array.from(grid.value?.querySelectorAll<HTMLImageElement>('.recent-cover img') ?? [], image => image.src))
    for (const url of retired) if (!visible.has(url)) { URL.revokeObjectURL(url); retired.delete(url) }
  }
  function stopCovers() {
    for (const { controller } of pending.values()) controller.abort()
    pending.clear()
  }
  function clearCovers() {
    stopCovers()
    prepared.clear()
    for (const url of coverUrls.values()) if (url.startsWith('blob:')) URL.revokeObjectURL(url)
    coverUrls.clear()
    paintedUrls.clear()
    for (const url of retired) URL.revokeObjectURL(url)
    retired.clear()
  }
  function setCover(id: string, url: string, width?: number) {
    if (width) prepared.set(id, width)
    const previous = coverUrls.get(id)
    if (previous === url) return
    if (previous?.startsWith('blob:')) { retired.add(previous); void nextTick(releaseUnusedCovers) }
    coverUrls.set(id, url)
  }
  async function loadCover(id: string, width: number) {
    const controller = new AbortController()
    pending.set(id, { width, controller })
    const repository = artworkRepository, session = imageMediaSession()
    const current = () => !disposed && !controller.signal.aborted && pending.get(id)?.controller === controller
      && repository === artworkRepository && session === imageMediaSession()
    try {
      // The desktop can read the display-sized derivative directly. Avoid
      // generating two different thumbnails of every new work on first load.
      const preview = await repository.getPreview?.(id, width, controller.signal).catch(() => null)
      if (!current()) return
      if (preview) {
        setCover(id, preview, width)
        if (preview.startsWith('data:image/') && preview.length <= 1024 * 1024) lastCovers.urls.set(id, preview)
        else lastCovers.urls.delete(id)
        return
      }
      if (!coverUrls.has(id)) {
        const thumbnail = await repository.getThumbnail(id).catch(() => null)
        if (!current()) return
        if (thumbnail?.startsWith('data:image/')) setCover(id, thumbnail)
      }
      // Legacy Web repositories have only a small thumbnail and an original.
      const blob = await repository.getImage(id, controller.signal)
      if (!blob || !current()) return
      const { cardPreviewImage } = await import('@/utils/imageThumb')
      if (!current()) return
      const derived = await cardPreviewImage(blob, width, controller.signal)
      if (!current()) return
      setCover(id, URL.createObjectURL(derived?.blob || blob), width)
    } catch { /* Keep the available thumbnail when optional HD loading fails. */ }
    finally { if (pending.get(id)?.controller === controller) pending.delete(id) }
  }

  function loadCovers() {
    if (disposed || !foreground.value || request || error.value) { stopCovers(); return }
    // The three columns stack on narrow screens. Do not read and resize every
    // original just because the first card has reached the viewport.
    const demand = new Map<string, number>()
    for (const card of recentCovers.value) {
      const id = card.dataset.imageId
      if (!id || (observer.isSupported.value && !near.has(card) && card.parentElement !== document.activeElement)) continue
      const width = Math.ceil(card.clientWidth * pixelRatio.value * 1.06 / 560) * 560
      if (width > (prepared.get(id) ?? 0)) demand.set(id, width)
    }
    for (const [id, job] of pending) {
      const width = demand.get(id)
      if (width && width <= job.width) demand.delete(id)
      else { job.controller.abort(); pending.delete(id) }
    }
    for (const [id, width] of demand) void loadCover(id, width)
  }
  const observer = useIntersectionObserver(recentCovers, entries => {
    if (!foreground.value) return
    for (const entry of entries) {
      if (entry.isIntersecting) near.add(entry.target)
      else near.delete(entry.target)
    }
    loadCovers()
  }, { rootMargin: '240px' })
  useResizeObserver(grid, loadCovers)
  watch(pixelRatio, loadCovers)
  function refreshSource() {
    if (disposed) return
    const next = imageMediaSession()
    if (repositoryOwner === artworkRepository && next === mediaSession) return
    repositoryOwner = artworkRepository; mediaSession = next
    lastCovers = { owner: repositoryOwner, session: next, urls: new Map() }
    // A reconnect cannot revive the old read, even if its fields match again.
    request?.abort(); request = null; loading.value = false
    sourceRevision.value++
    clearCovers(); recentWorks.value = []
    error.value = t('recentSourceChanged')
  }
  const stopRuntime = onRuntimeChange(refreshSource)
  watch(runtimeResourceIdentity, refreshSource, { flush: 'sync' })
  async function load() {
    if (disposed || !foreground.value) return
    refreshSource()
    request?.abort()
    stopCovers()
    // An already confirmed empty shelf need not flash three skeletons on return.
    loading.value = !initialized || !!recentWorks.value.length || !!error.value
    error.value = ''
    const repository = artworkRepository, session = imageMediaSession()
    const controller = new AbortController(); request = controller
    const current = () => !disposed && !controller.signal.aborted && request === controller
      && repository === artworkRepository && session === imageMediaSession()
    try {
      const history = await repository.readRecentHistory(controller.signal)
      if (!current()) return
      const recent = history.toSorted((a, b) => artworkTimestamp(b) - artworkTimestamp(a)).slice(0, 3)
      const ids = new Set(recent.map(item => item.image_id))
      if (lastCovers.owner !== repository || lastCovers.session !== session) {
        lastCovers = { owner: repository, session, urls: new Map() }
      }
      for (const id of lastCovers.urls.keys()) if (!ids.has(id)) lastCovers.urls.delete(id)
      for (const [id, url] of coverUrls) if (!ids.has(id)) {
        if (url.startsWith('blob:')) retired.add(url)
        coverUrls.delete(id)
        paintedUrls.delete(id)
        prepared.delete(id)
      }
      for (const [id, url] of lastCovers.urls) if (!coverUrls.has(id)) coverUrls.set(id, url)
      initialized = true
      recentWorks.value = recent
      await nextTick()
      releaseUnusedCovers()
    } catch (cause) {
      if (current()) { recentWorks.value = []; error.value = t('libraryReadFailed'); console.warn('读取历史失败', cause) }
    } finally {
      refreshSource()
      if (request === controller) { loading.value = false; request = null; loadCovers() }
    }
  }
  // Validate the three IDs before enabling cached cards. Retain completed
  // derivatives by image and size; never resume an old in-flight snapshot.
  watch(foreground, visible => {
    if (visible) { observer.resume(); void load(); return }
    request?.abort(); request = null
    observer.pause(); near = new WeakSet(); stopCovers()
  }, { immediate: true, flush: 'sync' })
  onUnmounted(() => { disposed = true; stopRuntime(); request?.abort(); request = null; clearCovers() })
  function markPainted(item: ArtworkRecord, url: string) {
    if (item.image_id && coverUrls.get(item.image_id) === url) paintedUrls.set(item.image_id, url)
  }
  function coverUrl(item: ArtworkRecord) { return item.image_id ? coverUrls.get(item.image_id) || '' : '' }
  function previewUrl(item: ArtworkRecord) { return (item.image_id && paintedUrls.get(item.image_id)) || coverUrl(item) }
  return { recentWorks, recentCovers, loadCovers, loading, error, sourceRevision: readonly(sourceRevision), coverUrl, previewUrl, load, markPainted, releaseUnusedCovers }
}

type HomeScene = Scene & { title?: string; mature?: boolean }
export interface HomeJournalEntry {
  id: string; title: string; story: string; category: string
  thumb?: string; thumbWidth?: number; thumbHeight?: number; rating?: string; mature?: boolean
  image?: string; width?: number; height?: number
  fallbackTo: string; fallbackLabelKey: 'viewCharacterScenes' | 'viewSceneSettings'
}
interface HomeMetadata { curation: CurationData; index: SceneIndex }
type HomeSample = Pick<ShowcaseEntry, 'id' | 'title' | 'story' | 'category' | 'rating' | 'char' | 'thumbWidth' | 'thumbHeight' | 'image' | 'width' | 'height'>
  & { type: 'scene' | 'popular'; thumb: string }
const showcaseImagePath = /^(?:thumbs|images)\/[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/
interface HomeCache {
  key: string
  metadata?: HomeMetadata
  samples?: Map<string, HomeSample>
  records: Map<string, HomeScene>
  remaining: string[]
  shown: string[]
  masked: Set<string>
}
let cache: HomeCache | undefined

function homeScene(value: unknown): value is HomeScene {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const scene = value as Record<string, unknown>
  return typeof scene.id === 'string' && (scene.mature === undefined || typeof scene.mature === 'boolean')
}

function shuffle(ids: string[]) {
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const value = ids[i]!
    ids[i] = ids[j]!; ids[j] = value
  }
  return ids
}

/** Deal every eligible sample before refilling; keep the previous spread at the end. */
function selectScenes(curation: CurationData, available: ReadonlySet<string>, recent: string[], snapshot: HomeCache) {
  const signatures = Array.isArray(curation.signatureSceneIds) ? curation.signatureSceneIds : []
  const curated = Array.isArray(curation.curatedSceneIds) ? curation.curatedSceneIds : []
  const ids = snapshot.samples
    ? [...snapshot.samples].filter(([id, sample]) => sample.type === 'popular' || available.has(id)).map(([id]) => id)
    : [...signatures, ...curated].filter(id => available.has(id))
  const pool = new Set(ids.filter(id => !snapshot.masked.has(id)))
  const remaining = snapshot.remaining.filter(id => pool.has(id))
  const featured = remaining.splice(0, 3)
  if (featured.length < Math.min(3, pool.size)) {
    const refill = [...pool].filter(id => !featured.includes(id))
    remaining.push(...shuffle(refill.filter(id => !snapshot.shown.includes(id))), ...shuffle(refill.filter(id => snapshot.shown.includes(id))))
    featured.push(...remaining.splice(0, 3 - featured.length))
  }
  return { featured, remaining, canRefresh: pool.size > 3, recent: recent.filter(id => available.has(id)).slice(0, 6) }
}

/** The home cards need only their selected records. */
export function useHomeSceneHighlights(enabled: () => boolean) {
  const store = useSceneStore()
  const featuredScenes = shallowRef<HomeJournalEntry[]>([]), recentScenes = shallowRef<HomeScene[]>([])
  const loading = shallowRef(false), error = shallowRef(''), canRefresh = shallowRef(false)
  let request: AbortController | undefined
  let disposed = false

  async function load() {
    if (disposed) return
    request?.abort()
    loading.value = true; error.value = ''
    const controller = new AbortController(), signal = controller.signal
    request = controller
    const version = store.version, identity = runtimeResourceIdentity(), day = new Date().toISOString().slice(0, 10)
    const key = JSON.stringify([version, identity, day])
    if (cache?.key !== key) cache = { key, records: new Map(), remaining: [], shown: [], masked: new Set() }
    const snapshot = cache!
    const recent = readRecent(profileLocalStorage).map(item => item.id)
    let fullCatalogRequested = false
    const current = () => !disposed && !signal.aborted && store.version === version && runtimeResourceIdentity() === identity
    // Keep the published card metadata without retaining prompts or generation history.
    const samplesRequest = snapshot.samples ? Promise.resolve(snapshot.samples) : readShowcaseEntries(
      AbortSignal.any([signal, AbortSignal.timeout(SCENE_DATA_TIMEOUT_MS)]),
    ).then(entries => {
      const samples = new Map<string, HomeSample>()
      for (const entry of entries) {
        if ((entry.type !== 'scene' && entry.type !== 'popular') || entry.rating === 'R18') continue
        const thumb = entry.thumb || `thumbs/${entry.id}.jpg`
        const image = entry.image || `images/${entry.id}.jpg`
        if (showcaseImagePath.test(thumb))
          samples.set(entry.id, {
            id: entry.id, title: entry.title, story: entry.story, category: entry.category,
            char: entry.char, type: entry.type, thumb: `/scene-showcase/${thumb}`, rating: entry.rating,
            thumbWidth: entry.thumbWidth, thumbHeight: entry.thumbHeight,
            image: showcaseImagePath.test(image) ? `/scene-showcase/${image}` : undefined,
            width: entry.width, height: entry.height,
          })
      }
      if (current()) snapshot.samples = samples
      return samples
    }).catch(() => undefined)
    function publish(selection: ReturnType<typeof selectScenes>, records: ReadonlyMap<string, HomeScene>, details: ReadonlyMap<string, ShowcaseEntry>) {
      if (!current()) return
      const rows = (ids: string[]) => ids.map(id => structuredClone(toRaw(records.get(id)!)))
      const entries = selection.featured.map((id): HomeJournalEntry => {
        const sample = snapshot.samples?.get(id), popular = sample?.type === 'popular'
        const source = popular ? details.get(id) ?? sample : records.get(id)!
        const text = (key: 'title' | 'story' | 'category') => typeof source[key] === 'string' ? source[key] : sample?.[key] || ''
        const scene = records.get(id)
        const rating = sample?.rating ?? (typeof source.rating === 'string' ? source.rating : undefined)
        const mature = scene?.mature === true || rating === 'R18'
        return {
          id, title: text('title'), story: text('story'), category: text('category'),
          thumb: sample?.thumb, thumbWidth: sample?.thumbWidth, thumbHeight: sample?.thumbHeight,
          image: sample?.image, width: sample?.width, height: sample?.height,
          rating, mature,
          fallbackTo: popular ? '/popular-scenes?character=' + encodeURIComponent(sample.char) : '/scene-explorer?scene=' + encodeURIComponent(id),
          fallbackLabelKey: popular ? 'viewCharacterScenes' : 'viewSceneSettings',
        }
      })
      // Lead card uses a 4:3 frame; promote the first landscape sample when present.
      const landscape = entries.findIndex(item => {
        const width = item.width ?? item.thumbWidth, height = item.height ?? item.thumbHeight
        return Boolean(width && height && width > height)
      })
      if (landscape > 0) entries.unshift(entries.splice(landscape, 1)[0]!)
      featuredScenes.value = entries
      recentScenes.value = rows(selection.recent)
      snapshot.remaining = selection.remaining; snapshot.shown = selection.featured
      canRefresh.value = selection.canRefresh
    }
    async function populate(curation: CurationData, available: ReadonlySet<string>, records: Map<string, HomeScene>) {
      const known = new Map(store.scenes.filter(homeScene).map(scene => [scene.id, scene]))
      while (current()) {
        const selection = selectScenes(curation, available, recent, snapshot)
        // Popular samples use their published captions; only scene cards need catalog records.
        const ids = [...new Set([...selection.featured.filter(id => snapshot.samples?.get(id)?.type !== 'popular'), ...selection.recent])]
        const popular = selection.featured.filter(id => snapshot.samples?.get(id)?.type === 'popular')
        const detailsRequest = readShowcaseDetails(popular, signal).catch(() => new Map<string, ShowcaseEntry>())
        await Promise.all(ids.map(async id => {
          if (records.has(id)) return
          const scene = known.get(id) ?? (await catalogApi.record('scene', id, undefined, signal)).record.data
          if (!homeScene(scene) || scene.id !== id) throw new Error(tComposablesRoot('haSceneUnavailable', { id }))
          if (current()) records.set(id, structuredClone(toRaw(scene)))
        }))
        if (!current()) return
        const masked = selection.featured.filter(id => {
          const sample = snapshot.samples?.get(id)
          const scene = records.get(id)
          return sample?.rating === 'R18' || scene?.rating === 'R18' || scene?.mature === true
        })
        if (masked.length) {
          // Without a sample classification, fall back to the scene's content rating.
          for (const id of masked) snapshot.masked.add(id)
          continue
        }
        for (const id of records.keys()) if (!ids.includes(id)) records.delete(id)
        publish(selection, records, await detailsRequest)
        return
      }
    }
    async function fullCatalog() {
      fullCatalogRequested = true
      const [catalog] = await Promise.all([store.loadBrowserScenes('all'), samplesRequest])
      if (!current()) return
      const records = new Map(catalog.scenes.filter(homeScene).map(scene => [scene.id, scene]))
      await populate(catalog.curation, new Set(records.keys()), records)
    }
    try {
      // Static/remote hosts retain their supported shard endpoints. Local records
      // avoid transferring every scene's prompts merely to render the home cards.
      if (!isLocalStudioHost()) { await fullCatalog(); return }
      if (!snapshot.metadata) {
        const options = { signal, timeoutMs: SCENE_DATA_TIMEOUT_MS }
        const [curation, index] = await Promise.all([
          apiClient.request<CurationData>(`/data/curation.json?v=${version}`, options),
          apiClient.request<SceneIndex>(`/data/scenes-index.json?v=${version}`, options),
          samplesRequest,
        ])
        if (!current()) return
        if (!Array.isArray(index.orderedIds) || !index.orderedIds.every(id => typeof id === 'string')) throw new Error(tComposablesRoot('haIndexUnavailable'))
        snapshot.metadata = { curation, index }
      }
      await samplesRequest
      if (!current()) return
      const { curation, index } = snapshot.metadata
      await populate(curation, new Set(index.orderedIds!), snapshot.records)
    } catch (cause) {
      if (!current()) return
      if (fullCatalogRequested) {
        error.value = t('pageUpdateFailed')
        console.warn('场景加载失败：', cause instanceof Error ? cause.message : String(cause))
        return
      }
      // A missing record or stale index falls back to the complete source.
      try { await fullCatalog() }
      catch (fallbackError) {
        if (current()) {
          error.value = t('pageUpdateFailed')
          console.warn('场景加载失败：', fallbackError instanceof Error ? fallbackError.message : String(fallbackError))
        }
      }
    } finally {
      controller.abort()
      if (request === controller) { request = undefined; loading.value = false }
    }
  }
  watch([enabled, () => store.version, runtimeResourceIdentity], ([ready]) => {
    if (ready) void load()
    else request?.abort()
  }, { immediate: true })
  onScopeDispose(() => { disposed = true; request?.abort() })
  return { featuredScenes, recentScenes, loading, error, canRefresh, refresh: () => { if (!loading.value) void load() } }
}
