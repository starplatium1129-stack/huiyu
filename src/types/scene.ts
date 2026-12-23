/**
 * 共享数据的唯一加载口。
 *
 * 存在的理由：审计发现 `scenes.json`（~892KB / gzip ~230KB / 实测 301 条，勿在注释固化条数）被 7 处
 * 独立 fetch，用 4 种不同 cache key —— 其中 SceneManagerView 用
 * `?v=' + Date.now()`，保证每次进页面都全量重传。同时这个为"单例缓存"而建的
 * store 有 0 个消费者。
 *
 * 现在所有视图都走这里：一次网络请求，一份内存副本，一个版本号。
 *
 * 2026-09-05 审计修复（P1-01/P1-02）：
 *  - 元数据区分必需（characters/popular/blueprints，失败必须可见且不得标记完成）
 *    与可选（失败保留旧数据、单列 metaFailedFiles），逐资源缓存成功结果，重试只补失败项；
 *  - 进行中请求按目标键去重（full/core/各角色分片），不同目标的并发加载各自成行；
 *    旧响应返回时若"当前展示目标"已切换或已有更新的同键工作，一律不得回写视图。
 */

export interface SceneRecord {
  id: string
  [key: string]: unknown
}

export interface Scene {
  compositionIntent?: BlueprintCompositionIntent
  id: string; title: string; story?: string; prompt?: string; tags?: string[]; visualDescription?: string
  char?: string; category?: string; season?: string; series?: string
  rating?: string; mature?: boolean; lora?: string; time?: string; timeOfDay?: string
  lighting?: string; camera?: string; negative?: string
  location?: string; weather?: string; emotion?: string
  recommendedSize?: string; animaCaption?: string; promptProse?: string
  identityTokensOverride?: string[]; identityProseOverride?: string
  /** 可选：MOSS 单人场景主角色归一化位置框 [y1, x1, y2, x2]（0..1），与 mossObjects 搭配使用。 */
  mossCharacterBox?: NormalizedBox
  /** 可选：MOSS 场景前景/中景/背景具象道具区域框（仅 MOSS 布局模式生效，Anima/Krea 自动忽略）。 */
  mossObjects?: BlueprintMossObject[]
  usage?: string[]; [k: string]: unknown
}

// Shared scene contract: keep independent of frontend runtime modules.
export type BlueprintCompositionIntent = 'single' | 'group' | 'triptych'

/** Normalized [y1, x1, y2, x2] bounding box in 0..1 canvas space (matches MOSS yxyx order). */
export type NormalizedBox = [number, number, number, number]

/** Optional foreground/midground prop anchor rendered as a MOSS `label: 'object'` region. */
export interface BlueprintMossObject {
  caption: string
  bbox: NormalizedBox
}

export interface SceneBlueprint {
  generatedRecipe?: import('./prompt').GeneratedRecipe
  compositionIntent?: BlueprintCompositionIntent
  /** SFW scenes with an intentional mirror image or illusory echo. */
  allowRepeatedSubject?: boolean
  /** Explicit SFW timeline appearance; does not change the character ID. */
  identityTokensOverride?: string[]
  identityProseOverride?: string
  /** Names of additional people already present in this scene's tags; classification only. */
  characterTokens?: string[]
  id: string
  title: string
  category: string
  description: string
  /** 归属角色：全部蓝图必须携带（2026-08-15 通用蓝图已删除）。 */
  characterId?: string
  location: string
  action: string
  timeOfDay: string
  lighting: string
  camera: string
  mood: string
  sceneTags: string[]
  promptProse: string
  /** Optional Anima-only supplement; an empty string explicitly omits the caption. */
  animaCaption?: string
  promptTokens: string[]
  negativeTokens: string[]
  recommendedSize: string
  adult: boolean
  /** 可选：Krea 2 风格配方 id 或自由风格短语（缺省按引擎取默认配方）。 */
  kreaStyleHint?: string
  /** 可选：Anima 风格配方 id 或自由风格短语。 */
  animaStyleHint?: string
  /** 可选：成人蓝图专属画师提示（如 @anmi, @kousaki 等）；双引擎自动映射。 */
  adultArtistHint?: string
  /** 可选：样张视觉定级（2026-08-15 用户裁定，R18/R15/All）。
   *  只决定缩略图模糊与分级徽章，不参与生成门禁。 */
  sampleRating?: string
  /** 可选：成人蓝图专属内容标签，按蓝图分级注入。 */
  nsfwTokens?: string[]
  /** 可选：成人蓝图专属内容散文（Krea 与 Anima caption 使用），按蓝图分级注入。 */
  nsfwProse?: string
  /** 可选：本场景应使用的角色服装 id（角色 outfits 之一）；缺省时用 defaultOutfit。 */
  outfitId?: string
  /** 可选：场景覆盖元数据：
   *  iconic=名场面 / daily=日常生活 / special_nsfw=特殊NSFW。
   *  不作为可选场景、衣装绑定的类别配额。 */
  coverageTags?: string[]
  /** 可选：MOSS 单人场景主角色归一化位置框 [y1, x1, y2, x2]（0..1），与 mossObjects 搭配使用。 */
  mossCharacterBox?: NormalizedBox
  /** 可选：MOSS 场景前景/中景具象道具区域框（仅 MOSS 布局模式生效，Anima/Krea 自动忽略）。 */
  mossObjects?: BlueprintMossObject[]
}

/** Stable provenance shared by drawing drafts, artworks and storyboard rows. */
export interface StoryOrigin {
  scenarioId: string
  actId: string
  title: string
  characterId: string
  outfitId?: string
  outfitProse?: string
}
