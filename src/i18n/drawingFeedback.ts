import { createLocaleBook } from './runtime.ts'

const messages = {
  stageQueued: "正在排队…",
  stagePreparing: "正在准备绘图…",
  stageLoading: "正在加载模型…",
  stageEncoding: "正在理解提示词…",
  stageSampling: "正在绘制…",
  stageDecoding: "正在解码高清画面…",
  stageSaving: "正在保存成片…",
  stagePresenting: "正在呈现画面…",
  stageCancelling: "取消中…",
} as const

export type DrawingFeedbackMessageKey = keyof typeof messages

export const tDrawingFeedback = createLocaleBook('drawingFeedback', messages, {
  en: () => import('./en/drawingFeedback.ts'),
  ja: () => import('./ja/drawingFeedback.ts'),
})
