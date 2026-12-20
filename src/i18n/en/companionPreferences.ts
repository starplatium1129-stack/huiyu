import type { CompanionPreferencesMessageKey } from '../companionPreferences'

export default {
  companionship: "Companion",
  more: "More",
  companionSettings: "Companion settings",
  closeCompanionSettings: "Close companion settings",
  settingsCategories: "Settings categories",
  directoryFailed: "Couldn’t select the folder. Try again or enter the path manually.",
  aiWorkspace: "AI workspace",
  workspaceHint: "Stores runtimes, models, training and voice resources. Changes take effect after restart; existing files are kept.",
  directoryPath: "Folder path",
  choosingFolder: "Choosing…",
  chooseFolder: "Choose folder",
  saving: "Saving…",
  saveDirectory: "Save folder",
  close: "Close",
} satisfies Readonly<Record<CompanionPreferencesMessageKey, string>>
