import {
  isControlOperationView, isMuseTokenReply, isMuseRelayStatus,
  type InferenceSettingsInput, type MuseRelayStatus, type MuseTokenReply,
  type PrepareInferenceRuntimeInput, type InspectInferenceModelInput, type ImportInferenceModelInput,
  type ManagedInferenceRequest, type RunnerActionRequest, type IdentifyCheckpointRequest,
} from '../../types/runtime-http.generated.ts'
export type { MuseRelayStatus } from '../../types/runtime-http.generated.ts'
import { isInferenceSettingsReply, isInferenceStatusReply } from './inferenceStatusRead.ts'
import { isRecord as object } from '../utils/dataRecords.ts'
import { tApiRuntime } from '../i18n/apiRuntime.ts'
import catalog from '#contracts/setup-models.json'
import type {
  InferenceSettings, InferenceProbeResponse, InferenceStatusResponse, InferenceSettingsResponse,
} from '../types/generation'
import { apiClient, type ApiResponseObject } from './client.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import type { ControlOperationView } from '@/types/api'
import type { SetupDrawingFamily } from '@/utils/localSetupPreparation'

interface InferenceSettingsApi {
  diagnose(signal?: AbortSignal): Promise<InferenceProbeResponse>
  getStatus(signal?: AbortSignal): Promise<InferenceStatusResponse>
  save(settings: InferenceSettings, signal?: AbortSignal): Promise<InferenceSettingsResponse>
}
export const inferenceSettingKeys = ['engine', 'videoEngine', 'acceleration', 'memoryPolicy', 'adapterMemoryPolicy', 'modelsRoot', 'lorasRoot', 'python', 'adapterPython', 'worker', 'remoteUrl', 'remoteKey', 'remoteServe', 'remotePort'] as const
function requireLocalSettings() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('inferenceSettingsLocalOnly')) }

export async function readMuseToken(signal: AbortSignal) {
  requireLocalSettings()
  return apiClient.request<MuseTokenReply>('/api/inference/muse-token', {
    method: 'POST', signal, cache: 'no-store', cachePolicy: 'bypass',
    validate: isMuseTokenReply,
  })
}
export async function readMuseRelayStatus(signal: AbortSignal) {
  requireLocalSettings()
  return apiClient.request<MuseRelayStatus>('/api/control/muse-relay/status', {
    signal, timeoutMs: 12_000, cache: 'no-store', cachePolicy: 'bypass',
    validate: isMuseRelayStatus,
  })
}

export const inferenceSettingsApi: InferenceSettingsApi = {
  async diagnose(signal) {
    requireLocalSettings()
    return apiClient.request<InferenceProbeResponse>('/api/inference/diagnostics', {
      method: 'POST', signal, timeoutMs: 35_000,
      validate: value => value.ok === true && object(value.probe),
    })
  },
  async getStatus(signal) {
    requireLocalSettings()
    return apiClient.request<InferenceStatusResponse>('/api/inference/status', {
      signal, timeoutMs: 10_000, cache: 'no-store', cachePolicy: 'bypass', validate: isInferenceStatusReply,
    })
  },
  async save(body, signal) {
    requireLocalSettings()
    return apiClient.request<InferenceSettingsResponse>('/api/inference/settings', {
      method: 'POST',
      body: { ...body, ...(body.adapterPython === undefined ? {} : { adapterPython: body.adapterPython?.trim() || null }) } satisfies InferenceSettingsInput,
      signal, timeoutMs: 10_000, validate: isInferenceSettingsReply,
    })
  },
}

export type PreparedInferencePaths = Pick<InferenceSettings, 'python' | 'worker' | 'modelsRoot' | 'lorasRoot'>
type FormFields<T> = { [K in keyof T]: Exclude<T[K], null> }
type Reviewed<T extends { reviewed: boolean }> = FormFields<T> & { reviewed: true }
export type RuntimePreparationInput = Reviewed<PrepareInferenceRuntimeInput>
type ModelInspectionInput = InspectInferenceModelInput
export type ModelImportInput = Reviewed<ImportInferenceModelInput>
export type ManagedInferenceInput = Reviewed<ManagedInferenceRequest>

