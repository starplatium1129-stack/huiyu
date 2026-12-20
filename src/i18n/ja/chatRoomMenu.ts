import type { ChatRoomMenuMessageKey } from '../chatRoomMenu'

export default {
  replay: "再生 / ストーリーアルバム",
  moreRoomActions: "その他のルーム操作",
  moreChatActions: "その他のチャット操作",
  roomAndMemory: "ルームと記憶",
  importCardMenu: "キャラクターカードを読み込む（PNG / JSON）",
  manageCards: "キャラクターカード（作成・編集・書き出し）",
  manageLorebooks: "世界観ブックを管理",
  roleplayDirection: "RP プリセットと演出指示",
  chatArchive: "会話アーカイブ",
  chatMemory: "記憶とあらすじ",
  myProfile: "自分のペルソナとプロフィール",
  clearProfile: "チャット履歴とプロフィールを消去",
} satisfies Readonly<Record<ChatRoomMenuMessageKey, string>>
