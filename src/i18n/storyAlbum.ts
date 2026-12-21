import { createLocaleBook } from './runtime'

const messages = {
  // StoryAlbumDialog
  albumTitleFallback: '剧情回放 / 成册',
  albumSubtitleReplay: '视觉小说回放',
  albumSubtitleSetup: '整理当前会话或打开本地章节',
  omittedMediaNote: '{count} 项原素材无法读取或超出上限，回放已保留可用内容。',
  savedBadge: '已收藏',
  saveChapter: '收藏本章',
  exportOfflineHtml: '导出离线 HTML',
  exportComic: '导出连环画',
  chapterTitleLabel: '章节名',
  startMessageLabel: '起始消息',
  endMessageLabel: '结束消息',
  keepDialogueNote: '保留这段对白与能读取的本地素材。语音只使用已有缓存，不会重新合成。',
  preparingEllipsis: '正在整理…',
  generateReplay: '生成回放',
  localShelfHeading: '本地章节收藏',
  emptyShelfNote: '暂时没有收藏。整理好剧情后，可把这一章留在本机。',
  cardLinesCount: '{title} · {lines} 句',
  removeCardAria: '移除 {title}',
  removeButton: '移除',
  stopOperation: '停止当前操作',
  scenePlaceholder: '〔画面〕',
  conversationStart: '会话开头',
  conversationEnd: '会话末尾',
  defaultChapterTitle: '{name} · 剧情章节',
  operationStopped: '操作已停止。',
  savedLocally: '已收藏到本机。',
  exportedHtmlNotice: '已生成单文件 HTML，可离线打开。',
  exportedComicSingle: '已生成连环画长图。',
  exportedComicMulti: '内容较长，已分为 {pages} 张连环画。',
  removeConfirmTitle: '移除本地章节？',
  removeConfirmMessage: '不会变更原聊天或作品。',
  removeConfirmButton: '移除章节',
  removedNotice: '章节已从本地收藏移除。',

  // StoryReplayPlayer
  backToAlbum: '返回成册',
  hideUi: '隐藏界面',
  nextLine: '下一句',
  prevLine: '上一句',
  replayControlsAria: '回放操作',
  pauseAutoplay: '暂停自动播放',
  autoplay: '自动播放',
  playLineVoice: '本句语音',
  keyboardHint: '空格推进；隐藏后按 Esc 恢复。',
  dialogueHistory: '历史对白',
  restoreUi: '恢复界面',
  affectionThen: '当时好感 {score}',
  affectionDelta: '好感变化 {delta}',
} as const

export type StoryAlbumMessageKey = keyof typeof messages
export const storyAlbumText = createLocaleBook('storyAlbum', messages, {
  en: () => import('./en/storyAlbum'),
  ja: () => import('./ja/storyAlbum'),
})
