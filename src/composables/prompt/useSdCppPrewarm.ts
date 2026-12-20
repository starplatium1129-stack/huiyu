import type { ImagePrewarmRequest } from '../../../types/runtime-http.generated'
import { onScopeDispose, ref, watch } from 'vue'
import { apiClient } from '@/api/client'
import { cancelSpeculative } from '@/api/speculativeApi'
import { desktopRuntimeIdentity, onDesktopRuntime } from '@/platform/desktop/connection'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'

const RECIPE_PREWARM_DEBOUNCE_MS = 300
const MAX_WARMED_RECIPE_KEYS = 16

type Selection = {
  family: 'anima' | 'moss'
  modelId: string
  width: number
  height: number
  loraId?: string
  loraStrength?: number
  livePreview?: true
  prompt?: string
  negativePrompt?: string
  cfg?: number
  recipeKey?: string
}

export function useSdCppPrewarm(
  selected: () => Selection | null,
  idle: () => boolean,
  onWarmed?: (recipeKey: string) => void,
) {
  const warming = ref(false)
  // The two drawing tabs can briefly have no selection while the next
  // session opens. Keep the last model and bounded LRU of warmed recipes across that gap.
  let previousModel: string | undefined
  const warmedRecipeKeys: string[] = []
  const hasWarmedRecipe = (key: string) => warmedRecipeKeys.includes(key)
  const recordWarmedRecipe = (key: string) => {
    const existing = warmedRecipeKeys.indexOf(key)
    if (existing !== -1) warmedRecipeKeys.splice(existing, 1)
    warmedRecipeKeys.push(key)
    while (warmedRecipeKeys.length > MAX_WARMED_RECIPE_KEYS) warmedRecipeKeys.shift()
  }
  const clearWarmedRecipes = () => {
    warmedRecipeKeys.length = 0
  }
  let runtimeOwner = desktopRuntimeIdentity()
  let activeController: AbortController | null = null
  const unwatchRuntime = onDesktopRuntime(() => {
    const next = desktopRuntimeIdentity()
    if (next === runtimeOwner) return
    runtimeOwner = next
    clearWarmedRecipes()
    activeController?.abort()
    activeController = null
    warming.value = false
    cancelSpeculative({ lane: 'recipe', reason: 'session-switch' })
  })
  onScopeDispose(() => {
    unwatchRuntime()
    activeController?.abort()
    activeController = null
  })
  watch(() => JSON.stringify(selected()), (snapshot, _previous, cleanup) => {
    if (snapshot === 'null') return
    const controller = new AbortController()
    activeController = controller
    const { family, recipeKey, ...selection }: Selection = JSON.parse(snapshot)
    previousModel ??= selection.modelId
    const modelSwitch = !selection.livePreview && previousModel !== selection.modelId
    if (modelSwitch) clearWarmedRecipes()
    const hasRecipe = Boolean(recipeKey && selection.prompt?.trim())
    const alreadyWarmed = Boolean(recipeKey && hasWarmedRecipe(recipeKey))
    if (alreadyWarmed && recipeKey) {
      recordWarmedRecipe(recipeKey)
      onWarmed?.(recipeKey)
    }
    const recipeWarm = !selection.livePreview && !modelSwitch && hasRecipe && !alreadyWarmed
    let inFlightRecipeWarm = false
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
      const body: ImagePrewarmRequest = modelSwitch
        ? { ...selection, modelSwitch: true }
        : recipeWarm
          ? { ...selection, recipeWarm: true }
          : {
              modelId: selection.modelId,
              width: selection.width,
              height: selection.height,
              ...(selection.loraId ? { loraId: selection.loraId, loraStrength: selection.loraStrength } : {}),
              ...(selection.livePreview ? { livePreview: true } : {}),
            }
      inFlightRecipeWarm = recipeWarm
      const result = await apiClient.request<{ state: string; recipeWarm?: boolean; recipeCached?: boolean }>(`/api/${family}/prewarm`, {
        method: 'POST', body,
        // Anima may first prepare files for up to 120 s before the 35 s GPU phase.
        signal: controller.signal, timeoutMs: family === 'anima' ? 165_000 : 42_000,
      }).catch(() => {})
      inFlightRecipeWarm = false
      clearTimeout(reveal)
      if (controller.signal.aborted) return
      warming.value = false
      if (result?.state === 'ready' && recipeKey && (recipeWarm || result.recipeWarm || result.recipeCached)) {
        recordWarmedRecipe(recipeKey)
        onWarmed?.(recipeKey)
      }
      // Give an earlier speculative load time to release the GPU slot.
      if ((selection.livePreview || modelSwitch || recipeWarm) && result?.state === 'busy' && retries-- > 0) {
        timer = setTimeout(warm, 500)
      }
    }
    // Start early on open, debounce model switches, and pause 300ms after
    // character/outfit/scene/prompt edits before read-only conditioning warmup.
    const delay = selection.livePreview ? 0 : modelSwitch ? 450 : recipeWarm ? RECIPE_PREWARM_DEBOUNCE_MS : 220
    let timer = setTimeout(warm, delay)
    cleanup(() => {
      clearTimeout(timer)
      controller.abort()
      if (activeController === controller) activeController = null
      if (inFlightRecipeWarm) cancelSpeculative({ lane: 'recipe', reason: 'session-switch' })
      warming.value = false
    })
  }, { immediate: true })
  return warming
}
