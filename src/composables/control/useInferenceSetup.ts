import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import {
  inferenceSetupApi, isInferenceSetupOperation, isPreparedInferencePaths,
  type InferenceSetupOperation, type InferenceSetupResult, type InferenceModelInspection,
  type ModelImportInput, type RuntimePreparationInput, type PreparedInferencePaths,
  type ManagedInferenceInput, type NativeSetupPlan, type NativeRunnerId, type RunnerActionInput,
} from '@/api/inferenceSetupApi'
import type { InferenceSettings } from '@/types/generation'
import { localSetupApi } from '@/api/localSetupApi'
import { waitLocalSetupOperation } from '@/api/localSetupOperation'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { setNativeRunnerMode, syncNativeRunnerModeFromModel } from '@/storage/nativeRunnerMode'
import { flushSetupBeforeRestart, savedSetupModel } from '@/storage/inferenceSetupRecovery'
import { initialInferenceModel, recommendedNativeModel } from '@/application/control/inferenceModels'
import { tComposablesControl } from '@/i18n/composablesControl'

type Submission = { kind: 'prepare-inference-runtime'; input: RuntimePreparationInput }
  | { kind: 'import-inference-model'; input: ModelImportInput }
  | { kind: 'install-native-runner'; input: RunnerActionInput }
  | { kind: 'install-native-runtime' | 'download-native-model' | 'download-native-resource' | 'prepare-native-engine'; input: ManagedInferenceInput }

export function useVoiceRunnerSetup(blocked: Ref<boolean>, installed: (operation: InferenceSetupOperation) => void) {
  return useInferenceSetup(null, blocked, operation => {
    if (operation?.kind === 'install-native-runner') installed(operation)
  }, ref(''), ref(false))
}

