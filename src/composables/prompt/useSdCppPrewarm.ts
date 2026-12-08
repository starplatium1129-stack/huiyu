import { watch } from 'vue'
import { apiClient } from '@/api/client'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'

type Selection = {
  family: 'anima' | 'moss'
  modelId: string
  width: number
  height: number
  loraId?: string
  loraStrength?: number
  livePreview?: true
}

export function useSdCppPrewarm(
  selected: () => Selection | null,
  idle: () => boolean,
) {
  // The two drawing tabs can briefly have no selection while the next
  // session opens. Keep the last model across that gap, scoped to this canvas.
  let previousModel: string | undefined
  watch(() => JSON.stringify(selected()), (snapshot, _previous, cleanup) => {
    if (snapshot === 'null') return
    const controller = new AbortController()
    const { family, ...selection }: Selection = JSON.parse(snapshot)
    previousModel ??= selection.modelId
    const modelSwitch = !selection.livePreview && previousModel !== selection.modelId
    let retries = 2
    const warm = async () => {
      if (controller.signal.aborted) return
      previousModel = selection.modelId
      if (document.hidden || !hasRuntimeTasks() || !idle()) return
      const result = await apiClient.request<{ state: string }>(`/api/${family}/prewarm`, {
        method: 'POST', body: modelSwitch ? { ...selection, modelSwitch: true } : selection,
        signal: controller.signal, timeoutMs: 42_000,
      }).catch(() => {})
      // Give an earlier speculative load time to release the GPU slot.
      if ((selection.livePreview || modelSwitch) && result?.state === 'busy' && !controller.signal.aborted && retries-- > 0) {
        timer = setTimeout(warm, 500)
      }
    }
    let timer = setTimeout(warm, selection.livePreview ? 0 : modelSwitch ? 450 : 1500)
    cleanup(() => { clearTimeout(timer); controller.abort() })
  }, { immediate: true })
}
