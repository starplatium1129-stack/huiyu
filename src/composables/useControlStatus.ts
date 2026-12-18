import { controlText as t } from '@/i18n/control'
/**
 * 控制面板 · 状态轮询与渲染（从 ControlView.vue 拆出）。
 *
 * 所有权：状态、日志与分享链接的轮询生命周期，
 * 上游在线状态、操作进度、日志缓冲与展示文案。
 */

import { ref, computed, nextTick, watch, getCurrentScope, onScopeDispose, type Ref } from 'vue'
import { usePolling } from './usePolling.ts'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { ApiClientError } from '../api/client.ts'
import { controlApi } from '../api/controlApi.ts'
import type {
  ControlStatus, ControlLogs, ControlOperationView, TtsApiPublicConfig, TtsEngine,
} from '@/types/api'

interface StatusHooks {
  showToast: (msg: string, isError?: boolean) => void
}

function sameOperation(op: ControlOperationView, other: ControlOperationView | null) {
  return !!op.id && other?.id === op.id && other.kind === op.kind
    && other.startedAt === op.startedAt && other.workspacePath === op.workspacePath
}

export function useControlStatus({ showToast }: StatusHooks) {
  const tunnelActive = ref(false)
  const comfyOnline = ref(false)
  const imageProvider = ref<ControlStatus['imageProvider']>(null)
  const nativeRuntimeFilesReady = ref(false)
  const ttsOnline = ref(false)
  const ollamaOnline = ref(false)
  const llamaOnline = ref(false), llamaLabel = ref('')
  const llamaOwner = ref<string | null>(null)
  const llamaManaged = computed(() => llamaOwner.value === runtimeResourceIdentity())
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

  // 轮询只回填没有未确认编辑的配置字段。
  const sdHost = ref('http://127.0.0.1:7860')
  const comfyHost = ref('http://127.0.0.1:8188')
  const ttsHost = ref('http://127.0.0.1:9880')
  const currentEngine = ref<TtsEngine>('system')
  // A later confirmation by the voice panel outranks an in-flight health
  // probe, even when it confirms the same engine as the preceding save.
  let engineConfirmation = 0
  const ttsEngine = computed({
    get: () => currentEngine.value,
    set(engine: TtsEngine) { engineConfirmation++; currentEngine.value = engine },
  })
  const ttsApi = ref<TtsApiPublicConfig | null>(null)
  const engineLabels: Record<TtsEngine, string> = {
    off: '已关闭',
    system: '系统朗读',
    'openai-tts': '云端语音接口',
    'gpt-sovits-native': 'GPT-SoVITS 本机',
    'gpt-sovits': 'GPT-SoVITS',
    voxcpm2: 'VoxCPM2',
  }
  const activeVoiceEngine = computed(() => engineLabels[ttsEngine.value] ?? ttsEngine.value)
  const voiceNeneLora = ref('')
  const voiceNatsumeLora = ref('')
  const voiceNeneGpt = ref(''), voiceNeneSovits = ref(''), voiceNatsumeGpt = ref(''), voiceNatsumeSovits = ref('')
  const voiceNeneRef = ref('')
  const voiceNenePrompt = ref('')
  const voiceNatsumeRef = ref('')
  const voiceNatsumePrompt = ref('')
  // 引擎由语音面板单独即时保存，收到的结果不是待提交的连接设置草稿。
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
      else hasNewerEdits = true
    }
    return hasNewerEdits
  }
  function syncConfigField(field: Ref<string>, incoming: string | undefined) {
    if (incoming === undefined) return
    // Even returning to the old server value is a new draft until a save confirms it.
    if (hasConfigEdit(field)) return
    syncingConfig = true
    try { field.value = incoming }
    finally { syncingConfig = false }
  }
  const autoStartVoice = ref(false)
  const savingAutoStartVoice = ref(false)
  const pendingAutoStartVoice = ref<boolean | null>(null)
  const autoStartVoiceIssue = ref('')
  const canSaveAutoStartVoice = computed(() => statusLoaded.value && !statusError.value && !serviceChecking.value
    && !savingAutoStartVoice.value && pendingAutoStartVoice.value === null)

  const tunnelStatus = ref('')
  const tunnelManaged = ref(false)
  const actionBusy = ref(false)
  const shareLink = ref('')
  const shareLinkFailed = ref(false)
  const localLink = ref('http://127.0.0.1:3000/')
  const uptime = ref('')
  /** 前端构建信息：公网分享伺服 dist/，源码过期时提示重建 */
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
  const logsSummary = computed(() => logsLoading.value && !logsLoaded.value ? '读取中…' : logsError.value ? '读取失败' : logsLoaded.value ? `${logs.value.length} 条` : '未读取')
  // File tails repeat on every poll, independently of the server cursor.
  const seenLogLines = new Set<string>()
  const logBoxEl = ref<HTMLElement | null>(null)
  const logIndex = ref(0)
  let logRuntimeUptime = 0
  let disposed = false
  let viewInactive = false
  let freshOnReturn = false
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; stopPolling() })
  let statusRevision = 0
  let lastStatus: ControlStatus | null = null
  let statusRequest: AbortController | null = null
  let logsRequest: AbortController | null = null
  let shareRequest: AbortController | null = null
  let shareVisible = false

  // The POST returns the initial snapshot. While it is in flight a status
  // read may already have shown the result, even one the user then dismissed.
  let observedDuringSubmit: ControlOperationView | null = null
  watch(operationSubmitting, submitting => {
    observedDuringSubmit = null
    if (submitting) statusRevision++
  }, { flush: 'sync' })
  watch(operation, (next, previous) => {
    if (operationSubmitting.value && next?.id && next.id !== previous?.id) observedDuringSubmit = next
    // A log read begun before dismiss must not resurrect the dismissed card.
    if (!next && previous) statusRevision++
  }, { flush: 'sync' })
  function applyOperationAdmission(next: ControlOperationView | null | undefined) {
    const observed = observedDuringSubmit
    if (observed && (!next || observed.id === next.id || observed.startedAt >= next.startedAt)) return false
    if (next) operation.value = next
    return true
  }

  // Refresh is read-only. A running operation may itself need a reconnect.
  const canRecheckStatus = computed(() => !serviceChecking.value && !operationSubmitting.value)
  function recheckStatus() { if (canRecheckStatus.value) void pollStatus(true) }

  const opBusy = computed(() => operationSubmitting.value || !!(operation.value && operation.value.status === 'running') || modeBusy.value)
  // A failed POST may already have started work. While its explicit probe
  // is pending, leave reconnect and logs available but do not replay a write.
  const canSubmitService = computed(() => statusLoaded.value && !statusError.value && !serviceChecking.value && !opBusy.value)
  // A successful log receipt is not evidence that a pre-start health probe
  // still describes this service. Only offer a restart after a matching probe.
  const opDisconnected = computed(() => statusLoaded.value && !statusError.value && !serviceChecking.value
    && operation.value?.kind === 'comfy-start' && operation.value.status === 'completed' && !comfyOnline.value
    && lastStatus?.operation?.status === 'completed' && sameOperation(operation.value, lastStatus.operation))
  const opStatusLabel = computed(() => {
    if (opDisconnected.value) return '当前未连接'
    const s = operation.value?.status
    if (s === 'failed' && operation.value?.cancelled) return '已取消'
    return s === 'running' ? '进行中' : s === 'completed' ? '完成' : s === 'failed' ? '失败' : ''
  })
  const opCompletedStages = computed(() => {
    const op = operation.value
    const count = op?.stages?.length || 0
    if (!op || !count) return 0
    // stageIndex names the current/last attempted stage, not a finished one.
    return op.status === 'completed' ? count : Math.max(0, Math.min(count, op.stageIndex))
  })
  const opProgress = computed(() => {
    const op = operation.value, count = op?.stages?.length || 0
    const fraction = op?.status === 'running' && (op.workTotal ?? 0) > 0
      ? Math.min(1, (op.workDone ?? 0) / op.workTotal!) : 0
    return count ? (opCompletedStages.value + fraction) / count * 100 : 0
  })
  const ollamaMeta = computed(() => {
    if (!ollamaOnline.value) return '未连接'
    if (!ollamaModels.value.length) return '在线 · 无加载模型'
    const v = fmtVram(ollamaVram.value)
    return '占用 ' + (v || (ollamaModels.value.length + ' 模型'))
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

  function fmt(seconds: number) {
    const v = Math.max(0, Number(seconds) || 0)
    if (v < 60) return v + ' 秒'
    const m = Math.floor(v / 60)
    return m < 60 ? m + ' 分钟' : Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分钟'
  }
  function fmtVram(bytes: number) {
    const n = Number(bytes) || 0
    if (n <= 0) return ''
    if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(0) + ' MB'
    return (n / 1024 ** 3).toFixed(1) + ' GB'
  }
  function lineClass(line: string) {
    const low = line.toLowerCase()
    if (low.includes('error') || low.includes('failed') || low.includes('失败')) return 'err'
    if (low.includes('started') || low.includes('ready') || low.includes('已启') || low.includes('就绪')) return 'info'
    return ''
  }

  function renderStatus(data: ControlStatus, engineAtProbe: number) {
    if (disposed) return
    lastStatus = data
    // A terminal receipt from the log fallback can overtake the health probe.
    // Keep its other health fields, but never reopen the same operation.
    if (data.operation?.status === 'running' && operation.value?.status !== 'running'
      && sameOperation(data.operation, operation.value)) {
      data = { ...data, operation: operation.value, modeBusy: false }
    }
    statusLoaded.value = true
    statusError.value = data.ok === false ? (data.error || '服务状态暂时不可用') : ''
    // A degraded probe's defaults do not confirm a stop. Keep the previous
    // stop action available; statusError still blocks starts and invitations.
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
    comfyManaged.value = !!data.comfyManaged
    ollamaModels.value = Array.isArray(data.ollamaModels) ? data.ollamaModels : []
    ollamaVram.value = Number(data.ollamaVram) || 0
    modeBusy.value = !!data.modeBusy
    if (data.ok || data.operation) {
      operation.value = data.operation ?? null
      statusRevision++
    }
    selfHealing.value = data.selfHealing && typeof data.selfHealing === 'object' ? data.selfHealing : null
    // The invitation is only returned by the local-only share endpoint.
    syncShareLink()
    if (data.localLink) localLink.value = data.localLink
    if (data.uptime != null) uptime.value = '网站已运行 ' + fmt(data.uptime)
    if (data.scripts) scripts.value = { ...scripts.value, ...data.scripts }
    if (data.webBuild) webBuild.value = {
      distReady:!!data.webBuild.distReady,
      builtAt:data.webBuild.builtAt || null,
      stale:!!data.webBuild.stale,
    }

    const displayedConfig = data.restartRequired && data.savedConfig ? data.savedConfig : data
    syncConfigField(sdHost, displayedConfig.sdHost)
    syncConfigField(comfyHost, displayedConfig.comfyHost)
    syncConfigField(ttsHost, displayedConfig.ttsHost)
    if (data.ok && displayedConfig.ttsEngine && engineConfirmation === engineAtProbe) currentEngine.value = displayedConfig.ttsEngine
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
    // A degraded probe contains defaults, not the saved preference.
    if (data.ok && !savingAutoStartVoice.value && typeof data.autoStartVoice === 'boolean') {
      if (pendingAutoStartVoice.value !== null) {
        autoStartVoiceIssue.value = pendingAutoStartVoice.value === data.autoStartVoice
          ? '' : '已核对，当前设置与刚才的选择不一致。如需更改，请重试。'
        if (!autoStartVoiceIssue.value) showToast('已核对，语音自动启动偏好与刚才的选择一致')
        pendingAutoStartVoice.value = null
      } else if (autoStartVoice.value !== data.autoStartVoice) autoStartVoiceIssue.value = ''
      autoStartVoice.value = data.autoStartVoice
    }

    actionBusy.value = data.operation?.status === 'running'
    const imageOnline = data.comfyOnline
    imageProvider.value = data.imageProvider === undefined ? 'comfy' : data.imageProvider
    if (imageProvider.value === 'remote') {
      feedbackKey.value = data.nativeRuntimeFilesReady ? 'remoteReady' : 'remoteUnready'
      actionNoteKey.value = data.nativeRuntimeFilesReady ? 'remoteModels' : 'checkRemote'
    } else if (imageProvider.value === 'native') {
      feedbackKey.value = data.nativeRuntimeFilesReady ? 'nativeReady' : 'nativeUnready'
      actionNoteKey.value = data.nativeRuntimeFilesReady
        ? 'nativeReadyNote'
        : 'nativeUnreadyNote'
    } else if (imageProvider.value === null) {
      feedbackKey.value = 'engineUnconfirmed'
      actionNoteKey.value = 'engineCheck'
    } else if (imageOnline && data.ttsOnline && (data.llama?.online || data.ollamaOnline)) {
      feedbackKey.value = 'studioReady'
      actionNoteKey.value = 'studioReadyNote'
    } else if (imageOnline && data.ttsOnline) {
      feedbackKey.value = 'drawVoiceReady'
      actionNoteKey.value = 'drawVoiceNote'
    } else if (imageOnline) {
      feedbackKey.value = 'drawReady'
      actionNoteKey.value = 'drawReadyNote'
    } else if (data.ttsOnline) {
      feedbackKey.value = 'voiceReady'
      actionNoteKey.value = 'voiceReadyNote'
    } else {
      feedbackKey.value = 'browseReady'
      actionNoteKey.value = 'browseReadyNote'
    }
    if (data.restartRequired) {
      feedbackKey.value = 'savedRestart'
      actionNoteKey.value = 'savedRestartNote'
    }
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
  // An invitation belongs only to the last confirmed active connection.
  // Dropping the text alone lets a late read restore it after a stop.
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
    // A timer must not abort a user's slower fresh probe and replace it with cached status.
    if (disposed || (statusRequest && !force)) return
    // A late action receipt still settles its own edits and operation. Defer
    // only its probe, folding freshness into the next activation's single read.
    if (viewInactive) {
      freshOnReturn ||= force
      return
    }
    if (force) serviceChecking.value = true
    statusRequest?.abort()
    const controller = new AbortController()
    statusRequest = controller
    // Healthy status already includes the operation. Hedge a slow probe and
    // fall back immediately on failure, without reading hidden log tails twice.
    const revision = statusRevision
    let fallback: number | undefined
    function readOperationIfStale() {
      fallback = undefined
      if (statusRequest === controller && pollingVisible && !logsOpen.value && revision === statusRevision) void pollLogs()
    }
    if (!force && !logsOpen.value && opBusy.value) fallback = window.setTimeout(readOperationIfStale, 750)
    try {
      const probeOwner = runtimeResourceIdentity()
      const engineAtProbe = engineConfirmation
      const data = await controlApi.getStatus({ fresh: force || freshOnReturn, signal: controller.signal })
      if (statusRequest !== controller || controller.signal.aborted) return
      // A restarted web runtime can already have caught up to the old log count.
      // Degraded probes return conservative defaults, not an authoritative uptime.
      if (data.ok) {
        if (data.uptime < logRuntimeUptime) logIndex.value = 0
        logRuntimeUptime = data.uptime
      }
      renderStatus(data, engineAtProbe)
      // A late probe must not grant control of a different runtime's process.
      llamaOwner.value = data.llama?.managed ? probeOwner : null
      // 探测失败现在是 200 + ok:false + degraded（与三个同族 *-status 一致）。
      // 之前后端回 500，这里的 `if (!r.ok) return` 会把状态墙冻在上一次的值上，
      // 用户看到的是"点了没反应"而不是"探测失败"。
      if (data.ok === false && data.error) showToast('服务探测失败：' + data.error, true)
    } catch {
      if (statusRequest === controller && !controller.signal.aborted) {
        serviceChecking.value = false
        statusError.value = '无法连接本机控制服务'
        clearShareLink()
      }
    } finally {
      if (fallback !== undefined) {
        window.clearTimeout(fallback)
        readOperationIfStale()
      }
      if (statusRequest === controller) {
        statusRequest = null
        freshOnReturn = false
      }
    }
  }

  function applyLoggedOperation(next: ControlOperationView, revision: number) {
    if (operationSubmitting.value) return
    const current = operation.value
    if (current) {
      const same = sameOperation(current, next)
      // Only a matching receipt can settle the pending operation. Either
      // channel can be the first to report its terminal state.
      if (current.status === 'running' && !same) return
      if (same && current.status !== 'running') return
      if (same && next.status !== 'running') {
        operation.value = next
        modeBusy.value = false
        actionBusy.value = false
        return
      }
    }
    if (revision === statusRevision) operation.value = next
  }

  async function pollLogs(force = false) {
    // Operations retain their log fallback even when the optional console is closed.
    if (disposed || viewInactive || (!force && !logsOpen.value && !opBusy.value) || (logsRequest && !force)) return
    logsRequest?.abort()
    const controller = new AbortController()
    logsRequest = controller
    logsLoading.value = true
    const revision = statusRevision
    try {
      const since = logIndex.value
      const data: ControlLogs = await controlApi.getLogs(since, { signal: controller.signal })
      if (logsRequest !== controller || controller.signal.aborted) return
      if (data.operation) applyLoggedOperation(data.operation, revision)
      let followingTail = false
      // An out-of-range cursor returns file tails only. Re-read the new process's
      // buffer once, without acknowledging unseen entries or waking a closed panel.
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
      // 2026-08-16 审计：游标改为服务端权威 controlLogs 总长（total），而不是按本批
      // logs.length 自增——本批混入每文件 ≤30 行文件尾行，旧实现把游标逐轮推过头，
      // 新 controlLogs 从此永不上屏（逐条吞日志）。服务端保证 total 不含尾行。
      logIndex.value = data.total
      logsLoaded.value = true; logsError.value = ''
      if (followingTail) {
        await nextTick()
        if (logsRequest === controller && logsOpen.value && logBoxEl.value) logBoxEl.value.scrollTop = logBoxEl.value.scrollHeight
      }
    } catch (error) {
      if (logsRequest !== controller || controller.signal.aborted) return
      if (error instanceof ApiClientError && (error.status === 403 || error.status === 421)) {
        resetLogSource()
      }
      logsError.value = '运行日志暂时无法读取，请检查连接后重试。'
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
  // Clearing the display keeps its cursor. A different desktop runtime or a lost
  // permission must instead discard both the cursor and the old tail cache.
  function resetLogSource() {
    clearLogs()
    seenLogLines.clear()
    logRuntimeUptime = 0
    logIndex.value = 0
    logsLoaded.value = false
    logsError.value = ''
  }
  watch(runtimeResourceIdentity, () => { resetLogSource(); clearShareLink() }, { flush: 'sync' })
  watch(logsOpen, open => {
    if (open) void pollLogs()
    else if (!opBusy.value) cancelLogRead()
  }, { flush: 'sync' })
  // 轮询底座（2026-08-28 审计 P1-9）：3s 状态/日志轮询收敛到 usePolling，
  // in-flight 去重、页面隐藏暂停（paused=document.hidden）、回前台 sync 续跑。
  let pollingVisible = true
  let stopVisibility: (() => void) | undefined
  const polling = usePolling({
    intervalMs: 3000,
    tickTimeoutMs: 10_000,
    tick: async () => {
      const readLogsNow = logsOpen.value || !!statusRequest
      await Promise.all([pollStatus(), readLogsNow && pollLogs()])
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
    // KeepAlive retains drafts and operations, not proof of the current engine.
    // Invalidate before the next route resolves, not after its panels mount.
    if (!disposed) {
      statusLoaded.value = false
      statusError.value = ''
    }
  }

  return {
    tunnelActive, comfyOnline, ttsOnline, ollamaOnline, llamaOnline,llamaManaged,llamaLabel,comfyManaged, ollamaModels, ollamaVram, selfHealing,
    modeBusy, operation, operationSubmitting, applyOperationAdmission, serviceChecking, statusLoaded, statusError, scripts,
    sdHost, comfyHost, ttsHost, ttsEngine, ttsApi, activeVoiceEngine, voiceNeneLora, voiceNatsumeLora, voiceNeneGpt, voiceNeneSovits, voiceNatsumeGpt, voiceNatsumeSovits, voiceNeneRef, voiceNenePrompt, voiceNatsumeRef, voiceNatsumePrompt, autoStartVoice, savingAutoStartVoice,
    pendingAutoStartVoice, autoStartVoiceIssue, canSaveAutoStartVoice,
    tunnelStatus, tunnelManaged, shareLink, shareLinkFailed, clearShareLink, localLink, uptime, actionBusy, webBuild,
    feedbackText, actionNote, overviewFeedback, imageProvider, nativeRuntimeFilesReady, logs, logBoxEl,
    logsOpen, logsLoading, logsLoaded, logsError, logsSummary,
    opBusy, opDisconnected, opStatusLabel, opProgress, opCompletedStages, ollamaMeta, voiceConfiguredCount,
    lastStatus: () => lastStatus,
    configRevision, hasConfigEdit, captureConfigEdits, acknowledgeConfigEdits,
    canRecheckStatus, canSubmitService, recheckStatus, pollStatus, pollLogs, clearLogs, startPolling, stopPolling, setShareVisible,
    setViewActive,
    lineClass,
  }
}
