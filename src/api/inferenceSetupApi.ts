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
    validate: value => isMuseTokenReply(value) && /^[a-f0-9]{64}$/i.test(value.token),
  })
}
export async function readMuseRelayStatus(signal: AbortSignal) {
  requireLocalSettings()
  return apiClient.request<MuseRelayStatus>('/api/control/muse-relay/status', {
    signal, timeoutMs: 12_000, cache: 'no-store', cachePolicy: 'bypass',
    validate: value => isMuseRelayStatus(value) && (value.storage === null || value.storage.maxBytes > 0),
  })
}

export const inferenceSettingsApi: InferenceSettingsApi = {
  async diagnose(signal) {
    requireLocalSettings()
    return apiClient.request<InferenceProbeResponse>('/api/inference/diagnostics', {
      method: 'POST', signal, timeoutMs: 35_000,
      validate(value) {
        const probe = value.probe
        return value.ok === true && value.basis === 'active' && object(probe)
          && probe.id === null && probe.event === 'diagnostic' && probe.valid === true
          && object(probe.dependencies) && Object.values(probe.dependencies).every(version => typeof version === 'string')
          && typeof probe.cudaAvailable === 'boolean' && (probe.deviceName === null || typeof probe.deviceName === 'string')
          && (probe.backend === undefined || probe.backend === 'cuda' || probe.backend === 'rocm' || probe.backend === 'xpu')
          && typeof probe.scope === 'string'
      },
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
      method: 'POST', body: { ...body, ...(body.adapterPython === undefined ? {} : { adapterPython: body.adapterPython?.trim() || null }) } satisfies InferenceSettingsInput, signal, timeoutMs: 10_000, validate: isInferenceSettingsReply,
    })
  },
}

