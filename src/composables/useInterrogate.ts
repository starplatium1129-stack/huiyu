import { useInterrogateReadiness } from './useInterrogateReadiness'
import { runtimeFetch } from '../platform/runtimeUrl.ts'
import { useTrackedTask } from './useTaskCenter.ts'
import { abortableTask } from '@/utils/abortableTask'
import { getCurrentScope, getCurrentInstance, onActivated, onDeactivated, onScopeDispose, ref } from 'vue'
import type { InterrogateMode, InterrogateResult, InterrogateSubjectMode } from '../types/generation.ts'
import { tComposablesRoot } from '@/i18n/composablesRoot'
export type { InterrogateResult, InterrogateSubjectMode } from '../types/generation.ts'

// Requests write the same reference draft within an application. The latest
// request owns it, while separate application roots remain independent.
const activeRequests = new WeakMap<object, () => void>()

/** Capture the destination before opening a picker, reading the clipboard or loading a picture. */
export interface InterrogateTarget {
  signal: AbortSignal
  current(): boolean
  apply(result: InterrogateResult, current: () => boolean): Promise<{ message: string; review?: string } | void>
}
const TARGET_CHANGED = tComposablesRoot('intContextSwitched')

export function useInterrogate(capture: () => InterrogateTarget, onDraftApplied: () => void) {
  const readiness = useInterrogateReadiness()
  const appContext = getCurrentInstance()?.appContext
  const busy = ref(false)
  const error = ref<string | null>(null)
  const lastResult = ref<InterrogateResult | null>(null)
  const lastSource = ref<File | string | null>(null)

  const review = ref('')
  const receipt = ref('')
  const cancelled = ref(false)
  let releaseTarget: (() => void) | undefined
  let activeController: AbortController | null = null
  let disposed = false, viewActive = true, generation = 0
  function cancel() {
    generation++
    releaseTarget?.()
    releaseTarget = undefined
    lastResult.value = null
    lastSource.value = null
    review.value = ''
    if (!activeController) return
    const controller = activeController
    activeController = null
    cancelled.value = true
    busy.value = false
    if (appContext && activeRequests.get(appContext) === cancel) activeRequests.delete(appContext)
    controller.abort()
  }
  if (appContext) {
    onDeactivated(() => { viewActive = false; cancel() })
    onActivated(() => { viewActive = true })
  }
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; cancel() })

  async function interrogate(source: File | string | (() => Promise<File>),
    { mode = 'tag', threshold = 0.17, assist = false, subjectMode, layout = false, noCache = false }: {
      mode?: InterrogateMode; threshold?: number; assist?: boolean;
      subjectMode?: InterrogateSubjectMode; layout?: boolean; noCache?: boolean
    } = {},
    pickedTarget?: InterrogateTarget,
  ): Promise<InterrogateResult | null> {
    if (busy.value || disposed || !viewActive) return null
    const target = pickedTarget ?? capture()
    if (!target.current() || target.signal.aborted) throw new Error(TARGET_CHANGED)
    if (appContext) activeRequests.get(appContext)?.()
    releaseTarget?.()
    review.value = receipt.value = ''
    busy.value = true
    cancelled.value = false
    error.value = null
    lastResult.value = null
    const controller = new AbortController()
    const token = ++generation
    // Successful applications retain their identity for delayed notices; the
    // next request or cancellation retires it even after controller cleanup.
    const current = () => !disposed && viewActive && token === generation && !controller.signal.aborted && target.current()
    // Include pre-POST work (even an unresolved clipboard read) and late
    // results. A→B→A still retires the original visit; a token renewal does not.
    const retire = () => {
      if (token !== generation) return
      const pending = activeController === controller
      cancel()
      if (pending) error.value = TARGET_CHANGED
    }
    function checkTarget() {
      if (activeController !== controller) return false
      controller.signal.throwIfAborted()
      if (target.current()) return true
      retire()
      return false
    }
    target.signal.addEventListener('abort', retire, { once: true })
    releaseTarget = () => target.signal.removeEventListener('abort', retire)
    let applying = false
    activeController = controller
    if (appContext) activeRequests.set(appContext, cancel)
    const timeout = setTimeout(() => controller.abort(), assist ? 180_000 : 120_000)
    try {
      // Start user-activated clipboard reads before the first await. Consume
      // rejection immediately while readiness is pending; nothing is uploaded
      // until both this source and the latest local status have succeeded.
      const requestedSource = typeof source === 'function'
        ? source().then(file => ({ file }), failure => ({ failure })) : null
      if (!(await readiness.refresh(controller.signal))) {
        controller.signal.throwIfAborted()
        throw new Error(readiness.status.value.message)
      }
      if (!checkTarget()) return null
      let file: File
      // Clipboard permission/loading belongs to the same busy/cancel owner as
      // current-image loading, before any image can reach the POST.
      if (typeof source === 'function') {
        let abortLoading = () => {}
        try {
          file = await new Promise<File>((resolve, reject) => {
            abortLoading = () => reject(new DOMException('Aborted', 'AbortError'))
            controller.signal.addEventListener('abort', abortLoading, { once: true })
            requestedSource!.then(outcome => { if ('failure' in outcome) reject(outcome.failure); else resolve(outcome.file) })
          })
        } finally { controller.signal.removeEventListener('abort', abortLoading) }
      } else if (typeof source === 'string') {
        const response = await runtimeFetch(source, { signal: controller.signal })
        if (!response.ok) throw new Error(tComposablesRoot('intFetchCurrentFailed'))
        const blob = await response.blob()
        file = new File([blob], 'current_result.png', { type: blob.type || 'image/png' })
      } else file = source
      if (!checkTarget()) return null
      const { interrogateImageFile } = await abortableTask(() => import('../api/interrogateImage.ts'), controller.signal)
      if (!checkTarget()) return null
      const data = await interrogateImageFile(file, controller.signal, mode, threshold, assist, { subjectMode, layout, noCache })
      if (!checkTarget()) return null
      applying = true
      const unchanged = await abortableTask(() => target.apply(data, current), controller.signal)
      if (!checkTarget()) return null
      if (!unchanged) onDraftApplied()
      review.value = unchanged?.review ?? ''
      receipt.value = unchanged?.message ?? tComposablesRoot('intSentToWorkbench')
      lastResult.value = data
      lastSource.value = typeof source === 'string' ? source : file
      return data
    } catch (e: unknown) {
      if (activeController !== controller) return null
      // fetch 的网络失败（网关没起）抛的是 TypeError，消息是浏览器的
      // "Failed to fetch"，同样属于「看不懂」，在这里一并换成可读文案。
      const isNetwork = e instanceof TypeError
      const message = controller.signal.aborted
        ? applying ? tComposablesRoot('intWriteTimeout') : tComposablesRoot('intTimeout')
        : applying
        ? tComposablesRoot('intWriteFailed')
        : isNetwork
        ? tComposablesRoot('intServiceUnavailable')
        : (e instanceof Error ? e.message : String(e))
      error.value = message || tComposablesRoot('intFailed')
      throw new Error(error.value)
    } finally {
      clearTimeout(timeout)
      if (activeController === controller) {
        activeController = null
        busy.value = false
        if (appContext && activeRequests.get(appContext) === cancel) activeRequests.delete(appContext)
      }
    }
  }

  useTrackedTask(() => ({ kind: 'interrogate', title: tComposablesRoot('intTitle'), route: '/prompt-builder', status: busy.value ? 'running' : cancelled.value ? 'cancelled' : error.value ? 'failed' : lastResult.value ? 'succeeded' : 'idle', message: error.value || (busy.value ? tComposablesRoot('intRunning') : cancelled.value ? tComposablesRoot('intCancelled') : receipt.value) }), { cancel })
  return { busy, error, lastResult, lastSource, review, interrogate, cancel }
}
