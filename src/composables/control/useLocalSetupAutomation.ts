import { localChatRecommendation, localSetupSelection, parseDriverMajor } from '@/application/control/localSetupPlan'
import { useLocalSetupBatchDownload } from './useLocalSetupBatchDownload'
import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import type { LocalSetupModel, LocalSetupResponse, LocalSetupDownloadResult } from '../../../types/local-setup'
import type { ControlActionResult } from '../../types/api'
import { localSetupApi } from '@/api/localSetupApi'
import { controlApi } from '../../api/controlApi'
import { inferenceSettingsApi } from '../../api/inferenceSetupApi'
import { waitLocalSetupOperation } from '../../api/localSetupOperation'
import { LOCAL_SETUP_DRAFT_SETTING, readSetupDraft, type SetupDraft } from '../../storage/inferenceSetupRecovery'
import { modelPreparationState, drawingSetupReadiness } from '../../utils/localSetupPreparation'
import { useChatStorage } from '../chat/useChatStorage'
import { settingsRepository, DRAW_ENGINE_SETTING, STARTER_MODEL_SETTING } from '../../storage/settingsRepository'
import { tComposablesControl } from '../../i18n/composablesControl'

const LOCAL_OP_KINDS = new Set(['prepare-environment', 'comfy-start', 'llama-start'])

