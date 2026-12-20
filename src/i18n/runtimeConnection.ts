import { createLocaleBook } from './runtime'

const messages = {
  localService: "本机服务",
  savePending: "资料保存尚未完成。请保持窗口打开，草稿会继续保留。",
  exportDraft: "导出未保存草稿",
  working: "正在处理…",
  retrySave: "重试保存",
  reconnect: "重新连接",
  restart: "重启本机服务",
  diagnostics: "导出脱敏诊断包",
  reconnecting: "本机服务断开，正在恢复。已打开的内容和草稿会保留。",
  processExited: "进程反复退出",
  authFailed: "身份核验失败",
  startupFailed: "启动或连接失败",
  recoveryFailed: "本机服务连续恢复失败（{reason}）。可以重启服务或导出诊断包。",
  notConnected: "本机服务尚未连接，已打开的内容和草稿会保留。",
  draftFilename: "绘遇-未保存草稿.json",
  restartFailed: "无法重启本机服务，可导出诊断包后查看。",
  legacyIncomplete: "部分旧资料暂未迁入本机工作区，原件已保留。可重启后重试，或使用原有备份迁移。",
  writeRejected: "本机拒绝了一项资料保存，已恢复上次确认的版本。未保存内容可以导出，其他资料仍可保存。",
  queueConflict: "待处理队列已被其他窗口更新，其他资料仍可保存。请先导出未保存的内容，再刷新页面读取最新队列。",
  chatCleared: "另一窗口已清空聊天，旧内容未重新写入。本页未保存的草稿可以单独导出。",
  settingsWorkspace: "设置属于原工作区，请恢复原连接后重试保存。",
  settingsWorkspaceChanged: "设置保存期间工作区已变化，请核对原工作区。",
  settingsQuota: "本机存储空间不足，绘图参数尚未保存。请释放空间后重试。",
  settingsSaveFailed: "设置尚未保存，请重试。",
  appearanceLabel: "外观设置",
  namedSaveFailed: "{name}未保存，可重试或在设置面板放弃更改。",
  namedSaveUnconfirmed: "{name}保存尚未确认，请重试。",
} as const

export type RuntimeConnectionMessageKey = keyof typeof messages
export const runtimeConnectionText = createLocaleBook('runtimeConnection', messages, {
  en: () => import('./en/runtimeConnection'),
  ja: () => import('./ja/runtimeConnection'),
})
