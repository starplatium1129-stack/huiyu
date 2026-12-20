import type { ChatRoomToolsMessageKey } from '../chatRoomTools'

export default {
  permissions: "Local tool permissions · Shared across windows",
  allow: "Allow",
  off: "Off",
  disclosure: "Files you allow the app to read are sent to the current chat API. Each screenshot requires confirmation to capture and send. Writes are limited to the creations/ directory.",
  readFiles: "Read files and images",
  writeFiles: "Write creation files",
  screen: "Screenshot (confirm each time)",
  commands: "Run commands (host authorization also required)",
} satisfies Readonly<Record<ChatRoomToolsMessageKey, string>>
