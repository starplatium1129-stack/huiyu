import type { ResourceInstallEntryMessageKey } from '../resourceInstallEntry'

export default {
  assets: "Offline assets",
  import: "Import offline assets",
  hint: "Use a ZIP archive or an extracted directory. Assets load as needed.",
  opening: "Opening…",
  assistant: "Resource installation assistant",
  failed: "Could not open the installer. Restart HUIYU and try again.",
} satisfies Readonly<Record<ResourceInstallEntryMessageKey, string>>
