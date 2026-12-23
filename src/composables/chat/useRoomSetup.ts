import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { IRODORI_ENGINE, irodoriRuntimeReady } from '@/application/voice/enginePolicy'
import { usePolling } from '@/composables/usePolling'
import type { useVoice } from '@/composables/useVoice'
import type { CharacterConfig } from '@/config/characters'
import { tComposablesChat } from '@/i18n/composablesChat'

interface UseRoomSetupOptions {
  chatProvider: Ref<string>
  chatReady: Ref<boolean>
  apiConfigured: Ref<boolean>
  ollamaOnline: Ref<boolean>
  autoVoice: Ref<boolean>
  currentCharacter: ComputedRef<CharacterConfig>
  voice: ReturnType<typeof useVoice>
  refreshChatStatus: () => Promise<void>
  setError: (message: string, kind?: string, timeout?: number) => void
  isDisposed: () => boolean
}

/** Owns background room preparation, mode switching, and voice readiness verification. */
export function useRoomSetup(options: UseRoomSetupOptions) {
  const {
    chatProvider,
    apiConfigured,
    ollamaOnline,
    autoVoice,
    currentCharacter,
    voice,
    refreshChatStatus,
    setError,
    isDisposed,
  } = options

  const voiceCapabilityState = ref('offline')
  const voiceCapabilityText = ref(tComposablesChat('checkingVoice'))
  const showVoiceRecovery = ref(false)

  function updateVoiceCapability() {
    const voiceId = currentCharacter.value.voice
    const engineId = voice.availability.value.engineId
    if (!voiceId) {
      voiceCapabilityText.value = tComposablesChat('voiceTextChat')
      voiceCapabilityState.value = 'text-only'
      showVoiceRecovery.value = false
    } else if (engineId === 'off') {
      voiceCapabilityText.value = tComposablesChat('voiceOff')
      voiceCapabilityState.value = 'text-only'
      showVoiceRecovery.value = true
    } else if (engineId === 'system') {
      const ok = voice.readyFor(voiceId)
      voiceCapabilityText.value = ok ? tComposablesChat('systemTtsReady') : tComposablesChat('systemTtsUnsupported')
      voiceCapabilityState.value = ok ? 'ready' : 'warning'
      showVoiceRecovery.value = !ok
    } else if (engineId === 'openai-tts') {
      const ok = voice.readyFor(voiceId)
      voiceCapabilityText.value = ok ? tComposablesChat('cloudVoiceReady') : tComposablesChat('cloudVoiceUnconfigured')
      voiceCapabilityState.value = ok ? 'ready' : 'warning'
      showVoiceRecovery.value = !ok
    } else if (engineId === IRODORI_ENGINE) {
      const ok = voice.readyFor(voiceId)
      const verified = voice.availability.value.online && irodoriRuntimeReady(voice.availability.value.irodori)
      voiceCapabilityText.value = ok
        ? (verified ? tComposablesChat('irodoriJaReady') : tComposablesChat('irodoriJaOnDemand'))
        : verified ? tComposablesChat('irodoriVoiceNotEnabled') : tComposablesChat('irodoriPendingCheck')
      voiceCapabilityState.value = ok && verified ? 'ready' : ok || verified ? 'warning' : 'offline'
      showVoiceRecovery.value = !ok
    } else if (voice.readyFor(voiceId)) {
      voiceCapabilityText.value = voice.availability.value.online ? tComposablesChat('aiVoiceReady') : tComposablesChat('aiVoiceOnDemand')
      voiceCapabilityState.value = voice.availability.value.online ? 'ready' : 'warning'
      showVoiceRecovery.value = false
    } else if (voice.availability.value.online || voice.availability.value.available) {
      voiceCapabilityText.value = tComposablesChat('voiceUnconfigured')
      voiceCapabilityState.value = 'warning'
      showVoiceRecovery.value = true
    } else {
      voiceCapabilityText.value = tComposablesChat('voiceNotStarted')
      voiceCapabilityState.value = 'offline'
      showVoiceRecovery.value = true
    }
  }

  const preparingRoom = ref(false)
  const roomSetupText = ref(tComposablesChat('roomSetupDefaultText'))

  const setupTitle = computed(() => {
    if (preparingRoom.value) return tComposablesChat('preparingRoomTitle')
    if (chatProvider.value === 'strata' && !options.chatReady.value) return tComposablesChat('strataNotReadyTitle')
    if (chatProvider.value === 'muse' && !options.chatReady.value) return tComposablesChat('waitingMuseInboxTitle')
    if (chatProvider.value === 'chatgpt' && !options.chatReady.value) return tComposablesChat('connectChatGptFirstTitle')
    if (chatProvider.value === 'api' && !apiConfigured.value) return tComposablesChat('pickChatModelFirstTitle')
    if (chatProvider.value === 'local' && !ollamaOnline.value) return tComposablesChat('localChatNotReadyTitle')
    return tComposablesChat('charVoiceNotReadyTitle')
  })

  const setupDescription = computed(() => {
    if (preparingRoom.value) return roomSetupText.value
    if (chatProvider.value === 'strata') return tComposablesChat('strataManualDesc')
    if (chatProvider.value === 'muse') return tComposablesChat('museStatusDesc')
    if (chatProvider.value === 'chatgpt') return options.chatReady.value
      ? tComposablesChat('chatgptReadyDesc')
      : tComposablesChat('chatgptSignInDesc')
    if (chatProvider.value === 'api' && !apiConfigured.value) {
      return tComposablesChat('apiPickProviderDesc')
    }
    if (chatProvider.value === 'api') return tComposablesChat('apiReadyDesc')
    return roomSetupText.value
  })

  async function refreshVoiceStatus() {
    // Background polling must not load voice models or evict resident drawing models.
    // Voice preparation belongs to an actual voice turn or explicit room setup.
    await voice.refreshAvailability()
    if (isDisposed()) return
    updateVoiceCapability()
  }

  async function refreshRoomState() {
    if (autoVoice.value) voice.ensureAudioContext()
    await Promise.all([refreshChatStatus(), refreshVoiceStatus()])
  }

  function readinessMessage() {
    if (chatProvider.value === 'muse' && !options.chatReady.value) return tComposablesChat('recheckMuseInbox')
    if (chatProvider.value === 'chatgpt' && !options.chatReady.value) return tComposablesChat('signInChatGptPickModel')
    if (chatProvider.value === 'local' && !ollamaOnline.value) return tComposablesChat('chatPriorityDoneLocalPending')
    if (chatProvider.value === 'api' && !apiConfigured.value) return tComposablesChat('chatPriorityDoneApiPending')
    if (!voice.readyFor(currentCharacter.value.voice)) return tComposablesChat('chatConnectedVoicePending')
    return tComposablesChat('chatEnvReady')
  }

  let roomPollOperationId = ''
  let roomPollRequest: AbortController | null = null
  let roomActionRequest: AbortController | null = null

  const roomPoll = usePolling({
    intervalMs: 1800,
    tickTimeoutMs: 8_000,
    tick: async () => {
      const controller = new AbortController()
      roomPollRequest = controller
      const current = () => roomPollRequest === controller && !controller.signal.aborted && !isDisposed()
      try {
        const { controlApi } = await import('@/api/controlApi')
        if (!current()) return false
        const data = await controlApi.getStatus({ signal: controller.signal })
        if (!current()) return false
        const operation = data.operation
        if (!operation || operation.id !== roomPollOperationId) {
          if (!data.ok) { roomSetupText.value = tComposablesChat('setupResultUnconfirmedReadFailed'); return }
          roomPoll.stop()
          roomPollOperationId = ''
          roomSetupText.value = tComposablesChat('setupResultUnconfirmedRechecking')
          setError(roomSetupText.value)
          await Promise.allSettled([refreshChatStatus(), refreshVoiceStatus()])
          if (!current()) return false
          preparingRoom.value = false
          roomSetupText.value = tComposablesChat('setupResultUnconfirmedRetry')
          return false
        }
        roomSetupText.value = operation.message || tComposablesChat('preparingLocalServices')
        if (operation.status === 'running') return // void = 继续，完成本次后由底座排下一次
        if (operation.status === 'failed') {
          preparingRoom.value = false
          setError(operation.error || tComposablesChat('chatEnvPrepareFailedPanel'))
          roomSetupText.value = tComposablesChat('setupFailedCheckPanel')
          return false
        }
        roomSetupText.value = tComposablesChat('setupDoneCheckingServices')
        const checks = await Promise.allSettled([refreshChatStatus(), refreshVoiceStatus()])
        if (!current()) return false
        preparingRoom.value = false
        roomSetupText.value = checks.some(check => check.status === 'rejected')
          ? tComposablesChat('setupDoneStatusUnconfirmed') : readinessMessage()
        return false
      } catch {
        if (!current()) return false
        roomSetupText.value = tComposablesChat('stillPreparingInBackground')
        return // 瞬时网络抖动：完成本次查询后再安排下一次
      } finally {
        if (roomPollRequest === controller) roomPollRequest = null
      }
    },
  })

  function stopRoomPolling() {
    roomPoll.stop()
    roomPollRequest?.abort()
    roomPollRequest = null
  }

  async function prepareRoom() {
    if (preparingRoom.value || isDisposed()) return
    preparingRoom.value = true
    setError('')
    roomSetupText.value = tComposablesChat('submittingChatPriority')
    roomActionRequest?.abort()
    const controller = new AbortController()
    roomActionRequest = controller
    try {
      const { controlApi } = await import('@/api/controlApi')
      if (roomActionRequest !== controller || controller.signal.aborted || isDisposed()) return
      const data = await controlApi.switchMode('chat', { signal: controller.signal })
      if (roomActionRequest !== controller || controller.signal.aborted || isDisposed()) return
      const operationId = String(data.operation?.id || '')
      roomSetupText.value = data.message || tComposablesChat('preparingChatEnv')
      if (!operationId) {
        await Promise.allSettled([refreshChatStatus(), refreshVoiceStatus()])
        if (roomActionRequest !== controller || controller.signal.aborted || isDisposed()) return
        preparingRoom.value = false
        roomSetupText.value = tComposablesChat('setupResultRecheckedPanel')
        return
      }
      roomPollRequest?.abort()
      roomPollRequest = null
      roomPoll.stop()
      roomPollOperationId = operationId
      roomPoll.start()
    } catch (error) {
      if (controller.signal.aborted || isDisposed()) return
      preparingRoom.value = false
      roomSetupText.value = tComposablesChat('setupFailedManualPanel')
      setError(error instanceof Error && error.message ? error.message : tComposablesChat('chatEnvPrepareFailed'))
    } finally {
      if (roomActionRequest === controller) roomActionRequest = null
    }
  }

  function destroy() {
    stopRoomPolling()
    roomActionRequest?.abort()
    roomPollRequest = null
    roomActionRequest = null
  }

  return {
    voiceCapabilityState, voiceCapabilityText, showVoiceRecovery, updateVoiceCapability,
    preparingRoom,
    setupTitle,
    setupDescription,
    refreshVoiceStatus,
    refreshRoomState,
    prepareRoom,
    destroy,
  }
}
