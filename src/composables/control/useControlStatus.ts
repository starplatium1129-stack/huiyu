import { controlStatusText, controlVoiceEngineName } from '@/i18n/controlStatus'
import { controlText as t } from '@/i18n/control'
import { ref, computed, nextTick, watch, getCurrentScope, onScopeDispose, type Ref } from 'vue'
import { formatControlVram, logSeverityClass, operationProgress, sameOperation, serviceOverview } from '@/application/control/serviceStatus'
import { usePolling } from '../usePolling.ts'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { ApiClientError } from '../../api/client.ts'
import { controlApi } from '../../api/controlApi.ts'
import type {
  ControlStatus, ControlLogs, ControlOperationView, DownloadSourceMode, TtsApiPublicConfig, TtsEngine,
} from '@/types/api'

interface StatusHooks {
  showToast: (msg: string, isError?: boolean) => void
}

export function useControlStatus({ showToast }: StatusHooks) {
  const tunnelActive = ref(false)
  const comfyOnline = ref(false)
  const imageProvider = ref<ControlStatus['imageProvider']>(null)
  const nativeRuntimeFilesReady = ref(false)
  const ttsOnline = ref(false)
  const ollamaOnline = ref(false)
  const llamaOnline = ref(false), llamaLabel = ref('')
  const llamaManaged = ref(false)
  const comfyManaged = ref(false)
  const ollamaModels = ref<string[]>([])
  const ollamaVram = ref(0)
  const modeBusy = ref(false)
  const operation = ref<ControlOperationView | null>(null)
  const operationSubmitting = ref(false)
  const selfHealing = ref<ControlStatus['selfHealing'] | null>(null)
  const serviceChecking = ref(false)
  const statusLoaded = ref(false)
  const statusError = ref('')
  const scripts = ref({ voiceStart: true, voiceStop: true, comfy: true })

  const sdHost = ref('http://127.0.0.1:7860')
  const comfyHost = ref('http://127.0.0.1:8188')
  const ttsHost = ref('http://127.0.0.1:9880')
  const ttsEngine = ref<TtsEngine>('system')
  const ttsApi = ref<TtsApiPublicConfig | null>(null)
  const activeVoiceEngine = computed(() => controlVoiceEngineName(ttsEngine.value))
  const voiceNeneLora = ref('')
  const voiceNatsumeLora = ref('')
  const voiceNeneGpt = ref(''), voiceNeneSovits = ref(''), voiceNatsumeGpt = ref(''), voiceNatsumeSovits = ref('')
  const voiceNeneRef = ref('')
  const voiceNenePrompt = ref('')
  const voiceNatsumeRef = ref('')
  const voiceNatsumePrompt = ref('')

  const configFields = [sdHost, comfyHost, ttsHost, voiceNeneLora, voiceNatsumeLora, voiceNeneGpt, voiceNeneSovits, voiceNatsumeGpt, voiceNatsumeSovits, voiceNeneRef, voiceNenePrompt, voiceNatsumeRef, voiceNatsumePrompt]
  const configEdits = new Map(configFields.map(field => [field, { revision: 0, acknowledged: 0 }]))
  const configRevision = ref(0)
  let syncingConfig = false
  for (const [field, edit] of configEdits) {
    watch(field, () => { if (!syncingConfig) edit.revision = ++configRevision.value }, { flush: 'sync' })
  }
  function hasConfigEdit(field: Ref<string>) {
    const edit = configEdits.get(field)!
    return edit.revision !== edit.acknowledged
  }
  function captureConfigEdits() {
    return new Map([...configEdits].map(([field, edit]) => [field, edit.revision]))
  }
  function acknowledgeConfigEdits(snapshot: Map<Ref<string>, number>) {
    let hasNewerEdits = false
    for (const [field, edit] of configEdits) {
      if (edit.revision === snapshot.get(field)) edit.acknowledged = edit.revision
      else if (edit.revision !== edit.acknowledged) hasNewerEdits = true
    }
    return hasNewerEdits
  }
  function syncConfigField(field: Ref<string>, incoming: string | undefined) {
    if (incoming === undefined || hasConfigEdit(field)) return
    syncingConfig = true
    try { field.value = incoming }
    finally { syncingConfig = false }
  }

  const autoStartVoice = ref(false)
  const savingAutoStartVoice = ref(false)
  const autoStartVoiceIssue = ref('')
  const canSaveAutoStartVoice = computed(() => statusLoaded.value && !statusError.value && !serviceChecking.value && !savingAutoStartVoice.value)

  const downloadSourceMode = ref<DownloadSourceMode>('auto')
  const savingDownloadSource = ref(false)
  const downloadSourceIssue = ref('')
  const canSaveDownloadSource = computed(() => statusLoaded.value && !statusError.value && !savingDownloadSource.value)

  const tunnelStatus = ref('')
  const tunnelManaged = ref(false)
  const actionBusy = ref(false)
  const shareLink = ref('')
  const shareLinkFailed = ref(false)
  const localLink = ref('http://127.0.0.1:3000/')
  const uptimeSeconds = ref<number>()
  const uptime = computed(() => {
    if (uptimeSeconds.value === undefined) return ''
    const seconds = Math.max(0, Number(uptimeSeconds.value) || 0), minutes = Math.floor(seconds / 60)
    if (seconds < 60) return controlStatusText('uptimeSeconds', { seconds })
    if (minutes < 60) return controlStatusText('uptimeMinutes', { minutes })
    return controlStatusText('uptimeHours', { value: Math.floor(minutes / 60), value2: minutes % 60 })
  })
  const webBuild = ref<{ distReady: boolean; builtAt: string | null; stale: boolean } | null>(null)
  type StatusMessageKey = Parameters<typeof t>[0]
  const feedbackKey = ref<StatusMessageKey>('checkingServices')
  const feedbackText = computed(() => t(feedbackKey.value))
  const actionNoteKey = ref<StatusMessageKey>()
  const actionNote = computed(() => actionNoteKey.value ? t(actionNoteKey.value) : '')
  const overviewFeedback = computed(() => {
    if (serviceChecking.value || (!statusLoaded.value && !statusError.value)) return {
      title: statusLoaded.value ? t('refreshingServices') : t('checkingServices'),
      note: t('confirmConnection'),
    }
    if (statusError.value) return { title: t('unconfirmedServices'), note: t('serviceRetry') }
    return { title: feedbackText.value, note: actionNote.value || t('readingServices') }
  })

  const logs = ref<string[]>([])
  const logsOpen = ref(false), logsLoading = ref(false)
  const logsLoaded = ref(false), logsError = ref('')
  const logsSummary = computed(() => logsLoading.value && !logsLoaded.value ? controlStatusText('reading') : logsError.value ? controlStatusText('readFailed') : logsLoaded.value ? controlStatusText('logCount', { length: logs.value.length }) : controlStatusText('unread'))
  const seenLogLines = new Set<string>()
  const logBoxEl = ref<HTMLElement | null>(null)
  const logIndex = ref(0)
  let logRuntimeUptime = 0
  let disposed = false
  let viewInactive = false
  let freshOnReturn = false
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; stopPolling() })
  let lastStatus: ControlStatus | null = null
  let statusRequest: AbortController | null = null
  let logsRequest: AbortController | null = null
  let shareRequest: AbortController | null = null
  let shareVisible = false

  const canRecheckStatus = computed(() => !serviceChecking.value && !operationSubmitting.value)
  function recheckStatus() { if (canRecheckStatus.value) void pollStatus(true) }

  const opBusy = computed(() => operationSubmitting.value || operation.value?.status === 'running' || modeBusy.value)
  const canSubmitService = computed(() => statusLoaded.value && !statusError.value && !serviceChecking.value && !opBusy.value)
  const opDisconnected = computed(() => statusLoaded.value && !statusError.value && !serviceChecking.value
    && operation.value?.kind === 'comfy-start' && operation.value.status === 'completed' && !comfyOnline.value
    && lastStatus?.operation?.status === 'completed' && sameOperation(operation.value, lastStatus.operation))
  const opStatusLabel = computed(() => {
    if (opDisconnected.value) return controlStatusText('disconnected')
    const s = operation.value?.status
    if (s === 'failed' && operation.value?.cancelled) return controlStatusText('cancelled')
    return s === 'running' ? controlStatusText('running') : s === 'completed' ? controlStatusText('completed') : s === 'failed' ? controlStatusText('failed') : ''
  })
  const progress = computed(() => operationProgress(operation.value))
  const opCompletedStages = computed(() => progress.value.completed)
  const opProgress = computed(() => progress.value.percent)
  const ollamaMeta = computed(() => {
    if (!ollamaOnline.value) return controlStatusText('offline')
    if (!ollamaModels.value.length) return controlStatusText('noModels')
    const v = formatControlVram(ollamaVram.value)
    return v ? controlStatusText('vramUsage', { v }) : controlStatusText('modelCount', { length: ollamaModels.value.length })
  })
  const voiceConfiguredCount = computed(() => {
    let n = 0
    if (voiceNeneRef.value.trim() && voiceNenePrompt.value.trim() && (ttsEngine.value !== 'voxcpm2' || voiceNeneLora.value.trim()) && (ttsEngine.value !== 'gpt-sovits-native' || voiceNeneGpt.value.trim() && voiceNeneSovits.value.trim())) n += 1
    if (voiceNatsumeRef.value.trim() && voiceNatsumePrompt.value.trim() && (ttsEngine.value !== 'voxcpm2' || voiceNatsumeLora.value.trim()) && (ttsEngine.value !== 'gpt-sovits-native' || voiceNatsumeGpt.value.trim() && voiceNatsumeSovits.value.trim())) n += 1
    const extra = (lastStatus?.restartRequired ? lastStatus.savedConfig?.voices : lastStatus?.voices) ?? {}
    for (const [id, profile] of Object.entries(extra)) {
      if (id === 'nene' || id === 'natsume' || !profile) continue
      const hasPrompt = Boolean(profile.refAudioPath?.trim() && profile.promptText?.trim())
      const hasWeights = ttsEngine.value === 'voxcpm2'
        ? Boolean(profile.loraWeightsPath?.trim())
        : ttsEngine.value === 'gpt-sovits-native'
          ? Boolean(profile.gptWeightsPath?.trim() && profile.sovitsWeightsPath?.trim())
          : true
      if (hasPrompt && hasWeights) n += 1
    }
    return n
  })

  function renderStatus(data: ControlStatus) {
    if (disposed) return
    lastStatus = data
    statusLoaded.value = true
    statusError.value = data.ok === false ? (data.error || controlStatusText('serviceUnavailable')) : ''
    if (data.ok) {
      tunnelActive.value = data.tunnelStatus === 'active' || data.tunnelStatus === 'connecting' || data.shareLinkAvailable
      tunnelManaged.value = data.tunnelManaged === true
      tunnelStatus.value = data.tunnelStatus
    }
    comfyOnline.value = !!data.comfyOnline
    ttsOnline.value = !!data.ttsOnline
    nativeRuntimeFilesReady.value = Boolean(data.nativeRuntimeFilesReady)
    ttsApi.value = data.ttsApi ?? null
    ollamaOnline.value = !!data.ollamaOnline
    llamaOnline.value = !!data.llama?.online
    llamaLabel.value = data.llama?.label || ''
    llamaManaged.value = !!data.llama?.managed
    comfyManaged.value = !!data.comfyManaged
    ollamaModels.value = Array.isArray(data.ollamaModels) ? data.ollamaModels : []
    ollamaVram.value = Number(data.ollamaVram) || 0
    modeBusy.value = !!data.modeBusy
    if (data.ok || data.operation) operation.value = data.operation ?? null
    selfHealing.value = data.selfHealing && typeof data.selfHealing === 'object' ? data.selfHealing : null
    syncShareLink()
    if (data.localLink) localLink.value = data.localLink
    if (data.uptime != null) uptimeSeconds.value = data.uptime
    if (data.scripts) scripts.value = { ...scripts.value, ...data.scripts }
    if (data.webBuild) webBuild.value = {
      distReady: !!data.webBuild.distReady,
      builtAt: data.webBuild.builtAt || null,
      stale: !!data.webBuild.stale,
    }

    const displayedConfig = data.restartRequired && data.savedConfig ? data.savedConfig : data
    syncConfigField(sdHost, displayedConfig.sdHost)
    syncConfigField(comfyHost, displayedConfig.comfyHost)
    syncConfigField(ttsHost, displayedConfig.ttsHost)
    if (data.ok && displayedConfig.ttsEngine) ttsEngine.value = displayedConfig.ttsEngine
    const voices = displayedConfig.voices || {}
    syncConfigField(voiceNeneRef, voices.nene?.refAudioPath)
    syncConfigField(voiceNenePrompt, voices.nene?.promptText)
    syncConfigField(voiceNeneLora, voices.nene?.loraWeightsPath ?? '')
    syncConfigField(voiceNeneGpt, voices.nene?.gptWeightsPath ?? '')
    syncConfigField(voiceNeneSovits, voices.nene?.sovitsWeightsPath ?? '')
    syncConfigField(voiceNatsumeRef, voices.natsume?.refAudioPath)
    syncConfigField(voiceNatsumePrompt, voices.natsume?.promptText)
    syncConfigField(voiceNatsumeLora, voices.natsume?.loraWeightsPath ?? '')
    syncConfigField(voiceNatsumeGpt, voices.natsume?.gptWeightsPath ?? '')
    syncConfigField(voiceNatsumeSovits, voices.natsume?.sovitsWeightsPath ?? '')
    if (data.ok && !savingAutoStartVoice.value && typeof data.autoStartVoice === 'boolean') {
      autoStartVoice.value = data.autoStartVoice
    }
    if (data.ok && !savingDownloadSource.value && (data.downloadSourceMode === 'auto' || data.downloadSourceMode === 'china' || data.downloadSourceMode === 'direct')) {
      downloadSourceMode.value = data.downloadSourceMode
    }

    actionBusy.value = data.operation?.status === 'running'
    const overview = serviceOverview(data)
    imageProvider.value = overview.provider
    feedbackKey.value = overview.title
    actionNoteKey.value = overview.note
    serviceChecking.value = false
  }

  function setShareVisible(visible: boolean) {
    shareVisible = visible
    syncShareLink()
  }
  function syncShareLink() {
    if (shareVisible && statusLoaded.value && !statusError.value && tunnelActive.value && lastStatus?.shareLinkAvailable) {
      void loadShareLink()
    } else clearShareLink()
  }
  function clearShareLink() {
    shareRequest?.abort()
    shareRequest = null
    shareLink.value = ''
    shareLinkFailed.value = false
  }
  async function loadShareLink() {
    if (disposed || viewInactive || shareRequest) return
    const controller = new AbortController()
    shareRequest = controller
    try {
      const data = await controlApi.getShareLink({ signal: controller.signal })
      if (shareRequest !== controller || controller.signal.aborted) return
      shareLink.value = data.shareLink
      shareLinkFailed.value = !data.shareLink
    } catch {
      if (shareRequest === controller) {
        shareLink.value = ''
        shareLinkFailed.value = true
      }
    } finally {
      if (shareRequest === controller) shareRequest = null
    }
  }

  async function pollStatus(force = false) {
    if (disposed || (statusRequest && !force)) return
    if (viewInactive) {
      freshOnReturn ||= force
      return
    }
    if (force) serviceChecking.value = true
    statusRequest?.abort()
    const controller = new AbortController()
    statusRequest = controller
    try {
      const data = await controlApi.getStatus({ fresh: force || freshOnReturn, signal: controller.signal })
      if (statusRequest !== controller || controller.signal.aborted) return
      if (data.ok) {
        if (data.uptime < logRuntimeUptime) logIndex.value = 0
        logRuntimeUptime = data.uptime
      }
      renderStatus(data)
      if (data.ok === false && data.error) showToast(controlStatusText('probeFailed', { error: data.error }), true)
    } catch {
      if (statusRequest === controller && !controller.signal.aborted) {
        serviceChecking.value = false
        statusError.value = controlStatusText('unreachable')
        clearShareLink()
      }
    } finally {
      if (statusRequest === controller) {
        statusRequest = null
        freshOnReturn = false
      }
    }
  }

  async function pollLogs(force = false) {
    if (disposed || viewInactive || (!force && !logsOpen.value) || (logsRequest && !force)) return
    logsRequest?.abort()
    const controller = new AbortController()
    logsRequest = controller
    logsLoading.value = true
    try {
      const since = logIndex.value
      const data: ControlLogs = await controlApi.getLogs(since, { signal: controller.signal })
      if (logsRequest !== controller || controller.signal.aborted) return
      if (data.operation && !operationSubmitting.value) operation.value = data.operation
      let followingTail = false
      if (since > 0 && data.total > 0 && (data.total < since || logIndex.value === 0)) {
        logIndex.value = 0
        if (logsOpen.value) await pollLogs(true)
        return
      }
      if (data.logs.length) {
        const fresh: string[] = []
        for (const line of data.logs) {
          if (!seenLogLines.has(line)) fresh.push(line)
          seenLogLines.delete(line)
          seenLogLines.add(line)
        }
        while (seenLogLines.size > 600) seenLogLines.delete(seenLogLines.values().next().value!)
        if (fresh.length) {
          const box = logBoxEl.value
          followingTail = logsOpen.value && (!box || box.scrollHeight - box.scrollTop - box.clientHeight < 24)
          logs.value.push(...fresh)
          if (logs.value.length > 300) logs.value = logs.value.slice(-200)
        }
      }
      logIndex.value = data.total
      logsLoaded.value = true; logsError.value = ''
      if (followingTail) {
        await nextTick()
        if (logsRequest === controller && logsOpen.value && logBoxEl.value) logBoxEl.value.scrollTop = logBoxEl.value.scrollHeight
      }
    } catch (error) {
      if (logsRequest !== controller || controller.signal.aborted) return
      if (error instanceof ApiClientError && (error.status === 403 || error.status === 421)) resetLogSource()
      logsError.value = controlStatusText('logsUnavailable')
    } finally {
      if (logsRequest === controller) { logsRequest = null; logsLoading.value = false }
    }
  }

  function cancelLogRead() {
    logsRequest?.abort()
    logsRequest = null
    logsLoading.value = false
  }
  function clearLogs() {
    cancelLogRead()
    logs.value = []
  }
  function resetLogSource() {
    clearLogs()
    seenLogLines.clear()
    logRuntimeUptime = 0
    logIndex.value = 0
    logsLoaded.value = false
    logsError.value = ''
  }
  watch(logsOpen, open => {
    if (open) void pollLogs()
    else cancelLogRead()
  }, { flush: 'sync' })

  let pollingVisible = true
  let stopVisibility: (() => void) | undefined
  const polling = usePolling({
    intervalMs: 3000,
    tickTimeoutMs: 10_000,
    tick: async () => {
      await Promise.all([pollStatus(), logsOpen.value && pollLogs()])
    },
    paused: () => !pollingVisible,
    immediate: true,
  })
  function setViewActive(active: boolean) {
    viewInactive = !active
    if (active) startPolling()
    else stopPolling()
  }
  function startPolling() {
    if (disposed || viewInactive || polling.isActive()) return
    stopVisibility = observeWindowVisibility(visible => { pollingVisible = visible; polling.sync() })
    polling.start()
  }
  function stopPolling() {
    stopVisibility?.()
    stopVisibility = undefined
    polling.stop()
    statusRequest?.abort()
    cancelLogRead()
    clearShareLink()
    statusRequest = null
    serviceChecking.value = false
    if (!disposed) {
      statusLoaded.value = false
      statusError.value = ''
    }
  }

  return {
    tunnelActive, comfyOnline, ttsOnline, ollamaOnline, llamaOnline, llamaManaged, llamaLabel, comfyManaged, ollamaModels, ollamaVram, selfHealing,
    modeBusy, operation, operationSubmitting, serviceChecking, statusLoaded, statusError, scripts,
    sdHost, comfyHost, ttsHost, ttsEngine, ttsApi, activeVoiceEngine, voiceNeneLora, voiceNatsumeLora, voiceNeneGpt, voiceNeneSovits, voiceNatsumeGpt, voiceNatsumeSovits, voiceNeneRef, voiceNenePrompt, voiceNatsumeRef, voiceNatsumePrompt, autoStartVoice, savingAutoStartVoice,
    autoStartVoiceIssue, canSaveAutoStartVoice,
    downloadSourceMode, savingDownloadSource, downloadSourceIssue, canSaveDownloadSource,
    tunnelStatus, tunnelManaged, shareLink, shareLinkFailed, clearShareLink, localLink, uptime, actionBusy, webBuild,
    feedbackText, actionNote, overviewFeedback, imageProvider, nativeRuntimeFilesReady, logs, logBoxEl,
    logsOpen, logsLoading, logsLoaded, logsError, logsSummary,
    opBusy, opDisconnected, opStatusLabel, opProgress, opCompletedStages, ollamaMeta, voiceConfiguredCount,
    lastStatus: () => lastStatus,
    configRevision, hasConfigEdit, captureConfigEdits, acknowledgeConfigEdits,
    canRecheckStatus, canSubmitService, recheckStatus, pollStatus, pollLogs, clearLogs, startPolling, stopPolling, setShareVisible,
    setViewActive,
    lineClass: logSeverityClass,
  }
}
