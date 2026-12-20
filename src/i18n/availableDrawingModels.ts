import { createLocaleBook } from './runtime'

const messages = {
  remoteModels: "远程绘图模型",
  comfyModels: "ComfyUI 可用模型",
  readyModels: "已就绪模型",
  checking: "检查中…",
  refresh: "刷新",
  setupLocal: "准备本机",
  manage: "管理模型",
  openStudio: "去画室",
  choose: "选择绘图模型",
  native: "零 Python",
  retryLists: "只重试未读取的清单",
  localProvider: "本机绘图引擎",
  remoteProvider: "远端绘遇",
  comfyProvider: "本机 ComfyUI",
  stillChecking: "仍在检查：{value}",
  checkingModels: "正在检查{label}的模型…",
  remoteUnavailable: "暂未读取到远端状态，请确认远端绘遇运行中且密钥正确。",
  statusUnavailable: "暂未读取到{label}的状态，请确认服务已启动后刷新。",
  listUnavailable: "暂未读到{label}的 {value} 清单。",
  retryModel: "所选模型暂不可用，请重试或另选模型。",
  refreshModel: "所选模型暂不可用，请刷新或另选模型。",
  noModels: "{label}尚无可用的绘图模型。",
  keyframe: "关键帧",
} as const

export type AvailableDrawingModelsMessageKey = keyof typeof messages
export const availableDrawingModelsText = createLocaleBook('availableDrawingModels', messages, {
  en: () => import('./en/availableDrawingModels'),
  ja: () => import('./ja/availableDrawingModels'),
})
