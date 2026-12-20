import type { CompanionCharactersMessageKey } from '../companionCharacters'

export default {
  localImport: "ローカルからインポート",
  chooseChatCharacter: "チャットするキャラクターを選択",
  closeCharacterPicker: "キャラクター選択を閉じる",
  switchCharacter: "キャラクターを切り替え",
  chooseCharacter: "キャラクターを選択",
  currentCharacter: "{label}（現在：{name}）",
  readingLocalCharacters: "ローカルのキャラクターを読み込み中…",
  retryLocalCharacters: "ローカルのキャラクターを再読み込み",
} satisfies Readonly<Record<CompanionCharactersMessageKey, string>>
