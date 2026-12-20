import type { CompanionPreferencesMessageKey } from '../companionPreferences'

export default {
  companionship: "コンパニオン",
  more: "その他",
  companionSettings: "コンパニオン設定",
  closeCompanionSettings: "コンパニオン設定を閉じる",
  settingsCategories: "設定カテゴリー",
  directoryFailed: "フォルダーを選択できませんでした。もう一度試すか、パスを手入力してください。",
  aiWorkspace: "AI ワークスペース",
  workspaceHint: "ランタイム、モデル、学習・音声用リソースの保存先です。変更は再起動後に反映され、既存のファイルは保持されます。",
  directoryPath: "フォルダーのパス",
  choosingFolder: "選択中…",
  chooseFolder: "フォルダーを選択",
  saving: "保存中…",
  saveDirectory: "フォルダーを保存",
  close: "閉じる",
} satisfies Readonly<Record<CompanionPreferencesMessageKey, string>>
