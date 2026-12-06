import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ChatSceneState } from '@/utils/chatSceneState'
import type { CompanionChatImage } from '@/types/companion'
import type { ChatMessage } from '@/composables/chat/chatStorageState'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import type { useChatRpSettings, useChatSceneState } from '@/composables/chat/useChatRpSettings'
import type { useChatProvider } from '@/composables/chat/useChatProvider'

const EMOTION_VISUAL: Record<string, string> = {
  happy: 'warm happy smile, bright expressive eyes',
  gentle: 'soft affectionate smile, gentle relaxed gaze',
  shy: 'blushing cheeks, shy flustered expression',
  serious: 'focused serious expression, steady gaze',
  sad: 'melancholic downcast expression, vulnerable eyes',
  neutral: 'calm natural expression',
}

function buildIllustrationPrompt(args: {
  appearanceTags?: string
  emotion: string
  sceneState?: ChatSceneState
  contextHint?: string
}): string {
  const parts: string[] = ['cinematic anime cg illustration, expressive lighting, detailed background']
  if (args.appearanceTags?.trim()) parts.push(args.appearanceTags.trim())
  parts.push(EMOTION_VISUAL[args.emotion] || EMOTION_VISUAL.neutral)
  if (args.sceneState?.mood) parts.push(`atmosphere matching ${args.sceneState.mood}`)
  if (args.contextHint) parts.push(args.contextHint.slice(0, 180))
  return parts.join(', ')
}

/** Heavy image generation & sprite modules stay dynamically imported to keep ChatView's static closure lean. */
async function illustrateChatMessage(options: {
  characterId: string
  branchId: string
  characterName: string
  targetMessage: Pick<ChatMessage, 'mid' | 'content'>
  recentMessages: readonly Pick<ChatMessage, 'content'>[]
  sceneState?: ChatSceneState
  storage: {
    save(): boolean | undefined
    attachMessageImage(char: string, branch: string, mid: string, image: CompanionChatImage): boolean
  }
  signal: AbortSignal
  report?: (message: string) => void
}): Promise<CompanionChatImage> {
  const { characterId, branchId, characterName, targetMessage, recentMessages, sceneState, storage, signal, report } = options
  const [
    { inferEmotion },
    { stripChatMarkupForSpeech },
    { getCompanionCharacter },
    { getCardSpriteRecord },
    { extractStatusUpdate },
    { generateCompanionImage },
    { retainCompanionImageMessage },
  ] = await Promise.all([
    import('@/utils/stream'),
    import('@/utils/chatMessageFormat'),
    import('@/utils/companionRegistry'),
    import('@/utils/chatCardSprites'),
    import('@/utils/chatSceneState'),
    import('./companionImageGeneration'),
    import('./companionChatTools'),
  ])
  signal.throwIfAborted()
  const companion = getCompanionCharacter(characterId)
  const catalogId = companion?.catalogId
  const isStudio = characterId === 'nene' || characterId === 'natsume'
  const drawCharacter = isStudio ? characterId : catalogId || characterId
  const unbound = !isStudio && !catalogId

  const spriteRecord = characterId.startsWith('card-') ? getCardSpriteRecord(characterId) : undefined
  if (unbound && !spriteRecord?.appearanceTags) {
    throw new Error('这张未绑定的角色卡还没有外观标签，请先在「表情差分」中反推或填写英文外观特征，再生成剧情插画。')
  }

  const cleanText = stripChatMarkupForSpeech(targetMessage.content).slice(0, 260)
  const statusHint = extractStatusUpdate(targetMessage.content)
  const emotion = statusHint?.mood || inferEmotion(cleanText, characterId)
  const recentSummary = recentMessages
    .slice(-3)
    .map(m => stripChatMarkupForSpeech(m.content).slice(0, 90))
    .filter(Boolean)
    .join(' / ')

  const sceneLines = [
    sceneState?.location ? `地点：${sceneState.location}` : '',
    sceneState?.outfit ? `穿着：${sceneState.outfit}` : '',
    recentSummary || cleanText,
  ].filter(Boolean)

  const visualDescription = buildIllustrationPrompt({
    appearanceTags: spriteRecord?.appearanceTags,
    emotion,
    sceneState,
    contextHint: cleanText,
  })

  report?.('正在为这段剧情绘制插画…')
  const result = await generateCompanionImage(
    {
      character: drawCharacter,
      description: `${characterName} 剧情插画：${sceneLines.join('；')}`.slice(0, 1200),
      visualDescription,
      allowUnbound: unbound,
    },
    {
      character: characterId,
      signal,
      report,
    },
  )

  const image: CompanionChatImage = {
    path: result.resultPath,
    name: `${characterName} · 剧情插画`,
    taskId: result.taskId,
    ...(result.imageId ? { imageId: result.imageId } : {}),
    ...(result.artworkId ? { artworkId: result.artworkId } : {}),
  }

  signal.throwIfAborted()
  if (!storage.attachMessageImage(characterId, branchId, targetMessage.mid, image)) {
    throw new Error('插画已生成，但未能写入该条消息记录，请到作品册查看。')
  }
  await retainCompanionImageMessage(storage, result.taskId)
  return image
}

