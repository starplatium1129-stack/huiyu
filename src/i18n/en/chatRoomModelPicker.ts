import type { ChatRoomModelPickerMessageKey } from '../chatRoomModelPicker'

export default {
  expand: "Expand {label}",
  customHint: "You can enter a model name directly",
  noMatches: "No matching models",
  use: "Use “{customValue}”",
  placeholder: "Search and select a model",
} satisfies Readonly<Record<ChatRoomModelPickerMessageKey, string>>
