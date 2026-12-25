import { createLocaleBook } from './runtime'

const messages = {
  localService: "本机服务",
  savePending: "资料正在保存，请保持窗口打开。",
  exportDraft: "导出未保存草稿",
  working: "正在处理…",
  retrySave: "重试保存",
  reconnect: "重新连接",
  restart: "重启本机服务",
  diagnostics: "导出脱敏诊断包",
  reconnecting: "本机服务断开，正在重连。",
  processExited: "进程反复退出",
  authFailed: "身份核验失败",
  startupFailed: "启动或连接失败",
  recoveryFailed: "本机服务连续恢复失败（{reason}）。可以重启服务或导出诊断包。",
  notConnected: "本机服务未连接。",
  draftFilename: "绘遇-未保存草稿.json",
  restartFailed: "无法重启本机服务，可导出诊断包后查看。",
  legacyIncomplete: "部分旧资料暂未迁入本机工作区，可重启后重试或导入旧备份。",
  writeRejected: "一项资料保存失败，已恢复上次保存的版本。未保存内容可导出。",
  queueConflict: "待处理队列已被其他窗口更新。请先导出未保存的内容，再刷新页面读取最新队列。",
  chatCleared: "另一窗口已清空聊天，本页未保存的草稿可单独导出。",
  settingsWorkspace: "请切回原工作区后再保存设置。",
  settingsWorkspaceChanged: "工作区已变化，请返回原工作区查看。",
  settingsQuota: "存储空间不足，请清理空间后重试。",
  settingsSaveFailed: "设置保存失败，请重试。",
  appearanceLabel: "外观设置",
  namedSaveFailed: "{name}保存失败，可重试或在设置中放弃更改。",
  namedSaveUnconfirmed: "{name}保存未完成，请重试。",
} as const

export type RuntimeConnectionMessageKey = keyof typeof messages
export const runtimeConnectionText = createLocaleBook('runtimeConnection', messages, {
  en: () => import('./en/runtimeConnection'),
  ja: () => import('./ja/runtimeConnection'),
})
