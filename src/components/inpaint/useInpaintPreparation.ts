import { onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import type { InpaintSubmitPayload } from '../AnimaInpaintModal.vue'
import { imageMediaSession } from '@/platform/imageMediaSession'
import type { SubscribeRuntimeChange } from '@/platform/desktop/connection'
import { tInpaintRuntime } from '@/i18n/inpaintRuntime'

type Draft = Omit<InpaintSubmitPayload, 'imageBlob' | 'maskBlob'> & { painted: boolean }

/** Own the asynchronous image/mask reads before the generation controller takes over. */
export function useInpaintPreparation(deps: {
  subscribeRuntime: SubscribeRuntimeChange
  open(): boolean
  sourceRevision(): number
  ready(): boolean
  busy(): boolean
  capture(): Draft | null
  getBlob(signal: AbortSignal): Promise<Blob | null>
  maskBlob(): Promise<Blob | null>
  submit(payload: InpaintSubmitPayload): void
  error(message: string): void
}) {
  const preparing = ref(false)
  let controller: AbortController | null = null
  let preparedMediaSession = ''
  function cancel() {
    controller?.abort()
    controller = null
    preparing.value = false
  }
  function invalidatePreparation() {
    if (!controller || preparedMediaSession === imageMediaSession()) return
    cancel()
    deps.error(tInpaintRuntime('prepConnectionChanged'))
  }
  const stopRuntime = deps.subscribeRuntime(invalidatePreparation)
  watch(imageMediaSession, invalidatePreparation, { flush: 'sync' })
  watch([deps.open, deps.sourceRevision], cancel, { flush: 'sync' })
  onDeactivated(cancel)
  onBeforeUnmount(() => { stopRuntime(); cancel() })

  async function start() {
    if (!deps.open() || !deps.ready() || deps.busy() || controller) return
    const draft = deps.capture()
    if (!draft) return
    const active = new AbortController(), mediaSession = imageMediaSession()
    controller = active
    preparedMediaSession = mediaSession
    preparing.value = true
    const current = () => controller === active && !active.signal.aborted && deps.open()
      && mediaSession === imageMediaSession()
    try {
      // Invoke both reads now, before either can yield to a different form/source.
      const [imageBlob, maskBlob] = await Promise.all([deps.getBlob(active.signal), draft.editMode === 'whole' ? Promise.resolve(null) : deps.maskBlob()])
      if (!current() || deps.busy()) return
      if (!imageBlob) { deps.error(tInpaintRuntime('prepNeedImage')); return }
      if (draft.painted && !maskBlob) {
        deps.error(tInpaintRuntime('prepNeedMask'))
        return
      }
      const { painted: _painted, ...payload } = draft
      deps.submit({ ...payload, imageBlob, maskBlob })
    } catch {
      if (current()) deps.error(tInpaintRuntime('prepFailed'))
    } finally {
      if (controller === active) { controller = null; preparing.value = false }
    }
  }
  return { preparing, start }
}
