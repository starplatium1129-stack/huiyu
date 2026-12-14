import { storySummaryBatch } from '@/utils/chatStorySummaryBatch'
import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ChatMessage } from '@/composables/chat/chatStorageState'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import type { useChatRpSettings, useChatSceneState } from '@/composables/chat/useChatRpSettings'
import type { useChatProvider } from '@/composables/chat/useChatProvider'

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
    userName: userProfile.value.callName || '用户',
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
    const maxMessages = rpSettings.rpState.value.contextBudget.maxMessages
    const currentList = storage.messages(charId)
    // Start rolling summaries before local storage trims at 120 messages or exceeds the active budget.
    const triggerAt = Math.max(24, Math.min(maxMessages, 36))
    const controller = new AbortController()
    autoSummarizeAbort = controller
    try {
      const { getStorySummary, requestStorySummary, queueStorySummary } = await import('@/utils/chatStorySummary')
      if (controller.signal.aborted || !isCurrent()) return
      const entry = getStorySummary(charId, completedBranchId)
      if (!entry.autoEnabled) return
      if (!entry.needsReconcile && currentList.length < triggerAt) return
      const msgs = storage.messages(charId)
      const prevIdx = entry.summarizedThroughMid ? msgs.findIndex(m => m.mid === entry.summarizedThroughMid) : -1
      const keepRecent = Math.min(16, Math.max(8, Math.floor(maxMessages * 0.35)))
      const summarizeEnd = msgs.length - keepRecent
      if (summarizeEnd <= 0) return
      if (!entry.needsReconcile && summarizeEnd <= prevIdx + 9) return
      const batch = storySummaryBatch(msgs, entry.summarizedThroughMid, summarizeEnd)
      if (!batch.throughMid) return
      const summary = await requestStorySummary({
        ...memorySummaryContext.value,
        characterName: currentCharacter.value.name,
        existingSummary: entry.text,
        reconcileConflict: Boolean(entry.needsReconcile),
        messages: batch.messages,
        signal: controller.signal,
      })
      if (controller.signal.aborted || !isCurrent()) return
      const latest = getStorySummary(charId, completedBranchId)
      if (!latest.autoEnabled || latest.text !== entry.text || latest.summarizedThroughMid !== entry.summarizedThroughMid) return
      const write = queueStorySummary(charId, completedBranchId, {
        text: summary,
        summarizedThroughMid: batch.throughMid,
        coverageVerified: true,
        needsReconcile: undefined,
      })
      try {
        await write.receipt.confirm()
      } catch {
        if (controller.signal.aborted || !isCurrent()) return
        const rejected = '本机未保存本次自动摘要，下次对话后将重试。'
        if (write.receipt.retired) lastAutoSummaryError.value = rejected
        else {
          lastAutoSummaryError.value = '前情提要保存尚未确认，请检查本机资料保存状态。'
          stopRecovery = write.receipt.onSettled(() => {
            stopRecovery = undefined
            if (isCurrent()) lastAutoSummaryError.value = write.receipt.retired ? rejected : ''
          })
        }
        return
      }
      if (controller.signal.aborted || !isCurrent()) return
      const confirmed = getStorySummary(charId, completedBranchId)
      if (!confirmed.autoEnabled || confirmed.text !== write.entry.text || confirmed.summarizedThroughMid !== batch.throughMid) return
      lastAutoSummaryError.value = ''
      setError('已自动滚动更新前情提要。', 'info', 2500)
    } catch (error) {
      if (!controller.signal.aborted && isCurrent()) {
        lastAutoSummaryError.value = error instanceof Error ? error.message : '自动摘要暂未成功，下次对话后将重试。'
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
    return task.branch === branchId.value ? task.status : '正在为另一剧情分支绘制插画…'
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
    const index = allMessages.findIndex(item => item.mid === message.mid)
    const isLatestWindow = index < 0 || index >= allMessages.length - 2
    const targetMessage = { mid: message.mid, role: message.role, content: message.content }
    const recent = (index >= 0 ? allMessages.slice(Math.max(0, index - 4), index + 1) : [message])
      .map(({ role, content }) => ({ role, content }))
    const { extractStatusUpdate } = await import('@/utils/chatSceneState')
    // Reconstruct the scene state as it existed at the selected historical message instead of leaking later changes.
    let location = ''
    let outfit = ''
    let mood = ''
    const scanEnd = index >= 0 ? index : allMessages.length - 1
    for (let i = 0; i <= scanEnd; i++) {
      const status = extractStatusUpdate(allMessages[i]?.content || '')
      if (!status) continue
      if (status.location) location = status.location
      if (status.outfit) outfit = status.outfit
      if (status.mood) mood = status.mood
    }
    const sceneState = {
      location: location || (isLatestWindow ? currentSceneState.value.location : ''),
      outfit: outfit || (isLatestWindow ? currentSceneState.value.outfit : ''),
      mood: mood || (isLatestWindow ? currentSceneState.value.mood : ''),
      updatedAt: currentSceneState.value.updatedAt,
    }
    const promptContext = {
      provider: memorySummaryContext.value.provider,
      model: memorySummaryContext.value.model,
      hostConfig: memorySummaryContext.value.hostConfig,
      api: memorySummaryContext.value.api,
      chatgptClientId: memorySummaryContext.value.chatgptClientId,
      strataProfile: memorySummaryContext.value.strataProfile,
      userName: memorySummaryContext.value.userName,
    }
    const originIsVisible = () => activeChar.value === characterId && branchId.value === originBranch
    const controller = new AbortController()
    illustrateController = controller
    illustration.value = { branch: originBranch, mid: message.mid, status: '正在理解剧情并构思英文画面描述…' }
    try {
      const { illustrateChatMessage } = await import('./chatStoryIllustration')
      controller.signal.throwIfAborted()
      await illustrateChatMessage({
        characterId,
        branchId: originBranch,
        characterName,
        targetMessage,
        recentMessages: recent,
        sceneState,
        promptContext,
        storage,
        signal: controller.signal,
        report: text => { if (illustrateController === controller && illustration.value) illustration.value.status = text },
      })
      if (illustrateController === controller && originIsVisible()) setError('剧情插画已生成并附在消息下方。', 'info', 3500)
    } catch (error) {
      if (illustrateController === controller && !controller.signal.aborted && originIsVisible()) {
        setError(error instanceof Error ? error.message : '剧情插画生成失败，请重试。', 'warning', 6000)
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
