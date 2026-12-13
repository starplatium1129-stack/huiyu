import { computed, inject, provide, ref, watch, type InjectionKey } from 'vue'
import { getDesktopCapabilities } from '../platform/desktop/capabilities.ts'
import { downloadBlob } from '../utils/artworkDownload.ts'
import { localSetupApi } from '@/api/localSetupApi'
import { controlApi, type ControlService, type ControlServiceAction } from '../api/controlApi.ts'
import { maintenanceApi } from '../api/maintenanceApi.ts'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { ControlStatus } from '@/types/api'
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
  const cancellingOperation = ref('')
  const cancellationRequested = ref('')
  const canCancelOperation = computed(() => {
    const op = status.operation.value
    return op?.status === 'running' && op.cancelAllowed !== false
      && ['comfy-start', 'llama-start', 'prepare-environment'].includes(op.kind)
  })
  const operationCancelling = computed(() => !!status.operation.value?.id
    && [cancellingOperation.value, cancellationRequested.value].includes(status.operation.value.id))
  async function cancelOperation() {
    const op = status.operation.value
    if (!op || !canCancelOperation.value || operationCancelling.value) return
    cancellingOperation.value = op.id
    try {
      await localSetupApi.cancelEnvironment(op.id)
      cancellationRequested.value = op.id
      showToast('正在取消，已下载文件保留')
    } catch (cause) { showToast(errorMessage(cause, '取消未确认，请重试'), true) }
    finally { cancellingOperation.value = ''; await status.pollStatus(true) }
  }

  function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) return error.message
    const text = String(error ?? '').trim()
    return text || fallback
  }
  function buildConfigPayload() {
    if (importedVoiceIdentity !== null && importedVoiceIdentity !== runtimeResourceIdentity()) throw new Error('工作区已切换，请重新读取声线配置')
    const last = status.lastStatus()
    const voices = last?.restartRequired ? last.savedConfig?.voices : last?.voices
    const combine = (id: 'nene' | 'natsume') => {
      const engine = status.ttsEngine.value
      const imported = (engine === 'gpt-sovits-native' || engine === 'voxcpm2') ? importedVoices.value[id] : undefined, saved = voices?.[id] || {}
      if (!imported) return saved
      const fields = engine === 'voxcpm2'
        ? (id === 'nene' ? [status.voiceNeneRef, status.voiceNenePrompt, status.voiceNeneLora] : [status.voiceNatsumeRef, status.voiceNatsumePrompt, status.voiceNatsumeLora])
        : (id === 'nene' ? [status.voiceNeneRef, status.voiceNenePrompt, status.voiceNeneGpt, status.voiceNeneSovits] : [status.voiceNatsumeRef, status.voiceNatsumePrompt, status.voiceNatsumeGpt, status.voiceNatsumeSovits])
      const values = engine === 'voxcpm2'
        ? [imported.refAudioPath, imported.promptText, imported.loraWeightsPath]
        : [imported.refAudioPath, imported.promptText, imported.gptWeightsPath, imported.sovitsWeightsPath]
      if (fields.some((field, index) => field.value.trim() !== values[index]?.trim())) return saved
      const refs = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      return { ...imported, ...saved, references: { ...refs(imported.references), ...refs(saved.references) } }
    }
    const neneBase = combine('nene')
    const natBase = combine('natsume')
    return {
      sdHost: status.sdHost.value.trim(),
      comfyHost: status.comfyHost.value.trim(),
      ttsHost: status.ttsHost.value.trim(),
      ttsEngine: status.ttsEngine.value,
      voices: {
        ...voices,
        nene: { ...neneBase, loraWeightsPath: status.voiceNeneLora.value.trim(), ...(status.ttsEngine.value === 'gpt-sovits-native' ? { gptWeightsPath: status.voiceNeneGpt.value.trim(), sovitsWeightsPath: status.voiceNeneSovits.value.trim() } : {}), refAudioPath: status.voiceNeneRef.value.trim(), promptText: status.voiceNenePrompt.value.trim(), promptLang: 'ja', textLang: 'ja' },
        natsume: { ...natBase, loraWeightsPath: status.voiceNatsumeLora.value.trim(), ...(status.ttsEngine.value === 'gpt-sovits-native' ? { gptWeightsPath: status.voiceNatsumeGpt.value.trim(), sovitsWeightsPath: status.voiceNatsumeSovits.value.trim() } : {}), refAudioPath: status.voiceNatsumeRef.value.trim(), promptText: status.voiceNatsumePrompt.value.trim(), promptLang: 'ja', textLang: 'ja' },
      },
    }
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
    const payload = buildConfigPayload()
    const snapshot = status.captureConfigEdits()
    const result = await controlApi.saveConfig(payload)
    const hasNewerEdits = status.acknowledgeConfigEdits(snapshot)
    status.pollStatus(true)
    return { result, hasNewerEdits }
  }

  const savingConfig = ref(false)
  const configSaved = ref(false)
  watch([status.sdHost, status.comfyHost, status.ttsHost, status.ttsEngine, status.voiceNeneLora, status.voiceNatsumeLora, status.voiceNeneGpt, status.voiceNeneSovits, status.voiceNatsumeGpt, status.voiceNatsumeSovits,
    status.voiceNeneRef, status.voiceNenePrompt, status.voiceNatsumeRef, status.voiceNatsumePrompt], () => { configSaved.value = false })
  async function saveConfig(event?: Event) {
    if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229)) return
    if (savingConfig.value || status.opBusy.value || !status.statusLoaded.value) return
    savingConfig.value = true
    configSaved.value = false
    status.feedbackText.value = '正在保存并重新检测…'
    try {
      const { result, hasNewerEdits } = await saveConfigDraft()
      configSaved.value = !hasNewerEdits
      const message = result?.restartRequired ? (result.message || '配置已保存，重新启动应用后生效') : '生成服务配置已保存'
      showToast(hasNewerEdits ? message + '；后续修改尚未保存' : message)
    } catch (e) { showToast(errorMessage(e, '保存失败'), true); status.pollStatus() }
    finally { savingConfig.value = false }
  }

  async function saveAutoStartVoice() {
    if (status.savingAutoStartVoice.value) return
    const requested = status.autoStartVoice.value
    status.savingAutoStartVoice.value = true
    try {
      const result = await controlApi.savePreference(requested)
      const acknowledged = typeof result.autoStartVoice === 'boolean' ? result.autoStartVoice : requested
      status.autoStartVoice.value = acknowledged
      showToast(acknowledged ? '已开启：下次自动启动语音' : '已关闭：语音改为按需启动')
    } catch (e) {
      showToast('保存结果尚未确认：' + errorMessage(e, '连接中断') + '；正在重新读取设置', true)
    } finally {
      status.savingAutoStartVoice.value = false
      await status.pollStatus(true)
    }
  }

  async function serviceAction(service: ControlService, action: ControlServiceAction) {
    if (status.opBusy.value) { showToast('有操作正在进行，请稍候', true); return }
    status.operationSubmitting.value = true
    showToast((action === 'start' ? '正在启动' : action === 'stop' ? '正在停止' : '正在处理') + '…')
    try {
      const data = await controlApi.serviceAction(service, action)
      if (data.operation) status.operation.value = data.operation
      showToast(data.message || '已提交')
      status.pollStatus(true); status.pollLogs(true)
    } catch (e) { showToast(errorMessage(e, '操作失败'), true); status.pollStatus(true) }
    finally { status.operationSubmitting.value = false }
  }

  async function switchMode(mode: 'draw' | 'chat') {
    if (status.opBusy.value) { showToast('有操作正在进行，请稍候', true); return }
    status.operationSubmitting.value = true
    showToast(mode === 'draw' ? '切换到绘图优先…' : '切换到聊天优先…')
    try {
      const data = await controlApi.switchMode(mode)
      if (data.operation) status.operation.value = data.operation
      status.modeBusy.value = true
      showToast(data.message || '模式切换已开始')
      status.pollStatus(true); status.pollLogs(true)
    } catch (e) { showToast(errorMessage(e, '模式切换失败'), true); status.pollStatus(true) }
    finally { status.operationSubmitting.value = false }
  }

  async function doStart() {
    if (status.opBusy.value || shareAction.value) return
    if (status.statusError.value) { showToast('请先重新检测本机控制服务', true); return }
    if (!status.lastStatus()) { showToast('控制面板仍在读取配置，请稍候再试', true); status.pollStatus(); return }
    shareAction.value = 'start'
    try {
      await controlApi.start(true)
      showToast('已请求启动公网分享，连接成功后会显示链接')
      status.startPolling()
    } catch (e) { showToast('启动失败：' + errorMessage(e, '未知原因'), true) }
    finally { await status.pollStatus(true); shareAction.value = null }
  }

  async function doStop() {
    if (shareAction.value) return
    shareAction.value = 'stop'
    try {
      await controlApi.stop()
      showToast('好友试玩已停止，邀请链接已失效')
      status.shareLink.value = ''
      status.tunnelStatus.value = 'disabled'
      status.tunnelActive.value = false
    } catch (e) { showToast('停止失败：' + errorMessage(e, '未知原因'), true) }
    finally { await status.pollStatus(true); shareAction.value = null }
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
    errorMessage, saveConfig, savingConfig, configSaved, saveAutoStartVoice, readExistingVoices, readingVoices, shareAction,
    serviceAction, switchMode, doStart, doStop, exportDiag, exportingDiag,
    buildWeb, buildingWeb, canCancelOperation, operationCancelling, cancelOperation,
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