interface NativeImageResource {
  id: string; label: string; family: string; description: string; directory: 'models' | 'loras'; root: string
  licenseUrl: string; sourceUrl: string; downloadBytes: number; requiredBytes: number; present: boolean; path: string
  ortPending?: boolean
  fileCount: number; freeBytes: number | null; prepareError: string
}
interface SetupSource { label: string; url: string; licenseUrl?: string }
interface SdCppCoreStatus {
  installed: boolean; outdated: boolean; supported: boolean; release: string; backend: 'cuda' | 'vulkan'; label: string
  downloadBytes: number; requiredBytes: number; reason?: string; sources?: SetupSource[]
  acceleration?: { architecture: string; installed: boolean; downloadBytes: number }
}
const runnerIds = ['sd-cpp', 'huiyu-h3', 'voxcpm2', 'gsv-native'] as const
type RunnerId = typeof runnerIds[number]
export type NativeRunnerId = 'cuda-runtime' | 'onnx-runtime' | RunnerId
const isNativeRunnerId = (id: unknown): id is NativeRunnerId => id === 'cuda-runtime' || id === 'onnx-runtime' || runnerIds.some(value => value === id)
export type RunnerActionInput = Reviewed<RunnerActionRequest> & { runnerId: NativeRunnerId }

export interface SharedCudaRuntimeStatus {
  id: 'cuda-runtime'; label: string; installed: boolean; legacyAdopted: boolean; outdated: boolean; supported: boolean
  activeVersion: string | null; targetVersion: string; canRollback: boolean; previousVersion: string | null
  downloadBytes: number; requiredBytes: number; directory: string; dllCount: number; sources?: SetupSource[]
}
export interface SharedOnnxRuntimeStatus {
  id: 'onnx-runtime'; label: string; installed: boolean; outdated: boolean; supported: boolean
  downloadBytes: number; requiredBytes: number; directory: string; sources?: SetupSource[]
}
export interface NativeRunnerStatus {
  id: RunnerId; label: string; architecture: string | null
  installed: boolean; legacyAdopted: boolean; outdated: boolean; supported: boolean; manifestAvailable: boolean
  activeVersion: string | null; targetVersion: string | null; canRollback: boolean; previousVersion: string | null
  downloadBytes: number; requiredBytes: number; requiresSharedCuda: boolean; directory: string
}
export interface NativeRunnersPlan {
  architecture: string | null
  cudaRuntime: SharedCudaRuntimeStatus
  onnxRuntime?: SharedOnnxRuntimeStatus | null
  runners: NativeRunnerStatus[]
}
export interface RunnerRollbackResult {
  ok: true
  runnerId: NativeRunnerId
  restoredPath: string
  nativeRunners: NativeRunnersPlan
  planId: string
}
export interface NativeSetupPlan {
  ok: true
  planId: string
  selectedModelId: string
  workspacePath: string
  paths: { runtimeRoot: string; modelsRoot: string; lorasRoot: string; cacheRoot: string; tempRoot: string }
  hardware: { devices: { name: string; type?: string; vramBytes?: number | null; driverVersion?: string }[]; otherDevices?: { name: string; driverVersion: string | null }[]; ramBytes: number | null }
  supported: boolean
  reasons: string[]
  warnings?: string[]
  freeBytes: number | null
  sdCppCore?: SdCppCoreStatus
  nativeRunners?: NativeRunnersPlan
  pythonExtension?: { versionMismatch?: boolean; state: 'missing' | 'invalid' | 'ready'; directory: string; version: string; downloadUrl: string } | null
  runtime: { id: string; label: string; variant?: string; backend?: 'cuda' | 'vulkan' | 'python'; zeroPython?: boolean; downloadBytes: number; requiredBytes: number; recoveryReady?: boolean; sources: { label: string; url: string; licenseUrl: string }[]; installed: boolean }
  models: { preparation?: 'checkpoint-conversion' | 'moss-checkpoint' | 'complete-model' | 'sd-cpp-native'; zeroPython?: boolean; checkpointFilename?: string | null; checkpointOptional?: boolean; localVideoImport?: boolean; localWeights?: boolean; reusesExistingWeights?: boolean; requiresAccess: boolean; family: SetupDrawingFamily | 'video'; id: string; label: string; revision: string; license: string; licenseUrl: string; sourceUrl: string; downloadBytes: number; requiredBytes: number; requiredBytesWithCheckpoint?: number; installed: boolean }[]
  resources: NativeImageResource[]
  activeEngine: string
  configuredEngine: string
  restartRequired: boolean
  workspaceMatches: boolean
  steps: { runtime: string; model: string; engine: string }
}
interface NativeActivationResult { ok: true; restartRequired: boolean; active: { engine: InferenceSettings['engine'] }; configured: { engine: InferenceSettings['engine']; videoEngine?: 'native' | 'comfy' } }
export interface InferenceSetupOperation extends ControlOperationView {
  interrupted?: boolean
  kind: 'prepare-inference-runtime' | 'import-inference-model' | 'install-native-runtime' | 'install-native-runner' | 'download-native-model' | 'download-native-resource' | 'prepare-native-engine'
  flowStep?: 'runtime' | 'model' | 'activate'
  preparedPaths?: PreparedInferencePaths
  basePython?: string
  wheelhouse?: string
  workspacePath?: string
  modelId?: string
  runnerId?: NativeRunnerId
  resourceRoot?: string
  sourceDir?: string
  modelsRoot?: string
  targetDir?: string
  planId?: string
  stage?: string
  phase?: string
  currentFile?: string
  downloadedBytes?: number
  totalBytes?: number
  cancelAllowed?: boolean
}
export interface InferenceSetupResult { ok: true; operation: InferenceSetupOperation; preparedPaths?: PreparedInferencePaths }
export interface InferenceModelInspection {
  ok: true
  planOnly: true
  sourceDir: string
  targetDir: string
  scope: 'layout-only'
  readyForInference: false
  fileCount: number
  totalBytes: number
}
interface CheckpointIdentifyResult {
  ok: true
  matched: boolean
  modelId?: string
  label?: string
  verifiedBy?: 'size' | 'sha256'
}
interface InferenceSetupApi {
  getPlan(signal?: AbortSignal, modelId?: string): Promise<NativeSetupPlan>
  identifyCheckpoint(input: FormFields<IdentifyCheckpointRequest>, signal?: AbortSignal): Promise<CheckpointIdentifyResult>
  prepareEngine(input: ManagedInferenceInput): Promise<InferenceSetupResult>
  installRuntime(input: ManagedInferenceInput): Promise<InferenceSetupResult>
  installRunner(input: RunnerActionInput): Promise<InferenceSetupResult>
  rollbackRunner(input: RunnerActionInput, signal?: AbortSignal): Promise<RunnerRollbackResult>
  downloadModel(input: ManagedInferenceInput): Promise<InferenceSetupResult>
  downloadResource(input: ManagedInferenceInput): Promise<InferenceSetupResult>
  activate(input: ManagedInferenceInput, signal?: AbortSignal, engineKey?: 'engine' | 'videoEngine'): Promise<NativeActivationResult>
  prepareRuntime(input: RuntimePreparationInput): Promise<InferenceSetupResult>
  inspectModel(input: ModelInspectionInput, signal?: AbortSignal): Promise<InferenceModelInspection>
  importModel(input: ModelImportInput): Promise<InferenceSetupResult>
}

