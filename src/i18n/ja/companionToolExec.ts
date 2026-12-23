import type { CompanionToolExecMessageKey } from '../companionToolExec.ts'

export default {
  localToolPermReadFailed: "ローカルツール権限を読み取れないため、ツールはオフのまま維持します。",
  localConnChangedToolsOff: "ローカル接続が変更されたため、ツールはオフのまま維持します。",
  toolPermUnavailable: "ツール権限が利用できません",
  toolPermNotSaved: "ツール権限が保存されていません",
  enableRoomToolsAndScreenCapture: "キャラクタールームの「チャット設定 → その他のオプション」で「ルームツール」と「画面キャプチャ」を有効にしてください（毎回確認が必要です）。",
  roomToolPermThisClosed: "このルームツール権限はオフになっています。",
  screenDestinationUnknown: "スクリーンショットの送信先 API を確認できなかったため、撮影を中止しました。",
  allowScreenCaptureTitle: "画面キャプチャを許可しますか？",
  allowScreenCaptureMessage: "送信先：{destination}\nメイン画面を1回だけ撮影します。プライベートな内容は事前に隠してください。",
  captureAndSend: "撮影して送信",
  decline: "拒否",
  userDeclinedScreenCapture: "ユーザーがこの画面キャプチャと送信を拒否しました。繰り返し要求しないでください。",
  screenCapturePermClosed: "画面キャプチャ権限がオフになっています。",
  localToolInvalidResponse: "ローカルツールから無効な応答が返されました。",
  toolPermClosedNotSentApi: "ツール権限がオフになったため、取得結果は API に送信しません。",
  localToolNoDetails: "ローカルツールから詳細が返されませんでした。",
} as const satisfies Readonly<Record<CompanionToolExecMessageKey, string>>
