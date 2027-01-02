import { showcaseText as t } from '@/i18n/showcase'
import { computed, markRaw, onActivated, onDeactivated, onScopeDispose, readonly, ref, shallowRef, watch } from 'vue'
import { runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { readResponse } from '@/api/client'
import { markShowcasePreviewSupported } from '@/components/showcase/ShowcasePreviewSource.vue'
import { canonicalShowcaseId, parseShowcaseManifest, showcasePreviewDimensions, type ShowcaseEntry } from '@/utils/showcaseManifest'

// Keep catalogue identity across page visits, without retaining images or page instances.
// Revalidate on entry; only changed records or an explicit upload change image URLs.
const catalogue = shallowRef<ReadonlyMap<string, ShowcaseEntry>>(new Map())
const catalogueRevision = ref(0)
// Older published blueprint samples repeated the character prefix. Resolve
// their declared records rather than guessing image filenames or changing IDs.
const blueprintAliases = computed(() => {
  const aliases = new Map<string, string>()
  for (const entry of catalogue.value.values()) {
    const canonical = canonicalShowcaseId(entry)
    if (canonical !== entry.id) aliases.set(canonical, entry.id)
  }
  return aliases
})
function catalogueEntry(id: string) {
  return catalogue.value.get(id) ?? catalogue.value.get(blueprintAliases.value.get(id) ?? '')
}
const versions = shallowRef<ReadonlyMap<string, number>>(new Map())
const sessionVersion = ref(Date.now())
let identity: string | undefined, nextRequest = 0, publishedRequest = 0
let snapshot: { etag: string | null; entries: readonly ShowcaseEntry[] } | undefined
type CatalogueRead = { controller: AbortController; result: Promise<readonly ShowcaseEntry[]>; readers: number }
let pending: CatalogueRead | undefined
function syncIdentity() {
  const next = runtimeResourceIdentity()
  if (identity === next) return
  identity = next
  pending?.controller.abort()
  pending = undefined
  snapshot = undefined
  publishedRequest = ++nextRequest
  catalogue.value = new Map(); versions.value = new Map()
  sessionVersion.value = Date.now()
}

function freezeRaw<T>(value: T): T {
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) {
      for (const item of value) freezeRaw(item)
    } else {
      for (const item of Object.values(value as Record<string, unknown>)) freezeRaw(item)
    }
    return markRaw(Object.freeze(value))
  }
  return value
}

function updateCatalogue(entries: readonly ShowcaseEntry[], counts: Map<unknown, number>, refreshImages: boolean) {
  const nextVersions = new Map(versions.value)
  const nextEntries = new Map<string, ShowcaseEntry>()
  let versionChanged = false
  for (const entry of entries) {
    if (counts.get(entry.id) !== 1) continue
    const previous = catalogue.value.get(entry.id)
    const keys = Object.keys(entry) as Array<keyof ShowcaseEntry>
    const unchanged = previous && Object.keys(previous).length === keys.length && keys.every(key => {
      const value = entry[key], before = previous[key]
      return before === value || typeof value === 'object' && JSON.stringify(before) === JSON.stringify(value)
    })
    nextEntries.set(entry.id, unchanged ? previous : freezeRaw(entry))
    if (refreshImages || (previous && !unchanged)) {
      nextVersions.set(entry.id, Math.max(Date.now(), (nextVersions.get(entry.id) ?? sessionVersion.value) + 1))
      versionChanged = true
    }
  }
  for (const id of nextVersions.keys()) if (!nextEntries.has(id)) { nextVersions.delete(id); versionChanged = true }
  const previousEntries = [...catalogue.value.values()]
  if (previousEntries.length !== nextEntries.size || [...nextEntries.values()].some((entry, index) => entry !== previousEntries[index]))
    catalogue.value = nextEntries
  if (versionChanged) versions.value = nextVersions
}

