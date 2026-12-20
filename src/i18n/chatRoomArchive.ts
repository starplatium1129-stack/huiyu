import { createLocaleBook } from './runtime'

const messages = {
  title: "对话归档",
  close: "关闭对话归档",
  help: "超 120 条自动归档 · 导出含全部剧情 · 并入仅恢复当前剧情",
  counts: "各角色归档条数",
  unit: "条",
  empty: "暂无归档消息",
  manage: "归档备份与整理",
  exportJson: "导出 JSON",
  exportMarkdown: "导出 Markdown",
  importAction: "导入归档",
  merge: "并入当前剧情",
  clear: "清空归档",
  emptyNotice: "归档里还没有消息。",
  exported: "已导出 {totalCount} 条归档消息。",
  storageUnavailable: "存储暂不可用",
  readError: "无法读取归档：{value}",
  finishPicker: "请先完成或取消上一次文件选择，再重新选择归档。",
  pickerError: "文件选择未能打开，请重试。",
  chatCleared: "聊天内容已清空，请重新选择归档文件后导入。",
  tooLarge: "归档文件超过 8 MB，请确认来源后重试。",
  imported: "导入完成，新增 {added} 条归档消息。",
  noNew: "导入完成，没有新增消息（可能已存在）。",
  fileError: "文件读取失败",
  merged: "已把 {added} 条归档消息并回 {value} 的对话。",
  nothingToMerge: "当前角色没有可并入的归档消息。",
  restoreError: "无法恢复归档：{value}",
  clearTitle: "清空全部对话归档？",
  clearBody: "本地保存的历史归档消息将被彻底清空。建议在操作前先导出 JSON 或 Markdown 备份。",
  cleared: "对话归档已清空。",
  unconfirmed: "归档清空尚未保存，请重试。",
  clearError: "无法清空归档：{value}",
} as const

export type ChatRoomArchiveMessageKey = keyof typeof messages
export const chatRoomArchiveText = createLocaleBook('chatRoomArchive', messages, {
  en: () => import('./en/chatRoomArchive'),
  ja: () => import('./ja/chatRoomArchive'),
})
