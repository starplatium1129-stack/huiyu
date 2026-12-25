import type { StorageChatMessageKey } from '../storageChat.ts'

export default {
  noMultiWindowArchive: "マルチウィンドウでのアーカイブ保存に非対応です。デスクトップ版または新しいブラウザを使用してください。",
  archiveAbnormal: "チャットアーカイブの形式が異常です。",
  archiveIncomplete: "チャットアーカイブの構造が不完全です。",
  archiveCorrupt: "チャットアーカイブが破損しています。",
  chatHistoryInvalid: "チャット履歴の形式が無効です。",
  chatPrefsUnsaved: "チャット設定を保存できませんでした。再接続してやり直してください。",
  relOwner: "アトリエの主",
  relFriend: "友達",
  relConfidant: "親友",
  relLover: "恋人",
  unknownChatProfile: "不明なチャット設定",
  affectionInvalid: "好感度の保存形式が無効です。",
} as const satisfies Readonly<Record<StorageChatMessageKey, string>>
