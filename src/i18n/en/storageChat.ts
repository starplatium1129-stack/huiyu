import type { StorageChatMessageKey } from '../storageChat.ts'

export default {
  noMultiWindowArchive: "Multi-window archive saving is unsupported here. Use the desktop app or a newer browser.",
  archiveAbnormal: "Chat archive format is invalid.",
  archiveIncomplete: "Chat archive structure is incomplete.",
  archiveCorrupt: "Chat archive is corrupted.",
  chatHistoryInvalid: "Invalid chat history format.",
  chatPrefsUnsaved: "Chat preferences could not be saved. Reconnect and try again.",
  relOwner: "Master",
  relFriend: "Friend",
  relConfidant: "Confidant",
  relLover: "Partner",
  unknownChatProfile: "Unknown chat preferences",
  affectionInvalid: "Invalid affection storage format.",
} as const satisfies Readonly<Record<StorageChatMessageKey, string>>
