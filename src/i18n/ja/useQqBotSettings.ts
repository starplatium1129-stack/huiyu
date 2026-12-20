import type { UseQqBotSettingsMessageKey } from '../useQqBotSettings'

export default {
  invalidAppId: "QQ 開発者プラットフォームの数字の AppID を入力してください。",
  invalidSecret: "AppSecret 全体をコピーしたか確認してください。",
  unconfigured: "未設定",
  botSummary: "設定済み：{length} · オンライン：{online}",
  readFailed: "QQ ボット設定を読み込めませんでした。",
  saveFailed: "接続設定を保存できませんでした。",
} satisfies Readonly<Record<UseQqBotSettingsMessageKey, string>>
