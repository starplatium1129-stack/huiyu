import { deferredChatText, type ChatUiFeedback } from './chatUiFeedback'
import { chatRoomConnectionText } from '@/i18n/chatRoomConnection'
import { IRODORI_ENGINE } from '@/application/voice/enginePolicy'
import { chatProfile } from '@/storage/chatProfile'
import { textOnlyChatProvider } from '@/config/chatProviderIdentity'
import { canRegenerateChatMessage } from '@/utils/chatStorageSchema'
import { computed, onMounted, onUnmounted, ref, shallowRef, watch, type ComputedRef, type Ref, nextTick, onScopeDispose } from 'vue'
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router'
import {
  DEFAULT_COMPANION_CHARACTER_ID,
  getCompanionCharacter,
  getCompanionCharacterConfig,
} from '@/utils/companionRegistry'
import type { CharacterConfig } from '@/config/characters'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import { useVoice } from '@/composables/useVoice'
import type { CharacterPetControls } from '@/composables/chat/useCharacterStageBridge'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { confirmAction } from '@/composables/useConfirm'
import { withChatTurn, useChatRegenerationEligibility } from './chatWindowHelpers'
import { notifyChatPlayback } from '@/storage/chatWindowState'
import type { CompanionChatSendOptions, ChatStoryAction } from '@/types/companion'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { usePolling } from '@/composables/usePolling'
import { dispatchTransition } from '@/utils/stateMachine'
import { canAdvanceChatTurn, initialChatTurnState, sameChatTurnOwner, transitionChatTurn, type ChatTurnEvent, type ChatTurnTicket } from './chatTurnState'

interface StoryActionOptions {
  storage: ReturnType<typeof useChatStorage>
  activeChar: Ref<string>
  busy: Ref<boolean>
  chatReady: Readonly<Ref<boolean>>
  regenerateMessage: (mid: string) => Promise<void>
  continueMessage: (mid: string) => Promise<void>
  stopVoice: () => void
  notice: (message: string, kind?: string) => void
  scrollBottom: () => void
}

async function editChatStory(options: StoryActionOptions, action: ChatStoryAction, context: {
  character: string
  branch: string
  current: () => boolean
  ownsOriginal: () => boolean
  acknowledge: (accepted: boolean) => boolean | void
}) {
  const { storage, activeChar, busy } = options
  const { character, branch, current, ownsOriginal, acknowledge } = context
  if (!current() || activeChar.value !== character || busy.value || !storage.refresh() || !ownsOriginal() || storage.branchId(character) !== branch) {
    acknowledge(false)
    if (current()) options.notice('当前剧情已变化，请在最新对话中重新选择。', 'info')
    return
  }
  const messages = storage.messages(character)
  if (action.kind === 'switch-branch' && action.branchId === branch) { acknowledge(true); return }
  const target = action.kind === 'switch-branch' ? undefined : messages.find(message => message.mid === action.messageId)
  if (action.kind !== 'switch-branch' && !target) { acknowledge(false); return }
  if (action.kind === 'regenerate' && (!options.chatReady.value || !canRegenerateChatMessage(messages, action.messageId))) { acknowledge(false); return }
  if (action.kind === 'continue' && (!options.chatReady.value || target !== messages.at(-1) || target!.role !== 'assistant' || !target!.content.trim())) { acknowledge(false); return }
  if (action.kind === 'edit' && !action.content.trim()) { acknowledge(false); return }
  if (action.kind === 'select-variant' && (target!.role !== 'assistant'
    || !target!.variants?.some(variant => variant.mid === action.variantId))) { acknowledge(false); return }
  if (action.kind === 'select-variant' && target!.mid === action.variantId) { acknowledge(true); return }
  if (acknowledge(true) === false) return
  options.stopVoice()
  notifyChatPlayback()
  let changed = true, forked = false
  if (action.kind === 'switch-branch') changed = storage.switchBranch(character, action.branchId)
  else if (action.kind === 'edit') changed = storage.editMessage(character, target!.mid, action.content)
  else if (action.kind === 'delete') changed = storage.deleteMessage(character, target!.mid)
  else if (action.kind === 'truncate') changed = storage.truncateFrom(character, target!.mid)
  else if (action.kind !== 'continue') {
    if (action.kind === 'fork' || target !== messages.at(-1)) {
      changed = Boolean(storage.forkBranch(character, target!.mid))
      forked = changed
    }
    if (changed && action.kind === 'select-variant') changed = storage.selectVariant(character, target!.mid, action.variantId)
  }
  if (!changed) { options.notice('剧情操作未能保存，原内容已保留，请重试。', 'warning'); return }
  await chatProfile.flush()
  if (!current() || activeChar.value !== character) return
  if (action.kind === 'regenerate') await options.regenerateMessage(target!.mid)
  else if (action.kind === 'continue') await options.continueMessage(target!.mid)
  else options.notice(
    forked ? '已另开剧情，原剧情和后续对话已保留。'
      : action.kind === 'switch-branch' ? '已切换剧情。'
        : action.kind === 'edit' ? '消息已保存。'
          : action.kind === 'delete' ? '已删除该条消息。'
            : action.kind === 'truncate' ? '已回退到该条消息之前。'
              : '已切换回复备选。',
    'info',
  )
  if (action.kind === 'regenerate' || action.kind === 'continue' || forked) { await nextTick(); if (current()) options.scrollBottom() }
}

