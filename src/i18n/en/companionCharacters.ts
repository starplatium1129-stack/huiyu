import type { CompanionCharactersMessageKey } from '../companionCharacters'

export default {
  localImport: "Local import",
  chooseChatCharacter: "Choose a chat character",
  closeCharacterPicker: "Close character picker",
  switchCharacter: "Switch character",
  chooseCharacter: "Choose a character",
  currentCharacter: "{label}. Current: {name}",
  readingLocalCharacters: "Loading local characters…",
  retryLocalCharacters: "Retry loading local characters",
} satisfies Readonly<Record<CompanionCharactersMessageKey, string>>
