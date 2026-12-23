import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import { readInterrogateReadiness, type InterrogateReadiness } from '@/api/generationApi'
import { tComposablesRoot } from '@/i18n/composablesRoot'

export function useInterrogateReadiness(followRoom = false) {
  const status = ref<InterrogateReadiness>({ state: 'idle', message: tComposablesRoot('irNotChecked') })
  let controller: AbortController | null = null, disposed = false
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; controller?.abort(); controller = null })
  async function refresh(signal?: AbortSignal): Promise<boolean> {
    if (disposed || signal?.aborted) return false
    controller?.abort()
    const active = new AbortController(); controller = active
    const abort = () => active.abort()
    signal?.addEventListener('abort', abort, { once: true })
    status.value = { state: 'checking', message: tComposablesRoot('irChecking') }
    try {
      const result = await readInterrogateReadiness(active.signal, followRoom)
      if (disposed || controller !== active || active.signal.aborted) return false
      status.value = result
      return status.value.state === 'ready'
    } catch (error) {
      if (disposed || controller !== active) return false
      if (!active.signal.aborted) console.warn('[interrogate] Readiness check failed', error)
      status.value = { state: 'unknown', message: active.signal.aborted ? tComposablesRoot('irCancelled') : tComposablesRoot('irUnavailable') }
      return false
    } finally {
      signal?.removeEventListener('abort', abort)
      if (controller === active) controller = null
    }
  }
  return { status, available: computed(() => status.value.state === 'ready'), checking: computed(() => status.value.state === 'checking'), refresh }
}
