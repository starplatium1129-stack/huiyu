import { createLocaleBook } from './runtime'

const messages = {
  previous: "上次操作 · {value}",
  done: "已完成",
  cancelling: "正在取消…",
  cancel: "取消",
  voiceSettings: "语音设置",
  checkService: "检查服务",
  viewLog: "查看日志",
  closing: "关闭中…",
  close: "关闭",
  missingId: "没有读到操作编号，暂不能取消或关闭。请在「服务与连接」重新检测。",
  operation: "操作",
  progress: "操作进度",
  steps: "{opCompletedStages} / {length} 步",
  taskActions: "查看任务与取消",
  comfyOffline: "ComfyUI 未连接，请重启或查看日志。",
  restart: "重启",
  processing: "正在处理",
  failed: "· 失败",
  prepare: "准备运行环境",
  startDrawing: "启动绘图服务",
  stopDrawing: "停止绘图服务",
  startVoice: "启动语音服务",
  stopVoice: "停止语音服务",
  startChat: "启动本地聊天服务",
  stopChat: "停止本地聊天服务",
  unload: "卸载 Ollama 模型",
  build: "构建前端资源",
  drawFirst: "切换到绘图优先",
  chatFirst: "切换到聊天与语音优先",
  lastDrawingStart: "上次启动绘图服务",
} as const

export type ControlOperationMessageKey = keyof typeof messages
export const controlOperationText = createLocaleBook('controlOperation', messages, {
  en: () => import('./en/controlOperation'),
  ja: () => import('./ja/controlOperation'),
})
