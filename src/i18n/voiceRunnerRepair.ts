import { createLocaleBook } from './runtime'

const messages = {
  gsv: "GPT-SoVITS 原生运行环境",
  vox: "VoxCPM2 运行环境",
  ortMissing: "未检测到共享 ONNX Runtime 运行库",
  runnerMissing: "未检测到可用的 VoxCPM2 执行器",
  cudaMissing: "未检测到共享 CUDA 运行库",
  preparing: "正在准备原生语音组件…",
  checking: "正在检查本机组件…",
  ortOnly: "仅补齐 Microsoft ONNX Runtime。GPT-SoVITS 还需原生执行器、基础模型和声线",
  runnerAndCuda: "补齐执行器与所需的共享 CUDA",
  cudaOnly: "只补齐共享 CUDA，若 VoxCPM2 已能正常朗读可跳过",
  keep: "{value}。保留模型、声线和设置。",
  maximum: "最多下载 ",
  localRestore: "可从本机恢复，无需下载",
  terms: "点击修复即接受",
  cudaLicense: "NVIDIA CUDA 许可",
  repairing: "修复中…",
  repair: "一键修复语音环境",
  cancel: "取消修复",
  recheck: "重新检查",
  localOnly: "请在运行绘遇的本机打开语音设置。",
  disabled: "AICS_VOXCPM_NATIVE=0 已禁用原生语音。请先解除禁用并重启绘遇。",
  customRunnerInvalid: "自定义 AICS_VOXCPM_NATIVE_BIN 路径无效。请修正路径或取消指定后重启绘遇。",
  unknown: "语音状态尚未确认，请重新检查。",
  workspaceChanged: "工作区已变更，请重启绘遇后重新检查。",
  manifestMissing: "此版本没有语音修复清单，请更新桌面端。",
  ortRequirements: "ONNX Runtime 需要受支持的 Windows 10 22H2 或更新版本（x64）。",
  requirements: "自动修复需要受支持的 Windows x64、NVIDIA 显卡和驱动。",
  architectureMissing: "安装包未提供适配本机显卡的 VoxCPM2 执行器。请使用含对应架构的安装包，保留现有 AI 工作区。",
  requiredSpace: "请确认工作区可用空间至少为 ",
  mismatch: "安装清单和语音检查结果不一致，请刷新语音状态。",
} as const

export type VoiceRunnerRepairMessageKey = keyof typeof messages
export const voiceRunnerRepairText = createLocaleBook('voiceRunnerRepair', messages, {
  en: () => import('./en/voiceRunnerRepair'),
  ja: () => import('./ja/voiceRunnerRepair'),
})
