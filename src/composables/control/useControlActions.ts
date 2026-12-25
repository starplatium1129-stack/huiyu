import { IRODORI_ENGINE } from '@/application/voice/enginePolicy'
import { computed, ref, watch } from 'vue'
import { getDesktopCapabilities } from '../../platform/desktop/capabilities.ts'
import { downloadBlob } from '../../utils/artworkDownload.ts'
import { localSetupApi } from '@/api/localSetupApi'
import { controlApi, type ControlService, type ControlServiceAction } from '../../api/controlApi.ts'
import { maintenanceApi } from '../../api/maintenanceApi.ts'
import type { ControlConfigPayload, ControlStatus, DownloadSourceMode, VoiceProfileView } from '@/types/api'
import { downloadSourceText } from '@/i18n/downloadSource'
import type { useControlStatus } from './useControlStatus'
import type { VoiceEdit } from '@/application/control/voiceConfiguration'
import { mergeVoiceEdits } from '@/application/control/voiceConfiguration'
import { tComposablesControl } from '@/i18n/composablesControl'

type StatusApi = ReturnType<typeof useControlStatus>

interface ActionHooks {
  showToast: (msg: string, isError?: boolean) => void
}

export function useControlActions(
  status: StatusApi,
  { showToast }: ActionHooks,
) {
  const importedVoices = ref<ControlStatus['voices']>({})
  const readingVoices = ref(false)
  const shareAction = ref<'start' | 'stop' | null>(null)
  const operationId = computed(() => {
    const id = status.operation.value?.id
    return typeof id === 'string' && id.trim() ? id : ''
  })
  const operationCancelling = ref(false)
  const operationDismissing = ref(false)
  const canCancelOperation = computed(() => {
    const op = status.operation.value
    return !!operationId.value && op?.status === 'running' && op.cancelAllowed !== false
      && ['comfy-start', 'llama-start', 'prepare-environment'].includes(op.kind)
  })

  async function cancelOperation() {
    const id = operationId.value
    if (!id || !canCancelOperation.value || operationCancelling.value) return
    operationCancelling.value = true
    try {
      await localSetupApi.cancelEnvironment(id)
      showToast(tComposablesControl('caCancellingKeepFiles'))
    } catch (cause) {
      showToast(errorMessage(cause, tComposablesControl('caCancelUnconfirmed')), true)
    } finally {
      operationCancelling.value = false
      await status.pollStatus(true)
    }
  }

  async function dismissOperation() {
    const id = operationId.value
    if (!id || status.operation.value?.status === 'running' || operationDismissing.value) return
    operationDismissing.value = true
    try {
      await controlApi.dismissOperation(id)
      if (operationId.value === id) status.operation.value = null
    } catch (cause) {
      showToast(errorMessage(cause, tComposablesControl('caDismissFailed')), true)
    } finally {
      operationDismissing.value = false
      await status.pollStatus(true)
    }
  }

  function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) return error.message
    const text = String(error ?? '').trim()
    return text || fallback
  }

  async function buildConfigPayload() {
    const payload: ControlConfigPayload = {}
    const edited = status.hasConfigEdit
    if (edited(status.comfyHost)) payload.comfyHost = status.comfyHost.value.trim()
    const engine = status.ttsEngine.value
    if (engine === IRODORI_ENGINE) return payload
    if (edited(status.ttsHost)) payload.ttsHost = status.ttsHost.value.trim()

    const changes: VoiceEdit[] = []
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
    payload.voices = mergeVoiceEdits(voices, changes)
    return payload
  }

  async function readExistingVoices() {
    if (readingVoices.value || status.opBusy.value) return
    readingVoices.value = true
    try {
      const { voices } = await controlApi.existingVoiceProfiles()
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
      showToast(adopted ? tComposablesControl('caVoicesReadCount', { count: adopted }) : tComposablesControl('caNoCompleteVoices'), !adopted)
    } catch (error) {
      showToast(errorMessage(error, tComposablesControl('caReadVoicesFailed')), true)
    } finally { readingVoices.value = false }
  }

  async function saveConfigDraft() {
    const irodori = status.ttsEngine.value === IRODORI_ENGINE
    const snapshot = status.captureConfigEdits()
    if (irodori) for (const field of snapshot.keys()) { if (field !== status.comfyHost) snapshot.delete(field) }
    const payload = await buildConfigPayload()
    if (!Object.keys(payload).length) return null
    const result = await controlApi.saveConfig(payload)
    const hasNewerEdits = status.acknowledgeConfigEdits(snapshot)
    if (!hasNewerEdits && payload.voices) importedVoices.value = {}
    void status.pollStatus(true)
    return { result, hasNewerEdits }
  }

  const savingConfig = ref(false)
  const configSaved = ref(false)
  const configIssue = ref('')
  const configNotice = ref('')
  watch(status.configRevision, () => {
    configSaved.value = false
    configIssue.value = ''
    configNotice.value = tComposablesControl('caUnsavedChanges')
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
        configNotice.value = tComposablesControl('caNoUnsavedChanges')
        return
      }
      const { result, hasNewerEdits } = saved
      configSaved.value = !hasNewerEdits
      const message = result?.restartRequired ? (result.message || tComposablesControl('caSavedRestartRequired')) : tComposablesControl('caServiceConfigSaved')
      configNotice.value = hasNewerEdits ? tComposablesControl('caSubsequentUnsaved', { message }) : message
      showToast(configNotice.value)
    } catch (e) {
      configIssue.value = errorMessage(e, tComposablesControl('caSaveFailedRetry'))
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
      const confirmed = typeof result.autoStartVoice === 'boolean' ? result.autoStartVoice : requested
      status.autoStartVoice.value = confirmed
      showToast(confirmed ? tComposablesControl('caAutoVoiceOn') : tComposablesControl('caAutoVoiceOff'))
    } catch (cause) {
      status.autoStartVoice.value = previous
      const message = tComposablesControl('caSavePrefFailed', { error: errorMessage(cause, tComposablesControl('caCheckSettingsRetry')) })
      status.autoStartVoiceIssue.value = message
      showToast(message, true)
    } finally {
      status.savingAutoStartVoice.value = false
      void status.pollStatus(true)
    }
  }

  async function saveDownloadSource(requested: DownloadSourceMode) {
    if (!status.canSaveDownloadSource.value || requested === status.downloadSourceMode.value) return
    const previous = status.downloadSourceMode.value
    status.savingDownloadSource.value = true
    status.downloadSourceIssue.value = ''
    status.downloadSourceMode.value = requested
    try {
      const result = await controlApi.saveConfig({ downloadSourceMode: requested })
      const confirmed = result.downloadSourceMode === 'auto' || result.downloadSourceMode === 'china' || result.downloadSourceMode === 'direct'
        ? result.downloadSourceMode
        : requested
      status.downloadSourceMode.value = confirmed
      const msgKey = confirmed === 'china' ? 'savedChina' : confirmed === 'direct' ? 'savedDirect' : 'savedAuto'
      showToast(downloadSourceText(msgKey))
    } catch (cause) {
      status.downloadSourceMode.value = previous
      const message = downloadSourceText('saveFailed', { error: errorMessage(cause, tComposablesControl('caCheckSettingsRetry')) })
      status.downloadSourceIssue.value = message
      showToast(message, true)
    } finally {
      status.savingDownloadSource.value = false
      void status.pollStatus(true)
    }
  }

  async function serviceAction(service: ControlService, action: ControlServiceAction) {
    if (!status.canSubmitService.value) { showToast(tComposablesControl('caWaitServiceConfirm'), true); return }
    status.operationSubmitting.value = true
    showToast(action === 'start' ? tComposablesControl('caStarting') : action === 'stop' ? tComposablesControl('caStopping') : tComposablesControl('caProcessing'))
    try {
      const data = await controlApi.serviceAction(service, action)
      if (data.operation) status.operation.value = data.operation
      showToast(data.message || tComposablesControl('caSubmitted'))
      void status.pollStatus(true)
      if (status.logsOpen.value) void status.pollLogs(true)
    } catch (e) {
      showToast(errorMessage(e, tComposablesControl('caOpFailed')), true)
      void status.pollStatus(true)
    } finally { status.operationSubmitting.value = false }
  }

  async function switchMode(mode: 'draw' | 'chat') {
    if (!status.canSubmitService.value) { showToast(tComposablesControl('caWaitServiceConfirm'), true); return }
    status.operationSubmitting.value = true
    showToast(mode === 'draw' ? tComposablesControl('caSwitchDrawMode') : tComposablesControl('caSwitchChatMode'))
    try {
      const data = await controlApi.switchMode(mode)
      if (data.operation) status.operation.value = data.operation
      status.modeBusy.value = !data.operation || data.operation.status === 'running'
      showToast(data.message || tComposablesControl('caModeSwitchStarted'))
      void status.pollStatus(true)
      if (status.logsOpen.value) void status.pollLogs(true)
    } catch (e) {
      showToast(errorMessage(e, tComposablesControl('caModeSwitchFailed')), true)
      void status.pollStatus(true)
    } finally { status.operationSubmitting.value = false }
  }

  async function doStart() {
    if (!status.canSubmitService.value || status.tunnelActive.value) return
    await changeShare('start')
  }
  async function doStop() {
    if (!status.tunnelActive.value) return
    await changeShare('stop')
  }
  async function changeShare(action: 'start' | 'stop') {
    if (shareAction.value) return
    shareAction.value = action
    const starting = action === 'start'
    const verb = starting ? tComposablesControl('caActionStart') : tComposablesControl('caActionStop')
    try {
      if (starting) {
        await controlApi.start(true)
        status.startPolling()
      } else {
        await controlApi.stop()
        status.tunnelStatus.value = 'disabled'
        status.tunnelActive.value = false
      }
      status.clearShareLink()
      await status.pollStatus(true)
      const current = !status.tunnelActive.value
        ? tComposablesControl('caShareOffline')
        : status.tunnelStatus.value === 'connecting'
          ? tComposablesControl('caShareConnecting')
          : tComposablesControl('caShareOnline')
      showToast(starting ? tComposablesControl('caShareStarted', { state: current }) : tComposablesControl('caShareStopped'))
    } catch (cause) {
      status.clearShareLink()
      showToast(tComposablesControl('caShareRejected', { verb, issue: errorMessage(cause, tComposablesControl('caNoClearReceipt')) }), true)
      void status.pollStatus(true)
    } finally {
      shareAction.value = null
    }
  }

  const exportingDiag = ref(false)
  async function exportDiag() {
    if (exportingDiag.value) return
    exportingDiag.value = true
    showToast(tComposablesControl('caPreparingDiag'))
    try {
      const data = await controlApi.getDiagnostics()
      const [{ buildDiagnosticExport }, { version }, { DATA_VERSION }] = await Promise.all([
        import('../../utils/localDiagnostics.ts'), import('../../../package.json'), import('../../stores/sceneStore'),
      ])
      const report = buildDiagnosticExport(data, version, DATA_VERSION)
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)
      downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' }), 'huiyu-diagnostics-' + stamp + '.json')
      showToast(tComposablesControl('caDiagDownloadStarted'))
    } catch (e) { showToast(errorMessage(e, tComposablesControl('caDiagExportFailed')), true) }
    finally { exportingDiag.value = false }
  }

  const buildingWeb = ref(false)
  async function buildWeb() {
    if (buildingWeb.value) return
    buildingWeb.value = true
    if (getDesktopCapabilities()) {
      try {
        if (await getDesktopCapabilities()!.isPackaged()) {
          showToast(tComposablesControl('caDesktopNoRebuild'), true)
          buildingWeb.value = false
          return
        }
      } catch { /* 查询失败继续走服务端，501 兜底 */ }
    }
    showToast(tComposablesControl('caBuildingWeb'))
    try {
      const data = await maintenanceApi.buildWeb()
      showToast(tComposablesControl('caWebRebuilt', { seconds: Math.round(data.durationMs / 1000) }))
    } catch (e) {
      showToast(tComposablesControl('caBuildFailed', { error: errorMessage(e, tComposablesControl('caUnknownReason')) }), true)
    } finally {
      buildingWeb.value = false
      void status.pollStatus(true)
    }
  }

  return {
    errorMessage, saveConfig, savingConfig, configSaved, configIssue, configNotice, saveAutoStartVoice, saveDownloadSource, readExistingVoices, readingVoices, shareAction,
    serviceAction, switchMode, doStart, doStop, exportDiag, exportingDiag,
    buildWeb, buildingWeb, operationId, canCancelOperation, operationCancelling, cancelOperation, operationDismissing, dismissOperation,
  }
}
