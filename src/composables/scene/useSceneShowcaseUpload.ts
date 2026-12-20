import { mediaFeedbackText } from '@/i18n/mediaFeedback'
/**
 * 场景管理 · 样张与首页主视觉上传（从 SceneManagerView.vue 拆出）。
 *
 * 所有权：图片预览、JPEG 归一化、样张与首页主视觉的上传/恢复生命周期。
 * 2026-08-18：全量支持经典场景（302 个）与热门角色蓝图（347 个）样张在线预览与无感替换。
 */

import { ref, computed, onScopeDispose, watch } from 'vue'
import { catalogApi, type CatalogPage, type CatalogSummary } from '@/api/catalogApi'
import { maintenanceApi, maintenanceFailure } from '@/api/maintenanceApi'
import type { HomeHeroCharacter } from '@/types/api'
import { confirmAction } from '@/composables/useConfirm'
import { useHomeHeroes, type HeroEntry } from '@/composables/useHomeHeroes'
import { useShowcaseAssets } from './useShowcaseAssets'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { catalogShowcaseId } from '@/utils/showcaseManifest'

export interface ShowcaseSceneItem {
  id: string
  title: string
  char: string
  rating?: string
  type: 'scene' | 'popular'
}

export function showcaseItem(record: Pick<CatalogSummary, 'kind' | 'id' | 'characterId' | 'title' | 'rating'>): ShowcaseSceneItem {
  return {
    id: catalogShowcaseId(record),
    title: record.title, char: record.characterId, rating: record.rating,
    type: record.kind === 'blueprint' ? 'popular' : 'scene',
  }
}

export function useCatalogMedia(active: () => boolean) {
  const kind = ref<'media' | 'scene' | 'blueprint'>('media')
  const search = ref(''), character = ref(''), rating = ref(''), page = ref(1)
  const debouncedSearch = ref(''), result = ref<CatalogPage | null>(null)
  const listScope = ref('')
  const loading = ref(false), error = ref('')
  let timer: ReturnType<typeof setTimeout> | undefined, request: AbortController | undefined
  let sequence = 0
  const totalPages = computed(() => Math.max(1, Math.ceil((result.value?.total ?? 0) / 24)))
  watch(search, value => {
    clearTimeout(timer)
    if (!active()) return
    timer = setTimeout(() => { debouncedSearch.value = value }, 250)
  })
  watch([kind, character, rating, debouncedSearch], () => { page.value = 1 }, { flush: 'sync' })
  function suspend() {
    clearTimeout(timer); timer = undefined
    request?.abort(); request = undefined; sequence++
    loading.value = false
  }
  watch(active, enabled => {
    clearTimeout(timer)
    if (enabled) debouncedSearch.value = search.value
    else suspend()
  }, { flush: 'sync' })
  async function load() {
    if (!active()) return
    request?.abort()
    const controller = new AbortController(); request = controller
    const current = ++sequence
    const query = { kind: kind.value, search: debouncedSearch.value, character: character.value, rating: rating.value, page: page.value, pageSize: 24 }
    loading.value = true; error.value = ''
    try {
      const data = await catalogApi.query(query, controller.signal)
      if (current === sequence && !controller.signal.aborted) {
        result.value = data
        listScope.value = JSON.stringify({ ...query, page: data.page })
      }
    } catch (cause) {
      if (current === sequence && !controller.signal.aborted) error.value = (cause as Error).message
    } finally { if (current === sequence) loading.value = false }
  }
  watch([active, kind, character, rating, debouncedSearch, page, runtimeResourceIdentity],
    ([enabled, , , , , , identity], previous) => {
      if (identity !== previous?.[6]) { result.value = null; listScope.value = ''; error.value = '' }
      if (enabled) void load()
    }, { immediate: true })
  onScopeDispose(suspend)
  return { kind, search, character, rating, page, result, listScope, loading, error, totalPages, load }
}

interface UploadHooks {
  errorMessage: (error: unknown, fallback: string) => string
  mode: () => 'samples' | 'covers'
}