const connectionMessage = deferredChatText(chatRoomConnectionText)

/** Story edits share the inference writer, so a running turn keeps its context. */
export function useChatStoryActions(options: StoryActionOptions) {
  const { storage, activeChar, busy } = options
  const story = shallowRef(initialChatTurnState)
  const storyBusy = computed(() => 'ticket' in story.value)
  function dispatch(event: ChatTurnEvent, effect?: () => void) {
    return dispatchTransition('chat-story', transitionChatTurn(story.value, event), next => { story.value = next }, { dev: import.meta.env?.DEV, afterCommit: effect })
  }
  const branchId = computed(() => storage.branchId(activeChar.value))
  const storyBranches = computed(() => storage.branches(activeChar.value))
  const canRegenerateMessage = useChatRegenerationEligibility(() => storage.messages(activeChar.value))
  let action: { ticket: ChatTurnTicket; controller: AbortController } | undefined
  onScopeDispose(() => {
    cancelStoryAction()
    dispatch({ type: 'dispose' }, () => { action = undefined })
  })
  function cancelStoryAction() {
    const current = action
    if (current) dispatch({ type: 'cancel', ticket: current.ticket }, () => current.controller.abort())
  }

  function handleStoryAction(command: ChatStoryAction, accepted?: (value: boolean) => boolean | void, expectedBranch = branchId.value, cancelled = () => false) {
    if (story.value.type === 'disposed' || busy.value || storyBusy.value) { accepted?.(false); return }
    const reset = chatResetRevision(), character = activeChar.value
    const currentOwner = () => ({ character, branch: storage.branchId(character),
      revision: storage.state.historiesRevisions[character] ?? storage.state.historiesRevision,
      selection: storage.state.conversations[character]?.selectionRevision ?? 0 })
    const owner = { ...currentOwner(), branch: expectedBranch }
    dispatch({ type: 'begin', owner, writable: storage.canWrite() })
    if (!('ticket' in story.value)) { accepted?.(false); return }
    const ticket = story.value.ticket, controller = new AbortController()
    action = { ticket, controller }
    // A reset can retire the queued write without rejecting its flush.
    const current = () => canAdvanceChatTurn(story.value, ticket) && !cancelled() && reset === chatResetRevision()
      && activeChar.value === character && !controller.signal.aborted
    let acknowledged = false, failed = false
    const acknowledge = (value: boolean) => { acknowledged = true; return accepted?.(value) }
    void withChatTurn(async () => {
      await editChatStory(options, command, { character, branch: expectedBranch, acknowledge, current,
        ownsOriginal: () => sameChatTurnOwner(ticket.owner, currentOwner()) })
    }, () => {
      acknowledge(false)
      if (current()) options.notice('另一个聊天窗口正在回复，请等回复结束后再切换剧情。', 'info')
    }).catch(() => {
      failed = true
      if (!acknowledged) acknowledge(false)
      if (current()) options.notice('剧情操作尚未保存，请保留当前窗口并重试。', 'warning')
    }).finally(() => {
      if (action?.ticket === ticket) dispatch({ type: failed ? 'fail' : 'finish', ticket }, () => { action = undefined })
    })
  }

  return { branchId, storyBranches, storyBusy, handleStoryAction, cancelStoryAction, canRegenerateMessage }
}

