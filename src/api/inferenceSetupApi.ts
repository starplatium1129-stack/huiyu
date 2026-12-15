import { isRecord as object } from '../utils/dataRecords.ts'
import catalog from '../../runtime-rs/src/control/setup-models.json'
import type {
  InferenceSettings, InferenceProbeResponse, InferenceStatusResponse, InferenceSettingsResponse,
} from '../types/generation'
import { apiClient, type ApiResponseObject } from './client.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import type { ControlOperationView } from '@/types/api'
import type { SetupDrawingFamily } from '@/utils/localSetupPreparation'

export interface MuseRelayStatus {
  ok: true
  url: string
  laptopOnline: boolean
  lastSeenAt: number | null
  storage: {
    usedBytes: number
    maxBytes: number
    readyFiles: number
    transferringFiles: number
    oldestExpiresAt: number | null
  } | null
  capabilities: { voice: boolean; modelRead: boolean } | null
}
interface InferenceSettingsApi {
  diagnose(signal?: AbortSignal): Promise<InferenceProbeResponse>
  getStatus(signal?: AbortSignal): Promise<InferenceStatusResponse>
  save(settings: InferenceSettings, signal?: AbortSignal): Promise<InferenceSettingsResponse>
}
export const inferenceSettingKeys = ['engine', 'videoEngine', 'acceleration', 'memoryPolicy', 'adapterMemoryPolicy', 'modelsRoot', 'lorasRoot', 'python', 'adapterPython', 'worker', 'remoteUrl', 'remoteKey', 'remoteServe', 'remotePort'] as const
const ACCELERATION_MODES: readonly string[] = ['auto', 'native', 'compiled-fused', 'sage', 'compiled-sage', 'compiled-fused-sage']
function settings(value: unknown): boolean {
  return object(value) && (value.engine === 'comfy' || value.engine === 'native' || value.engine === 'remote')
    && (value.videoEngine === 'comfy' || value.videoEngine === 'native')
    && typeof value.acceleration === 'string' && ACCELERATION_MODES.includes(value.acceleration)
    && (value.memoryPolicy === 'auto' || value.memoryPolicy === 'resident' || value.memoryPolicy === 'offload')
    && (value.adapterMemoryPolicy === 'resident' || value.adapterMemoryPolicy === 'offload')
    && ['modelsRoot', 'lorasRoot', 'python', 'worker'].every(key => typeof value[key] === 'string')
    && (value.adapterPython == null || typeof value.adapterPython === 'string')
    && typeof value.remoteUrl === 'string' && typeof value.remoteKey === 'string'
    && typeof value.remoteServe === 'boolean' && Number.isInteger(value.remotePort)
}
function response(value: ApiResponseObject): boolean {
  return value.ok === true && settings(value.active) && settings(value.configured)
    && typeof value.restartRequired === 'boolean' && typeof value.remoteListening === 'boolean' && Array.isArray(value.environmentOverrides)
    && value.environmentOverrides.every(key => typeof key === 'string')
}
function status(value: ApiResponseObject): boolean {
  const diagnostics = value.diagnostics
  const discovery = value.discovery
  return response(value) && object(diagnostics) && diagnostics.basis === 'configured'
    && (value.remoteAddress == null || typeof value.remoteAddress === 'string')
    && (value.museRelayUrl == null || typeof value.museRelayUrl === 'string')
    && ['valid', 'invalid'].includes(String(diagnostics.configuration))
    && object(diagnostics.files) && ['modelsRoot', 'lorasRoot', 'python', 'worker'].every(key => typeof (diagnostics.files as ApiResponseObject)[key] === 'boolean')
    && diagnostics.dependencies === 'unchecked' && diagnostics.runtime === 'unverified' && typeof diagnostics.message === 'string'
    && object(discovery) && settings(discovery.suggested) && typeof discovery.canAdopt === 'boolean'
    && Number.isSafeInteger(discovery.modelCount) && Number(discovery.modelCount) >= 0
    && Number.isSafeInteger(discovery.loraCount) && Number(discovery.loraCount) >= 0
    && Array.isArray(discovery.missing) && discovery.missing.every(item => typeof item === 'string')
    && (discovery.runtimeReceipt === null || typeof discovery.runtimeReceipt === 'string')
    && (discovery.pythonCandidates === undefined || Array.isArray(discovery.pythonCandidates)
      && discovery.pythonCandidates.every(candidate => object(candidate) && typeof candidate.python === 'string'
        && typeof candidate.anima === 'boolean' && typeof candidate.adapters === 'boolean'))
    && typeof discovery.preservesSavedSettings === 'boolean' && discovery.scope === 'local-files-only'
}
function requireLocalSettings() { if (!isLocalStudioHost()) throw new Error('推理引擎设置仅限本机访问') }
export async function readMuseToken(signal: AbortSignal) {
  requireLocalSettings()
  return apiClient.request<{ ok: true; url: string; token: string }>('/api/inference/muse-token', {
    method: 'POST', signal, cache: 'no-store', cachePolicy: 'bypass',
    validate: value => value.ok === true && typeof value.url === 'string' && typeof value.token === 'string' && /^[a-f0-9]{64}$/i.test(value.token),
  })
}
const unsignedInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
export async function readMuseRelayStatus(signal: AbortSignal) {
  requireLocalSettings()
  return apiClient.request<MuseRelayStatus>('/api/control/muse-relay/status', {
    signal, timeoutMs: 12_000, cache: 'no-store', cachePolicy: 'bypass',
    validate(value) {
      const { storage, capabilities } = value
      return value.ok === true && typeof value.url === 'string' && typeof value.laptopOnline === 'boolean'
        && (value.lastSeenAt === null || unsignedInteger(value.lastSeenAt))
        && (storage === null || object(storage) && unsignedInteger(storage.usedBytes)
          && unsignedInteger(storage.maxBytes) && storage.maxBytes > 0
          && unsignedInteger(storage.readyFiles) && unsignedInteger(storage.transferringFiles)
          && (storage.oldestExpiresAt === null || unsignedInteger(storage.oldestExpiresAt)))
        && (capabilities === null || object(capabilities)
          && typeof capabilities.voice === 'boolean' && typeof capabilities.modelRead === 'boolean')
    },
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
      signal, timeoutMs: 10_000, cache: 'no-store', cachePolicy: 'bypass', validate: status,
    })
  },
  async save(body, signal) {
    requireLocalSettings()
    return apiClient.request<InferenceSettingsResponse>('/api/inference/settings', {
      method: 'POST', body: { ...body, ...(body.adapterPython === undefined ? {} : { adapterPython: body.adapterPython?.trim() || null }) }, signal, timeoutMs: 10_000, validate: response,
    })
  },
}

