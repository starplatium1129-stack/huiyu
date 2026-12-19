import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { IRODORI_ENGINE, irodoriRuntimeReady } from '@/application/voice/enginePolicy'
import { usePolling } from '@/composables/usePolling'
import type { useVoice } from '@/composables/useVoice'
import type { CharacterConfig } from '@/config/characters'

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
  const voiceCapabilityText = ref('检查语音…')
  const showVoiceRecovery = ref(false)

  function updateVoiceCapability() {
    const voiceId = currentCharacter.value.voice
    const engineId = voice.availability.value.engineId
    if (!voiceId) {
      voiceCapabilityText.value = '文字聊天'
      voiceCapabilityState.value = 'text-only'
      showVoiceRecovery.value = false
    } else if (engineId === 'off') {
      voiceCapabilityText.value = '语音已关闭'
      voiceCapabilityState.value = 'text-only'
      showVoiceRecovery.value = true
    } else if (engineId === 'system') {
      const ok = voice.readyFor(voiceId)
      voiceCapabilityText.value = ok ? '系统朗读就绪' : '浏览器不支持系统朗读'
      voiceCapabilityState.value = ok ? 'ready' : 'warning'
      showVoiceRecovery.value = !ok
    } else if (engineId === 'openai-tts') {
      const ok = voice.readyFor(voiceId)
      voiceCapabilityText.value = ok ? '云端语音就绪' : '云端语音未配置'
      voiceCapabilityState.value = ok ? 'ready' : 'warning'
      showVoiceRecovery.value = !ok
    } else if (engineId === IRODORI_ENGINE) {
      const ok = voice.readyFor(voiceId)
      const verified = voice.availability.value.online && irodoriRuntimeReady(voice.availability.value.irodori)
      voiceCapabilityText.value = ok
        ? (verified ? 'Irodori 日语就绪' : 'Irodori 日语按需加载')
        : verified ? 'Irodori 声线尚未启用' : 'Irodori 本机待核对'
      voiceCapabilityState.value = ok && verified ? 'ready' : ok || verified ? 'warning' : 'offline'
      showVoiceRecovery.value = !ok
    } else if (voice.readyFor(voiceId)) {
      voiceCapabilityText.value = voice.availability.value.online ? 'AI 声线就绪' : 'AI 声线按需加载'
      voiceCapabilityState.value = voice.availability.value.online ? 'ready' : 'warning'
      showVoiceRecovery.value = false
    } else if (voice.availability.value.online || voice.availability.value.available) {
      voiceCapabilityText.value = '声线未配置'
      voiceCapabilityState.value = 'warning'
      showVoiceRecovery.value = true
    } else {
      voiceCapabilityText.value = '语音未启动'
      voiceCapabilityState.value = 'offline'
      showVoiceRecovery.value = true
    }
  }

  const preparingRoom = ref(false)
  const roomSetupText = ref('一键切到聊天优先：释放受管绘图显存，并启动角色语音服务。')

  const setupTitle = computed(() => {
    if (preparingRoom.value) return '正在准备角色房间'
    if (chatProvider.value === 'strata' && !options.chatReady.value) return '本地千问尚未就绪'
    if (chatProvider.value === 'muse' && !options.chatReady.value) return '等待连接 Muse 收件箱'
    if (chatProvider.value === 'chatgpt' && !options.chatReady.value) return '先连接 ChatGPT 订阅'
    if (chatProvider.value === 'api' && !apiConfigured.value) return '先选一个聊天模型'
    if (chatProvider.value === 'local' && !ollamaOnline.value) return '本地聊天模型还没有就绪'
    return '角色语音还没有就绪'
  })

  const setupDescription = computed(() => {
    if (preparingRoom.value) return roomSetupText.value
    if (chatProvider.value === 'strata') return '在角色房间的聊天设置中手动启停本地千问。'
    if (chatProvider.value === 'muse') return '在聊天设置中查看 Muse 的收信状态。'
    if (chatProvider.value === 'chatgpt') return options.chatReady.value
      ? 'ChatGPT 订阅对话已经可用；准备本地语音后可以继续使用逐句配音。'
      : '在聊天设置中登录 ChatGPT 并选择可用模型。'
    if (chatProvider.value === 'api' && !apiConfigured.value) {
      return '选择服务商和模型，按需填写密钥。'
    }
    if (chatProvider.value === 'api') return 'API 对话已经可用；准备本地语音后可以继续使用逐句配音。'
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
    if (chatProvider.value === 'muse' && !options.chatReady.value) return '请在聊天设置中重新检测 Muse 收件箱。'
    if (chatProvider.value === 'chatgpt' && !options.chatReady.value) return '请在聊天设置中登录 ChatGPT 订阅并选择可用模型。'
    if (chatProvider.value === 'local' && !ollamaOnline.value) return '聊天优先切换已完成；本地聊天模型仍未就绪，请在控制面板检查 Ollama 和模型。'
    if (chatProvider.value === 'api' && !apiConfigured.value) return '聊天优先切换已完成；请确认 API 配置和聊天连接。'
    if (!voice.readyFor(currentCharacter.value.voice)) return '聊天服务已连接；角色语音仍未就绪，请检查语音服务与声线配置。'
    return '聊天环境已就绪。'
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
          if (!data.ok) { roomSetupText.value = '准备结果尚未确认；状态暂时无法读取。'; return }
          roomPoll.stop()
          roomPollOperationId = ''
          roomSetupText.value = '准备结果尚未确认；正在重新检查服务。'
          setError(roomSetupText.value)
          await Promise.allSettled([refreshChatStatus(), refreshVoiceStatus()])
          if (!current()) return false
          preparingRoom.value = false
          roomSetupText.value = '准备结果尚未确认；服务状态已重新检查，可再次尝试准备。'
          return false
        }
        roomSetupText.value = operation.message || '正在准备本地服务…'
        if (operation.status === 'running') return // void = 继续，完成本次后由底座排下一次
        if (operation.status === 'failed') {
          preparingRoom.value = false
          setError(operation.error || '聊天环境准备失败，请到控制面板查看。')
          roomSetupText.value = '准备失败；可以到控制面板查看服务状态。'
          return false
        }
        roomSetupText.value = '准备步骤已完成，正在核对聊天与语音服务…'
        const checks = await Promise.allSettled([refreshChatStatus(), refreshVoiceStatus()])
        if (!current()) return false
        preparingRoom.value = false
        roomSetupText.value = checks.some(check => check.status === 'rejected')
          ? '准备步骤已完成，但服务状态尚未确认，请到控制面板重新检查。' : readinessMessage()
        return false
      } catch {
        if (!current()) return false
        roomSetupText.value = '仍在后台准备；状态暂时无法读取。'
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
    roomSetupText.value = '正在提交聊天优先切换…'
    roomActionRequest?.abort()
    const controller = new AbortController()
    roomActionRequest = controller
    try {
      const { controlApi } = await import('@/api/controlApi')
      if (roomActionRequest !== controller || controller.signal.aborted || isDisposed()) return
      const data = await controlApi.switchMode('chat', { signal: controller.signal })
      if (roomActionRequest !== controller || controller.signal.aborted || isDisposed()) return
      const operationId = String(data.operation?.id || '')
      roomSetupText.value = data.message || '正在准备聊天环境…'
      if (!operationId) {
        await Promise.allSettled([refreshChatStatus(), refreshVoiceStatus()])
        if (roomActionRequest !== controller || controller.signal.aborted || isDisposed()) return
        preparingRoom.value = false
        roomSetupText.value = '准备结果尚未确认；服务状态已重新检查，请到控制面板核对。'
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
      roomSetupText.value = '准备失败；可以到控制面板手动处理。'
      setError(error instanceof Error && error.message ? error.message : '聊天环境准备失败')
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