export type PreparedInferencePaths = Pick<InferenceSettings, 'python' | 'worker' | 'modelsRoot' | 'lorasRoot'>
// The form only submits reviewed plans. Serde also accepts null optionals from older callers.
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
const isRunnerId = (id: unknown): id is RunnerId => runnerIds.some(value => value === id)
const isNativeRunnerId = (id: unknown): id is NativeRunnerId => id === 'cuda-runtime' || id === 'onnx-runtime' || isRunnerId(id)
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
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const bytes = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const optionalBytes = (value: unknown) => value === undefined || value === null || bytes(value)
const secureUrl = (value: unknown) => {
  if (!nonempty(value)) return false
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password }
  catch { return false }
}
const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean'
function setupSources(value: unknown): boolean {
  return Array.isArray(value) && value.every(source => object(source) && nonempty(source.label)
    && secureUrl(source.url) && (source.licenseUrl === undefined || secureUrl(source.licenseUrl)))
}
function validSdCppCore(value: unknown): boolean {
  return object(value) && typeof value.installed === 'boolean' && typeof value.outdated === 'boolean'
    && typeof value.supported === 'boolean' && nonempty(value.release) && nonempty(value.label)
    && (value.backend === 'cuda' || value.backend === 'vulkan') && bytes(value.downloadBytes) && bytes(value.requiredBytes)
    && (value.acceleration === undefined || object(value.acceleration)
      && ['sm80', 'sm86', 'sm89', 'sm120'].includes(String(value.acceleration.architecture))
      && typeof value.acceleration.installed === 'boolean' && bytes(value.acceleration.downloadBytes))
    && (value.reason === undefined || nonempty(value.reason)) && (value.sources === undefined || setupSources(value.sources))
}
const optionalNonempty = (value: unknown) => value === null || value === undefined || nonempty(value)
function validSharedCudaRuntime(value: unknown): boolean {
  return object(value) && value.id === 'cuda-runtime' && nonempty(value.label)
    && typeof value.installed === 'boolean' && typeof value.legacyAdopted === 'boolean'
    && typeof value.outdated === 'boolean' && typeof value.supported === 'boolean'
    && optionalNonempty(value.activeVersion) && nonempty(value.targetVersion)
    && typeof value.canRollback === 'boolean' && optionalNonempty(value.previousVersion)
    && bytes(value.downloadBytes) && bytes(value.requiredBytes) && nonempty(value.directory)
    && bytes(value.dllCount) && (value.sources === undefined || setupSources(value.sources))
}
function validSharedOnnxRuntime(value: unknown): boolean {
  return object(value) && value.id === 'onnx-runtime' && nonempty(value.label)
    && typeof value.installed === 'boolean' && typeof value.outdated === 'boolean'
    && typeof value.supported === 'boolean' && bytes(value.downloadBytes) && bytes(value.requiredBytes)
    && nonempty(value.directory) && (value.sources === undefined || setupSources(value.sources))
}
function validNativeRunnerEntry(value: unknown): boolean {
  return object(value) && isRunnerId(value.id) && nonempty(value.label)
    && optionalNonempty(value.architecture) && typeof value.installed === 'boolean'
    && typeof value.legacyAdopted === 'boolean' && typeof value.outdated === 'boolean'
    && typeof value.supported === 'boolean' && typeof value.manifestAvailable === 'boolean'
    && optionalNonempty(value.activeVersion) && optionalNonempty(value.targetVersion)
    && typeof value.canRollback === 'boolean' && optionalNonempty(value.previousVersion)
    && bytes(value.downloadBytes) && bytes(value.requiredBytes)
    && typeof value.requiresSharedCuda === 'boolean' && nonempty(value.directory)
}
function validNativeRunners(value: unknown): boolean {
  return object(value) && optionalNonempty(value.architecture)
    && validSharedCudaRuntime(value.cudaRuntime)
    && (value.onnxRuntime == null || validSharedOnnxRuntime(value.onnxRuntime))
    && Array.isArray(value.runners) && value.runners.every(validNativeRunnerEntry)
}
function validPlan(value: ApiResponseObject): boolean {
  const { paths, hardware, runtime, models, steps } = value
  return value.ok === true && nonempty(value.planId) && nonempty(value.selectedModelId) && nonempty(value.workspacePath)
    && Array.isArray(value.resources) && value.resources.every(entry => object(entry) && nonempty(entry.id) && nonempty(entry.label)
      && ['anima', 'krea2', 'manga'].includes(String(entry.family)) && secureUrl(entry.licenseUrl) && secureUrl(entry.sourceUrl)
      && ['models', 'loras'].includes(String(entry.directory)) && nonempty(entry.root) && nonempty(entry.description)
      && bytes(entry.fileCount) && entry.fileCount > 0 && (entry.freeBytes === null || bytes(entry.freeBytes)) && typeof entry.prepareError === 'string' && bytes(entry.downloadBytes)
      && bytes(entry.requiredBytes) && typeof entry.present === 'boolean' && optionalBoolean(entry.ortPending) && nonempty(entry.path))
    && object(paths) && ['runtimeRoot', 'modelsRoot', 'lorasRoot', 'cacheRoot', 'tempRoot'].every(key => nonempty(paths[key]))
    && object(hardware) && (hardware.ramBytes === null || bytes(hardware.ramBytes))
    && Array.isArray(hardware.devices) && hardware.devices.every(device => object(device) && nonempty(device.name)
      && optionalBytes(device.vramBytes) && (device.type === undefined || typeof device.type === 'string')
      && (device.driverVersion === undefined || typeof device.driverVersion === 'string'))
    && (hardware.otherDevices === undefined || Array.isArray(hardware.otherDevices) && hardware.otherDevices.every(device => object(device)
      && nonempty(device.name) && (device.driverVersion === null || typeof device.driverVersion === 'string')))
    && typeof value.supported === 'boolean' && Array.isArray(value.reasons) && value.reasons.every(reason => typeof reason === 'string')
    && (value.warnings === undefined || Array.isArray(value.warnings) && value.warnings.every(warning => typeof warning === 'string'))
    && (value.freeBytes === null || bytes(value.freeBytes))
    && (value.sdCppCore === undefined || validSdCppCore(value.sdCppCore))
    && (value.nativeRunners === undefined || validNativeRunners(value.nativeRunners))
    && (value.pythonExtension == null || object(value.pythonExtension)
      && ['missing', 'invalid', 'ready'].includes(String(value.pythonExtension.state))
      && (value.pythonExtension.versionMismatch === undefined || typeof value.pythonExtension.versionMismatch === 'boolean')
      && nonempty(value.pythonExtension.directory)
      && typeof value.pythonExtension.version === 'string' && /^\d+\.\d+\.\d+$/.test(value.pythonExtension.version)
      && secureUrl(value.pythonExtension.downloadUrl))
    && object(runtime) && nonempty(runtime.id) && nonempty(runtime.label) && bytes(runtime.downloadBytes) && bytes(runtime.requiredBytes)
    && (runtime.variant === undefined || nonempty(runtime.variant))
    && (runtime.backend === undefined || ['cuda', 'vulkan', 'python'].includes(String(runtime.backend)))
    && (runtime.zeroPython === undefined || typeof runtime.zeroPython === 'boolean')
    && (runtime.recoveryReady === undefined || typeof runtime.recoveryReady === 'boolean')
    && typeof runtime.installed === 'boolean' && Array.isArray(runtime.sources) && runtime.sources.every(source => object(source)
      && nonempty(source.label) && secureUrl(source.url) && secureUrl(source.licenseUrl))
    && Array.isArray(models) && models.length > 0 && models.every(model => object(model) && nonempty(model.id) && nonempty(model.label)
      && (model.checkpointOptional === undefined || typeof model.checkpointOptional === 'boolean')
      && (model.localVideoImport === undefined || typeof model.localVideoImport === 'boolean')
      && (model.localWeights === undefined || typeof model.localWeights === 'boolean')
      && optionalBoolean(model.reusesExistingWeights)
      && (model.zeroPython === undefined || typeof model.zeroPython === 'boolean')
      && (model.preparation === undefined || ['checkpoint-conversion', 'moss-checkpoint', 'complete-model', 'sd-cpp-native'].includes(String(model.preparation)))
      && (model.checkpointFilename === undefined || model.checkpointFilename === null || nonempty(model.checkpointFilename))
      && typeof model.requiresAccess === 'boolean' && ['anima', 'krea2', 'qwen-image', 'moss-image', 'keyframe', 'video'].includes(String(model.family))
      && nonempty(model.revision) && nonempty(model.license) && secureUrl(model.licenseUrl) && secureUrl(model.sourceUrl)
      && (model.requiredBytesWithCheckpoint === undefined || bytes(model.requiredBytesWithCheckpoint))
      && bytes(model.downloadBytes) && bytes(model.requiredBytes) && typeof model.installed === 'boolean')
    && new Set(models.map(model => model.id)).size === models.length
    && ['native', 'comfy', 'remote'].includes(String(value.activeEngine)) && ['native', 'comfy', 'remote'].includes(String(value.configuredEngine))
    && typeof value.restartRequired === 'boolean' && typeof value.workspaceMatches === 'boolean'
    && object(steps) && ['runtime', 'model', 'engine'].every(key => typeof steps[key] === 'string')
}
export function isPreparedInferencePaths(value: unknown): value is PreparedInferencePaths {
  return object(value) && ['python', 'worker', 'modelsRoot', 'lorasRoot'].every(key => nonempty(value[key]))
}
export function isInferenceSetupOperation(value: unknown): value is InferenceSetupOperation {
  return object(value) && nonempty(value.id)
    && ['prepare-inference-runtime', 'import-inference-model', 'install-native-runtime', 'install-native-runner', 'download-native-model', 'download-native-resource', 'prepare-native-engine'].includes(String(value.kind))
    && (value.runnerId === undefined || isNativeRunnerId(value.runnerId))
    && (value.flowStep === undefined || ['runtime', 'model', 'activate'].includes(String(value.flowStep)))
    && ['running', 'completed', 'failed'].includes(String(value.status))
    && typeof value.message === 'string' && typeof value.error === 'string'
    && typeof value.startedAt === 'number' && Number.isFinite(value.startedAt)
    && (value.preparedPaths === undefined || isPreparedInferencePaths(value.preparedPaths))
    && (value.workspacePath === undefined || nonempty(value.workspacePath))
    && (value.planId === undefined || nonempty(value.planId))
    && (value.resourceRoot === undefined || nonempty(value.resourceRoot))
    && (value.stage === undefined || typeof value.stage === 'string')
    && (value.stageIndex === undefined || bytes(value.stageIndex))
    && (value.downloadedBytes === undefined || bytes(value.downloadedBytes))
    && (value.totalBytes === undefined || bytes(value.totalBytes))
    && (value.workDone === undefined || bytes(value.workDone))
    && (value.workTotal === undefined || bytes(value.workTotal))
    && (value.cancelAllowed === undefined || typeof value.cancelAllowed === 'boolean')
    && (value.phase === undefined || typeof value.phase === 'string')
    && (value.currentFile === undefined || typeof value.currentFile === 'string')
}
function localOnly() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('engineSetupLocalOnly')) }
function knownModel(modelId: string) { if (!modelIds.has(modelId)) throw new Error(tApiRuntime('selectAnimaModel')) }
function reviewedPlan(body: ManagedInferenceInput) {
  localOnly()
  if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId)) throw new Error(tApiRuntime('reviewWorkspaceManifest'))
}
async function managedOperation(path: string, body: ManagedInferenceInput, kind: InferenceSetupOperation['kind']) {
  reviewedPlan(body)
  return apiClient.request<InferenceSetupResult>(path, {
    method: 'POST', body, timeoutMs: 15_000,
    validate: value => value.ok === true && isInferenceSetupOperation(value.operation)
      && value.operation.kind === kind && value.operation.workspacePath === body.workspacePath
      && value.operation.planId === body.planId && (body.modelId === undefined || value.operation.modelId === body.modelId)
      && (body.resourceRoot === undefined || value.operation.resourceRoot === body.resourceRoot),
  })
}
export const inferenceSetupApi: InferenceSetupApi = {
  async getPlan(signal, modelId) {
    localOnly()
    return apiClient.request<NativeSetupPlan>(`/api/inference/setup/plan${modelId ? `?modelId=${encodeURIComponent(modelId)}` : ''}`, {
      signal, timeoutMs: 20_000, cache: 'no-store', cachePolicy: 'bypass', validate: validPlan,
    })
  },
  async identifyCheckpoint(input, signal) {
    localOnly()
    return apiClient.request<CheckpointIdentifyResult>('/api/inference/setup/identify-checkpoint', {
      method: 'POST', body: input, signal, timeoutMs: 30_000, cache: 'no-store', cachePolicy: 'bypass',
      validate: value => value.ok === true && typeof value.matched === 'boolean'
        && (!value.matched || nonempty(value.modelId) && nonempty(value.label)),
    })
  },
  prepareEngine: body => managedOperation('/api/inference/setup/prepare', body, 'prepare-native-engine'),
  installRuntime: body => managedOperation('/api/inference/runtime/install', body, 'install-native-runtime'),
  async installRunner(body) {
    localOnly()
    if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId)
      || !isNativeRunnerId(body.runnerId)) {
      throw new Error(tApiRuntime('reviewRunnerManifest'))
    }
    return apiClient.request<InferenceSetupResult>('/api/inference/runners/install', {
      method: 'POST', body, timeoutMs: 15_000,
      validate: value => value.ok === true && isInferenceSetupOperation(value.operation)
        && value.operation.kind === 'install-native-runner'
        && value.operation.workspacePath === body.workspacePath
        && value.operation.planId === body.planId
        && value.operation.runnerId === body.runnerId,
    })
  },
  async rollbackRunner(body, signal) {
    localOnly()
    if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId)
      || !isNativeRunnerId(body.runnerId) || body.runnerId === 'onnx-runtime') {
      throw new Error(tApiRuntime('reviewRollbackTarget'))
    }
    return apiClient.request<RunnerRollbackResult>('/api/inference/runners/rollback', {
      method: 'POST', body, signal, timeoutMs: 30_000,
      validate: value => value.ok === true && value.runnerId === body.runnerId
        && nonempty(value.restoredPath) && nonempty(value.planId) && validNativeRunners(value.nativeRunners),
    })
  },
  downloadModel: body => managedOperation('/api/inference/models/download', body, 'download-native-model'),
  downloadResource: body => managedOperation('/api/inference/resources/download', body, 'download-native-resource'),
  async activate(body, signal, engineKey = 'engine') {
    reviewedPlan(body)
    if (!nonempty(body.modelId)) throw new Error(tApiRuntime('selectVerifiedNativeModel'))
    return apiClient.request<NativeActivationResult>('/api/inference/setup/activate', {
      method: 'POST', body, signal, timeoutMs: 185_000,
      validate: value => value.ok === true && typeof value.restartRequired === 'boolean'
        && object(value.active) && ['native', 'comfy', 'remote'].includes(String(value.active.engine))
        && object(value.configured) && ['native', 'comfy', 'remote'].includes(String(value.configured.engine))
        && value.configured[engineKey] === 'native',
    })
  },
  async prepareRuntime(body) {
    localOnly()
    if (body.reviewed !== true) throw new Error(tApiRuntime('confirmPythonSource'))
    return apiClient.request<InferenceSetupResult>('/api/inference/runtime/prepare', {
      method: 'POST', body, timeoutMs: 15_000,
      validate: value => value.ok === true && isInferenceSetupOperation(value.operation)
        && value.operation.kind === 'prepare-inference-runtime' && isPreparedInferencePaths(value.preparedPaths),
    })
  },
  async inspectModel(body, signal) {
    localOnly(); knownModel(body.modelId)
    return apiClient.request<InferenceModelInspection>('/api/inference/models/inspect', {
      method: 'POST', body, signal, timeoutMs: 125_000,
      validate: value => value.ok === true && value.planOnly === true && nonempty(value.sourceDir) && nonempty(value.targetDir)
        && value.scope === 'layout-only' && value.readyForInference === false
        && Number.isSafeInteger(value.fileCount) && Number(value.fileCount) > 0
        && Number.isSafeInteger(value.totalBytes) && Number(value.totalBytes) >= 0,
    })
  },
  async importModel(body) {
    localOnly(); knownModel(body.modelId)
    if (body.reviewed !== true) throw new Error(tApiRuntime('confirmCopyPlan'))
    return apiClient.request<InferenceSetupResult>('/api/inference/models/import', {
      method: 'POST', body, timeoutMs: 15_000,
      validate: value => value.ok === true && isInferenceSetupOperation(value.operation) && value.operation.kind === 'import-inference-model',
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
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
function validInterrogatePackage(value: ApiResponseObject): boolean {
  const { runtime, model, sources } = value
  return typeof value.supported === 'boolean' && strings(value.reasons)
    && (value.freeBytes === null || bytes(value.freeBytes)) && bytes(value.requiredBytes) && bytes(value.downloadBytes)
    && object(runtime) && nonempty(runtime.id) && nonempty(runtime.label)
    && typeof runtime.installed === 'boolean' && bytes(runtime.downloadBytes) && bytes(runtime.requiredBytes)
    && object(model) && model.id === 'pixai-tagger-v1.0' && nonempty(model.label) && nonempty(model.revision)
    && typeof model.installed === 'boolean' && bytes(model.downloadBytes)
    && setupSources(sources)
}
function validInterrogatePlan(value: ApiResponseObject): boolean {
  const { paths, onnxUpgrade } = value
  return value.ok === true && nonempty(value.planId) && nonempty(value.workspacePath)
    && typeof value.ready === 'boolean' && validInterrogatePackage(value)
    && object(paths) && ['runtimeRoot', 'modelRoot', 'depsRoot', 'cacheRoot'].every(key => nonempty(paths[key]))
    && optionalBoolean(value.legacyPythonActive) && optionalBoolean(value.onnxUpgradeAvailable)
    && (onnxUpgrade === undefined || object(onnxUpgrade) && validInterrogatePackage(onnxUpgrade)
      && object(onnxUpgrade.paths) && nonempty(onnxUpgrade.paths.runtimeRoot)
      && nonempty(onnxUpgrade.paths.modelDir) && nonempty(onnxUpgrade.paths.cacheRoot))
}
function validOperation(value: unknown): value is ControlOperationView {
  return isControlOperationView(value) && nonempty(value.id) && nonempty(value.kind) && nonempty(value.label)
}
export function isInterrogateSetupOperation(value: unknown): value is InterrogateSetupOperation {
  return validOperation(value) && object(value) && value.kind === 'prepare-pixai'
    && nonempty(value.workspacePath) && nonempty(value.planId) && bytes(value.downloadedBytes) && bytes(value.totalBytes)
    && typeof value.cancelAllowed === 'boolean' && (value.phase === undefined || typeof value.phase === 'string')
    && (value.currentFile === undefined || typeof value.currentFile === 'string')
}
function requireLocalInterrogate() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('interrogateSetupLocalOnly')) }

export const interrogateSetupApi = {
  getPlan(signal?: AbortSignal): Promise<InterrogateSetupPlan> {
    requireLocalInterrogate()
    return apiClient.request<InterrogateSetupPlan>('/api/interrogate/setup/plan', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 20_000, validate: validInterrogatePlan,
    })
  },
  prepare(input: InterrogateSetupInput, signal?: AbortSignal): Promise<{ ok: true; operation: InterrogateSetupOperation }> {
    requireLocalInterrogate()
    if (!nonempty(input.workspacePath) || !nonempty(input.planId) || input.reviewed !== true || !optionalBoolean(input.upgradeToOnnx)) throw new Error(tApiRuntime('readCurrentPlanFirst'))
    return apiClient.request<{ ok: true; operation: InterrogateSetupOperation }>('/api/interrogate/setup/prepare', {
      method: 'POST', body: input, signal, timeoutMs: 15_000,
      validate: value => value.ok === true && isInterrogateSetupOperation(value.operation)
        && value.operation.workspacePath === input.workspacePath && value.operation.planId === input.planId,
    })
  },
  getOperation(signal?: AbortSignal): Promise<OperationEnvelope> {
    requireLocalInterrogate()
    return apiClient.request<OperationEnvelope>('/api/local-setup/operation', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 10_000,
      validate: value => value.ok === true && (value.operation === null || validOperation(value.operation)
        && (value.operation.kind !== 'prepare-pixai' || isInterrogateSetupOperation(value.operation))),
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
  operationId: string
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
function isVoiceEngine(value: unknown): value is VoiceSetupEngineId {
  return value === 'voxcpm2' || value === 'gpt-sovits-native'
}
function validVoiceEnginePlan(value: unknown): value is VoiceSetupEnginePlan {
  return object(value) && isVoiceEngine(value.engine)
    && nonempty(value.label) && typeof value.ready === 'boolean' && typeof value.supported === 'boolean'
    && typeof value.unsupportedReason === 'string' && typeof value.runtimeReady === 'boolean'
    && typeof value.runnerReady === 'boolean' && typeof value.baseReady === 'boolean'
    && typeof value.packReady === 'boolean' && strings(value.missingSteps)
    && (value.profileConflict === undefined || typeof value.profileConflict === 'string')
    && bytes(value.downloadBytes) && bytes(value.requiredBytes) && nonempty(value.packLabel)
    && strings(value.characters)
}
function validVoiceSetupPlan(value: ApiResponseObject): boolean {
  if (value.ok !== true || !nonempty(value.planId) || !nonempty(value.workspacePath)) return false
  if (value.freeBytes !== null && !bytes(value.freeBytes)) return false
  if (!object(value.engines)) return false
  const entries = Object.entries(value.engines)
  return entries.length > 0 && entries.every(([id, plan]) => validVoiceEnginePlan(plan) && plan.engine === id)
}
export function isVoiceSetupOperation(value: unknown): value is VoiceSetupOperation {
  return validOperation(value) && object(value) && value.kind === 'prepare-voice-engine'
    && nonempty(value.workspacePath) && nonempty(value.planId) && isVoiceEngine(value.voiceEngine)
    && optionalBoolean(value.cancelAllowed) && optionalBoolean(value.cancelled)
    && bytes(value.downloadedBytes) && bytes(value.totalBytes)
}
function requireLocalVoiceSetup() { if (!isLocalStudioHost()) throw new Error(tApiRuntime('voiceSetupLocalOnly')) }

export const voiceSetupApi = {
  getPlan(signal?: AbortSignal): Promise<VoiceSetupPlan> {
    requireLocalVoiceSetup()
    return apiClient.request<VoiceSetupPlan>('/api/voice/setup/plan', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 20_000, validate: validVoiceSetupPlan,
    })
  },
  prepare(input: VoiceSetupInput, signal?: AbortSignal): Promise<{ ok: true; operation: VoiceSetupOperation }> {
    requireLocalVoiceSetup()
    if (!nonempty(input.operationId) || !nonempty(input.workspacePath) || !nonempty(input.planId)
      || !isVoiceEngine(input.engine) || input.reviewed !== true) throw new Error(tApiRuntime('readVoicePlanFirst'))
    return apiClient.request<{ ok: true; operation: VoiceSetupOperation }>('/api/voice/setup/prepare', {
      method: 'POST', body: input, signal, timeoutMs: 15_000,
      validate: value => value.ok === true && isVoiceSetupOperation(value.operation)
        && value.operation.id === input.operationId && value.operation.voiceEngine === input.engine
        && value.operation.workspacePath === input.workspacePath && value.operation.planId === input.planId,
    })
  },
  getOperation(signal?: AbortSignal, id?: string): Promise<OperationEnvelope & { runtimeId: string }> {
    requireLocalVoiceSetup()
    return apiClient.request<OperationEnvelope & { runtimeId: string }>('/api/local-setup/operation' + (id ? '?id=' + encodeURIComponent(id) : ''), {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 10_000,
      validate: value => value.ok === true && nonempty(value.runtimeId)
        && (value.operation === null || validOperation(value.operation) && (!id || value.operation.id === id)
          && (value.operation.kind !== 'prepare-voice-engine' || isVoiceSetupOperation(value.operation))),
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