async function readCatalogue(signal: AbortSignal, fresh: boolean, refreshImages: boolean): Promise<readonly ShowcaseEntry[]> {
  const revision = ++nextRequest
  const source = identity
  const previous = snapshot
  const path = '/scene-showcase/manifest.json?view=index'
  // Revalidate on return without transferring or parsing unchanged prompts and metadata.
  if (previous?.etag && !fresh && !refreshImages) {
    const head = await runtimeFetch(path, { method: 'HEAD', signal, cache: 'no-cache' }).catch(() => {
      signal.throwIfAborted()
      return null // Some static hosts allow GET only.
    })
    if (head?.ok && head.headers.get('X-Huiyu-Preview-Support') === '1' && source) {
      markShowcasePreviewSupported(source)
    }
    if (head?.ok && head.headers.get('etag') === previous.etag) {
      signal.throwIfAborted()
      if (source !== identity || !snapshot) throw new DOMException(t('sampleSourceChanged'), 'AbortError')
      publishedRequest = Math.max(publishedRequest, revision)
      return snapshot.entries
    }
  }
  const response = await runtimeFetch(fresh ? path + '&refresh=1' : path, { signal, cache: 'no-cache' })
  if (response.ok && response.headers.get('X-Huiyu-Preview-Support') === '1' && source) {
    markShowcasePreviewSupported(source)
  }
  const raw = await readResponse(response, signal)
  if (source !== identity) throw new DOMException(t('sampleSourceChanged'), 'AbortError')
  if (revision < publishedRequest) {
    if (snapshot) return snapshot.entries
    throw new DOMException(t('sampleSourceChanged'), 'AbortError')
  }
  const entries = parseShowcaseManifest(raw).entries
  // Asset lookup rejects ambiguous IDs. The journal retains the manifest parser's first valid row.
  const counts = new Map<unknown, number>()
  for (const item of raw.entries as Array<{ id?: unknown } | null>) counts.set(item?.id, (counts.get(item?.id) ?? 0) + 1)
  const before = catalogue.value
  updateCatalogue(entries, counts, refreshImages)
  // Stories are outside the card index. An explicit successful refresh can
  // replace them even when every published card retained its identity.
  if (before !== catalogue.value || fresh || refreshImages) catalogueRevision.value = revision
  snapshot = { etag: response.headers.get('etag'), entries: entries.map(entry => catalogue.value.get(entry.id) ?? entry) }
  publishedRequest = revision
  return snapshot.entries
}

/** A single parse and publication per read, with independent page lifetimes. */
export async function readShowcaseEntries(signal: AbortSignal, fresh = false, refreshImages = false): Promise<readonly ShowcaseEntry[]> {
  signal.throwIfAborted()
  syncIdentity()
  if (!pending || pending.controller.signal.aborted || fresh || refreshImages) {
    const controller = new AbortController()
    const result = readCatalogue(controller.signal, fresh, refreshImages).finally(() => {
      if (pending?.controller === controller) pending = undefined
    })
    pending = { controller, result, readers: 0 }
  }
  const read = pending
  read.readers++
  let onAbort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([read.result, cancelled]) }
  finally {
    signal.removeEventListener('abort', onAbort)
    if (--read.readers === 0) read.controller.abort()
  }
}

export async function readShowcaseDetails(ids: readonly string[], signal: AbortSignal): Promise<Map<string, ShowcaseEntry>> {
  if (!ids.length) return new Map()
  const query = new URLSearchParams({ view: 'details' })
  for (const id of ids) query.append('id', id)
  const response = await runtimeFetch(`/scene-showcase/manifest.json?${query}`, { signal, cache: 'no-cache' })
  const raw = await readResponse(response, signal)
  const requested = new Set(ids)
  const selected = Array.isArray(raw.entries) ? raw.entries.filter(row => requested.has(row?.id)) : []
  return new Map(parseShowcaseManifest({ entries: selected }).entries.map(entry => [entry.id, entry]))
}

