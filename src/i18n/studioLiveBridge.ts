import { createLocaleBook } from './runtime.ts'

const messages = {
  liveArtworkFallback: "画室成片",
  liveNeneIdea1: "灵感笔记翻到新点子啦？快画出来给我看看！",
  liveNeneIdea2: "这个组合听起来很有意思呢，我在这边等你出图哦。",
  liveNatsumeIdea1: "我的灵感笔记派上用场了？选好就动笔吧。",
  liveNatsumeIdea2: "唔，这次抽到的氛围不错，很期待成片。",
  liveOtherIdea1: "抽到新灵感了，试试把它画出来吧！",
  liveOtherIdea2: "这组灵感配方看起来不错，期待新画面。",
  liveNeneRefineScene: "{scene}的精修完成啦，细节一下子精致了好多！",
  liveNeneRefinePlain: "精修完成啦，细节一下子精致了好多！",
  liveNeneRefine2: "哇，精修升格之后的光影和质感好漂亮！",
  liveNatsumeRefineScene: "{scene}精修得很干净，比草稿更有味道了。",
  liveNatsumeRefinePlain: "这张图精修得很干净，比草稿更有味道了。",
  liveNatsumeRefine2: "细节提上来了，这张值得收进作品册。",
  liveOtherRefineScene: "{scene}精修升格完成啦，快去看看细节！",
  liveOtherRefinePlain: "作品精修升格完成啦，快去看看细节！",
  liveOtherRefine2: "精修后的成片已经就绪，效果很棒。",
  liveNeneGenScene: "{scene}画好啦！要不要先收进作品册？",
  liveNeneGenPlain: "新的一幕画好啦！要不要先收进作品册？",
  liveNeneGen2Scene: "出图完成～{scene}的氛围我好喜欢！",
  liveNeneGen2Plain: "出图完成～这次的光影我好喜欢！",
  liveNatsumeGenScene: "{scene}出来了，构图和气氛都挺顺眼。",
  liveNatsumeGenPlain: "新成片出来了，构图和气氛都挺顺眼。",
  liveNatsumeGen2Scene: "刚画好的{scene}不错，要带进房间聊聊吗？",
  liveNatsumeGen2Plain: "刚画好的这一张不错，要带进房间聊聊吗？",
  liveOtherGenScene: "{scene}已经画好了，快回画室看看吧。",
  liveOtherGenPlain: "新画面已经画好了，快回画室看看吧。",
  liveOtherGen2Scene: "画室刚完成{scene}，要不要收进作品册？",
  liveOtherGen2Plain: "画室刚完成一张新作品，要不要收进作品册？",
} as const

export type StudioLiveBridgeMessageKey = keyof typeof messages

export const tStudioLiveBridge = createLocaleBook('studioLiveBridge', messages, {
  en: () => import('./en/studioLiveBridge.ts'),
  ja: () => import('./ja/studioLiveBridge.ts'),
})