interface CharacterStageHandle {
  presentationReady?: import('@/types/desktop').CompanionReadyKind
  petControls?: CharacterPetControls
  playPetMotion?: (id: string) => void
  setPetExpression?: (id: string) => Promise<boolean>
  openSettings?: () => void
  setSpeaking: (value: boolean) => void
  setMouth: (value: number) => void
  setAudioLevel: (level: number, peak?: number) => void
  setEmotion: (emotion: string) => void
  setUserMessage: () => void
  setDesktopVisible?: (visible: boolean) => void
  setDesktopWindowBounds?: (bounds: { x: number; y: number; width: number; height: number }) => void
  setDesktopPerformanceMode?: (onBatteryPower: boolean) => void
  setGlobalPointer?: (screenX: number, screenY: number, bounds: { x: number; y: number; width: number; height: number }) => void
  releasePointerFocus?: () => void
}

export function useCharacterStageSync(options: {
  activeChar: Ref<string>
  storage: ReturnType<typeof useChatStorage>
  setError: (message: string, kind?: string, timeout?: number, code?: string) => void
}) {
  const { activeChar, storage, setError } = options
  const characterStageRef = ref<CharacterStageHandle>()
  const voiceActive = ref(false)
  const voiceStatusText = ref('')
  const playingMid = ref('')
  const isSpeaking = ref(false)
  const autoVoice = ref(storage.state.settings.autoVoice)
  const volume = ref(storage.state.settings.volume != null ? storage.state.settings.volume : 80)

  const voice = useVoice({
    enabled: () => autoVoice.value,
    onStatus: (text) => { voiceStatusText.value = text },
    onError: (message) => setError(message, 'warning'),
    onSpeaking: (speaking, mid) => {
      isSpeaking.value = speaking
      playingMid.value = speaking && mid ? mid : ''
      characterStageRef.value?.setSpeaking(speaking)
    },
    onMouth: (value) => characterStageRef.value?.setMouth(value),
    onAudioLevel: (level, peak) => characterStageRef.value?.setAudioLevel(level, peak),
    onExpression: (emotion) => characterStageRef.value?.setEmotion(emotion),
    onActivity: (active) => { voiceActive.value = active },
  })

  const currentCharacter = computed(() => {
    const config = getCompanionCharacterConfig(activeChar.value)
      || getCompanionCharacterConfig(DEFAULT_COMPANION_CHARACTER_ID)
    if (!config) throw new Error('No companion character presentation is registered')
    const catalogId = getCompanionCharacter(activeChar.value)?.catalogId
    const availability = voice.availability.value
    let resolvedVoice = config.voice
    if (catalogId) {
      const mapped = availability.voiceCatalogMap?.[catalogId]
      if (mapped) {
        resolvedVoice = mapped
      } else if (availability.voices) {
        if (Object.hasOwn(availability.voices, catalogId)) {
          resolvedVoice = catalogId
        } else if (availability.engineId !== IRODORI_ENGINE) {
          const prefixMatches = Object.keys(availability.voices).filter(id => catalogId.startsWith(`${id}_`))
          if (prefixMatches.length === 1) resolvedVoice = prefixMatches[0]
        }
      }
    }
    return resolvedVoice === config.voice ? config : { ...config, voice: resolvedVoice }
  })

  // The room can be used before chat storage finishes loading. Hydrate the
  // playback value, but never replace an edit made during that wait.
  let volumeEdited = false
  watch(() => storage.state.settings.volume, savedVolume => {
    if (volumeEdited) return
    volume.value = savedVolume
    voice.setVolume(savedVolume / 100)
  }, { immediate: true })

  function onVolumeChange() {
    volumeEdited = true
    voice.setVolume(volume.value / 100)
    storage.setVolume(volume.value)
  }

  return {
    characterStageRef,
    voiceActive,
    voiceStatusText,
    playingMid,
    isSpeaking,
    autoVoice,
    volume,
    voice,
    currentCharacter,
    onVolumeChange,
  }
}

