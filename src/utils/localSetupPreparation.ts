import type { LocalSetupModel, LocalSetupResponse } from '../../types/local-setup.ts'
import type { InferenceSetupOperation, InterrogateSetupOperation, VoiceSetupOperation } from '@/api/inferenceSetupApi'
import type { LocationQuery } from 'vue-router'
import { everyNonEmpty } from './concurrencyContract.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

/** Length checks intentionally do not claim SHA-256 or inference verification. */
export function modelPreparationState(model: LocalSetupModel): 'missing' | 'unknown' | 'size-mismatch' | 'bytes-match' {
  if (model.state === 'missing') return 'missing'
  if (model.bytes === null || !model.preparation) return 'unknown'
  if (model.bytes !== model.preparation.expectedBytes) return 'size-mismatch'
  return model.state === 'present' ? 'bytes-match' : 'unknown'
}

export function formatSetupBytes(value: number): string {
  return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GiB` : value >= 1024 ** 2 ? `${(value / 1024 ** 2).toFixed(1)} MiB` : `${value.toLocaleString('zh-CN')} B`
}

/** Shared by the read-only guide and the final check after preparing drawing. */
export function drawingSetupReadiness(snapshot: LocalSetupResponse, modelId?: string) {
  const models = snapshot.models.filter(model => model.required)
  const modelsReady = models.length >= 3 && models.every(model => modelPreparationState(model) === 'bytes-match')
    && (!modelId || models.some(model => model.id === modelId))
  const nodesChecked = snapshot.nodes.state === 'checked' && snapshot.nodes.required.length > 0
  const steps = [
    { id: 'workspace', label: tUtilsDrawing('setupStep1Label'), ready: snapshot.workspace.state === 'present' && snapshot.comfy.installation === 'present', detail: snapshot.comfy.installation === 'present' ? tUtilsDrawing('setupStep1Ready') : tUtilsDrawing('setupStep1Pending') },
    { id: 'files', label: tUtilsDrawing('setupStep2Label'), ready: modelsReady, detail: modelsReady ? tUtilsDrawing('setupStep2Ready') : tUtilsDrawing('setupStep2Pending') },
    { id: 'connection', label: tUtilsDrawing('setupStep3Label'), ready: snapshot.comfy.connection === 'online', detail: snapshot.comfy.connection === 'online' ? tUtilsDrawing('setupStep3Ready') : tUtilsDrawing('setupStep3Pending') },
    { id: 'nodes', label: tUtilsDrawing('setupStep4Label'), ready: snapshot.workspace.state === 'present' && snapshot.comfy.installation === 'present' && modelsReady && snapshot.comfy.connection === 'online' && nodesChecked && snapshot.nodes.missing.length === 0, detail: nodesChecked && snapshot.nodes.missing.length === 0 ? tUtilsDrawing('setupStep4Ready') : tUtilsDrawing('setupStep4Pending') },
  ]
  const complete = everyNonEmpty(steps, step => step.ready)
  const nextStep = !steps[0].ready || snapshot.comfy.installation !== 'present'
    ? tUtilsDrawing('setupNextWorkspace')
    : !modelsReady ? tUtilsDrawing('setupNextModels')
    : !steps[2].ready ? tUtilsDrawing('setupNextService')
    : !nodesChecked ? tUtilsDrawing('setupNextNodesUnchecked')
    : !steps[3].ready ? tUtilsDrawing('setupNextNodesMissing', { nodes: snapshot.nodes.missing.join(', ') })
    : tUtilsDrawing('setupNextDone')
  return { complete, steps, nextStep }
}

type SetupOperation = InferenceSetupOperation | InterrogateSetupOperation | VoiceSetupOperation

// Match the stage contracts in native_setup/jobs.rs, flow.rs and pixai/flow.rs.
// Installer output may update `stage` while leaving the last file's `phase` intact.
// Only file stages may display byte percentages; installation never reuses a stale 100%.
export function setupTransferPhase(operation: SetupOperation | null): string {
  if (!operation) return 'preparing'
  const { kind, stageIndex, phase } = operation
  const stage = 'stage' in operation ? operation.stage : undefined
  if (kind === 'prepare-native-engine' || kind === 'prepare-pixai') {
    if (stageIndex === 1 || stageIndex === 4) return phase || 'downloading'
    if (stageIndex === 2) return stage === 'validating' ? 'validating' : 'installing'
    if (stageIndex === 5) return phase === 'converting' ? 'converting' : 'validating'
    if (stageIndex === (kind === 'prepare-pixai' ? 6 : 7)) return 'activating'
    return stageIndex === 0 ? 'preparing' : 'prepared'
  }
  if (kind === 'install-native-runtime' || kind === 'install-native-runner' || kind === 'download-native-model') {
    if (stageIndex === 1) return phase || 'downloading'
    if (stageIndex === 2) return phase === 'converting' ? 'converting'
      : (kind === 'install-native-runtime' || kind === 'install-native-runner') && stage !== 'validating' ? 'installing' : 'validating'
    return stageIndex === 0 ? 'preparing' : 'prepared'
  }
  if (kind === 'prepare-voice-engine') {
    if (stageIndex === 1 || stageIndex === 2 || stageIndex === 3) return phase || 'downloading'
    if (stageIndex === 4) return 'activating'
    return stageIndex === 0 ? 'preparing' : 'prepared'
  }
  return phase || 'preparing'
}

export const setupOperationLabels: Record<SetupOperation['kind'], string> = {
  get 'prepare-native-engine'() { return tUtilsDrawing('setupOpPrepareNative') },
  get 'install-native-runtime'() { return tUtilsDrawing('setupOpInstallRuntime') },
  get 'install-native-runner'() { return tUtilsDrawing('setupOpInstallRunner') },
  get 'download-native-model'() { return tUtilsDrawing('setupOpDownloadModel') },
  get 'download-native-resource'() { return tUtilsDrawing('setupOpDownloadResource') },
  get 'prepare-inference-runtime'() { return tUtilsDrawing('setupOpPrepareInference') },
  get 'import-inference-model'() { return tUtilsDrawing('setupOpImportModel') },
  get 'prepare-pixai'() { return tUtilsDrawing('setupOpPreparePixai') },
  get 'prepare-voice-engine'() { return tUtilsDrawing('setupOpPrepareVoice') },
}

export type SetupDrawingFamily = 'anima' | 'krea2' | 'moss-image' | 'qwen-image' | 'keyframe'

export function firstDrawingRoute(modelId: string, family: SetupDrawingFamily) {
  if (family === 'keyframe') return { path: '/video-studio', query: { preparedModel: modelId } }
  const engine = family === 'moss-image' ? 'moss' : family === 'qwen-image' ? 'qwen' : undefined
  return { path: '/prompt-builder', query: { preparedModel: modelId, firstDraw: '1', engine } }
}

/** Strips Windows extended-length verbatim disk prefix (`\\?\`) for display and path checks. */
export function stripWindowsVerbatimPrefix(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/^\\\\\?\\/, '')
}

/** Detects an unmodified default Windows AppData AI workspace on the system drive (e.g. C:\Users\...\AppData\Roaming\...\AI). */
export function isDefaultSystemAiWorkspace(path: string | null | undefined): boolean {
  const normalized = stripWindowsVerbatimPrefix(path).replaceAll('/', '\\')
  return /^c:\\.*\\appdata\\(?:roaming|local)\\.+\\ai\\?$/i.test(normalized)
}

/** Carry the selected task and storyboard view back from environment setup. */
export function videoReturnLocation(query: LocationQuery) {
  return { path: '/video-studio', query: {
    ...(typeof query.videoJob === 'string' ? { job: query.videoJob } : {}),
    ...(query.videoMode === 'shots' ? { mode: 'shots' } : {}),
  } }
}
