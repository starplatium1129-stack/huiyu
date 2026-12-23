import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ChatMessage } from '@/composables/chat/chatStorageState'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import type { useChatRpSettings, useChatSceneState } from '@/composables/chat/useChatRpSettings'
import type { useChatProvider } from '@/composables/chat/useChatProvider'
import { tComposablesChat } from '@/i18n/composablesChat'

type ChatProviderKind = ReturnType<typeof useChatProvider>['chatProvider']['value']
type ChatSceneStateEntry = ReturnType<ReturnType<typeof useChatSceneState>['getSceneState']>

export async function buildChatExtraPayload(charId: string, activeBranchId: string) {
  const [{ collectActiveLorebookPayload }, { getStorySummary }, { resolvePersonaForCharacter, toChatUserProfile }] = await Promise.all([
    import('@/utils/chatLorebooks'),
    import('@/utils/chatStorySummary'),
    import('@/utils/chatUserPersonas'),
  ])
  const lorebooks = collectActiveLorebookPayload(charId)
  const summary = getStorySummary(charId, activeBranchId)
  const persona = toChatUserProfile(resolvePersonaForCharacter(charId))
  return {
    ...(lorebooks ? { lorebooks } : {}),
    ...(summary.text.trim() ? { storySummary: summary.text, summarizedThroughMid: summary.summarizedThroughMid } : {}),
    userProfile: persona,
  }
}

interface UseChatAutoSummaryOptions {
  activeChar: Readonly<Ref<string>>
  branchId: Readonly<Ref<string>>
  chatProvider: Readonly<Ref<ChatProviderKind>>
  busy: Readonly<Ref<boolean>>
  storyBusy: Readonly<Ref<boolean>>
  isLocalHost: Readonly<Ref<boolean>>
  storage: ReturnType<typeof useChatStorage>
  rpSettings: ReturnType<typeof useChatRpSettings>
  currentCharacter: Readonly<Ref<{ name: string }>>
  currentMessages: Readonly<Ref<ChatMessage[]>>
  currentSceneState: Readonly<Ref<ChatSceneStateEntry>>
  useHostConfig: Readonly<Ref<boolean>>
  currentModel: Readonly<Ref<string>>
  apiBaseUrl: Readonly<Ref<string>>
  apiModel: Readonly<Ref<string>>
  apiKey: Readonly<Ref<string>>
  strataProfile?: Readonly<Ref<string>>
  chatGptSelectedModel: Readonly<Ref<string>>
  chatGptClientId: Readonly<Ref<string>>
  userProfile: Readonly<Ref<{ callName?: string }>>
  setError: (message: string, kind?: string, timeout?: number, code?: string) => void
}

