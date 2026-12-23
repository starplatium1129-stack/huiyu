import type { StorageChatMessageKey } from '../storageChat.ts'

export default {
  noMultiWindowArchive: "Safe multi-window archive saving is unsupported here. Use the desktop app or a newer browser.",
  archiveAbnormal: "Chat archive format is abnormal. Original preserved.",
  archiveIncomplete: "Chat archive structure is incomplete. Original preserved.",
  archiveCorrupt: "Chat archive is corrupted. Original preserved.",
  chatHistoryInvalid: "Invalid chat history format. Original preserved.",
  chatPrefsUnsaved: "Chat preferences were not saved. Keep the window open, restore connection, and retry.",
  relOwner: "Master",
  relFriend: "Friend",
  relConfidant: "Confidant",
  relLover: "Partner",
  unknownChatProfile: "Unknown chat preferences",
  affectionInvalid: "Invalid affection storage format.",
} as const satisfies Readonly<Record<StorageChatMessageKey, string>>
