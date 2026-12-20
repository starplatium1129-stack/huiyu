import { createLocaleBook } from './runtime'

const messages = {
  restartFailed: "重启未完成，请完全退出后重新打开绘遇",
  checkingHint: "等待本次只读检查，或取消后稍后再试。",
  unconfirmedHint: "本次检查尚未确认；保留的路径来自上次结果，请重新检查后再判断准备状态。",
  checkHint: "重新检查以读取当前配置；此操作不会安装文件或启动服务。",
  restartHint: "完全退出并重启绘遇，让已保存的 AI 工作区生效后重新检查。也可以先在绘图画室准备创作草稿。",
  confirmHint: "选择 AI 工作区或重新检查以确认当前目录，再准备环境与模型。",
  failedModels: "{value} 的完整性校验未通过。重新检查不会清除此问题；请核对文件并重新校验 SHA-256 后再尝试出图。",
  readFailed: "读取配置失败，请重新检查。",
  readWorkspace: "当前工作区尚未确认，请重新读取。",
  workspaceFailed: "读取 AI 工作区失败。",
  chooseFailed: "选择文件夹失败，请重试。",
  saveFailed: "保存失败，工作区尚未确认变更。",
  heading: "模型与运行环境",
  checking: "检查中…",
  recheck: "重新检查",
  localRequired: "请在运行绘遇的电脑上完成配置。",
  pathSaved: "路径已保存，重启生效",
  restarting: "正在重启…",
  restartContinue: "重启并继续",
  restartHuiyu: "请重启绘遇。",
  location: "存放位置",
  reading: "读取中…",
  unset: "未设置",
  freeSpace: "磁盘可用 {value}",
  cDrive: "当前位于 C 盘，完整环境与模型约需 15 GB 以上空间，建议优先更换到空间更大的磁盘。",
  choosingFolder: "选择中…",
  changeLocation: "更换位置",
  desktopSettings: "请在桌面端设置中更换存储目录。",
  loadingModels: "读取模型清单中…",
  cancelCheck: "取消检查",
  manualTitle: "手动配置与已有环境",
  basicReady: "已确认环境、模型和服务连接。",
  serviceAddress: "服务地址",
} as const

export type LocalSetupPanelMessageKey = keyof typeof messages
export const localSetupPanelText = createLocaleBook('localSetupPanel', messages, {
  en: () => import('./en/localSetupPanel'),
  ja: () => import('./ja/localSetupPanel'),
})
