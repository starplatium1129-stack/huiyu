import { galleryPreviewsText as t } from '@/i18n/galleryPreviews'
import { computed, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { createImageReadSlot } from '@/utils/imageMedia'

interface OriginalRead {
  read: (signal: AbortSignal, repository: ArtworkRepository) => Promise<Blob | string | null>
  current: () => boolean
  preserve?: boolean
}
/** Owns one original and one actual read, with only the latest selection queued.
 * Strings are borrowed gallery fallbacks; only URLs created from Blobs are revoked. */
export function useOriginalImage() {
  const url = shallowRef(''), errorKey = ref<'originalReadTimeout' | 'originalReadFailed' | 'originalSourceChanged'>(), customError = ref(''), loading = ref(false), session = shallowRef(imageMediaSession())
  const error = computed({
    get: () => customError.value || (errorKey.value ? t(errorKey.value) : ''),
    set(message: string) {
      customError.value = message
      if (!message) errorKey.value = undefined
    },
  })
  const reads = createImageReadSlot()
  let objectUrl = '', active: AbortController | null = null, attached = true, disposed = false

  function stop() {
    active?.abort(); active = null; reads.stop(); loading.value = false
  }
  function clearImage() {
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    objectUrl = ''; url.value = ''
  }
  function release() { stop(); clearImage(); errorKey.value = undefined; customError.value = '' }
  function detach(): { url: string; owned: boolean } | null {
    stop()
    if (!url.value) {
      errorKey.value = undefined; customError.value = ''
      return null
    }
    const handedOff = { url: url.value, owned: Boolean(objectUrl) }
    objectUrl = ''; url.value = ''
    errorKey.value = undefined; customError.value = ''
    return handedOff
  }
  function adopt(nextUrl: string, owned = true) {
    stop()
    if (disposed || !attached || !nextUrl) {
      if (owned && nextUrl.startsWith('blob:')) URL.revokeObjectURL(nextUrl)
      return
    }
    clearImage()
    errorKey.value = undefined; customError.value = ''
    objectUrl = owned && nextUrl.startsWith('blob:') ? nextUrl : ''
    url.value = nextUrl
  }
  async function load(input: OriginalRead): Promise<void> {
    stop()
    if (disposed || !attached || !input.current()) return
    if (!input.preserve) clearImage()
    errorKey.value = undefined; customError.value = ''; loading.value = true
    const controller = new AbortController(), repository = artworkRepository, mediaSession = imageMediaSession()
    active = controller
    const current = () => !disposed && attached && active === controller && !controller.signal.aborted && input.current()
      && repository === artworkRepository && mediaSession === imageMediaSession()
    const timer = setTimeout(() => {
      if (active !== controller) return
      if (current()) errorKey.value = 'originalReadTimeout'
      // i18n-ignore: internal DOMException abort reason; UI renders errorKey
      controller.abort(new DOMException('原图读取超时', 'TimeoutError'))
      reads.stop(); active = null; loading.value = false
    }, 35_000)
    try {
      const result = await reads.read(signal => input.read(signal, repository), { signal: controller.signal, current })
      if (!current()) return
      // Legacy Web originals may have no MIME; the viewer owns actual decoding.
      // Sources with stricter transport contracts validate those in their reader.
      // i18n-ignore: internal sentinel error caught immediately and mapped to errorKey
      if (!result || result instanceof Blob && !result.size) throw new Error('原图不可用')
      const next = typeof result === 'string' ? result : URL.createObjectURL(result)
      clearImage()
      objectUrl = typeof result === 'string' ? '' : next
      url.value = next
    } catch {
      if (current()) errorKey.value = 'originalReadFailed'
    } finally {
      clearTimeout(timer)
      if (active === controller) { active = null; loading.value = false }
    }
  }
  function refreshSession() {
    const next = imageMediaSession()
    if (next === session.value) return
    const hadOriginal = Boolean(url.value || loading.value)
    release(); session.value = next
    if (hadOriginal) errorKey.value = 'originalSourceChanged'
  }
  const stopRuntime = onRuntimeChange(refreshSession)
  watch(runtimeResourceIdentity, refreshSession, { flush: 'sync' })
  onDeactivated(() => { attached = false; release() })
  onActivated(() => { attached = true })
  onScopeDispose(() => { disposed = true; stopRuntime(); release() })
  return { url, error, loading, session, load, adopt, detach, stop, release }
}
