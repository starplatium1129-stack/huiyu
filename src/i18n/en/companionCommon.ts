import type { CompanionCommonMessageKey } from '../companionCommon'

export default {
  settings: "Settings",
  openStudio: "Open Drawing Studio",
  character: "Character",
  switchCompanion: "Switch companion character",
  screenWatch: "Screen",
  characterAppearance: "Character appearance",
  cancelWatch: "Cancel screen capture",
  recentChat: "Recent conversation",
  you: "You",
  thinking: "Thinking…",
  replying: "Replying…",
  quietHours: "Quiet hours",
  endContinuous: "End continuous conversation",
  inspectScreen: "View screen",
  chatInput: "Companion chat input",
  messageCharacter: "Message {name}…",
} satisfies Readonly<Record<CompanionCommonMessageKey, string>>
