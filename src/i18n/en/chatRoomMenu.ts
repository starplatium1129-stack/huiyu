import type { ChatRoomMenuMessageKey } from '../chatRoomMenu'

export default {
  replay: "Replay / story album",
  moreRoomActions: "More room actions",
  moreChatActions: "More chat actions",
  roomAndMemory: "Room and memory",
  importCardMenu: "Import character card (PNG / JSON)",
  manageCards: "Character cards (create, edit, export)",
  manageLorebooks: "Manage lorebooks",
  roleplayDirection: "Roleplay presets and direction",
  chatArchive: "Chat archive",
  chatMemory: "Memory and recap",
  myProfile: "My personas and profile",
  clearProfile: "Clear chat history and profile",
} satisfies Readonly<Record<ChatRoomMenuMessageKey, string>>
