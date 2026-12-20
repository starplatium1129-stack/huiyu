import type { ControlSetupPanelMessageKey } from '../controlSetupPanel'

export default {
  entry: "Setup options",
  quick: "One-step drawing setup (recommended for beginners)",
  advanced: "ComfyUI · Local chat (advanced)",
  checking: "Checking the current drawing engine. You can also choose an option above.",
  local: "Drawing and local chat",
} satisfies Readonly<Record<ControlSetupPanelMessageKey, string>>
