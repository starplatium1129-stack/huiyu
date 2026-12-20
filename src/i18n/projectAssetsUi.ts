import { createLocaleBook } from './runtime'

const messages = {
  character: "角色立绘",
  outfit: "衣装差分",
  scene: "场景空镜",
  expression: "表情差分",
  pose: "动作差分",
  keyframe: "镜头关键帧",
  audio: "配音",
  clip: "视频片段",
  imageRequired: "请选择素材库里的图片版本。",
  format: "这张原图可以绑定到分镜。用于生成时，请将原图另存为 PNG、JPEG 或 WebP 并导入。",
  limit: "请将参考图缩小到 16 MiB 以内后再导入。",
  versionFailed: "素材版本读取失败",
  urlFailed: "当前原图地址无法读取",
  imageFailed: "原图读取失败（{status}）",
  portraitPending: "这个角色的立绘尚未就绪",
  portraitMissing: "角色档案缺少原始立绘",
  workMissing: "这幅作品已移走，或属于另一个作品库",
  legacyMissing: "旧作品记录里找不到原图，可在素材库选取本地原图",
} as const

export type ProjectAssetsUiMessageKey = keyof typeof messages
/** Names used in saved project content must not depend on UI language. */
export const originalAssetName = (key: keyof typeof messages): string => messages[key]
export const projectAssetsUiText = createLocaleBook('projectAssetsUi', messages, {
  en: () => import('./en/projectAssetsUi'),
  ja: () => import('./ja/projectAssetsUi'),
})
