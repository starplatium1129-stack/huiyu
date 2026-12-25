import { createLocaleBook } from './runtime'

const messages = {
  captions: "中文字幕",
  cancelPlay: "取消播放{name}",
  pause: "暂停{name}",
  play: "播放{name}",
  position: "{name}播放进度",
  unmute: "取消静音{name}",
  mute: "静音{name}",
  exitFullscreen: "退出全屏{name}",
  fullscreen: "全屏播放{name}",
  transcript: "查看文字稿",
  playbackFailed: "这段媒体暂时无法播放，可重新读取已保存的结果，或下载后查看。",
  loading: "读取中…",
  reload: "重新读取",
  workspaceChanged: "结果所属工作区已变化，请切回对应工作区读取",
  disconnected: "结果工作区尚未连接，请恢复原连接",
  renewFailed: "播放授权暂时无法续期",
  invalid: "播放授权响应无效，请重新读取",
  timeout: "播放授权续期超时，请重试",
  unavailable: "媒体暂时无法读取",
} as const

export type MediaPlayerMessageKey = keyof typeof messages
export const mediaPlayerText = createLocaleBook('mediaPlayer', messages, {
  en: () => import('./en/mediaPlayer'),
  ja: () => import('./ja/mediaPlayer'),
})
