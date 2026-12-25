import type { ControlSetupPanelMessageKey } from '../controlSetupPanel'

export default {
  entry: "Setup options",
  quick: "Local drawing (Recommended)",
  chat: "Offline chat",
  advanced: "Advanced workflow (ComfyUI)",
  checking: "Checking drawing engine…",
  local: "Drawing & offline chat",
  chatLocal: "Offline chat models",
} satisfies Readonly<Record<ControlSetupPanelMessageKey, string>>