export const inferenceImportModels = catalog.files.filter(file => file.kind === 'image' && file.id.startsWith('anima-'))
  .map(file => ({ value: file.id, label: file.label || file.id }))
const modelIds = new Set(inferenceImportModels.map(model => model.value))
const INFERENCE_OP_KINDS = new Set([
  'prepare-inference-runtime', 'import-inference-model', 'install-native-runtime',
  'install-native-runner', 'download-native-model', 'download-native-resource', 'prepare-native-engine',
])
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

export function isPreparedInferencePaths(value: unknown): value is PreparedInferencePaths {
  return object(value) && ['python', 'worker', 'modelsRoot', 'lorasRoot'].every(key => nonempty(value[key]))
}
export function isInferenceSetupOperation(value: unknown): value is InferenceSetupOperation {
  return object(value) && nonempty(value.id) && INFERENCE_OP_KINDS.has(String(value.kind))
    && ['running', 'completed', 'failed'].includes(String(value.status))
}

function localOnly() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('engineSetupLocalOnly')) }
function knownModel(modelId: string) { if (!modelIds.has(modelId)) throw new Error(tApiRuntime('selectAnimaModel')) }
function reviewedPlan(body: ManagedInferenceInput) {
  localOnly()
  if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId)) throw new Error(tApiRuntime('reviewWorkspaceManifest'))
}
const okOp = (value: ApiResponseObject) => value.ok === true && isInferenceSetupOperation(value.operation)
async function managedOperation(path: string, body: ManagedInferenceInput) {
  reviewedPlan(body)
  return apiClient.request<InferenceSetupResult>(path, { method: 'POST', body, timeoutMs: 15_000, validate: okOp })
}

