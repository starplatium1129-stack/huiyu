import type { StorageChatMessageKey } from '../storageChat.ts'

export default {
  noMultiWindowArchive: "安全なマルチウィンドウ保存に非対応です。デスクトップ版または新しいブラウザを使用してください。",
  archiveAbnormal: "チャットアーカイブ形式が異常です。元データを保持しました。",
  archiveIncomplete: "チャットアーカイブ構造が不完全です。元データを保持しました。",
  archiveCorrupt: "チャットアーカイブが破損しています。元データを保持しました。",
  chatHistoryInvalid: "チャット履歴形式が無効です。元データを保持しました。",
  chatPrefsUnsaved: "チャット設定が未保存です。ウィンドウを保ち、接続復旧後に再試行してください。",
  relOwner: "アトリエの主",
  relFriend: "友達",
  relConfidant: "親友",
  relLover: "恋人",
  unknownChatProfile: "不明なチャット設定",
  affectionInvalid: "好感度の保存形式が無効です。",
} as const satisfies Readonly<Record<StorageChatMessageKey, string>>
