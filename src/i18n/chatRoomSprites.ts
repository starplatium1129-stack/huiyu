import { createLocaleBook } from './runtime'

const messages = {
  title: "情绪差分立绘 · {name}",
  close: "关闭表情差分面板",
  help: "为导入的角色卡生成 6 种情绪立绘；对话情绪变化时将自动切换舞台立绘。",
  linked: "已关联素材库角色「{catalogId}」，将沿用其角色外观配方。",
  appearance: "英文外观特征（用于未绑定卡片生图）",
  analyzing: "反推中…",
  analyze: "自动反推头像外观",
  example: "例如：1girl, silver hair, twin tails, violet eyes, black hair ribbon",
  fill: "一键补齐缺失（{length} 张）",
  ready: "6 种表情已全部就绪",
  stop: "停止生成",
  portrait: "{name} {label}立绘",
  notGenerated: "未生成",
  preview: "预览",
  redraw: "重绘",
  generate: "生成",
  remove: "移除",
  analyzingStatus: "正在识别角色头像特征…",
  analyzed: "已提取外观特征词条，可按需微调后生成差分。",
  analysisError: "外观反推失败",
  saved: "立绘已保存。",
  generateError: "生成失败",
  done: "已完成 {count} 张情绪差分立绘。",
  batchError: "批量生成未完成",
  stopped: "已停止生成。",
} as const

export type ChatRoomSpritesMessageKey = keyof typeof messages
export const chatRoomSpritesText = createLocaleBook('chatRoomSprites', messages, {
  en: () => import('./en/chatRoomSprites'),
  ja: () => import('./ja/chatRoomSprites'),
})
