import type { ChatHistoryWrite } from '@/storage/chatHistorySource'
import type { ChatSceneState } from '@/utils/chatSceneState'
import type { CompanionChatImage } from '@/types/companion'
import type { ChatMessage, ChatProvider } from '@/composables/chat/chatStorageState'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { plainEnglish } from '@/utils/promptCompiler'

const EMOTION_VISUAL: Record<string, string> = {
  happy: 'warm happy smile, bright expressive eyes',
  gentle: 'soft affectionate smile, gentle relaxed gaze',
  shy: 'blushing cheeks, shy flustered expression',
  serious: 'focused serious expression, steady gaze',
  sad: 'melancholic downcast expression, vulnerable eyes',
  neutral: 'calm natural expression',
}

interface IllustratePromptContext {
  provider: ChatProvider
  model?: string
  hostConfig?: boolean
  api?: { baseUrl: string; model: string; apiKey: string }
  chatgptClientId?: string
  strataProfile?: string
  userName?: string
}

function normalizeAsciiSegment(value: string): string {
  return value
    .replace(/[“”「」『』]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[—–―]/g, '-')
    .replace(/…/g, '...')
    .replace(/[，、]/g, ', ')
    .replace(/。/g, '. ')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/,+/g, ',')
    .replace(/^[,;\s]+|[,;\s]+$/g, '')
    .trim()
}

async function requestEnglishVisualPrompt(args: {
  characterName: string
  targetText: string
  recentMessages: readonly Pick<ChatMessage, 'role' | 'content'>[]
  sceneState?: ChatSceneState
  appearanceTags?: string
  promptContext?: IllustratePromptContext
  signal: AbortSignal
}): Promise<string> {
  const ctx = args.promptContext
  const response = await runtimeFetch('/api/chat/illustrate-prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: ctx && ctx.provider !== 'muse' ? ctx.provider : undefined,
      model: ctx?.model || undefined,
      hostConfig: ctx?.hostConfig || undefined,
      api: ctx?.api,
      chatgptClientId: ctx?.chatgptClientId || undefined,
      strataProfile: ctx?.strataProfile || undefined,
      characterName: args.characterName,
      userName: ctx?.userName || '用户',
      targetText: args.targetText,
      appearanceTags: args.appearanceTags || '',
      sceneState: args.sceneState
        ? {
            location: args.sceneState.location || '',
            outfit: args.sceneState.outfit || '',
            mood: args.sceneState.mood || '',
          }
        : undefined,
      messages: args.recentMessages.map(item => ({
        role: item.role,
        content: item.content.slice(0, 400),
      })),
    }),
    signal: args.signal,
  })
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null
  if (!response.ok || payload?.ok !== true || typeof payload.visualDescription !== 'string') {
    const msg = typeof payload?.msg === 'string' && payload.msg
      ? payload.msg
      : typeof payload?.error === 'string' && payload.error
        ? payload.error
        : `英文画面描述构思失败（HTTP ${response.status}）`
    throw new Error(msg)
  }
  const visual = normalizeAsciiSegment(payload.visualDescription)
  if (!visual || !plainEnglish(visual)) {
    throw new Error('聊天模型未返回有效的英文画面描述，请重试或切换可用聊天模型。')
  }
  return visual
}

function composeVisualDescription(args: {
  appearanceTags?: string
  sceneVisual: string
  emotion: string
}): string {
  const parts: string[] = ['cinematic anime cg illustration']
  const asciiAppearance = args.appearanceTags ? normalizeAsciiSegment(args.appearanceTags) : ''
  if (asciiAppearance && plainEnglish(asciiAppearance)) parts.push(asciiAppearance)
  parts.push(args.sceneVisual)
  if (!/\b(?:smile|blush|gaze|expression|tears|eyes|frown|relaxed|happy|shy|serious|sad)\b/i.test(args.sceneVisual)) {
    parts.push(EMOTION_VISUAL[args.emotion] || EMOTION_VISUAL.neutral)
  }
  return parts.join(', ').slice(0, 1800)
}

