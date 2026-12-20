import type { ChatRoomStoryPickerMessageKey } from '../chatRoomStoryPicker'

export default {
  current: "現在のストーリー",
  back: "元のストーリーに戻る",
} satisfies Readonly<Record<ChatRoomStoryPickerMessageKey, string>>
