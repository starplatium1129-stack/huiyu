import type { ChatRoomToolsMessageKey } from '../chatRoomTools'

export default {
  permissions: "ローカルツールの権限・全ウィンドウ共通",
  allow: "許可",
  off: "オフ",
  disclosure: "読み取りを許可したファイルの内容は、現在のチャット API に送信されます。スクリーンショットは撮影・送信のたびに確認します。書き込み先は creations/ 内に限られます。",
  readFiles: "ファイルと画像の読み取り",
  writeFiles: "作品ファイルの書き込み",
  screen: "スクリーンショット（毎回確認）",
  commands: "コマンドを実行（ホストの許可も必要）",
} satisfies Readonly<Record<ChatRoomToolsMessageKey, string>>
