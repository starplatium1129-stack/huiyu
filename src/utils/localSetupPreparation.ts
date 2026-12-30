import type { InferenceSetupOperation, InterrogateSetupOperation, VoiceSetupOperation } from '@/api/inferenceSetupApi'
import type { LocationQuery } from 'vue-router'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

export function formatSetupBytes(value: number): string {
  return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GiB` : value >= 1024 ** 2 ? `${(value / 1024 ** 2).toFixed(1)} MiB` : `${value.toLocaleString('zh-CN')} B`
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
