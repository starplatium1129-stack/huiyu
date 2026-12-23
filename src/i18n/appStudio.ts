import { createLocaleBook } from './runtime.ts'

const messages = {
  // story/storyChapter & storyHtml
  chapterInvalid: '章节格式无效或超出大小限制，原记录已保留。',
  storyEmpty: '这段会话还没有可以成册的消息。',
  storyRangeChanged: '所选区间已变化，请重新选取起止消息。',
  storyRangeTooLong: '请选取不超过 {max} 条消息的区间。',
  storyAutoPause: '暂停自动播放',
  storyAutoPlay: '自动播放',
  storyAffectionScore: '当时好感 {score}',
  storyAffectionDelta: '好感变化 {delta}',
  storyNextLine: '下一句',
  storyPrevLine: '上一句',
  storyReplayActionsAria: '回放操作',
  storyPlayVoice: '本句语音',
  storyHideUi: '隐藏界面（Esc 恢复）',
  storyHistoryTitle: '历史对白',

  // studio/*
  studioRecordInvalid: '工作区创作记录无效',
  studioIdentityInvalid: '工作区记录身份无效',
  studioShotInvalid: '分镜槽位数据无效',
  studioAssetKindInvalid: '素材种类无效',
  studioVersionInvalid: '素材版本无效',
  studioProjectsInvalid: '项目列表无效',
  studioSnapshotInvalid: '项目工作区响应无效',
  studioRefInvalid: '项目或素材引用无效',
  studioTextInvalid: '创作资料为空或超出长度限制',
  studioCatalogRevInvalid: '目录修订号无效',
  studioGenSourceInvalid: '生成来源无效',
  studioGenParamsInvalid: '生成种子或画幅无效',
  studioKeyframeInvalid: '关键帧来源无效',
  studioUnknownSource: '未知的素材来源',
  studioOriginalRequired: '请选择有效的素材原件',
  studioCleanAnchorKind: '干净基准立绘必须保存为角色立绘',
  studioRevisionRequired: '更新素材版本需要当前素材修订号',
  studioWorkbenchInvalid: '工坊草稿无效',
  studioRecordTooLarge: '创作记录过大，请拆分保存',
  studioMediaUnrecognized: '无法识别音视频原件',
  studioMediaKindMismatch: '素材种类与原件格式不一致',
  studioFirstFrameInvalid: '首帧请求凭据无法读取；已停止生成，请核对原草稿。',
} as const

export type AppStudioMessageKey = keyof typeof messages

export const tAppStudio = createLocaleBook('appStudio', messages, {
  en: () => import('./en/appStudio.ts'),
  ja: () => import('./ja/appStudio.ts'),
})