export function useInferenceSetup(configured: Ref<InferenceSettings> | null, blocked: Ref<boolean>, onActivated: (operation?: InferenceSetupOperation) => void,
    requestedModel: Readonly<Ref<string>>, videoRequested: Readonly<Ref<boolean>>) {
  const desktop = getDesktopCapabilities()
  const plan = shallowRef<NativeSetupPlan | null>(null)
  const basePython = ref(''), wheelhouse = ref(''), workspacePath = ref(''), runtimeReviewed = ref(false), reviewed = ref(false)
  const hfToken = ref('')
  const checkpointPath = ref('')
  const checkpointSource = computed(() => checkpointPath.value.trim().replace(/^"(.*)"$/, '$1'))
  const resourceId = ref(''), resourceReviewed = ref(false)
  const selectedResource = computed(() => plan.value?.resources.find(value => value.id === resourceId.value))
  const modelId = ref(''), sourceDir = ref(''), importModelId = ref('anima-miaomiao-v1.6'), importReviewed = ref(false)
  const inspection = shallowRef<InferenceModelInspection | null>(null), inspecting = ref(false)
  const preparedPaths = shallowRef<PreparedInferencePaths | null>(null)
  const operation = shallowRef<InferenceSetupOperation | null>(null)
  const busy = ref(false), checking = ref(false), activating = ref(false), restarting = ref(false), cancelling = ref(false)
  const rollingBackRunner = ref<NativeRunnerId | null>(null)
  const workspaceOpen = ref(false), workspaceOpening = ref(false), workspaceDraft = ref(''), workspaceSaving = ref(false), workspacePending = ref(false)
  const workspaceButton = ref<HTMLElement | null>(null), workspaceError = ref('')
  const message = ref(''), error = ref('')
  const hasRunningOperation = computed(() => operation.value?.status === 'running')
  const locked = computed(() => blocked.value || busy.value || checking.value || inspecting.value || activating.value || restarting.value || !!rollingBackRunner.value || workspaceOpening.value || workspaceSaving.value)
  const currentPlan = computed(() => !!plan.value && plan.value.freeBytes !== null && !workspacePending.value && plan.value.workspacePath === workspacePath.value && plan.value.selectedModelId === modelId.value)
  const canDownloadResource = computed(() => !locked.value && currentPlan.value && resourceReviewed.value && selectedResource.value
    && !selectedResource.value.prepareError && selectedResource.value.freeBytes !== null
    && selectedResource.value.freeBytes >= selectedResource.value.requiredBytes)
  const selectedModel = computed(() => plan.value?.models.find(model => model.id === modelId.value))
  const runtimeSpaceEnough = computed(() => !!plan.value && plan.value.freeBytes !== null && plan.value.freeBytes >= plan.value.runtime.requiredBytes)
  const modelRequiredBytes = computed(() => {
    const model = selectedModel.value
    return (checkpointSource.value ? model?.requiredBytesWithCheckpoint ?? model?.requiredBytes : model?.requiredBytes) ?? 0
  })
  const modelSpaceEnough = computed(() => !!plan.value && !!selectedModel.value && plan.value.freeBytes !== null && plan.value.freeBytes >= modelRequiredBytes.value)
  const canInstall = computed(() => !locked.value && currentPlan.value && plan.value?.supported && reviewed.value && !plan.value.runtime.installed && runtimeSpaceEnough.value)
  const sdCppCore = computed(() => plan.value?.sdCppCore)
  const sdCppModelId = computed(() => selectedModel.value?.zeroPython ? modelId.value
    : plan.value?.models.find(model => model.zeroPython && model.id === recommendedNativeModel)?.id
      ?? plan.value?.models.find(model => model.zeroPython)?.id)
  const canInstallSdCppCore = computed(() => {
    const current = plan.value, core = sdCppCore.value
    if (locked.value || !currentPlan.value || !current || current.freeBytes === null || !sdCppModelId.value) return false
    if (!core) return !!selectedModel.value?.zeroPython && current.supported && !current.runtime.installed && runtimeSpaceEnough.value
    return core.supported && (!core.installed || core.acceleration?.installed === false) && current.freeBytes >= core.requiredBytes
  })
  const coreOperation = computed(() => (operation.value?.kind === 'install-native-runtime'
    && plan.value?.models.some(model => model.zeroPython && model.id === operation.value?.modelId))
    || operation.value?.kind === 'install-native-runner' ? operation.value : null)
  const nativeRunners = computed(() => plan.value?.nativeRunners ?? null)
  const runnerOperation = computed(() => operation.value?.kind === 'install-native-runner' ? operation.value : null)
  function canInstallRunner(id: NativeRunnerId): boolean {
    const current = plan.value, runners = nativeRunners.value
    if (locked.value || !currentPlan.value || !current || current.freeBytes === null || !runners) return false
    if (id === 'cuda-runtime') {
      const cuda = runners.cudaRuntime
      return cuda.supported && (!cuda.installed || cuda.outdated || cuda.legacyAdopted) && current.freeBytes >= cuda.requiredBytes
    }
    if (id === 'onnx-runtime') {
      const ort = runners.onnxRuntime
      return !!ort && ort.supported && !ort.installed && current.freeBytes >= ort.requiredBytes
    }
    const item = runners.runners.find(entry => entry.id === id)
    if (!item || !item.supported || !item.manifestAvailable) return false
    return (!item.installed || item.outdated) && current.freeBytes >= item.requiredBytes
  }
  function canRollbackRunner(id: NativeRunnerId): boolean {
    const runners = nativeRunners.value
    if (locked.value || !currentPlan.value || !runners) return false
    if (id === 'cuda-runtime') return runners.cudaRuntime.canRollback
    return runners.runners.some(entry => entry.id === id && entry.canRollback)
  }
  const checkpointReady = computed(() => !selectedModel.value?.checkpointFilename || selectedModel.value.checkpointOptional || selectedModel.value.installed || !!checkpointSource.value)
  const canDownload = computed(() => !locked.value && currentPlan.value && reviewed.value
    && (selectedModel.value?.family === 'video'
      ? !selectedModel.value.localVideoImport || plan.value?.runtime.installed
      : plan.value?.supported && (selectedModel.value?.zeroPython || plan.value.runtime.installed))
    && selectedModel.value && !selectedModel.value.installed && modelSpaceEnough.value && checkpointReady.value)
  const canActivate = computed(() => !locked.value && currentPlan.value && plan.value?.supported && plan.value.runtime.installed && selectedModel.value?.installed)
  const nativeEnabled = computed(() => currentPlan.value && plan.value?.supported && plan.value.workspaceMatches && plan.value.activeEngine === 'native' && !plan.value.restartRequired && plan.value.runtime.installed && selectedModel.value?.installed)
  const setupRequiredBytes = computed(() => (plan.value?.runtime.installed ? 0 : plan.value?.runtime.requiredBytes ?? 0) + modelRequiredBytes.value)
  const setupSpaceEnough = computed(() => plan.value?.freeBytes !== null && plan.value?.freeBytes !== undefined && plan.value.freeBytes >= setupRequiredBytes.value)
  const canSetup = computed(() => !locked.value && currentPlan.value && plan.value?.supported && selectedModel.value
    && (selectedModel.value.zeroPython || reviewed.value) && setupSpaceEnough.value && !nativeEnabled.value && checkpointReady.value)
  const canPrepare = computed(() => !locked.value && currentPlan.value
    && (!plan.value?.pythonExtension || plan.value.pythonExtension.state === 'ready')
    && !preparedPaths.value && runtimeReviewed.value && !!basePython.value.trim() && !!wheelhouse.value.trim())
  const canInspect = computed(() => !locked.value && currentPlan.value && !!sourceDir.value.trim() && !!configured?.value.modelsRoot)
  const canImport = computed(() => !locked.value && currentPlan.value && !!inspection.value && importReviewed.value)
  const canCancel = computed(() => hasRunningOperation.value && operation.value?.cancelAllowed !== false && !cancelling.value)

  let disposed = false, observing = false, inspectionVersion = 0, planVersion = 0, workspaceOpenVersion = 0
  let inspectionController: AbortController | null = null, planController: AbortController | null = null, activationController: AbortController | null = null
  let identifyController: AbortController | null = null, identifyTimer: ReturnType<typeof setTimeout> | undefined
  let identifyVersion = 0, preservingCheckpoint = false, lastAutoIdentifiedPath = ''
  const local = () => !disposed && isLocalStudioHost()
  const causeText = (cause: unknown) => cause instanceof Error ? cause.message : tComposablesControl('isOpIncomplete')

  function workspaceChanged() {
    workspaceOpenVersion++; workspaceOpening.value = false
    workspacePending.value = true; reviewed.value = false; preparedPaths.value = null; invalidateInspection()
    planVersion++; planController?.abort(); checking.value = false
    void refreshPlan()
  }
  if (desktop) window.addEventListener('huiyu:ai-workspace-changed', workspaceChanged)

  function invalidateInspection() {
    inspectionVersion++; inspectionController?.abort(); inspection.value = null; importReviewed.value = false
  }
  watch([importModelId, sourceDir, () => configured?.value.modelsRoot, () => configured?.value.python, () => configured?.value.worker], invalidateInspection, { flush: 'sync' })
  watch([basePython, wheelhouse, workspacePath], () => { runtimeReviewed.value = false; preparedPaths.value = null }, { flush: 'sync' })
  watch([modelId, () => plan.value?.planId, workspacePending], () => { reviewed.value = false }, { flush: 'sync' })
  watch(modelId, () => {
    if (!preservingCheckpoint) { checkpointPath.value = ''; lastAutoIdentifiedPath = '' }
  }, { flush: 'sync' })
  watch(checkpointSource, next => {
    clearTimeout(identifyTimer)
    identifyController?.abort()
    if (!next || next === lastAutoIdentifiedPath) return
    if (!/^(?:[a-zA-Z]:[\\/]|\/).+\.(?:safetensors|gguf)$/i.test(next)) return
    identifyTimer = setTimeout(() => { void autoIdentifyAndImport(next) }, 350)
  })
  watch([resourceId, () => plan.value?.planId, () => selectedResource.value?.root, workspacePending], () => { resourceReviewed.value = false }, { flush: 'sync' })

  async function matchCheckpointModel(source: string): Promise<{ switched: boolean; matchedModelId?: string; label?: string }> {
    if (!local() || !source) return { switched: false }
    const version = ++identifyVersion
    identifyController?.abort(); identifyController = new AbortController()
    try {
      const result = await inferenceSetupApi.identifyCheckpoint(
        { checkpointPath: source, preferZeroPython: selectedModel.value?.zeroPython },
        identifyController.signal,
      )
      if (disposed || version !== identifyVersion || checkpointSource.value !== source) return { switched: false }
      if (!result.matched || !result.modelId) return { switched: false }
      if (result.modelId === modelId.value) return { switched: false, matchedModelId: result.modelId, label: result.label }
      preservingCheckpoint = true
      try {
        modelId.value = result.modelId
        hfToken.value = ''
        reviewed.value = false
        syncNativeRunnerModeFromModel(result.modelId, true)
      } finally {
        preservingCheckpoint = false
      }
      await refreshPlan()
      if (disposed || checkpointSource.value !== source) return { switched: false }
      return { switched: true, matchedModelId: result.modelId, label: result.label }
    } catch {
      return { switched: false }
    }
  }
  async function autoIdentifyAndImport(source: string) {
    if (!local() || locked.value || checkpointSource.value !== source) return
    lastAutoIdentifiedPath = source
    const match = await matchCheckpointModel(source)
    if (disposed || checkpointSource.value !== source || !match.matchedModelId) return
    const target = selectedModel.value
    if (!target || target.id !== match.matchedModelId) return
    if (target.installed) {
      error.value = ''
      message.value = tComposablesControl('isAutoSwitchReady', { label: target.label })
      return
    }
    if (match.switched) {
      error.value = ''
      if (canSetup.value) {
        message.value = tComposablesControl('isAutoImporting', { label: target.label })
        await prepareEngine()
      } else {
        message.value = tComposablesControl('isAutoSwitchConfirm', { label: target.label })
      }
    }
  }

  async function refreshPlan() {
    if (!local() || checking.value) return false
    checking.value = true
    if (!workspaceOpen.value) workspaceError.value = ''
    const revision = ++planVersion
    planController?.abort(); planController = new AbortController()
    try {
      const signal = planController.signal
      let [result, binding] = await Promise.all([inferenceSetupApi.getPlan(signal, modelId.value || undefined), desktop?.getWorkspace()])
      if (disposed || revision !== planVersion) return false
      if (!configured) modelId.value = result.selectedModelId
      else if (!modelId.value) {
        const preferred = initialInferenceModel(result.models, videoRequested.value, requestedModel.value, savedSetupModel(result.workspacePath))
        if (preferred && preferred !== result.selectedModelId) {
          result = await inferenceSetupApi.getPlan(signal, preferred)
          if (disposed || revision !== planVersion) return false
        }
        modelId.value = result.selectedModelId
      }
      workspacePending.value = binding?.restartRequired ?? false
      if (!workspaceOpen.value) workspaceDraft.value = binding?.root ?? result.workspacePath
      if (workspacePath.value !== result.workspacePath) {
        workspacePath.value = result.workspacePath; invalidateInspection()
        if (operation.value?.status !== 'running') operation.value = null
      }
      plan.value = result
      if (!result.resources.some(value => value.id === resourceId.value)) resourceId.value = result.resources[0]?.id ?? ''
      if (!result.models.some(model => model.id === modelId.value)) modelId.value = result.models[0]?.id ?? ''
      if (error.value.startsWith(tComposablesControl('isReadPlanPrefix'))) error.value = ''
      return true
    } catch (cause) {
      if (!disposed && revision === planVersion) { plan.value = null; error.value = tComposablesControl('isReadPlanPrefix') + causeText(cause) }
      return false
    } finally { if (!disposed && revision === planVersion) checking.value = false }
  }

  function belongsToWorkspace(value: InferenceSetupOperation): boolean {
    if (!plan.value) return false
    if (!configured) return value.kind === 'install-native-runner'
      && (value.runnerId === 'voxcpm2' || value.runnerId === 'cuda-runtime' || value.runnerId === 'onnx-runtime' || value.runnerId === 'gsv-native')
      && value.workspacePath === plan.value.workspacePath
    if (value.workspacePath) return value.workspacePath === plan.value.workspacePath
    return value.kind === 'import-inference-model' && value.modelsRoot === configured.value.modelsRoot
  }

  function complete(value: InferenceSetupOperation) {
    if (isPreparedInferencePaths(value.preparedPaths)) preparedPaths.value = { ...value.preparedPaths }
    if (value.kind === 'import-inference-model') invalidateInspection()
    message.value = value.kind === 'prepare-inference-runtime' ? tComposablesControl('isRuntimePrepared')
      : value.kind === 'import-inference-model' ? tComposablesControl('isModelImported')
      : value.kind === 'prepare-native-engine' ? tComposablesControl('isNativeEngineSaved')
      : value.kind === 'install-native-runtime' ? tComposablesControl('isRuntimeReady')
      : value.kind === 'install-native-runner' ? value.message || tComposablesControl('isRunnerInstalled')
      : value.kind === 'download-native-resource' ? tComposablesControl('isResourceVerified', { location: value.resourceRoot ? tComposablesControl('isResourceLocation', { root: value.resourceRoot }) : '' })
      : tComposablesControl('isModelVerified')
    if (cancelling.value) message.value += tComposablesControl('isCancelledAfterDone')
    if (value.kind === 'prepare-native-engine' || value.kind === 'install-native-runner' || (value.kind === 'install-native-runtime' && coreOperation.value)) onActivated(value)
  }

  async function observe(result: InferenceSetupResult) {
    if (disposed || observing) return
    observing = true; busy.value = true
    operation.value = { ...result.operation, preparedPaths: result.operation.preparedPaths ?? result.preparedPaths }
    const id = operation.value.id
    try {
      await waitLocalSetupOperation(result, {
        timeoutMs: 4 * 60 * 60 * 1000,
        observeOnly: true,
        onOperation(value) {
          if (disposed) throw new Error(tComposablesControl('isStopObserve'))
          if (isInferenceSetupOperation(value) && value.id === id) {
            operation.value = { ...value, preparedPaths: value.preparedPaths ?? operation.value?.preparedPaths }
          }
        },
        onMessage(value) {
          if (!disposed) message.value = cancelling.value ? tComposablesControl('isCancelWaitingBg', { msg: value }) : value
        },
      })
      if (!disposed && operation.value) complete(operation.value)
    } catch (cause) {
      if (!disposed) {
        error.value = causeText(cause)
        if (operation.value?.status === 'failed') {
          message.value = operation.value.interrupted ? tComposablesControl('isInterruptedNote') : tComposablesControl('isStepEndedNote')
        }
      }
    } finally {
      observing = false
      cancelling.value = false
      if (!disposed) {
        busy.value = false
        await refreshPlan()
      }
    }
  }

  async function checkRunningOperation() {
    if (!local() || checking.value || observing || !plan.value) return
    try {
      const result = await localSetupApi.getOperation()
      if (disposed) return
      const value = result.operation
      if (value?.status === 'running' && isInferenceSetupOperation(value) && belongsToWorkspace(value)) {
        error.value = ''
        await observe({ ok: true, operation: value })
      } else if (value?.status === 'running') {
        message.value = tComposablesControl('isOtherPrepRunning')
      }
    } catch (cause) {
      if (!disposed) error.value = causeText(cause)
    }
  }

  async function selectModel(value: string) {
    if (locked.value) return
    modelId.value = value; hfToken.value = ''; reviewed.value = false
    syncNativeRunnerModeFromModel(value, true)
    await refreshPlan()
  }
  async function selectModelMode(zeroPython: boolean) {
    if (locked.value || !plan.value || videoRequested.value || !!selectedModel.value?.zeroPython === zeroPython) return
    setNativeRunnerMode(zeroPython ? 'sdcpp' : 'python')
    const choices = plan.value.models.filter(model => !!model.zeroPython === zeroPython)
    const current = modelId.value
    const match = zeroPython ? `${current}-sdcpp` : current.replace(/-sdcpp$/, '')
    const next = choices.find(model => model.id === match)
      ?? choices.find(model => model.id === recommendedNativeModel) ?? choices[0]
    if (next) await selectModel(next.id)
  }
  async function recheck() {
    if (!local() || checking.value || busy.value || observing) return
    operation.value = null; error.value = ''; message.value = ''
    if (await refreshPlan()) await checkRunningOperation()
  }
  async function start(next: Submission) {
    busy.value = true; error.value = ''; message.value = ''; cancelling.value = false; operation.value = null; preparedPaths.value = null
    try {
      hfToken.value = ''
      const result = next.kind === 'prepare-inference-runtime' ? await inferenceSetupApi.prepareRuntime(next.input)
        : next.kind === 'import-inference-model' ? await inferenceSetupApi.importModel(next.input)
        : next.kind === 'prepare-native-engine' ? await inferenceSetupApi.prepareEngine(next.input)
        : next.kind === 'install-native-runtime' ? await inferenceSetupApi.installRuntime(next.input)
        : next.kind === 'install-native-runner' ? await inferenceSetupApi.installRunner(next.input)
        : next.kind === 'download-native-resource' ? await inferenceSetupApi.downloadResource(next.input)
        : await inferenceSetupApi.downloadModel(next.input)
      if ('hfToken' in next.input) delete next.input.hfToken
      if (!disposed) await observe(result)
    } catch (cause) {
      if ('hfToken' in next.input) delete next.input.hfToken
      if (!disposed) {
        error.value = causeText(cause)
        busy.value = false
        await refreshPlan()
      }
    } finally {
      if ('hfToken' in next.input) delete next.input.hfToken
    }
  }
  function managedInput(): ManagedInferenceInput {
    return {
      workspacePath: workspacePath.value, planId: plan.value!.planId, reviewed: true, modelId: modelId.value,
      ...(selectedModel.value?.localVideoImport ? { localVideoImport: true } : {}),
      ...(selectedModel.value?.checkpointFilename && checkpointSource.value ? { checkpointPath: checkpointSource.value } : {}),
      ...(selectedModel.value?.requiresAccess && hfToken.value.trim() ? { hfToken: hfToken.value.trim() } : {}),
    }
  }
  async function prepareEngine() {
    if (!local()) return
    const source = checkpointSource.value
    if (source && source !== lastAutoIdentifiedPath) {
      lastAutoIdentifiedPath = source
      await matchCheckpointModel(source)
      if (disposed || selectedModel.value?.installed) return
    }
    if (canSetup.value) await start({ kind: 'prepare-native-engine', input: { ...managedInput(), modelId: modelId.value } })
  }
  async function installRuntime() { if (local() && canInstall.value) await start({ kind: 'install-native-runtime', input: managedInput() }) }
  async function installSdCppCore() {
    if (!local() || !canInstallSdCppCore.value || !plan.value || !sdCppModelId.value) return
    await start({ kind: 'install-native-runtime', input: {
      workspacePath: plan.value.workspacePath, planId: plan.value.planId, modelId: sdCppModelId.value, reviewed: true,
    } })
  }
  async function installNativeRunner(runnerId: NativeRunnerId) {
    if (!local() || !canInstallRunner(runnerId) || !plan.value) return
    await start({ kind: 'install-native-runner', input: {
      workspacePath: plan.value.workspacePath, planId: plan.value.planId, runnerId, reviewed: true,
    } })
  }
  async function rollbackNativeRunner(runnerId: NativeRunnerId) {
    if (!local() || !canRollbackRunner(runnerId) || !plan.value) return
    rollingBackRunner.value = runnerId; error.value = ''; message.value = ''
    try {
      await inferenceSetupApi.rollbackRunner({
        workspacePath: plan.value.workspacePath, planId: plan.value.planId, runnerId, reviewed: true,
      })
      if (!disposed) {
        message.value = tComposablesControl('isRollbackDone')
        onActivated()
        await refreshPlan()
      }
    } catch (cause) {
      if (!disposed) error.value = tComposablesControl('isRollbackFailed', { error: causeText(cause) })
    } finally {
      if (!disposed) rollingBackRunner.value = null
    }
  }
  async function downloadModel() {
    if (!local()) return
    const source = checkpointSource.value
    if (source && source !== lastAutoIdentifiedPath) {
      lastAutoIdentifiedPath = source
      await matchCheckpointModel(source)
      if (disposed || selectedModel.value?.installed) return
    }
    if (canDownload.value) await start({ kind: 'download-native-model', input: { ...managedInput(), modelId: modelId.value } })
  }
  async function downloadResource() {
    if (local() && canDownloadResource.value) await start({ kind: 'download-native-resource', input: {
      workspacePath: workspacePath.value, planId: plan.value!.planId, reviewed: true, modelId: resourceId.value, resourceRoot: selectedResource.value!.root,
    } })
  }
  async function activate() {
    if (!local() || !canActivate.value) return
    activating.value = true; error.value = ''; message.value = ''
    activationController = new AbortController()
    try {
      const input = managedInput()
      hfToken.value = ''
      const engineKey = selectedModel.value?.family === 'video' ? 'videoEngine' : 'engine'
      const result = await inferenceSetupApi.activate(input, activationController.signal, engineKey).finally(() => { delete input.hfToken })
      if (!disposed) { message.value = result.restartRequired ? tComposablesControl('isSavedRestart') : tComposablesControl('isSavedRechecking'); onActivated(); await refreshPlan() }
    } catch (cause) {
      if (!disposed) {
        error.value = causeText(cause)
        await refreshPlan(); if (!disposed) onActivated()
      }
    } finally { activationController = null; if (!disposed) activating.value = false }
  }
  async function prepare() {
    if (local() && canPrepare.value) await start({ kind: 'prepare-inference-runtime', input: { basePython: basePython.value.trim(), wheelhouse: wheelhouse.value.trim(), workspacePath: workspacePath.value, reviewed: true } })
  }
  async function inspect() {
    if (!local() || !canInspect.value) return
    invalidateInspection(); const version = inspectionVersion
    inspecting.value = true; error.value = ''; message.value = ''; inspectionController = new AbortController()
    try {
      const result = await inferenceSetupApi.inspectModel({ modelId: importModelId.value, sourceDir: sourceDir.value.trim() }, inspectionController.signal)
      if (!disposed && version === inspectionVersion) inspection.value = { ...result }
    } catch (cause) { if (!disposed && version === inspectionVersion) error.value = causeText(cause) }
    finally { if (!disposed) inspecting.value = false }
  }
  async function importModel() {
    if (!configured || !local() || !canImport.value) return
    invalidateInspection()
    await start({ kind: 'import-inference-model', input: { modelId: importModelId.value, sourceDir: sourceDir.value.trim(), modelsRoot: configured.value.modelsRoot, reviewed: true } })
  }
  async function cancel() {
    if (!local() || !canCancel.value) return
    const id = operation.value!.id
    cancelling.value = true
    try {
      await localSetupApi.cancelEnvironment(id)
      if (!disposed && operation.value?.id === id && hasRunningOperation.value) {
        message.value = tComposablesControl('isCancelRequested')
      }
    } catch (cause) {
      if (!disposed && operation.value?.id === id && hasRunningOperation.value) {
        cancelling.value = false
        error.value = tComposablesControl('isCancelFailedRetry', { error: causeText(cause) })
      }
    }
  }
  async function openWorkspace() {
    if (!desktop || disposed || locked.value || workspaceOpen.value) return
    const revision = ++workspaceOpenVersion
    workspaceOpening.value = true; workspaceError.value = ''
    try {
      const binding = await desktop.getWorkspace()
      if (disposed || revision !== workspaceOpenVersion) return
      workspaceDraft.value = binding.root; workspacePending.value = binding.restartRequired; workspaceOpen.value = true
    } catch (cause) { if (!disposed && revision === workspaceOpenVersion) workspaceError.value = causeText(cause) }
    finally { if (!disposed && revision === workspaceOpenVersion) workspaceOpening.value = false }
  }
  function closeWorkspace() {
    if (workspaceSaving.value) return
    workspaceOpenVersion++; workspaceOpening.value = false; workspaceOpen.value = false
  }
  async function saveWorkspace() {
    if (!desktop || locked.value || !workspaceOpen.value || disposed) return
    workspaceSaving.value = true; workspaceError.value = ''
    try {
      const result = await desktop.setWorkspace(workspaceDraft.value.trim())
      if (!disposed) {
        workspaceDraft.value = result.root; workspacePending.value = result.restartRequired; workspaceOpen.value = false
        preparedPaths.value = null; reviewed.value = false; message.value = ''; if (!hasRunningOperation.value) operation.value = null
        await refreshPlan()
      }
    } catch (cause) { if (!disposed) workspaceError.value = causeText(cause) }
    finally { if (!disposed) workspaceSaving.value = false }
  }
  async function openFolder() {
    if (!desktop || disposed) return
    try { if (!await desktop.openWorkspace()) throw new Error(tComposablesControl('isOpenFolderFailed')) }
    catch (cause) { if (!disposed) workspaceError.value = causeText(cause) }
  }
  async function restart() {
    if (!desktop?.restartForSetup || locked.value || disposed) return
    restarting.value = true; error.value = ''
    try {
      await flushSetupBeforeRestart(workspacePending.value ? workspaceDraft.value : workspacePath.value, modelId.value)
      if (disposed) return
      await desktop.restartForSetup()
    } catch (cause) { if (!disposed) error.value = tComposablesControl('isRestartFailed', { error: causeText(cause) }) }
    finally { if (!disposed) restarting.value = false }
  }
  onScopeDispose(() => {
    hfToken.value = ''
    clearTimeout(identifyTimer)
    disposed = true; workspaceOpenVersion++; planVersion++; inspectionVersion++; identifyVersion++
    planController?.abort(); inspectionController?.abort(); activationController?.abort(); identifyController?.abort()
    window.removeEventListener('huiyu:ai-workspace-changed', workspaceChanged)
  })
  return {
    resourceId, resourceReviewed, selectedResource, canDownloadResource, downloadResource, checkpointPath, hfToken,
    selectModel, selectModelMode, desktop, plan, selectedModel, currentPlan, nativeEnabled, reviewed,
    setupRequiredBytes, setupSpaceEnough, modelRequiredBytes, modelSpaceEnough, canSetup, canInstall, canDownload, canActivate,
    sdCppCore, coreOperation, canInstallSdCppCore, installSdCppCore,
    nativeRunners, runnerOperation, rollingBackRunner, canInstallRunner, canRollbackRunner, installNativeRunner, rollbackNativeRunner,
    basePython, wheelhouse, workspacePath, runtimeReviewed, modelId, importModelId, sourceDir, importReviewed, inspection, inspecting, preparedPaths,
    operation, busy, checking, activating, restarting, locked, canPrepare, canInspect, canImport, canCancel, message, error, cancelling,
    workspaceOpen, workspaceDraft, workspaceSaving, workspacePending, workspaceButton, workspaceError,
    recheck, prepareEngine, installRuntime, downloadModel, activate, prepare, inspect, importModel, cancel,
    openWorkspace, closeWorkspace, saveWorkspace, openFolder, restart,
  }
}