export function useLocalSetupAutomation(
  snapshot: Ref<LocalSetupResponse>,
  blocked: Ref<boolean>,
  onResult: (result: LocalSetupDownloadResult) => void,
  refresh: () => void,
  statusConfirmed: Ref<boolean>,
  onConfigured: () => void,
) {
  const draft = readSetupDraft(snapshot.value.workspace.path)
  const initial = localSetupSelection(snapshot.value, draft)
  const modelId = ref(initial.modelId), chatId = ref(initial.chatId)
  const drawing = ref(initial.drawing), loras = ref(initial.loras), reviewed = ref(false)
  const environment = ref(initial.environment), llamaEnvironment = ref(initial.llamaEnvironment)
  const busy = ref(false), message = ref(''), error = ref(''), completed = ref(false)
  const engineRestartRequired = ref(false)
  const workProgress = ref<{ done: number; total: number } | null>(null)
  const cancelling = ref(false)
  const recommendation = computed(() => localChatRecommendation(snapshot.value.hardware))
  const imageModels = computed(() => snapshot.value.models.filter(model => model.id.startsWith('anima-') && model.preparation))
  const chatModels = computed(() => snapshot.value.models.filter(model => model.kind === 'chat'))
  const workspace = computed(() => snapshot.value.workspace.path)
  const hasSelection = computed(() => drawing.value || !!chatId.value)
  const download = useLocalSetupBatchDownload(workspace, onResult)
  const chatStorage = useChatStorage(cause => { error.value = cause })
  const hasComfy = computed(() => snapshot.value.comfy.installation === 'present')
  const rebuildComfy = ref(false)
  let disposed = false, cancelled = false
  let activeOperationId = ''
  const unmanagedPortable = computed(() => hasComfy.value && snapshot.value.comfy.layout === 'portable' && snapshot.value.comfy.managedEnvironment?.state !== 'verified')
  const externalEnvironment = computed(() => !rebuildComfy.value && hasComfy.value && (!['portable', 'venv'].includes(snapshot.value.comfy.layout) || unmanagedPortable.value))
  const stage = ref<'environment' | 'models' | 'service' | 'validation' | null>(null)
  let restoringDraft = false

  function saveDraft() {
    if (disposed) return
    const value: SetupDraft = {
      workspace: workspace.value, modelId: modelId.value, chatId: chatId.value,
      drawing: drawing.value, loras: loras.value,
      environment: environment.value, llamaEnvironment: llamaEnvironment.value,
    }
    void settingsRepository.set(LOCAL_SETUP_DRAFT_SETTING, value)
  }

  watch([modelId, chatId, drawing, loras, environment, llamaEnvironment, rebuildComfy], () => {
    reviewed.value = false; completed.value = false
    if (!restoringDraft) saveDraft()
  }, { flush: 'sync' })

  watch(workspace, () => {
    if (!busy.value) error.value = ''
    reviewed.value = false; completed.value = false; restoringDraft = true; rebuildComfy.value = false
    const saved = readSetupDraft(workspace.value), next = localSetupSelection(snapshot.value, saved)
    modelId.value = next.modelId; chatId.value = next.chatId
    drawing.value = next.drawing; loras.value = next.loras
    environment.value = next.environment; llamaEnvironment.value = next.llamaEnvironment
    restoringDraft = false
  }, { flush: 'sync' })

  const needsComfyPreparation = computed(() => !externalEnvironment.value && (rebuildComfy.value || !hasComfy.value))
  const serviceMustStop = computed(() => drawing.value && needsComfyPreparation.value && snapshot.value.comfy.connection === 'online')
  const canStartExisting = computed(() => drawing.value && !chatId.value && hasComfy.value && !rebuildComfy.value && !externalEnvironment.value && !serviceMustStop.value)
  const environmentRequired = computed(() => drawing.value && needsComfyPreparation.value && !environment.value)

  function requireModel(id: string): LocalSetupModel {
    const model = snapshot.value.models.find(item => item.id === id && item.preparation)
    if (!model) throw new Error(tComposablesControl('lsMissingModel', { id }))
    return model
  }

  const runtimeIds = computed(() => {
    const ids: string[] = []
    if (drawing.value && needsComfyPreparation.value) {
      if (environment.value) ids.push('runtime-' + environment.value)
      ids.push('runtime-kjnodes', 'runtime-anima-teacache')
    }
    if (chatId.value && !snapshot.value.chat?.runtimePresent) {
      ids.push('runtime-' + llamaEnvironment.value)
      if (llamaEnvironment.value === 'llama-cuda') ids.push('runtime-llama-cudart')
    }
    return ids
  })
  const weightIds = computed(() => [
    ...(drawing.value ? [modelId.value, 'qwen-encoder', 'qwen-vae'] : []),
    ...(drawing.value && loras.value ? ['L_NENE_V21_ANIMA', 'L_NAT_V21_ANIMA'] : []),
    ...(chatId.value ? [chatId.value] : []),
  ])
  const plan = computed(() => [...runtimeIds.value, ...weightIds.value].map(id => requireModel(id)))
  const downloadBytes = computed(() => plan.value.filter(model => modelPreparationState(model) !== 'bytes-match').reduce((sum, model) => sum + (model.preparation?.expectedBytes ?? 0), 0))
  const nvidiaDriverBelow580 = computed(() =>
    snapshot.value.hardware.devices.some(device => {
      if (!/nvidia/i.test(device.name)) return false
      const major = parseDriverMajor(device.driverVersion)
      return major !== null && major < 580
    }),
  )
  const comfyDriverNote = computed(() => {
    if (!drawing.value || !needsComfyPreparation.value || !nvidiaDriverBelow580.value) return ''
    if (environment.value === 'comfy-cu126') return tComposablesControl('lsCu126Auto')
    if (environment.value === 'comfy-nvidia') return tComposablesControl('lsCu128Warn')
    return ''
  })
  const estimatedRequiredBytes = computed(() => {
    const headroom =
      (drawing.value && needsComfyPreparation.value ? 8 * 1024 * 1024 * 1024 : 0)
      + (chatId.value && !snapshot.value.chat?.runtimePresent ? 2 * 1024 * 1024 * 1024 : 0)
      + (hasSelection.value ? 512 * 1024 * 1024 : 0)
    return downloadBytes.value + headroom
  })
  const workspaceFreeBytes = computed(() => snapshot.value.workspace.freeBytes ?? null)
  const spaceEnough = computed(() =>
    workspaceFreeBytes.value == null || workspaceFreeBytes.value >= estimatedRequiredBytes.value,
  )
  const ready = computed(() => reviewed.value && !blocked.value && hasSelection.value && spaceEnough.value)

  function enterChatSetup() {
    drawing.value = false
    if (!chatId.value) {
      const candidate = recommendation.value.modelId || chatModels.value[0]?.id || ''
      chatId.value = chatModels.value.some(m => m.id === candidate) ? candidate : (chatModels.value[0]?.id ?? '')
    }
  }

  function checkpoint() { if (disposed || cancelled) throw new Error(tComposablesControl('lsStoppedKeepFiles')) }

  async function waitOperation(result: ControlActionResult) {
    const id = result.operation?.id
    if (!id) throw new Error(tComposablesControl('lsOpUnconfirmed'))
    activeOperationId = id
    try {
      if (cancelled) void cancel()
      await waitLocalSetupOperation(result, {
        timeoutMs: 60 * 60 * 1000,
        observeOnly: true,
        onOperation: operation => {
          if (disposed) checkpoint()
          workProgress.value = operation?.status === 'running' ? { done: operation.workDone ?? 0, total: operation.workTotal ?? 0 } : null
        },
        onMessage: value => {
          if (disposed) checkpoint()
          message.value = cancelling.value ? tComposablesControl('lsCancelWaitingStep', { value }) : value
        },
      })
      if (cancelled) throw new Error(tComposablesControl('lsStepDoneStopped'))
    } finally {
      if (activeOperationId === id) activeOperationId = ''
      cancelling.value = false
    }
  }

  async function checkDrawing(confirmedWorkspace: string, selectedModel: string, externalDrawing = false) {
    stage.value = 'validation'
    message.value = tComposablesControl('lsValidatingDrawing')
    const checked = await localSetupApi.getStatus({ modelId: selectedModel })
    checkpoint()
    if (blocked.value || checked.workspace.path !== confirmedWorkspace) throw new Error(tComposablesControl('lsWorkspaceInvalid'))
    if (externalDrawing && checked.comfy.connection !== 'online') throw new Error(tComposablesControl('lsExternalOffline'))
    const readiness = drawingSetupReadiness(checked, selectedModel)
    if (!readiness.complete) throw new Error(tComposablesControl('lsDrawingIncomplete', { nextStep: readiness.nextStep }))
    const engine = await inferenceSettingsApi.getStatus()
    checkpoint()
    if (engine.environmentOverrides.includes('engine') && engine.active.engine !== 'comfy') throw new Error(tComposablesControl('lsNativeEngineLocked'))
    const activated = engine.configured.engine === 'comfy' ? engine : await inferenceSettingsApi.save({ ...engine.configured, engine: 'comfy' })
    checkpoint()
    engineRestartRequired.value = activated.active.engine !== 'comfy' || activated.restartRequired
    const saved = await Promise.all([settingsRepository.set(DRAW_ENGINE_SETTING, 'anima'), settingsRepository.set(STARTER_MODEL_SETTING, selectedModel)])
    if (saved.some(ok => !ok)) throw new Error(tComposablesControl('lsDrawingPrefNotSaved'))
    onConfigured()
  }

  function beginRun() {
    workProgress.value = null; message.value = ''; stage.value = null
    busy.value = true; cancelled = false; cancelling.value = false; completed.value = false; engineRestartRequired.value = false; error.value = ''
  }

  async function startExisting() {
    if (busy.value || !statusConfirmed.value || blocked.value || !canStartExisting.value) return
    beginRun()
    const confirmedWorkspace = workspace.value, selectedModel = modelId.value
    try {
      stage.value = 'service'; message.value = tComposablesControl('lsStartingExisting')
      await waitOperation(await controlApi.serviceAction('comfy', 'start'))
      await checkDrawing(confirmedWorkspace, selectedModel)
      completed.value = true; message.value = tComposablesControl('lsExistingConnected')
    } catch (cause) { if (!disposed) error.value = cause instanceof Error ? cause.message : tComposablesControl('lsStartIncomplete') }
    finally { if (!disposed) { busy.value = false; if (!cancelled) refresh() } }
  }

  async function run() {
    if (busy.value || !statusConfirmed.value || environmentRequired.value || serviceMustStop.value || !ready.value || (!drawing.value && !chatId.value)) return
    beginRun()
    const prepareComfy = drawing.value && needsComfyPreparation.value
    const prepareLlama = !!chatId.value && !snapshot.value.chat?.runtimePresent, selectedChat = chatId.value, confirmedWorkspace = workspace.value
    const prepareDrawing = drawing.value, selectedModel = modelId.value, externalDrawing = externalEnvironment.value
    const selectedEnvironment = environment.value, selectedLlamaEnvironment = llamaEnvironment.value
    try {
      const runtime = runtimeIds.value.map(requireModel), weights = weightIds.value.map(requireModel)
      stage.value = 'environment'
      await download.run(runtime, confirmedWorkspace)
      checkpoint()
      if (prepareComfy) {
        await waitOperation(await localSetupApi.prepareEnvironment(selectedEnvironment, confirmedWorkspace))
        rebuildComfy.value = false
      }
      if (prepareLlama) await waitOperation(await localSetupApi.prepareEnvironment(selectedLlamaEnvironment, confirmedWorkspace))
      stage.value = 'models'
      await download.run(weights, confirmedWorkspace)
      checkpoint()
      if (prepareDrawing) {
        stage.value = 'service'
        if (!externalDrawing) await waitOperation(await controlApi.serviceAction('comfy', 'start'))
        await checkDrawing(confirmedWorkspace, selectedModel, externalDrawing)
      }
      if (selectedChat) {
        stage.value = 'service'
        checkpoint()
        const result = await localSetupApi.startLlama(selectedChat, confirmedWorkspace)
        await waitOperation(result)
        checkpoint()
        await chatStorage.load()
        checkpoint()
        await chatStorage.setApiSettings({ baseUrl: result.baseUrl, model: result.model, apiKey: '' })
        checkpoint()
        chatStorage.setProvider('api')
      }
      stage.value = 'validation'
      checkpoint()
      completed.value = true
      message.value = prepareDrawing ? tComposablesControl('lsDrawingReady') : tComposablesControl('lsChatReady')
    } catch (cause) {
      if (!disposed) error.value = cancelled
        ? tComposablesControl('lsStoppedKeepResume')
        : cause instanceof Error ? cause.message : tComposablesControl('lsPrepIncomplete')
    } finally { if (!disposed) { busy.value = false; refresh() } }
  }

  async function cancel() {
    if (disposed || !busy.value || cancelling.value) return
    cancelled = true; download.cancel()
    const id = activeOperationId
    if (!id) return
    cancelling.value = true
    try {
      await localSetupApi.cancelEnvironment(id)
      if (!disposed && activeOperationId === id) { error.value = ''; message.value = tComposablesControl('lsCancelWaiting') }
    } catch {
      if (!disposed && activeOperationId === id) { cancelling.value = false; error.value = tComposablesControl('lsCancelUnconfirmedBg') }
    }
  }

  async function checkRunningOperation() {
    if (disposed || busy.value) return
    try {
      const result = await localSetupApi.getOperation()
      const op = result.operation
      if (disposed || !op || op.status !== 'running' || !LOCAL_OP_KINDS.has(op.kind)) return
      beginRun()
      stage.value = op.kind === 'prepare-environment' ? 'environment' : 'service'
      try {
        await waitOperation(result)
      } catch (cause) {
        if (!disposed) error.value = cause instanceof Error ? cause.message : tComposablesControl('lsPrepIncomplete')
      } finally {
        if (!disposed) { busy.value = false; refresh() }
      }
    } catch { /* ignore idle probe failure */ }
  }

  onMounted(() => { void checkRunningOperation() })
  onUnmounted(() => { disposed = true; download.cancel() })

  return {
    modelId, chatId, drawing, loras, reviewed, environment, llamaEnvironment, rebuildComfy,
    busy, message, error, completed, engineRestartRequired, workProgress, recommendation,
    imageModels, chatModels, plan, downloadBytes, estimatedRequiredBytes, workspaceFreeBytes,
    spaceEnough, comfyDriverNote, enterChatSetup, download, hasSelection, ready,
    externalEnvironment, canStartExisting, environmentRequired, serviceMustStop, stage,
    startExisting, run, cancel, cancelling,
  }
}