export const inferenceSetupApi: InferenceSetupApi = {
  async getPlan(signal, modelId) {
    localOnly()
    return apiClient.request<NativeSetupPlan>(`/api/inference/setup/plan${modelId ? `?modelId=${encodeURIComponent(modelId)}` : ''}`, {
      signal, timeoutMs: 20_000, cache: 'no-store', cachePolicy: 'bypass',
      validate: value => value.ok === true && nonempty(value.planId) && nonempty(value.workspacePath) && Array.isArray(value.models),
    })
  },
  async identifyCheckpoint(input, signal) {
    localOnly()
    return apiClient.request<CheckpointIdentifyResult>('/api/inference/setup/identify-checkpoint', {
      method: 'POST', body: input, signal, timeoutMs: 30_000, cache: 'no-store', cachePolicy: 'bypass',
      validate: value => value.ok === true && typeof value.matched === 'boolean',
    })
  },
  prepareEngine: body => managedOperation('/api/inference/setup/prepare', body),
  installRuntime: body => managedOperation('/api/inference/runtime/install', body),
  async installRunner(body) {
    localOnly()
    if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId) || !isNativeRunnerId(body.runnerId)) {
      throw new Error(tApiRuntime('reviewRunnerManifest'))
    }
    return apiClient.request<InferenceSetupResult>('/api/inference/runners/install', {
      method: 'POST', body, timeoutMs: 15_000, validate: okOp,
    })
  },
  async rollbackRunner(body, signal) {
    localOnly()
    if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId) || !isNativeRunnerId(body.runnerId) || body.runnerId === 'onnx-runtime') {
      throw new Error(tApiRuntime('reviewRollbackTarget'))
    }
    return apiClient.request<RunnerRollbackResult>('/api/inference/runners/rollback', {
      method: 'POST', body, signal, timeoutMs: 30_000,
      validate: value => value.ok === true && nonempty(value.restoredPath) && object(value.nativeRunners),
    })
  },
  downloadModel: body => managedOperation('/api/inference/models/download', body),
  downloadResource: body => managedOperation('/api/inference/resources/download', body),
  async activate(body, signal) {
    reviewedPlan(body)
    if (!nonempty(body.modelId)) throw new Error(tApiRuntime('selectVerifiedNativeModel'))
    return apiClient.request<NativeActivationResult>('/api/inference/setup/activate', {
      method: 'POST', body, signal, timeoutMs: 185_000,
      validate: value => value.ok === true && object(value.active) && object(value.configured),
    })
  },
  async prepareRuntime(body) {
    localOnly()
    if (body.reviewed !== true) throw new Error(tApiRuntime('confirmPythonSource'))
    return apiClient.request<InferenceSetupResult>('/api/inference/runtime/prepare', {
      method: 'POST', body, timeoutMs: 15_000, validate: okOp,
    })
  },
  async inspectModel(body, signal) {
    localOnly(); knownModel(body.modelId)
    return apiClient.request<InferenceModelInspection>('/api/inference/models/inspect', {
      method: 'POST', body, signal, timeoutMs: 125_000,
      validate: value => value.ok === true && nonempty(value.sourceDir) && nonempty(value.targetDir),
    })
  },
  async importModel(body) {
    localOnly(); knownModel(body.modelId)
    if (body.reviewed !== true) throw new Error(tApiRuntime('confirmCopyPlan'))
    return apiClient.request<InferenceSetupResult>('/api/inference/models/import', {
      method: 'POST', body, timeoutMs: 15_000, validate: okOp,
    })
  },
}