export type PreparedInferencePaths = Pick<InferenceSettings, 'python' | 'worker' | 'modelsRoot' | 'lorasRoot'>
export interface RuntimePreparationInput { operationId?: string; basePython: string; wheelhouse: string; workspacePath: string; reviewed: true }
interface ModelInspectionInput { modelId: string; sourceDir: string }
export interface ModelImportInput extends ModelInspectionInput { operationId?: string; modelsRoot: string; reviewed: true }
export interface ManagedInferenceInput { operationId?: string; workspacePath: string; planId: string; reviewed: true; modelId?: string; hfToken?: string; checkpointPath?: string; resourceRoot?: string; localVideoImport?: boolean }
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
export interface RunnerActionInput { operationId?: string; workspacePath: string; planId: string; reviewed: true; runnerId: NativeRunnerId }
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
  identifyCheckpoint(input: { checkpointPath: string; preferZeroPython?: boolean }, signal?: AbortSignal): Promise<CheckpointIdentifyResult>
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
function localOnly() { if (!isLocalStudioHost()) throw new Error('独立引擎准备仅限本机访问') }
function knownModel(modelId: string) { if (!modelIds.has(modelId)) throw new Error('请选择已登记的 Anima 模型') }
function reviewedPlan(body: ManagedInferenceInput) {
  localOnly()
  if (!body.reviewed || !nonempty(body.workspacePath) || !nonempty(body.planId)) throw new Error('请先核对当前工作区、下载清单与使用条件')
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
      throw new Error('请先核对当前工作区与运行库清单')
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
      throw new Error('请先核对当前工作区与回滚目标')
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
    if (!nonempty(body.modelId)) throw new Error('请选择已完整校验的原生模型')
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
    if (body.reviewed !== true) throw new Error('请先确认可信 Python 与离线依赖来源')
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
    if (body.reviewed !== true) throw new Error('请先检查并确认模型复制计划')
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
  return object(value) && nonempty(value.id) && nonempty(value.kind) && nonempty(value.label)
    && ['running', 'completed', 'failed'].includes(String(value.status))
    && typeof value.message === 'string' && typeof value.error === 'string'
    && bytes(value.startedAt) && bytes(value.finishedAt) && bytes(value.stageIndex) && strings(value.stages)
}
export function isInterrogateSetupOperation(value: unknown): value is InterrogateSetupOperation {
  return validOperation(value) && object(value) && value.kind === 'prepare-pixai'
    && nonempty(value.workspacePath) && nonempty(value.planId) && bytes(value.downloadedBytes) && bytes(value.totalBytes)
    && typeof value.cancelAllowed === 'boolean' && (value.phase === undefined || typeof value.phase === 'string')
    && (value.currentFile === undefined || typeof value.currentFile === 'string')
}
function requireLocalInterrogate() { if (!isLocalStudioHost()) throw new Error('图片反推准备仅限本机使用') }

export const interrogateSetupApi = {
  getPlan(signal?: AbortSignal): Promise<InterrogateSetupPlan> {
    requireLocalInterrogate()
    return apiClient.request<InterrogateSetupPlan>('/api/interrogate/setup/plan', {
      signal, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 20_000, validate: validInterrogatePlan,
    })
  },
  prepare(input: InterrogateSetupInput, signal?: AbortSignal): Promise<{ ok: true; operation: InterrogateSetupOperation }> {
    requireLocalInterrogate()
    if (!nonempty(input.workspacePath) || !nonempty(input.planId) || input.reviewed !== true || !optionalBoolean(input.upgradeToOnnx)) throw new Error('请先读取当前准备计划')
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
    if (!nonempty(operationId)) throw new Error('准备操作尚未确认')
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
function requireLocalVoiceSetup() { if (!isLocalStudioHost()) throw new Error('原生语音准备仅限本机使用') }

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
      || !isVoiceEngine(input.engine) || input.reviewed !== true) throw new Error('请先读取当前语音准备计划')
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
    if (!nonempty(operationId)) throw new Error('准备操作尚未确认')
    return apiClient.request<{ ok: true }>('/api/local-setup/environment-cancel', {
      method: 'POST', body: { operationId }, signal, timeoutMs: 15_000, validate: value => value.ok === true,
    })
  },
}
