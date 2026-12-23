import { storySummaryBatch } from '@/utils/chatStorySummaryBatch'
import type { ChatMessage, ChatProvider } from '@/composables/chat/chatStorageState'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

export interface AutoSummaryRequestContext {
  provider: ChatProvider
  model: string
  hostConfig: boolean
  api?: { baseUrl: string; model: string; apiKey: string }
  chatgptClientId?: string
  strataProfile?: string
  userName?: string
}

export async function runAutoSummarize(params: {
  charId: string
  completedBranchId: string
  maxMessages: number
  characterName: string
  storage: ReturnType<typeof useChatStorage>
  context: AutoSummaryRequestContext
  signal: AbortSignal
  isCurrent: () => boolean
  setLastError: (message: string) => void
  onRecoveryListener: (release: () => void) => void
  setError: (message: string, kind?: string, timeout?: number, code?: string) => void
}) {
  const { charId, completedBranchId, maxMessages, characterName, storage, context, signal, isCurrent, setLastError, onRecoveryListener, setError } = params
  const currentList = storage.messages(charId)
  // Start rolling summaries before local storage trims at 120 messages or exceeds the active budget.
  const triggerAt = Math.max(24, Math.min(maxMessages, 36))
  const { getStorySummary, requestStorySummary, queueStorySummary } = await import('@/utils/chatStorySummary')
  if (signal.aborted || !isCurrent()) return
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
    ...context,
    characterName,
    existingSummary: entry.text,
    reconcileConflict: Boolean(entry.needsReconcile),
    messages: batch.messages,
    signal,
  })
  if (signal.aborted || !isCurrent()) return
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
    if (signal.aborted || !isCurrent()) return
    const rejected = tComposablesChatLazy('autoSummaryNotSavedRetryNext')
    if (write.receipt.retired) setLastError(rejected)
    else {
      setLastError(tComposablesChatLazy('recapSaveUnconfirmed'))
      onRecoveryListener(write.receipt.onSettled(() => {
        if (isCurrent()) setLastError(write.receipt.retired ? rejected : '')
      }))
    }
    return
  }
  if (signal.aborted || !isCurrent()) return
  const confirmed = getStorySummary(charId, completedBranchId)
  if (!confirmed.autoEnabled || confirmed.text !== write.entry.text || confirmed.summarizedThroughMid !== batch.throughMid) return
  setLastError('')
  setError(tComposablesChatLazy('recapAutoUpdated'), 'info', 2500)
}

export async function runIllustrateMessage(params: {
  characterId: string
  originBranch: string
  characterName: string
  message: ChatMessage
  allMessages: ChatMessage[]
  fallbackSceneState: { location: string; outfit: string; mood: string; updatedAt: number }
  promptContext: AutoSummaryRequestContext
  storage: ReturnType<typeof useChatStorage>
  signal: AbortSignal
  report: (text: string) => void
}) {
  const { characterId, originBranch, characterName, message, allMessages, fallbackSceneState, promptContext, storage, signal, report } = params
  const index = allMessages.findIndex(item => item.mid === message.mid)
  const isLatestWindow = index < 0 || index >= allMessages.length - 2
  const targetMessage = { mid: message.mid, role: message.role, content: message.content }
  const recent = (index >= 0 ? allMessages.slice(Math.max(0, index - 4), index + 1) : [message])
    .map(({ role, content }) => ({ role, content }))
  const { extractStatusUpdate } = await import('@/utils/chatSceneState')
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
    location: location || (isLatestWindow ? fallbackSceneState.location : ''),
    outfit: outfit || (isLatestWindow ? fallbackSceneState.outfit : ''),
    mood: mood || (isLatestWindow ? fallbackSceneState.mood : ''),
    updatedAt: fallbackSceneState.updatedAt,
  }
  const { illustrateChatMessage } = await import('./chatStoryIllustration')
  signal.throwIfAborted()
  await illustrateChatMessage({
    characterId,
    branchId: originBranch,
    characterName,
    targetMessage,
    recentMessages: recent,
    sceneState,
    promptContext,
    storage,
    signal,
    report,
  })
}
