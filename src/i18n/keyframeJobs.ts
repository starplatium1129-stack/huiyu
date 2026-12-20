import { createLocaleBook } from './runtime'

const messages = {
  failed: "操作未完成，请重试",
  finishBatch: "完成或取消当前批次后可更改参考图。",
  refLimit: "这个模型最多使用 {limit} 张参考图。",
  preparing: "正在整理干净立绘",
  candidate: "候选 {value}/{count}",
  reconnecting: "正在接回原任务",
  prepareRefs: "准备参考图",
  refMissing: "有一张参考图已无法读取",
  portraitMissing: "找不到已整理的立绘，请取消剩余候选后重试",
  portraitReady: "干净立绘已准备好。",
  portraitSaved: "已保存干净立绘，剩余候选已取消。",
  partial: "已收入生成成功的候选，有 {incomplete} 张未完成。",
  collected: "候选已收入素材库。",
  selectInputs: "请选择已就绪的模型、参考图和编辑指令。",
  duplicate: "参考图中有相同的原件，请去掉重复图片。",
  unsupported: "这个模型不支持当前画幅或参考图数量，请调整后生成",
  steps: "当前模型不支持这个采样步数",
  variationLimit: "每批最多四条变化指令，每张合并后的指令最多 4000 字",
  cancelled: "已取消未完成的候选。已收入素材库的结果已保留。",
} as const

export type KeyframeJobsMessageKey = keyof typeof messages
export const keyframeJobsText = createLocaleBook('keyframeJobs', messages, {
  en: () => import('./en/keyframeJobs'),
  ja: () => import('./ja/keyframeJobs'),
})