type ChatProviderKind = ReturnType<typeof useChatProvider>['chatProvider']['value']
type ChatSceneStateEntry = ReturnType<ReturnType<typeof useChatSceneState>['getSceneState']>

export async function buildChatExtraPayload(charId: string, activeBranchId: string) {
  const [{ collectActiveLorebookPayload }, { getStorySummary }, { resolvePersonaForCharacter, toChatUserProfile }] = await Promise.all([
    import('@/utils/chatLorebooks'),
    import('@/utils/chatStorySummary'),
    import('@/utils/chatUserPersonas'),
  ])
  const lorebooks = collectActiveLorebookPayload(charId)
  const storySummary = getStorySummary(charId, activeBranchId).text
  const persona = toChatUserProfile(resolvePersonaForCharacter(charId))
  return {
    ...(lorebooks ? { lorebooks } : {}),
    ...(storySummary ? { storySummary } : {}),
    userProfile: persona,
  }
}

export interface UseChatAutoSummaryOptions {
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
    userName: userProfile.value.callName || '用户',
    messages: currentMessages.value.map(m => ({ mid: m.mid, role: m.role, content: m.content })),
  }))

  let autoSummarizeAbort: AbortController | null = null
  function cancelAutoSummary() {
    autoSummarizeAbort?.abort()
    autoSummarizeAbort = null
  }
  watch([activeChar, branchId], cancelAutoSummary, { flush: 'sync' })
  onBeforeUnmount(cancelAutoSummary)

  async function maybeAutoSummarize(charId: string, completedBranchId: string) {
    const isCurrent = () => activeChar.value === charId && branchId.value === completedBranchId
    if (autoSummarizeAbort || chatProvider.value === 'muse' || !isCurrent()) return
    const maxMessages = rpSettings.rpState.value.contextBudget.maxMessages
    if (storage.messages(charId).length <= maxMessages) return
    const controller = new AbortController()
    autoSummarizeAbort = controller
    try {
      const { getStorySummary, requestStorySummary, saveStorySummary } = await import('@/utils/chatStorySummary')
      if (controller.signal.aborted || !isCurrent()) return
      const entry = getStorySummary(charId, completedBranchId)
      if (!entry.autoEnabled) return
      const msgs = storage.messages(charId)
      const prevIdx = entry.summarizedThroughMid ? msgs.findIndex(m => m.mid === entry.summarizedThroughMid) : -1
      const keepRecent = Math.min(8, Math.floor(maxMessages / 2))
      const summarizeEnd = msgs.length - keepRecent
      if (summarizeEnd <= prevIdx + 9) return
      const slice = msgs.slice(Math.max(0, prevIdx + 1), summarizeEnd)
      const summary = await requestStorySummary({
        ...memorySummaryContext.value,
        characterName: currentCharacter.value.name,
        existingSummary: entry.text,
        messages: slice.map(m => ({ role: m.role, content: m.content })),
        signal: controller.signal,
      })
      if (controller.signal.aborted || !isCurrent()) return
      saveStorySummary(charId, completedBranchId, {
        text: summary,
        summarizedThroughMid: slice.at(-1)?.mid || entry.summarizedThroughMid,
      })
      setError('已自动滚动更新前情提要。', 'info', 2500)
    } catch {
      /* Silent background task: failures never disrupt active chatting. */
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
    const sceneState = { ...currentSceneState.value }
    const targetMessage = { mid: message.mid, content: message.content }
    const index = currentMessages.value.findIndex(item => item.mid === message.mid)
    const recent = (index >= 0 ? currentMessages.value.slice(Math.max(0, index - 2), index + 1) : [message])
      .map(({ content }) => ({ content }))
    const originIsVisible = () => activeChar.value === characterId && branchId.value === originBranch
    const controller = new AbortController()
    illustrateController = controller
    illustration.value = { branch: originBranch, mid: message.mid, status: '正在构思并绘制剧情插画…' }
    try {
      await illustrateChatMessage({
        characterId,
        branchId: originBranch,
        characterName,
        targetMessage,
        recentMessages: recent,
        sceneState,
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
    maybeAutoSummarize,
    illustratingMid,
    illustrateStatus,
    cancelIllustration,
    illustrateMessage,
  }
}
