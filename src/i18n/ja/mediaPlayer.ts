import type { MediaPlayerMessageKey } from '../mediaPlayer'

export default {
  captions: "中国語字幕",
  cancelPlay: "{name}の再生をキャンセル",
  pause: "{name}を一時停止",
  play: "{name}を再生",
  position: "{name}の再生位置",
  unmute: "{name}のミュートを解除",
  mute: "{name}をミュート",
  exitFullscreen: "{name}の全画面表示を終了",
  fullscreen: "{name}を全画面表示",
  transcript: "文字起こしを見る",
  playbackFailed: "このメディアを再生できません。保存済みの結果を再読み込みするか、ダウンロードしてご覧ください。",
  loading: "読み込み中…",
  reload: "再読み込み",
  workspaceChanged: "ワークスペースが変わりました。元のワークスペースに戻って読み込んでください。",
  disconnected: "結果のワークスペースに接続されていません。元の接続に戻してください。",
  renewFailed: "再生の許可を更新できませんでした。",
  invalid: "再生許可の応答が無効です。再読み込みしてください。",
  timeout: "再生許可の更新がタイムアウトしました。もう一度お試しください。",
  unavailable: "現在メディアを読み込めません。",
} satisfies Readonly<Record<MediaPlayerMessageKey, string>>
