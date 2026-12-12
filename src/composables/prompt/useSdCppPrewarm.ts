import { ref, watch } from 'vue'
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
  const warming = ref(false)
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
    const warm = async (): Promise<void> => {
      if (controller.signal.aborted) return
      if (document.hidden) {
        document.addEventListener('visibilitychange', warm, { once: true, signal: controller.signal })
        return
      }
      previousModel = selection.modelId
      if (!hasRuntimeTasks() || !idle()) return
      // Skip the status flash when an already warm model replies immediately.
      const reveal = setTimeout(() => {
        if (!controller.signal.aborted) warming.value = true
      }, 150)
      const result = await apiClient.request<{ state: string }>(`/api/${family}/prewarm`, {
        method: 'POST', body: modelSwitch ? { ...selection, modelSwitch: true } : selection,
        // Anima may first prepare files for up to 120 s before the 35 s GPU phase.
        signal: controller.signal, timeoutMs: family === 'anima' ? 165_000 : 42_000,
      }).catch(() => {})
      clearTimeout(reveal)
      if (controller.signal.aborted) return
      warming.value = false
      // Give an earlier speculative load time to release the GPU slot.
      if ((selection.livePreview || modelSwitch) && result?.state === 'busy' && retries-- > 0) {
        timer = setTimeout(warm, 500)
      }
    }
    // Start early on open, but debounce rapid changes in the model picker.
    const delay = selection.livePreview ? 0 : modelSwitch ? 450 : 220
    let timer = setTimeout(warm, delay)
    cleanup(() => {
      clearTimeout(timer)
      controller.abort()
      warming.value = false
    })
  }, { immediate: true })
  return warming
}
