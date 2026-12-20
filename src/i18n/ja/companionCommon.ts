import type { CompanionCommonMessageKey } from '../companionCommon'

export default {
  settings: "設定",
  openStudio: "イラスト工房を開く",
  character: "キャラクター",
  switchCompanion: "コンパニオンのキャラクターを切り替え",
  screenWatch: "画面",
  characterAppearance: "キャラクターの外観",
  cancelWatch: "画面の確認をキャンセル",
  recentChat: "最近の会話",
  you: "あなた",
  thinking: "考え中…",
  replying: "返信中…",
  quietHours: "おやすみ時間",
  endContinuous: "連続会話を終了",
  inspectScreen: "画面を確認",
  chatInput: "コンパニオンチャットの入力欄",
  messageCharacter: "{name}に話しかける…",
} satisfies Readonly<Record<CompanionCommonMessageKey, string>>