interface InterrogateSetupPackage {
  supported: boolean
  reasons: string[]
  freeBytes: number | null
  requiredBytes: number
  downloadBytes: number
  runtime: { id: string; label: string; installed: boolean; downloadBytes: number; requiredBytes: number }
  model: { id: 'pixai-tagger-v1.0'; label: string; revision: string; installed: boolean; downloadBytes: number }
  sources: SetupSource[]
}
export interface InterrogateSetupPlan extends InterrogateSetupPackage {
  ok: true
  planId: string
  workspacePath: string
  paths: { runtimeRoot: string; modelRoot: string; depsRoot: string; cacheRoot: string }
  ready: boolean
  legacyPythonActive?: boolean
  onnxUpgradeAvailable?: boolean
  onnxUpgrade?: InterrogateSetupPackage & { paths: { runtimeRoot: string; modelDir: string; cacheRoot: string } }
}
export interface InterrogateSetupInput { workspacePath: string; planId: string; reviewed: true; upgradeToOnnx?: boolean }
export interface InterrogateSetupOperation extends ControlOperationView {
  kind: 'prepare-pixai'
  workspacePath: string
  planId: string
  downloadedBytes: number
  totalBytes: number
  cancelAllowed: boolean
  phase?: string
  currentFile?: string
}
interface OperationEnvelope { ok: true; operation: ControlOperationView | null }

export function isInterrogateSetupOperation(value: unknown): value is InterrogateSetupOperation {
  return isControlOperationView(value) && object(value) && nonempty(value.id) && value.kind === 'prepare-pixai'
}
function requireLocalInterrogate() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('interrogateSetupLocalOnly')) }

export const interrogateSetupApi = {
  getPlan(signal?: AbortSignal): Promise<InterrogateSetupPlan> {
    requireLocalInterrogate()
    return apiClient.request<InterrogateSetupPlan>('/api/interrogate/setup/plan', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 20_000,
      validate: value => value.ok === true && nonempty(value.planId) && nonempty(value.workspacePath),
    })
  },
  prepare(input: InterrogateSetupInput, signal?: AbortSignal): Promise<{ ok: true; operation: InterrogateSetupOperation }> {
    requireLocalInterrogate()
    if (!nonempty(input.workspacePath) || !nonempty(input.planId) || input.reviewed !== true) throw new Error(tApiRuntime('readCurrentPlanFirst'))
    return apiClient.request<{ ok: true; operation: InterrogateSetupOperation }>('/api/interrogate/setup/prepare', {
      method: 'POST', body: input, signal, timeoutMs: 15_000,
      validate: value => value.ok === true && isInterrogateSetupOperation(value.operation),
    })
  },
  getOperation(signal?: AbortSignal): Promise<OperationEnvelope> {
    requireLocalInterrogate()
    return apiClient.request<OperationEnvelope>('/api/local-setup/operation', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 10_000,
      validate: value => value.ok === true && (value.operation === null || isControlOperationView(value.operation)),
    })
  },
  cancel(operationId: string, signal?: AbortSignal): Promise<{ ok: true }> {
    requireLocalInterrogate()
    if (!nonempty(operationId)) throw new Error(tApiRuntime('setupOpUnconfirmed'))
    return apiClient.request<{ ok: true }>('/api/local-setup/environment-cancel', {
      method: 'POST', body: { operationId }, signal, timeoutMs: 15_000, validate: value => value.ok === true,
    })
  },
}

