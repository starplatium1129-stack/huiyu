import type { ChatRoomModelPickerMessageKey } from '../chatRoomModelPicker'

export default {
  expand: "{label} を展開",
  customHint: "モデル名を直接入力できます",
  noMatches: "一致するモデルがありません",
  use: "「{customValue}」を使用",
  placeholder: "モデルを検索して選択",
} satisfies Readonly<Record<ChatRoomModelPickerMessageKey, string>>
