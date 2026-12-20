import { createLocaleBook } from './runtime'

const messages = {
  clipboardPreview: "剪贴板图片预览",
  copiedImage: "检测到复制的图片",
  copiedText: "检测到复制的文本",
  inspectClipboard: "让{characterName}看看",
  processing: "处理中…",
  saveToAlbum: "存入作品册",
  fillComposer: "填入输入框",
  ignore: "忽略",
  importRecovery: "图片导入恢复",
  importResult: "图片导入{value}",
  pendingImages: "待确认 · {length} 张",
  processed: "已处理",
  recoverImportHint: "继续时只核对原编号，不会重复导入。重新打开应用后如缺少原图，可选择原文件继续。",
  verifying: "正在核对…",
  continueOriginalImport: "继续原导入",
  pickOriginal: "选择原文件",
  endPending: "结束待办",
  reload: "重新读取",
  pendingImports: "导入待确认 · {length}",
  pendingImport: "导入待确认",
  importOutcome: "导入结果",
  closeImportRecovery: "关闭图片导入恢复",
  noPendingImports: "当前没有待确认的图片导入。",
} as const

export type CompanionImportsMessageKey = keyof typeof messages
export const companionImportsText = createLocaleBook('companionImports', messages, {
  en: () => import('./en/companionImports'),
  ja: () => import('./ja/companionImports'),
})