export type VoiceSetupEngineId = 'voxcpm2' | 'gpt-sovits-native'
export interface VoiceSetupEnginePlan {
  engine: VoiceSetupEngineId
  label: string
  ready: boolean
  supported: boolean
  unsupportedReason: string
  runtimeReady: boolean
  runnerReady: boolean
  baseReady: boolean
  packReady: boolean
  profileConflict?: string
  missingSteps: string[]
  downloadBytes: number
  requiredBytes: number
  packLabel: string
  characters: string[]
}
export interface VoiceSetupPlan {
  ok: true
  planId: string
  workspacePath: string
  freeBytes: number | null
  engines: Partial<Record<VoiceSetupEngineId, VoiceSetupEnginePlan>>
}
export interface VoiceSetupInput {
  operationId?: string
  workspacePath: string
  planId: string
  reviewed: true
  engine: VoiceSetupEngineId
}
export interface VoiceSetupOperation extends ControlOperationView {
  kind: 'prepare-voice-engine'
  workspacePath: string
  planId: string
  voiceEngine: VoiceSetupEngineId
  stage?: string
  phase?: string
  currentFile?: string
  downloadedBytes: number
  totalBytes: number
  cancelAllowed?: boolean
}
const isVoiceEngine = (value: unknown): value is VoiceSetupEngineId => value === 'voxcpm2' || value === 'gpt-sovits-native'

export function isVoiceSetupOperation(value: unknown): value is VoiceSetupOperation {
  return isControlOperationView(value) && object(value) && nonempty(value.id)
    && value.kind === 'prepare-voice-engine' && isVoiceEngine(value.voiceEngine)
}
function requireLocalVoiceSetup() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('voiceSetupLocalOnly')) }

export const voiceSetupApi = {
  getPlan(signal?: AbortSignal): Promise<VoiceSetupPlan> {
    requireLocalVoiceSetup()
    return apiClient.request<VoiceSetupPlan>('/api/voice/setup/plan', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 20_000,
      validate: value => value.ok === true && nonempty(value.planId) && object(value.engines),
    })
  },
  prepare(input: VoiceSetupInput, signal?: AbortSignal): Promise<{ ok: true; operation: VoiceSetupOperation }> {
    requireLocalVoiceSetup()
    if (!nonempty(input.workspacePath) || !nonempty(input.planId) || !isVoiceEngine(input.engine) || input.reviewed !== true) {
      throw new Error(tApiRuntime('readVoicePlanFirst'))
    }
    return apiClient.request<{ ok: true; operation: VoiceSetupOperation }>('/api/voice/setup/prepare', {
      method: 'POST', body: input, signal, timeoutMs: 15_000,
      validate: value => value.ok === true && isVoiceSetupOperation(value.operation),
    })
  },
  getOperation(signal?: AbortSignal, id?: string): Promise<OperationEnvelope & { runtimeId: string }> {
    requireLocalVoiceSetup()
    return apiClient.request<OperationEnvelope & { runtimeId: string }>('/api/local-setup/operation' + (id ? '?id=' + encodeURIComponent(id) : ''), {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 10_000,
      validate: value => value.ok === true && (value.operation === null || isControlOperationView(value.operation)),
    })
  },
  cancel(operationId: string, signal?: AbortSignal): Promise<{ ok: true }> {
    requireLocalVoiceSetup()
    if (!nonempty(operationId)) throw new Error(tApiRuntime('setupOpUnconfirmed'))
    return apiClient.request<{ ok: true }>('/api/local-setup/environment-cancel', {
      method: 'POST', body: { operationId }, signal, timeoutMs: 15_000, validate: value => value.ok === true,
    })
  },
}