export function useCharacterRoomLifecycle(options: {
  route: RouteLocationNormalizedLoaded
  router: Router
  storage: ReturnType<typeof useChatStorage>
  voice: ReturnType<typeof useVoice>
  characterStageRef: Ref<CharacterStageHandle | undefined>
  activeChar: Ref<string>
  currentCharacter: ComputedRef<CharacterConfig>
  busy: Ref<boolean>
  resettingChat: Ref<boolean>
  chatMutationBusy: ComputedRef<boolean>
  storyBusy: Ref<boolean>
  chatReady: ComputedRef<boolean>
  chatProvider: Ref<string>
  strataVision?: Readonly<Ref<boolean>>
  currentModel: Ref<string>
  useHostConfig: Ref<boolean>
  hostApiModel: Ref<string>
  apiConfigured: ComputedRef<boolean>
  apiModel: Ref<string>
  inputText: Ref<string>
  voiceStatusText: Ref<string>
  initialStorage: Promise<void>
  isDisposed: () => boolean
  markDisposed: () => void
  clearErrorTimer: () => void
  setError: (message: string, kind?: string, timeout?: number, code?: string) => void
  setChatStatus: (text: ChatUiFeedback, kind: string) => void
  sendMessage: (customText?: string, imageUrl?: string, sendOptions?: CompanionChatSendOptions) => Promise<void>
  abortCurrentRequest: (silent?: boolean, cancelImage?: boolean) => boolean
  stopConversation: () => boolean
  cancelStoryAction: () => void
  clearDraftInput: () => void
  resetMemoryState: () => void
  forgetSuperseded: () => void
  updateVoiceCapability: () => void
  refreshVoiceStatus: () => Promise<void>
  refreshChatStatus: () => Promise<void>
  onChatAuxStorage: (event: StorageEvent) => void
  destroyRoomSetup: () => void
  destroyConversation: () => void
}) {
  const {
    route, router, storage, voice, characterStageRef, activeChar, currentCharacter,
    busy, resettingChat, chatMutationBusy, storyBusy, chatReady, chatProvider, strataVision, currentModel,
    useHostConfig, hostApiModel, apiConfigured, apiModel, inputText, voiceStatusText,
    initialStorage, isDisposed, markDisposed, clearErrorTimer, setError, setChatStatus,
    sendMessage, abortCurrentRequest, stopConversation, cancelStoryAction, clearDraftInput,
    resetMemoryState, forgetSuperseded, updateVoiceCapability, refreshVoiceStatus,
    refreshChatStatus, onChatAuxStorage, destroyRoomSetup, destroyConversation,
  } = options

  let statusVisible = true
  let stopStatusVisibility: (() => void) | undefined
  const statusPolling = usePolling({
    intervalMs: 30_000,
    tickTimeoutMs: 12_000,
    paused: () => !statusVisible,
    tick: async () => { await Promise.all([busy.value ? undefined : refreshChatStatus(), refreshVoiceStatus()]) },
  })
  let selectionChanged = false
  let inputRevision = 0
  const confirmationController = new AbortController()

  watch(inputText, () => { inputRevision++ }, { flush: 'sync' })
  watch(currentModel, (value) => { if (value) storage.setModel(value) })
  watch(() => route.query.character, (id, _previous, cleanup) => {
    if (typeof id !== 'string') return
    if (getCompanionCharacterConfig(id)) { switchCharacter(id); return }
    let current = true
    cleanup(() => { current = false })
    void import('@/router/companionResources').then(({ loadActiveCompanion }) => loadActiveCompanion(id)).then(() => {
      if (current && !isDisposed()) switchCharacter(id)
    }).catch(() => {})
  })

  function handleSend(customText?: string | Event, imageUrl?: string, accepted?: (value: boolean) => boolean | void, sendOptions: CompanionChatSendOptions = {}) {
    if (isDisposed() || chatMutationBusy.value || storyBusy.value || !storage.canWrite()) { accepted?.(false); return }
    characterStageRef.value?.setUserMessage()
    const text = typeof customText === 'string' ? customText : undefined
    const character = activeChar.value
    let acknowledged = false
    const acknowledge = (value: boolean) => { acknowledged = true; return accepted?.(value) }
    void withChatTurn(async () => {
      if (isDisposed() || chatMutationBusy.value || activeChar.value !== character || busy.value || !storage.canWrite() || (!chatReady.value && sendOptions.action !== 'generate-from-image') || !(text ?? inputText.value).trim()) { acknowledge(false); return }
      if (textOnlyChatProvider(chatProvider.value, strataVision?.value) && (imageUrl || sendOptions.image) && sendOptions.action !== 'generate-from-image') {
        acknowledge(false)
        setError('当前聊天模型只接收文字，请用文字描述图片。', 'info')
        return
      }
      if (acknowledge(true) === false) { setError('未能接收，请检查连接。'); return }
      notifyChatPlayback()
      await sendMessage(text, imageUrl, sendOptions)
    }, () => { acknowledge(false); if (!isDisposed()) setError('另一个聊天窗口正在回复，草稿已保留。请等回复结束，或在那个窗口停止。', 'info') })
      .catch(() => { if (!acknowledged) acknowledge(false); if (!isDisposed()) setError('本次对话未能完成，请保留当前内容并重试。') })
  }

  function stopEverything() {
    cancelStoryAction()
    if (stopConversation()) voiceStatusText.value = ''
  }

  function switchCharacter(char: string) {
    const nextCharacter = getCompanionCharacterConfig(char)
    if (!nextCharacter || char === activeChar.value) return
    selectionChanged = true
    cancelStoryAction()
    if (busy.value) abortCurrentRequest(true, false)
    storage.setDraft(activeChar.value, inputText.value)
    voice.stop({ preserveMessageAudio: true, silent: true })
    storage.setActive(char)
    activeChar.value = char
    if (typeof route.query.character === 'string' && route.query.character !== char)
      void router.replace({ query: { ...route.query, character: char } })
    document.documentElement.style.setProperty('--character-accent', nextCharacter.accent)
    inputText.value = storage.draft(char)
    updateVoiceCapability()
    if (nextCharacter.voice || getCompanionCharacter(char)?.catalogId) void refreshVoiceStatus()
    setError('')
  }

  async function clearAllMemory() {
    if (isDisposed() || chatMutationBusy.value || !storage.canWrite()) return
    const confirmed = await confirmAction({
      title: '清空本机聊天内容与个人档案？',
      message: '清除所有当前及退休角色的对话、归档、事实记忆、草稿、个人称呼与备注和本会话语音缓存。保留 API 连接、凭据、外观、音量及行为偏好。已导出的文件和第三方记录不受影响。此操作无法撤销。',
      confirmLabel: '清空聊天内容',
      danger: true,
      signal: confirmationController.signal,
    })
    if (!confirmed || isDisposed() || chatMutationBusy.value) return
    resettingChat.value = true
    cancelStoryAction()
    const inputOwner = { character: activeChar.value, revision: inputRevision }
    if (busy.value) abortCurrentRequest(true)
    voice.stop({ preserveMessageAudio: false, silent: true })
    try {
      const { clearStoredChatContent } = await import('@/storage/clearStoredChatContent')
      if (isDisposed()) return
      const result = await clearStoredChatContent()
      if (isDisposed()) return
      if (activeChar.value === inputOwner.character && inputRevision === inputOwner.revision) clearDraftInput()
      storage.canWrite()
      await storage.load()
      if (isDisposed()) return
      resetMemoryState()
      forgetSuperseded()
      if (result.failed.length) setError(`部分聊天内容未清除（${result.failed.length} 项），请重试清空；已删除内容不会恢复。`, 'warning', 0)
      else setError('本机聊天内容与个人档案已清空；连接和偏好已保留。', 'info', 5000)
    } catch {
      if (!isDisposed()) setError('清空未完成，存储不可写或数据版本不兼容；请排除问题后重试。', 'warning', 0)
    } finally { resettingChat.value = false }
  }

  onMounted(async () => {
    window.addEventListener('storage', onChatAuxStorage)
    await initialStorage
    if (isDisposed()) return
    if (!selectionChanged && !busy.value && !inputText.value) {
      const selected = typeof route.query.character === 'string' ? route.query.character : storage.state.active
      if (getCompanionCharacterConfig(selected)) {
        activeChar.value = selected
        if (storage.state.active !== selected) storage.setActive(selected)
      }
      inputText.value = storage.draft(activeChar.value)
    }
    document.documentElement.style.setProperty('--character-accent', currentCharacter.value.accent)
    if (chatProvider.value === 'api') {
      if (useHostConfig.value) {
        setChatStatus(connectionMessage('hostConfig', { value: hostApiModel.value || 'API' }), 'online')
      } else {
        setChatStatus(
          apiConfigured.value ? connectionMessage('customApi', { apiModel: apiModel.value }) : connectionMessage('awaitingApi'),
          apiConfigured.value ? 'online' : '',
        )
      }
    }
    stopStatusVisibility = observeWindowVisibility(value => { statusVisible = value; statusPolling.sync() })
    statusPolling.start()
  })

  onUnmounted(() => {
    markDisposed()
    confirmationController.abort()
    window.removeEventListener('storage', onChatAuxStorage)
    stopStatusVisibility?.()
    statusPolling.stop()
    destroyRoomSetup()
    clearErrorTimer()
    destroyConversation()
    voice.destroy()
  })

  return {
    handleSend,
    stopEverything,
    switchCharacter,
    clearAllMemory,
  }
}
