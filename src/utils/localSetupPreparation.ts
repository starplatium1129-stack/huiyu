import type { LocalSetupModel, LocalSetupResponse } from '../../types/local-setup.ts'
import type { InferenceSetupOperation, InterrogateSetupOperation, VoiceSetupOperation } from '@/api/inferenceSetupApi'
import type { LocationQuery } from 'vue-router'
import { everyNonEmpty } from './concurrencyContract.ts'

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
    { id: 'workspace', label: '1. 准备环境', ready: snapshot.workspace.state === 'present' && snapshot.comfy.installation === 'present', detail: snapshot.comfy.installation === 'present' ? '已识别环境目录；依赖与 GPU 仍需启动确认' : '选择工作区后，由绘遇下载并准备环境' },
    { id: 'files', label: '2. 配置模型', ready: modelsReady, detail: modelsReady ? '所选组合大小相符；下载时另做 SHA-256 校验' : '在下方选择模型，自动下载到对应目录' },
    { id: 'connection', label: '3. 启动服务', ready: snapshot.comfy.connection === 'online', detail: snapshot.comfy.connection === 'online' ? '服务已连接；请确认是当前环境' : '准备完成后启动绘图服务' },
    { id: 'nodes', label: '4. 开始生成', ready: snapshot.workspace.state === 'present' && snapshot.comfy.installation === 'present' && modelsReady && snapshot.comfy.connection === 'online' && nodesChecked && snapshot.nodes.missing.length === 0, detail: nodesChecked && snapshot.nodes.missing.length === 0 ? '节点已注册；第一张图仍需实际验证' : '连接后检查工作流节点，再进入画室' },
  ]
  const complete = everyNonEmpty(steps, step => step.ready)
  const nextStep = !steps[0].ready || snapshot.comfy.installation !== 'present'
    ? '先选择 AI 工作区，再在下方选择模型并一键准备。已有服务可在手动管理中核对。'
    : !modelsReady ? '按来源、大小与精确路径补齐或核对所选模型组合；已有其他底模仍可按原配置使用。'
    : !steps[2].ready ? '用下方一键准备或控制室启动绘图服务，无需另开 ComfyUI 界面；外部管理的环境沿用原入口。'
    : !nodesChecked ? '节点注册信息尚未确认，请核对连接的 ComfyUI 服务后重新检查。'
    : !steps[3].ready ? `缺少工作流节点：${snapshot.nodes.missing.join('、')}。按下方说明检查扩展，重启 ComfyUI 后重新检查。`
    : '前往绘图画室选择角色和场景、检查提示词与参数。模型就绪的机器可继续生成一张全龄图片。'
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
  'prepare-native-engine': '准备原生绘图',
  'install-native-runtime': '准备绘图运行库',
  'install-native-runner': '准备原生推理器与共享 CUDA',
  'download-native-model': '准备绘图模型',
  'download-native-resource': '准备辅助模型与资源',
  'prepare-inference-runtime': '准备离线运行环境',
  'import-inference-model': '导入绘图模型',
  'prepare-pixai': '准备图片反推',
  'prepare-voice-engine': '一键准备本机语音',
}

export type SetupDrawingFamily = 'anima' | 'krea2' | 'moss-image' | 'qwen-image' | 'keyframe'

export function firstDrawingRoute(modelId: string, family: SetupDrawingFamily) {
  if (family === 'keyframe') return { path: '/video-studio', query: { preparedModel: modelId } }
  const engine = family === 'moss-image' ? 'moss' : family === 'qwen-image' ? 'qwen' : undefined
  return { path: '/prompt-builder', query: { preparedModel: modelId, firstDraw: '1', engine } }
}

/** Carry the selected task and storyboard view back from environment setup. */
export function videoReturnLocation(query: LocationQuery) {
  return { path: '/video-studio', query: {
    ...(typeof query.videoJob === 'string' ? { job: query.videoJob } : {}),
    ...(query.videoMode === 'shots' ? { mode: 'shots' } : {}),
  } }
}