/** Heavy image generation & sprite modules stay dynamically imported to keep ChatView's static closure lean. */
export async function illustrateChatMessage(options: {
  characterId: string
  branchId: string
  characterName: string
  targetMessage: Pick<ChatMessage, 'mid' | 'content'> & { role?: ChatMessage['role'] }
  recentMessages: readonly Pick<ChatMessage, 'role' | 'content'>[]
  sceneState?: ChatSceneState
  promptContext?: IllustratePromptContext
  storage: {
    attachMessageImage(char: string, branch: string, mid: string, image: CompanionChatImage): ChatHistoryWrite | undefined
  }
  signal: AbortSignal
  report?: (message: string) => void
}): Promise<CompanionChatImage> {
  const { characterId, branchId, characterName, targetMessage, recentMessages, sceneState, promptContext, storage, signal, report } = options
  signal.throwIfAborted()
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

  const cleanText = stripChatMarkupForSpeech(targetMessage.content).slice(0, 600)
  const statusHint = extractStatusUpdate(targetMessage.content)
  const emotion = statusHint?.mood || sceneState?.mood || inferEmotion(cleanText, characterId)
  const cleanRecent = recentMessages.map(item => ({
    role: item.role,
    content: stripChatMarkupForSpeech(item.content).slice(0, 400),
  })).filter(item => item.content)

  const recentSummary = cleanRecent
    .slice(-3)
    .map(m => m.content.slice(0, 90))
    .join(' / ')

  const effectiveScene: ChatSceneState = {
    location: statusHint?.location || sceneState?.location || '',
    outfit: statusHint?.outfit || sceneState?.outfit || '',
    mood: emotion,
    updatedAt: sceneState?.updatedAt || 0,
  }

  const sceneLines = [
    effectiveScene.location ? `地点：${effectiveScene.location}` : '',
    effectiveScene.outfit ? `穿着：${effectiveScene.outfit}` : '',
    recentSummary || cleanText,
  ].filter(Boolean)

  report?.('正在提取剧情画面并转换为英文视觉描述…')
  let sceneVisual = ''
  const rawAlreadyAscii = Boolean(
    cleanText
    && plainEnglish(cleanText)
    && (!effectiveScene.location || plainEnglish(effectiveScene.location))
    && (!effectiveScene.outfit || plainEnglish(effectiveScene.outfit)),
  )
  try {
    sceneVisual = await requestEnglishVisualPrompt({
      characterName,
      targetText: cleanText,
      recentMessages: cleanRecent,
      sceneState: effectiveScene,
      appearanceTags: unbound ? spriteRecord?.appearanceTags : undefined,
      promptContext,
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw error
    if (rawAlreadyAscii) {
      sceneVisual = normalizeAsciiSegment([
        effectiveScene.outfit,
        effectiveScene.location,
        cleanText.slice(0, 260),
      ].filter(Boolean).join(', '))
    } else {
      const reason = error instanceof Error && error.message ? error.message : '当前聊天模型暂不可用'
      throw new Error(`无法将这段中文剧情转换为英文画面描述：${reason}。请确认聊天模型（API / ChatGPT / 本地模型）已连接后再试。`)
    }
  }

  const visualDescription = composeVisualDescription({
    appearanceTags: unbound ? spriteRecord?.appearanceTags : undefined,
    sceneVisual,
    emotion,
  })
  if (!plainEnglish(visualDescription)) {
    throw new Error('未能整理出纯英文画面描述，请检查聊天模型连接或角色卡外观标签后重试。')
  }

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
  const written = storage.attachMessageImage(characterId, branchId, targetMessage.mid, image)
  if (!written) {
    throw new Error('插画已生成，但未能写入该条消息记录，请到作品册查看。')
  }
  await retainCompanionImageMessage(written, {
    characterId, branch: branchId, targetMid: targetMessage.mid, checkCurrent: () => signal.throwIfAborted(),
    taskId: result.taskId, images: [image],
  })
  return image
}