export async function readShowcaseStories(signal: AbortSignal): Promise<Map<string, string>> {
  const response = await runtimeFetch('/scene-showcase/manifest.json?view=stories', { signal, cache: 'no-cache' })
  const raw = await readResponse(response, signal)
  if (!Array.isArray(raw.entries)) throw new Error(t('invalidStoryIndex'))
  const stories = new Map<string, string>()
  for (const row of raw.entries) {
    if (typeof row?.id === 'string' && typeof row.story === 'string') stories.set(row.id, row.story)
  }
  return stories
}

/** The manifest owns asset identity and paths, including images saved by older clients. */
export function useShowcaseAssets(
  errorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback,
  enabled: () => boolean = () => true,
  timeoutMessage = () => t('manifestReadTimeout'),
) {
  const loading = ref(false)
  const failure = shallowRef<{ kind: 'timeout' } | { kind: 'read'; cause: unknown }>()
  const error = computed(() => !failure.value ? '' : failure.value.kind === 'timeout' ? timeoutMessage()
    : errorMessage(failure.value.cause, t('manifestReadFailed')))
  let alive = true, request: AbortController | undefined
  let activated = false, active = true
  onScopeDispose(() => { alive = false; request?.abort() })

  async function reload(fresh = false, refreshImages = false) {
    request?.abort()
    const controller = new AbortController()
    request = controller
    loading.value = true; failure.value = undefined
    let timedOut = false
    const timeout = setTimeout(() => { timedOut = true; controller.abort() }, 10_000)
    try {
      await readShowcaseEntries(controller.signal, fresh, refreshImages)
    } catch (cause) {
      if (alive && request === controller && (timedOut || !controller.signal.aborted))
        failure.value = timedOut ? { kind: 'timeout' } : { kind: 'read', cause }
      throw cause
    } finally {
      clearTimeout(timeout)
      if (request === controller) { request = undefined; loading.value = false }
    }
  }
  watch([runtimeResourceIdentity, enabled], ([, needed]) => {
    syncIdentity()
    if (active && needed) void reload().catch(() => {})
    else { request?.abort(); failure.value = undefined }
  }, { immediate: true })
  onActivated(() => {
    active = true
    // Initial load belongs to the identity watcher. Returning may reveal newly saved assets.
    if (activated && enabled()) void reload().catch(() => {})
    activated = true
  })
  onDeactivated(() => { active = false; request?.abort() })

  function assetUrl(id: string, kind: 'image' | 'thumb'): string {
    const entry = catalogueEntry(id)
    if (!entry) return ''
    const path = entry[kind] || `${kind === 'image' ? 'images' : 'thumbs'}/${entry.id}.jpg`
    return /^(?:images|thumbs)\/[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/.test(path)
      ? `/scene-showcase/${path}?v=${versions.value.get(entry.id) ?? sessionVersion.value}` : ''
  }
  return {
    loading, error, reload, catalogueRevision: readonly(catalogueRevision),
    refresh: () => reload(true, true),
    entries: computed(() => Object.freeze([...catalogue.value.values()])),
    entryFor: (id: string): Readonly<ShowcaseEntry> | undefined => catalogueEntry(id),
    initialLoading: computed(() => loading.value && !catalogue.value.size),
    thumbUrl: (id: string) => assetUrl(id, 'thumb'),
    imageUrl: (id: string) => assetUrl(id, 'image'),
    hasShowcase: (id: string) => Boolean(catalogueEntry(id)),
    hasPublicScene: (id: string) => { const entry = catalogueEntry(id); return entry?.type === 'scene' && entry.rating === 'All' },
    dimensions: (id: string) => { const entry = catalogueEntry(id); return entry?.width && entry.height ? { width: entry.width, height: entry.height } : undefined },
    thumbDimensions: (id: string) => showcasePreviewDimensions(catalogueEntry(id)),
    invalidateAsset: (id: string) => {
      const key = catalogueEntry(id)?.id ?? id
      versions.value = new Map(versions.value).set(key, Math.max(Date.now(), (versions.value.get(key) ?? sessionVersion.value) + 1))
    },
  }
}
