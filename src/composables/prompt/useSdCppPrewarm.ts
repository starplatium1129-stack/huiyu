import { watch } from 'vue'
import { apiClient } from '@/api/client'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'

type Selection = { modelId: string; width: number; height: number; loraId?: string; loraStrength?: number }

export function useSdCppPrewarm(
  family: 'anima' | 'moss',
  selected: () => Selection | null,
  idle: () => boolean,
) {
  watch(() => JSON.stringify(selected()), (snapshot, _previous, cleanup) => {
    if (snapshot === 'null') return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      if (document.hidden || !hasRuntimeTasks() || !idle()) return
      void apiClient.request(`/api/${family}/prewarm`, {
        method: 'POST', body: JSON.parse(snapshot), signal: controller.signal, timeoutMs: 42_000,
      }).catch(() => {})
    }, 1500)
    cleanup(() => { clearTimeout(timer); controller.abort() })
  }, { immediate: true })
}
