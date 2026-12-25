import type { ControlSetupPanelMessageKey } from '../controlSetupPanel'

export default {
  entry: "Setup options",
  quick: "One-step drawing setup (recommended)",
  chat: "Local chat (optional)",
  advanced: "ComfyUI compatibility (advanced)",
  checking: "Checking the current drawing engine. You can also choose an option above.",
  local: "Drawing and local chat",
  chatLocal: "Local chat models",
} satisfies Readonly<Record<ControlSetupPanelMessageKey, string>>
