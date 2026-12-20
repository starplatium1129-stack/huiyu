import { createLocaleBook } from './runtime'

const messages = {
  backgroundApplied: "已设为当前角色聊天室背景，可在「聊天设置」或图片预览随时恢复默认。",
  backgroundSaveFailed: "聊天室背景保存失败，请检查存储后重试。",
  backgroundVisibilityFailed: "背景显示状态保存失败，已恢复上次设置。",
  defaultRestored: "已恢复当前角色默认背景（原始图片与作品已保留）。",
  defaultRestoreFailed: "恢复默认背景保存失败，请重试。",
  newArtBackground: "已将画室新作设为当前角色背景，可在「聊天设置」随时恢复默认。",
  noQuoteBody: "这条消息没有可引用的正文。",
  quoteLimit: "输入内容已接近上限，未添加引用。",
  copied: "已复制",
  copyFailed: "复制失败，可以选中文字后复制。",
} as const

export const chatViewFeedbackText = createLocaleBook('chatViewFeedback', messages, {
  en: () => import('./en/chatViewFeedback'),
  ja: () => import('./ja/chatViewFeedback'),
})
