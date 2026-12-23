import { abortableTask } from '@/utils/abortableTask'
import { parseCompanionChatImages } from '@/utils/chatStorageSchema'
import { describeCompanionToolCall, isReadOnlyCompanionTool, summarizeCompanionToolResult } from './chatToolPresentation'
import type { CompanionToolContext } from './companionChatTools'
import type { CompanionToolResult as ToolCallResult } from './executeCompanionTool'
import type { ChatToolTraceEntry } from './chatStorageState'
import type { createChatTurnConnection } from './chatTurnConnection'
import type { ChatConnectionSnapshot, ChatConversationOptions, ChatTurn, PendingToolCall, TurnSpeechState, VoiceTurnMeta } from './chatTurnTypes'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

export const MAX_TOOL_ROUNDS = 4

export async function submitMuseDrawing(params: {
  drawing: Record<string, unknown>
  connection: ChatConnectionSnapshot
  connectionMatches: ReturnType<typeof createChatTurnConnection>['connectionMatches']
  options: ChatConversationOptions
  toolContext: CompanionToolContext
  report: (message: string) => void
  checkCurrent: () => void
  canPresent: () => boolean
}) {
  const { drawing, connection, connectionMatches, options, toolContext, report, checkCurrent, canPresent } = params
  try {
    const { generateCompanionDrawingBatch } = await import('./companionDrawingBatch')
    checkCurrent()
    if (!connectionMatches(connection) || !options.companionTools.value) throw new Error(tComposablesChatLazy('roomToolsOrConnChanged'))
    report(tComposablesChatLazy('submittingDrawing'))
    const batch = await generateCompanionDrawingBatch({ ...drawing, action: 'generate' }, toolContext, { background: true })
    checkCurrent()
    if (batch.output && canPresent()) options.onError(batch.output, 'info')
  } catch (error) {
    checkCurrent()
    if (canPresent()) options.onError(tComposablesChatLazy('drawingSubmitUnconfirmed', { detail: error instanceof Error ? error.message : tComposablesChatLazy('pleaseRetryLater') }))
  }
}

