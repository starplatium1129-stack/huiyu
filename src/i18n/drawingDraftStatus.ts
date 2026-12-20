import { createLocaleBook } from './runtime'

const messages = {
  savingDraft: "正在保存草稿…",
  savedDraft: "草稿已保存，重新打开可继续",
  failedDraft: "草稿尚未保存：{reason}",
  pendingDraft: "草稿待保存…",
  restoredDraft: "已恢复上次创作草稿",
  savedRecovery: "当前创作已保存，旧草稿保留在恢复槽",
  pendingRecovery: "旧草稿仍保留，当前创作尚未自动保存",
  reopenWorkspace: "请重新打开页面以连接当前工作区",
  prepareSelected: "请先准备所选 {model} 模型",
  inputNotRestored: "原任务输入未恢复，请重新读取输入，或移除输入改为文生图",
  enterPrompt: "填写画面描述或编辑指令",
  enableResize: "请勾选缩小输入图片副本",
  pendingReceipt: "接收状态待确认，请查询原操作或请求取消",
} as const

export type DrawingDraftStatusMessageKey = keyof typeof messages
export const drawingDraftStatusText = createLocaleBook('drawingDraftStatus', messages, {
  en: () => import('./en/drawingDraftStatus'),
  ja: () => import('./ja/drawingDraftStatus'),
})
