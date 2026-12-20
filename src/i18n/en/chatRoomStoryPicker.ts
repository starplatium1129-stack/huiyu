import type { ChatRoomStoryPickerMessageKey } from '../chatRoomStoryPicker'

export default {
  current: "Current story",
  back: "Return to original story",
} satisfies Readonly<Record<ChatRoomStoryPickerMessageKey, string>>