/** 归一化为 JPEG，与后端 15MB 原图 / 3MB 缩略图限制对齐 */
function jpegAtWidth(image: HTMLImageElement, maxWidth: number, quality: number): string {
  const scale = Math.min(1, maxWidth / image.naturalWidth)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  try {
    const ctx = canvas.getContext('2d', { alpha: false })!
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', quality)
  } finally { canvas.width = canvas.height = 0 }
}

function readFileAsImage(file: File, signal: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const reader = new FileReader(), image = new Image()
    function cleanup() {
      signal.removeEventListener('abort', abort)
      reader.onload = reader.onerror = null
      image.onload = image.onerror = null
    }
    function fail(error: unknown) {
      cleanup()
      if (reader.readyState === FileReader.LOADING) reader.abort()
      image.removeAttribute('src')
      reject(error)
    }
    function abort() { fail(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    reader.onload = () => {
      image.onload = () => { cleanup(); resolve(image) }
      image.onerror = () => fail(new Error(mediaFeedbackText('decode')))
      image.src = String(reader.result || '')
    }
    reader.onerror = () => fail(new Error(mediaFeedbackText('read')))
    try { reader.readAsDataURL(file) } catch (error) { fail(error) }
  })
}

export function useSceneShowcaseUpload({ errorMessage, mode }: UploadHooks) {
  const selectedImageId = ref('')
  const selectedImageTitle = ref('')
  const showcaseFeedback = ref('')
  const showcaseError = ref(false)
  const { loading: manifestLoading, error: manifestError, reload: loadShowcaseManifest,
    entryFor, thumbUrl, imageUrl, hasShowcase, invalidateAsset } = useShowcaseAssets(errorMessage)
  const uploadBusy = ref(false)
  const showcaseFileEl = ref<HTMLInputElement | null>(null)
  const heroFileEl = ref<HTMLInputElement | null>(null)
  const selectedHeroId = ref<HomeHeroCharacter | ''>('')
  const selectedHeroTitle = ref('')
  const { heroes, reload: loadHomeHeroes } = useHomeHeroes(() => mode() === 'covers')
  const homeHeroes = computed(() => Object.values(heroes.value))
  let alive = true, feedbackRevision = 0
  let selection = new AbortController()
  const newSource = (): { session: string; controller: AbortController; retiredFeedback?: number } =>
    ({ session: imageMediaSession(), controller: new AbortController() })
  let source = newSource()
  const ownsSource = (expected: typeof source) => alive && source === expected && !expected.controller.signal.aborted
    && expected.session === imageMediaSession()
  let samplePicker: ReturnType<typeof captureIntent> | undefined, heroPicker: ReturnType<typeof captureIntent> | undefined
  watch(() => [mode(), mode() === 'samples' ? selectedImageId.value : selectedHeroId.value], () => {
    selection.abort(); selection = new AbortController()
    samplePicker = undefined; heroPicker = undefined
    feedbackRevision++
    showcaseError.value = false
    showcaseFeedback.value = mediaFeedbackText('formats')
  }, { flush: 'sync' })
  function captureIntent(targetMode: 'samples' | 'covers') {
    const expected = source, revision = feedbackRevision
    const id = targetMode === 'samples' ? selectedImageId.value : selectedHeroId.value
    const current = () => ownsSource(expected) && revision === feedbackRevision && mode() === targetMode
      && (targetMode === 'samples' ? selectedImageId.value : selectedHeroId.value) === id
    return { source: expected, id, current, signal: AbortSignal.any([expected.controller.signal, selection.signal]) }
  }
  function syncSource() {
    if (source.session === imageMediaSession()) return
    const previous = source
    previous.controller.abort(); source = newSource()
    samplePicker = undefined; heroPicker = undefined
    selectedImageId.value = ''; selectedImageTitle.value = ''
    selectedHeroId.value = ''; selectedHeroTitle.value = ''
    previous.retiredFeedback = feedbackRevision
    showcaseError.value = true
    showcaseFeedback.value = mediaFeedbackText('changed')
  }
  const stopRuntime = onRuntimeChange(syncSource)
  const stopResource = watch(runtimeResourceIdentity, syncSource, { flush: 'sync' })
  let heroRequest: AbortController | undefined
  let uploadRequest: AbortController | undefined
  onScopeDispose(() => {
    alive = false
    stopRuntime(); stopResource(); source.controller.abort(); selection.abort()
    heroRequest?.abort()
    uploadRequest?.abort()
  })

  const showcaseUrl = computed(() => imageUrl(selectedImageId.value))
  const heroUrl = computed(() => selectedHeroId.value
    ? heroes.value[selectedHeroId.value].image
    : '')

  function previewImage(s: ShowcaseSceneItem) {
    selectedImageId.value = s.id
    selectedImageTitle.value = s.title
  }

  function onShowcaseMissing() {
    if (!alive || mode() !== 'samples' || !selectedImageId.value) return
    showcaseError.value = true
    showcaseFeedback.value = mediaFeedbackText('noSample')
  }
  function pickShowcase() {
    if (!alive || mode() !== 'samples' || !selectedImageId.value || uploadBusy.value || !showcaseFileEl.value) return
    samplePicker = captureIntent('samples')
    showcaseFileEl.value.click()
  }

  function previewHero(hero: HeroEntry) {
    selectedHeroId.value = hero.id
    selectedHeroTitle.value = hero.title
  }
  function pickHero() {
    if (!alive || mode() !== 'covers' || !selectedHeroId.value || uploadBusy.value || !heroFileEl.value) return
    heroPicker = captureIntent('covers')
    heroFileEl.value.click()
  }

  function uploadErrorMessage(error: unknown, fallback: string): string {
    const failure = maintenanceFailure(error)
    const message = errorMessage(error, fallback)
    return failure?.recovery && !message.includes(failure.recovery)
      ? `${message}；${failure.recovery}`
      : message
  }

  function savedFeedback(message: string, intent: ReturnType<typeof captureIntent>) {
    if (!alive) return false
    if (!ownsSource(intent.source)) {
      if (intent.source.retiredFeedback === feedbackRevision) {
        showcaseError.value = false
        showcaseFeedback.value = mediaFeedbackText('original', { message })
      }
      return false
    }
    if (intent.current()) showcaseFeedback.value = message
    return true
  }
  function failedFeedback(cause: unknown, fallback: string, intent: ReturnType<typeof captureIntent>, posted: boolean) {
    if (intent.current()) {
      showcaseError.value = true; showcaseFeedback.value = fallback + uploadErrorMessage(cause, mediaFeedbackText('openLocal'))
    } else if (alive && posted && !ownsSource(intent.source) && intent.source.retiredFeedback === feedbackRevision) {
      showcaseError.value = true
      showcaseFeedback.value = mediaFeedbackText('unconfirmed')
    }
  }
  async function refreshSavedHero(message: string, intent: ReturnType<typeof captureIntent>) {
    if (!savedFeedback(message, intent)) return
    try { await loadHomeHeroes() } catch (error) {
      if (!intent.current()) return
      showcaseError.value = true
      showcaseFeedback.value = mediaFeedbackText('previewFailed', { message, value: uploadErrorMessage(error, mediaFeedbackText('reopen')) })
    }
  }

  async function resetHero() {
    if (!alive || mode() !== 'covers' || !selectedHeroId.value || uploadBusy.value) return
    const intent = captureIntent('covers'), character = selectedHeroId.value
    if (!(await confirmAction({ title: mediaFeedbackText('restore', { selectedHeroTitle: selectedHeroTitle.value }), danger: false, signal: intent.signal }))) return
    if (!intent.current() || uploadBusy.value) return
    uploadBusy.value = true
    showcaseError.value = false
    heroRequest = new AbortController()
    try {
      const data = await maintenanceApi.resetHomeHero(character, { signal: heroRequest.signal })
      await refreshSavedHero(data.message || mediaFeedbackText('restored'), intent)
    } catch (err) {
      failedFeedback(err, mediaFeedbackText('restoreFailed'), intent, true)
    } finally { uploadBusy.value = false; heroRequest = undefined }
  }

  async function onShowcasePicked(e: Event) {
    const input = e.target as HTMLInputElement
    const file = input.files?.[0], intent = samplePicker
    samplePicker = undefined; input.value = ''
    if (!file || !intent?.current() || uploadBusy.value) return
    const id = intent.id
    let posted = false
    showcaseError.value = false
    if (file.size > 15 * 1024 * 1024) {
      showcaseError.value = true
      showcaseFeedback.value = mediaFeedbackText('compress')
      input.value = ''
      return
    }
    uploadBusy.value = true
    uploadRequest = new AbortController()
    showcaseFeedback.value = mediaFeedbackText('savingSample')
    try {
      const image = await readFileAsImage(file, AbortSignal.any([intent.signal, uploadRequest.signal]))
      let normalized: string, thumbnail: string
      try {
        if (!intent.current()) return
        if (image.naturalWidth * image.naturalHeight > 60_000_000) {
          throw new Error(mediaFeedbackText('pixels'))
        }
        normalized = jpegAtWidth(image, 4096, 0.94)
        thumbnail = jpegAtWidth(image, 560, 0.86)
      } finally { image.removeAttribute('src') }
      if (!intent.current()) return
      // The request owns a separate lifetime once handed off. Retiring a
      // selection/source must not be described as undoing an accepted save.
      posted = true
      const data = await maintenanceApi.saveShowcase({
        id,
        image: normalized,
        thumbnail,
      }, { signal: uploadRequest.signal })
      const message = data.message || mediaFeedbackText('sampleSaved')
      if (!savedFeedback(message, intent)) return
      invalidateAsset(id)
      try { await loadShowcaseManifest(true) } catch (error) {
        if (!intent.current()) return
        showcaseError.value = true
        showcaseFeedback.value = mediaFeedbackText('previewFailed', { message, value: uploadErrorMessage(error, mediaFeedbackText('reopen')) })
      }
    } catch (err) {
      failedFeedback(err, mediaFeedbackText('saveFailed'), intent, posted)
    } finally {
      uploadBusy.value = false
      uploadRequest = undefined
      input.value = ''
    }
  }

  async function onHeroPicked(e: Event) {
    const input = e.target as HTMLInputElement
    const file = input.files?.[0], intent = heroPicker
    heroPicker = undefined; input.value = ''
    if (!file || !intent?.current() || uploadBusy.value) return
    const character = intent.id as HomeHeroCharacter
    let posted = false
    showcaseError.value = false
    uploadBusy.value = true
    heroRequest = new AbortController()
    showcaseFeedback.value = mediaFeedbackText('savingCover')
    try {
      if (file.size > 15 * 1024 * 1024) throw new Error(mediaFeedbackText('compressHint'))
      const image = await readFileAsImage(file, AbortSignal.any([intent.signal, heroRequest.signal]))
      let normalized: string
      try {
        if (!intent.current()) return
        if (image.naturalWidth * image.naturalHeight > 60_000_000) throw new Error(mediaFeedbackText('pixels'))
        normalized = jpegAtWidth(image, 4096, 0.94)
      } finally { image.removeAttribute('src') }
      if (!intent.current()) return
      posted = true
      const data = await maintenanceApi.saveHomeHero(character, normalized, { signal: heroRequest.signal })
      await refreshSavedHero(data.message || mediaFeedbackText('coverSaved'), intent)
    } catch (err) {
      failedFeedback(err, mediaFeedbackText('saveFailed'), intent, posted)
    } finally { uploadBusy.value = false; heroRequest = undefined; input.value = '' }
  }

  return {
    selectedImageId, selectedImageTitle,
    showcaseFeedback, showcaseError, uploadBusy,
    showcaseFileEl, heroFileEl, selectedHeroId, selectedHeroTitle, homeHeroes,
    showcaseUrl, heroUrl, manifestLoading, manifestError,
    entryFor, thumbUrl, imageUrl, hasShowcase, loadShowcaseManifest,
    previewImage, onShowcaseMissing, pickShowcase, previewHero, pickHero,
    resetHero, onShowcasePicked, onHeroPicked,
  }
}