export async function executeChatToolRound(params: {
  toolCalls: PendingToolCall[]
  roundReasoning: string
  searchEnabled: boolean
  toolsEnabled: boolean
  roundMessages: Array<Record<string, unknown>>
  controller: AbortController
  turn: ChatTurn
  options: ChatConversationOptions
  toolContext: CompanionToolContext
  usedTools: Set<string>
  drawingResults: Map<string, ToolCallResult>
  streamedSpeech: boolean
  speechState: TurnSpeechState
  voiceTurn: VoiceTurnMeta
  report: (message: string) => void
  checkCurrent: () => void
  canPresent: () => boolean
}): Promise<boolean> {
  const {
    toolCalls, roundReasoning, searchEnabled, toolsEnabled, roundMessages,
    controller, turn, options, toolContext, usedTools, drawingResults,
    streamedSpeech, speechState, voiceTurn, report, checkCurrent, canPresent,
  } = params
  if (toolCalls.some(call => call.name === 'search_web' ? !searchEnabled : !toolsEnabled)) {
    throw new Error(tComposablesChatLazy('requestedToolDisabled'))
  }
  roundMessages.push({
    role: 'assistant',
    content: '',
    ...(roundReasoning ? { reasoning_content: roundReasoning.slice(0, 20000) } : {}),
    tool_calls: toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
      ...(call.thoughtSignature ? { extra_content: { google: { thought_signature: call.thoughtSignature } } } : {}),
    })),
  })
  const { executeSerializedCompanionChatTool, appendCompanionImages, retainCompanionImageMessage } = await abortableTask(
    () => import('./companionChatTools'),
    controller.signal,
  )
  const traceEntries: ChatToolTraceEntry[] = toolCalls.map(call => {
    const described = describeCompanionToolCall(call.name, call.arguments)
    return {
      id: call.id,
      name: call.name,
      label: described.label,
      ...(described.detail ? { detail: described.detail } : {}),
      status: 'running',
    }
  })
  const pushTrace = () => {
    const existing = turn.assistant.toolTrace || []
    const byId = new Map(existing.map(item => [item.id, item]))
    for (const entry of traceEntries) byId.set(entry.id, { ...entry })
    turn.assistant.toolTrace = [...byId.values()].slice(-16)
  }
  pushTrace()

  const runCall = async (call: PendingToolCall, entry: ChatToolTraceEntry): Promise<ToolCallResult> => {
    const started = performance.now()
    let result: ToolCallResult
    try {
      result = await executeSerializedCompanionChatTool(call, toolContext, drawingResults)
    } catch (error) {
      if (controller.signal.aborted) throw error
      result = { ok: false, output: error instanceof Error ? error.message : String(error) }
    }
    entry.status = result.ok ? 'ok' : 'error'
    entry.durationMs = Math.max(0, Math.round(performance.now() - started))
    entry.summary = summarizeCompanionToolResult(call.name, result)
    pushTrace()
    return result
  }

  for (const call of toolCalls) {
    if (call.name !== 'search_web' && !options.companionTools.value) throw new Error(tComposablesChatLazy('roomToolsClosedStopped'))
  }

  const parallelReadOnly = toolCalls.length > 1 && toolCalls.every(call => isReadOnlyCompanionTool(call.name))
  let results: ToolCallResult[]
  if (parallelReadOnly) {
    report(tComposablesChatLazy('runningParallelQueries', { count: toolCalls.length }))
    results = await Promise.all(toolCalls.map((call, idx) => runCall(call, traceEntries[idx]!)))
  } else {
    results = []
    for (let idx = 0; idx < toolCalls.length; idx++) {
      checkCurrent()
      const call = toolCalls[idx]!
      const entry = traceEntries[idx]!
      if (call.name !== 'search_web' && !options.companionTools.value) throw new Error(tComposablesChatLazy('roomToolsClosedStopped'))
      report(entry.detail ? tComposablesChatLazy('runningToolWithDetail', { label: entry.label, detail: entry.detail }) : tComposablesChatLazy('runningToolPlain', { label: entry.label }))
      results.push(await runCall(call, entry))
    }
  }

  let nextVisionRound = false
  for (let idx = 0; idx < toolCalls.length; idx++) {
    checkCurrent()
    const call = toolCalls[idx]!
    const result = results[idx]!
    if (call.name !== 'search_web') usedTools.add(call.name)
    const images = parseCompanionChatImages(result.images ?? (result.image ? [result.image] : []))
    if (images.length && appendCompanionImages(turn, images) && !turn.assistant.content.trim() && !turn.assistant.drawingBatchId) {
      turn.assistant.content = result.output
    }
    if (images.length || result.drawingBatchId) {
      await retainCompanionImageMessage(options.storage.saveMessages(turn.characterId), {
        characterId: turn.characterId, branch: turn.branch, checkCurrent, images,
        taskId: result.image?.taskId, batchId: result.drawingBatchId,
      })
      checkCurrent()
    }
    roundMessages.push({ role: 'tool', tool_call_id: call.id, content: call.name === 'search_web' ? result.output : result.output.slice(0, 60000) })
    // 图片结果继续使用本次选定的 API 进行视觉理解。
    if (['read_image', 'capture_screen'].includes(call.name) && result.ok && result.imageDataUrl) {
      roundMessages.push({
        role: 'user',
        content: [
          // i18n-ignore: LLM tool-result image instruction sent to model, not shown in UI
        { type: 'text', text: `（这是 ${call.name} 返回的图片，请结合它回答）` },
          { type: 'image_url', image_url: { url: result.imageDataUrl } },
        ],
      })
      nextVisionRound = true
    }
  }
  if (canPresent()) options.onToolActivity?.(null)
  if (options.nearBottom()) options.scrollBottom()
  // Advance past intermediate tool-round text so later rounds never fall back
  // and speak prelude Chinese before final Japanese dialogue.
  speechState.spokenThrough = turn.assistant.content.length
  if (streamedSpeech) {
    speechState.spokenJapanese = false
    options.voice.startTurn(voiceTurn)
  }
  return nextVisionRound
}
