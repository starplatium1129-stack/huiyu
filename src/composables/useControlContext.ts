import { computed, inject, provide, ref, watch, type InjectionKey } from 'vue'
import { getDesktopCapabilities } from '../platform/desktop/capabilities.ts'
import { downloadBlob } from '../utils/artworkDownload.ts'
import { localSetupApi } from '@/api/localSetupApi'
import { ApiClientError } from '@/api/client'
import { controlApi, type ControlService, type ControlServiceAction } from '../api/controlApi.ts'
import { maintenanceApi } from '../api/maintenanceApi.ts'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { ControlConfigPayload, ControlStatus, VoiceProfileView } from '@/types/api'
import { useControlStatus } from './useControlStatus'
import { useToast } from './useToast'

type StatusApi = ReturnType<typeof useControlStatus>

interface ActionHooks {
  showToast: (msg: string, isError?: boolean) => void
}

function useControlActions(
  status: StatusApi,
  { showToast }: ActionHooks,
) {
  const importedVoices = ref<ControlStatus['voices']>({})
  let importedVoiceIdentity: string | null = null
  const readingVoices = ref(false)
  const shareAction = ref<'start' | 'stop' | null>(null)
  // Polling can replace the displayed task before its action settles. An
  // older reply must not unlock the next task or report an error against it.
  const operationId = computed(() => {
    const id = status.operation.value?.id
    return typeof id === 'string' && id.trim() ? id : ''
  })
  const cancellingOperations = ref(new Set<string>())
  const dismissingOperations = ref(new Set<string>())
  const cancellationRequested = ref('')
  const canCancelOperation = computed(() => {
    const op = status.operation.value
    return !!operationId.value && op?.status === 'running' && op.cancelAllowed !== false
      && ['comfy-start', 'llama-start', 'prepare-environment'].includes(op.kind)
  })
  const operationCancelling = computed(() => !!operationId.value
    && (cancellingOperations.value.has(operationId.value) || cancellationRequested.value === operationId.value))
  const operationDismissing = computed(() => dismissingOperations.value.has(operationId.value))
  async function cancelOperation() {
    const id = operationId.value
    if (!id || !canCancelOperation.value || operationCancelling.value) return
    cancellingOperations.value.add(id)
    const stillRunning = () => operationId.value === id && status.operation.value?.status === 'running'
    try {
      await localSetupApi.cancelEnvironment(id)
      if (!stillRunning()) return
      cancellationRequested.value = id
      showToast('正在取消，已下载文件保留')
    } catch (cause) {
      if (stillRunning()) showToast(errorMessage(cause, '取消未确认，请重试'), true)
    } finally {
      cancellingOperations.value.delete(id)
      if (operationId.value === id) await status.pollStatus(true)
    }
  }
  async function dismissOperation() {
    const id = operationId.value
    if (!id || status.operation.value?.status === 'running' || operationDismissing.value) return
    dismissingOperations.value.add(id)
    try {
      await controlApi.dismissOperation(id)
      if (operationId.value === id) status.operation.value = null
    } catch (cause) {
      if (operationId.value === id) showToast(errorMessage(cause, '关闭记录失败，请重试'), true)
    } finally {
      dismissingOperations.value.delete(id)
      if (!status.operation.value || operationId.value === id) await status.pollStatus(true)
    }
  }

  function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) return error.message
    const text = String(error ?? '').trim()
    return text || fallback
  }
  function actionRejected(cause: unknown) {
    return cause instanceof ApiClientError && cause.kind === 'http' && cause.status >= 400 && cause.status < 500 && cause.status !== 408
  }
  async function buildConfigPayload(identity: string) {
    if (importedVoiceIdentity !== null && importedVoiceIdentity !== identity) throw new Error('工作区已切换，请重新读取声线配置')
    const payload: ControlConfigPayload = {}
    const edited = status.hasConfigEdit
    if (edited(status.comfyHost)) payload.comfyHost = status.comfyHost.value.trim()
    if (edited(status.ttsHost)) payload.ttsHost = status.ttsHost.value.trim()

    // Capture exactly what was edited before awaiting the read. Import metadata
    // still belongs to the displayed profile only while its chosen files match.
    const engine = status.ttsEngine.value
    const changes: { id: string; patch: VoiceProfileView; imported?: VoiceProfileView }[] = []
    for (const id of ['nene', 'natsume'] as const) {
      const nene = id === 'nene'
      const fields = {
        refAudioPath: nene ? status.voiceNeneRef : status.voiceNatsumeRef,
        promptText: nene ? status.voiceNenePrompt : status.voiceNatsumePrompt,
        loraWeightsPath: nene ? status.voiceNeneLora : status.voiceNatsumeLora,
        gptWeightsPath: nene ? status.voiceNeneGpt : status.voiceNatsumeGpt,
        sovitsWeightsPath: nene ? status.voiceNeneSovits : status.voiceNatsumeSovits,
      }
      const patch: VoiceProfileView = {}
      for (const [key, field] of Object.entries(fields)) {
        if (edited(field)) patch[key] = field.value.trim()
      }
      const imported = engine === 'gpt-sovits-native' || engine === 'voxcpm2' ? importedVoices.value[id] : undefined
      const required: (keyof typeof fields)[] = engine === 'voxcpm2'
        ? ['refAudioPath', 'promptText', 'loraWeightsPath']
        : ['refAudioPath', 'promptText', 'gptWeightsPath', 'sovitsWeightsPath']
      if (imported && required.every(key => fields[key].value.trim() === imported[key]?.trim())) {
        changes.push({ id, patch, imported })
      } else if (Object.keys(patch).length) changes.push({ id, patch })
    }
    if (!changes.length) return payload
    const { voices } = await controlApi.savedVoiceProfiles()
    const refs = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    for (const { id, patch, imported } of changes) {
      const saved = voices[id]
      const profile = { ...imported, ...saved, ...patch }
      if (imported) profile.references = { ...refs(imported.references), ...refs(saved?.references) }
      if (!saved) {
        profile.promptLang ??= 'ja'
        profile.textLang ??= 'ja'
      }
      voices[id] = profile
    }
    payload.voices = voices
    return payload
  }

  async function readExistingVoices() {
    if (readingVoices.value || status.opBusy.value) return
    readingVoices.value = true
    try {
      const identity = runtimeResourceIdentity()
      if (importedVoiceIdentity !== null && importedVoiceIdentity !== identity) throw new Error('工作区已切换，请刷新后重新读取声线配置')
      const { voices } = await controlApi.existingVoiceProfiles()
      if (identity !== runtimeResourceIdentity()) throw new Error('工作区已切换，请重新读取声线配置')
      const fill = (field: { value: string }, value: unknown) => {
        if (!field.value.trim() && typeof value === 'string') field.value = value
      }
      let adopted = 0
      const isVox = status.ttsEngine.value === 'voxcpm2'
      for (const id of ['nene', 'natsume'] as const) {
        const profile = voices[id]
        if (!profile) continue
        const nene = id === 'nene'
        const fields = isVox
          ? [nene ? status.voiceNeneRef : status.voiceNatsumeRef, nene ? status.voiceNenePrompt : status.voiceNatsumePrompt, nene ? status.voiceNeneLora : status.voiceNatsumeLora]
          : [nene ? status.voiceNeneRef : status.voiceNatsumeRef, nene ? status.voiceNenePrompt : status.voiceNatsumePrompt, nene ? status.voiceNeneGpt : status.voiceNatsumeGpt, nene ? status.voiceNeneSovits : status.voiceNatsumeSovits]
        const values = isVox
          ? [profile.refAudioPath, profile.promptText, profile.loraWeightsPath]
          : [profile.refAudioPath, profile.promptText, profile.gptWeightsPath, profile.sovitsWeightsPath]
        if (values.some(value => typeof value !== 'string' || !value.trim())) continue
        if (fields.some((field, index) => field.value.trim() && field.value.trim() !== values[index])) continue
        importedVoices.value[id] = structuredClone(profile)
        fill(nene ? status.voiceNeneRef : status.voiceNatsumeRef, profile.refAudioPath)
        fill(nene ? status.voiceNenePrompt : status.voiceNatsumePrompt, profile.promptText)
        fill(nene ? status.voiceNeneLora : status.voiceNatsumeLora, profile.loraWeightsPath)
        fill(nene ? status.voiceNeneGpt : status.voiceNatsumeGpt, profile.gptWeightsPath)
        fill(nene ? status.voiceNeneSovits : status.voiceNatsumeSovits, profile.sovitsWeightsPath)
        adopted++
      }
      if (adopted) importedVoiceIdentity = identity
      showToast(adopted ? `已读取 ${adopted} 套声线，请确认后保存` : '没有可填入的完整声线，现有内容已保留', !adopted)
    } catch (error) {
      showToast(errorMessage(error, '未能读取已有声线'), true)
    } finally { readingVoices.value = false }
  }

  async function saveConfigDraft() {
    const identity = runtimeResourceIdentity()
    const snapshot = status.captureConfigEdits()
    const payload = await buildConfigPayload(identity)
    if (identity !== runtimeResourceIdentity()) throw new Error('工作区已切换，请重新读取配置')
    if (!Object.keys(payload).length) return null
    const result = await controlApi.saveConfig(payload).catch(cause => {
      if (actionRejected(cause)) throw cause
      throw new Error('保存结果尚未确认：' + errorMessage(cause, '连接中断') + '。请核对设置后再试。')
    })
    if (identity !== runtimeResourceIdentity()) throw new Error('工作区已切换，请核对原工作区中的保存结果')
    const hasNewerEdits = status.acknowledgeConfigEdits(snapshot)
    if (!hasNewerEdits && payload.voices) {
      importedVoices.value = {}
      importedVoiceIdentity = null
    }
    status.pollStatus(true)
    return { result, hasNewerEdits }
  }

  const savingConfig = ref(false)
  const configSaved = ref(false)
  const configIssue = ref('')
  const configNotice = ref('')
  // Server normalization and background probes are not new edits.
  watch(status.configRevision, () => {
    configSaved.value = false
    configIssue.value = ''
    configNotice.value = '有修改尚未保存'
  }, { flush: 'sync' })
  async function saveConfig(event?: Event) {
    if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229)) return
    if (savingConfig.value || status.opBusy.value || !status.statusLoaded.value) return
    savingConfig.value = true
    configSaved.value = false
    configIssue.value = ''
    configNotice.value = ''
    try {
      const saved = await saveConfigDraft()
      if (!saved) {
        configNotice.value = '当前没有未保存的修改'
        return
      }
      const { result, hasNewerEdits } = saved
      configSaved.value = !hasNewerEdits
      const message = result?.restartRequired ? (result.message || '配置已保存，重新启动应用后生效') : '生成服务配置已保存'
      configNotice.value = hasNewerEdits ? message + '；后续修改尚未保存' : message
      showToast(configNotice.value)
    } catch (e) {
      configIssue.value = errorMessage(e, '保存失败，请检查设置后重试')
      showToast(configIssue.value, true)
      void status.pollStatus(true)
    } finally { savingConfig.value = false }
  }

  async function saveAutoStartVoice(requested: boolean) {
    if (!status.canSaveAutoStartVoice.value || requested === status.autoStartVoice.value) return
    const previous = status.autoStartVoice.value
    status.savingAutoStartVoice.value = true
    status.autoStartVoiceIssue.value = ''
    status.autoStartVoice.value = requested
    try {
      const result = await controlApi.savePreference(requested)
      if (typeof result.autoStartVoice !== 'boolean') throw new Error('未收到偏好设置回执')
      status.autoStartVoice.value = result.autoStartVoice
      showToast(result.autoStartVoice ? '已保存语音自动启动偏好：开启' : '已保存语音自动启动偏好：关闭')
    } catch (cause) {
      // A disconnected recheck must not leave an optimistic switch looking saved.
      status.autoStartVoice.value = previous
      if (actionRejected(cause)) status.autoStartVoiceIssue.value = '未能保存：' + errorMessage(cause, '请检查设置后重试')
      else status.pendingAutoStartVoice.value = requested
    } finally {
      status.savingAutoStartVoice.value = false
      await status.pollStatus(true)
    }
  }

  function checkServiceSubmission(cause: unknown, fallback: string) {
    const reason = errorMessage(cause, fallback)
    showToast(actionRejected(cause) ? reason : '提交结果尚未确认，正在核对服务状态。' + reason, true)
    void status.pollStatus(true)
  }

  async function serviceAction(service: ControlService, action: ControlServiceAction) {
    if (!status.canSubmitService.value) { showToast('请等待服务状态确认后重试', true); return }
    status.operationSubmitting.value = true
    showToast((action === 'start' ? '正在启动' : action === 'stop' ? '正在停止' : '正在处理') + '…')
    try {
      const data = await controlApi.serviceAction(service, action)
      const admitted = status.applyOperationAdmission(data.operation)
      if (admitted) showToast(data.message || '已提交')
      void status.pollStatus(true)
      if (admitted) void status.pollLogs(true)
    } catch (e) { checkServiceSubmission(e, '操作失败') }
    finally { status.operationSubmitting.value = false }
  }

  async function switchMode(mode: 'draw' | 'chat') {
    if (!status.canSubmitService.value) { showToast('请等待服务状态确认后重试', true); return }
    status.operationSubmitting.value = true
    showToast(mode === 'draw' ? '切换到绘图优先…' : '切换到聊天优先…')
    try {
      const data = await controlApi.switchMode(mode)
      const admitted = status.applyOperationAdmission(data.operation)
      if (admitted) {
        status.modeBusy.value = !data.operation || data.operation.status === 'running'
        showToast(data.message || '模式切换已开始')
      }
      void status.pollStatus(true)
      if (admitted) void status.pollLogs(true)
    } catch (e) { checkServiceSubmission(e, '模式切换失败') }
    finally { status.operationSubmitting.value = false }
  }

  async function doStart() {
    if (!status.canSubmitService.value || status.tunnelActive.value) return
    await changeShare('start')
  }
  async function doStop() {
    // Allow an explicit stop even if the last active connection cannot be rechecked.
    if (!status.tunnelActive.value) return
    await changeShare('stop')
  }
  async function changeShare(action: 'start' | 'stop') {
    if (shareAction.value) return
    shareAction.value = action
    const starting = action === 'start'
    const verb = starting ? '开启' : '停止'
    let issue = ''
    let rejected = false
    try {
      if (starting) {
        await controlApi.start(true)
        status.startPolling()
      } else {
        await controlApi.stop()
        status.tunnelStatus.value = 'disabled'
        status.tunnelActive.value = false
      }
    } catch (cause) {
      rejected = actionRejected(cause)
      issue = errorMessage(cause, '未收到明确回执')
    }

    // A lost receipt does not tell us whether public access is still open.
    // Recheck once without replaying the command or reusing a previous invite.
    status.clearShareLink()
    try { await status.pollStatus(true) }
    finally { shareAction.value = null }
    if (rejected) {
      showToast(verb + '请求被拒绝：' + issue, true)
      return
    }
    if (!status.statusLoaded.value || status.statusError.value || status.serviceChecking.value) {
      const result = issue ? verb + '结果尚未确认' : '已收到' + verb + '回执'
      showToast(result + '，请重新连接核对好友试玩的公网访问状态。', true)
      return
    }
    const active = status.tunnelActive.value
    const current = !active ? '未开启' : status.tunnelStatus.value === 'connecting' ? '正在连接' : '公网可访问'
    if (active !== starting) {
      const retry = starting ? '请检查后重试。' : '请再次停止。'
      const detail = issue ? '（' + issue + '）' : ''
      showToast('已核对：好友试玩当前' + current + detail + '。' + retry, true)
    } else if (issue) {
      showToast('未收到明确回执。已核对：好友试玩当前' + current + '。')
    } else {
      showToast(starting ? '好友试玩' + current + '。' : '好友试玩已停止，邀请链接已失效')
    }
  }

  const exportingDiag = ref(false)
  async function exportDiag() {
    if (exportingDiag.value) return
    exportingDiag.value = true
    showToast('正在整理诊断包…')
    try {
      const data = await controlApi.getDiagnostics()
      const [{ buildDiagnosticExport }, { version }, { DATA_VERSION }] = await Promise.all([
        import('../utils/localDiagnostics.ts'), import('../../package.json'), import('../stores/sceneStore'),
      ])
      const report = buildDiagnosticExport(data, version, DATA_VERSION)
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)
      downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' }), 'huiyu-diagnostics-' + stamp + '.json')
      showToast('已发起脱敏诊断包下载，请在下载列表确认')
    } catch (e) { showToast(errorMessage(e, '诊断包导出失败'), true) }
    finally { exportingDiag.value = false }
  }

  const buildingWeb = ref(false)
  async function buildWeb() {
    if (buildingWeb.value) return
    buildingWeb.value = true
    if (getDesktopCapabilities()) {
      try {
        if (await getDesktopCapabilities()!.isPackaged()) {
          showToast('桌面应用模式不支持重建前端（源码不在安装包内）', true)
          buildingWeb.value = false
          return
        }
      } catch { /* 查询失败继续走服务端，501 兜底 */ }
    }
    showToast('正在构建前端，约需 10-30 秒…')
    try {
      const data = await maintenanceApi.buildWeb()
      showToast(`前端已重建（${Math.round(data.durationMs / 1000)} 秒），分享内容已更新`)
    } catch (e) {
      showToast('构建失败：' + errorMessage(e, '未知原因'), true)
    } finally {
      buildingWeb.value = false
      status.pollStatus(true)
    }
  }

  return {
    errorMessage, saveConfig, savingConfig, configSaved, configIssue, configNotice, saveAutoStartVoice, readExistingVoices, readingVoices, shareAction,
    serviceAction, switchMode, doStart, doStop, exportDiag, exportingDiag,
    buildWeb, buildingWeb, operationId, canCancelOperation, operationCancelling, cancelOperation, operationDismissing, dismissOperation,
  }
}

type ControlContext = {
  status: ReturnType<typeof useControlStatus>
  actions: ReturnType<typeof useControlActions>
}
const key: InjectionKey<ControlContext> = Symbol('control-room')

// The room owns one polling loop and one set of drafts across all sections.
export function provideControlContext() {
  const toast = useToast()
  function showToast(message: string, isError = false) {
    if (isError) toast.error(message)
    else toast.info(message)
  }
  const status = useControlStatus({ showToast })
  const context = { status, actions: useControlActions(status, { showToast }) }
  provide(key, context)
  return context
}

export function useOptionalControlContext(): ControlContext | null {
  return inject(key, null)
}

export function useControlContext() {
  const context = inject(key)
  if (!context) throw new Error('Control panels must be inside the control room')
  return context
}