/** Owns background rolling story summarization and on-demand scene illustrations. */
export function useChatAutoSummary(options: UseChatAutoSummaryOptions) {
  const {
    activeChar,
    branchId,
    chatProvider,
    busy,
    storyBusy,
    isLocalHost,
    storage,
    rpSettings,
    currentCharacter,
    currentMessages,
    currentSceneState,
    useHostConfig,
    currentModel,
    apiBaseUrl,
    apiModel,
    apiKey,
    strataProfile,
    chatGptSelectedModel,
    chatGptClientId,
    userProfile,
    setError,
  } = options

  const memorySummaryContext = computed(() => ({
    provider: chatProvider.value,
    model: chatProvider.value === 'chatgpt' ? chatGptSelectedModel.value : useHostConfig.value || chatProvider.value === 'strata' ? '' : currentModel.value,
    hostConfig: chatProvider.value === 'api' && useHostConfig.value,
    api: chatProvider.value === 'api' && !useHostConfig.value
      ? { baseUrl: apiBaseUrl.value, model: apiModel.value, apiKey: apiKey.value }
      : undefined,
    chatgptClientId: chatProvider.value === 'chatgpt' ? chatGptClientId.value || undefined : undefined,
    strataProfile: chatProvider.value === 'strata' ? strataProfile?.value || undefined : undefined,
    userName: userProfile.value.callName || tComposablesChat('defaultUserName'),
    messages: currentMessages.value.map(m => ({ mid: m.mid, role: m.role, content: m.content })),
  }))

  const lastAutoSummaryError = ref('')
  let autoSummarizeAbort: AbortController | null = null
  let stopRecovery: (() => void) | undefined
  function cancelAutoSummary() {
    stopRecovery?.()
    stopRecovery = undefined
    autoSummarizeAbort?.abort()
    autoSummarizeAbort = null
    lastAutoSummaryError.value = ''
  }
  watch([activeChar, branchId], cancelAutoSummary, { flush: 'sync' })
  onBeforeUnmount(cancelAutoSummary)

  async function maybeAutoSummarize(charId: string, completedBranchId: string) {
    const isCurrent = () => activeChar.value === charId && branchId.value === completedBranchId
    if (autoSummarizeAbort || stopRecovery || chatProvider.value === 'muse' || !isCurrent()) return
    const controller = new AbortController()
    autoSummarizeAbort = controller
    try {
      const { runAutoSummarize } = await import('./chatAutoSummaryActions')
      if (controller.signal.aborted || !isCurrent()) return
      await runAutoSummarize({
        charId,
        completedBranchId,
        maxMessages: rpSettings.rpState.value.contextBudget.maxMessages,
        characterName: currentCharacter.value.name,
        storage,
        context: memorySummaryContext.value,
        signal: controller.signal,
        isCurrent,
        setLastError: message => { lastAutoSummaryError.value = message },
        onRecoveryListener: release => {
          stopRecovery = () => { stopRecovery = undefined; release() }
        },
        setError,
      })
    } catch (error) {
      if (!controller.signal.aborted && isCurrent()) {
        lastAutoSummaryError.value = error instanceof Error ? error.message : tComposablesChat('autoSummaryFailedRetryNext')
      }
    } finally {
      if (autoSummarizeAbort === controller) autoSummarizeAbort = null
    }
  }

  const illustration = ref<{ branch: string; mid: string; status: string }>()
  const illustratingMid = computed(() => illustration.value?.branch === branchId.value ? illustration.value.mid : '')
  const illustrateStatus = computed(() => {
    const task = illustration.value
    if (!task) return ''
    return task.branch === branchId.value ? task.status : tComposablesChat('drawingOtherBranchIllustration')
  })
  let illustrateController: AbortController | null = null
  function cancelIllustration() {
    illustrateController?.abort('user-cancel')
    illustrateController = null
    illustration.value = undefined
  }
  watch(activeChar, cancelIllustration, { flush: 'sync' })
  onBeforeUnmount(cancelIllustration)

  async function illustrateMessage(message: ChatMessage) {
    if (!isLocalHost.value || illustrateController || busy.value || storyBusy.value || storage.writeBlocked.value) return
    const characterId = activeChar.value
    const originBranch = branchId.value
    const characterName = currentCharacter.value.name
    const allMessages = currentMessages.value
    const fallbackSceneState = {
      location: currentSceneState.value.location,
      outfit: currentSceneState.value.outfit,
      mood: currentSceneState.value.mood,
      updatedAt: currentSceneState.value.updatedAt,
    }
    const promptContext = { ...memorySummaryContext.value }
    const originIsVisible = () => activeChar.value === characterId && branchId.value === originBranch
    const controller = new AbortController()
    illustrateController = controller
    illustration.value = { branch: originBranch, mid: message.mid, status: tComposablesChat('understandingStoryForVisual') }
    try {
      const { runIllustrateMessage } = await import('./chatAutoSummaryActions')
      controller.signal.throwIfAborted()
      await runIllustrateMessage({
        characterId,
        originBranch,
        characterName,
        message,
        allMessages,
        fallbackSceneState,
        promptContext,
        storage,
        signal: controller.signal,
        report: text => { if (illustrateController === controller && illustration.value) illustration.value.status = text },
      })
      if (illustrateController === controller && originIsVisible()) setError(tComposablesChat('storyIllustrationAttached'), 'info', 3500)
    } catch (error) {
      if (illustrateController === controller && !controller.signal.aborted && originIsVisible()) {
        setError(error instanceof Error ? error.message : tComposablesChat('storyIllustrationFailed'), 'warning', 6000)
      }
    } finally {
      if (illustrateController === controller) {
        illustrateController = null
        illustration.value = undefined
      }
    }
  }

  return {
    memorySummaryContext,
    lastAutoSummaryError,
    maybeAutoSummarize,
    illustratingMid,
    illustrateStatus,
    cancelIllustration,
    illustrateMessage,
  }
}
