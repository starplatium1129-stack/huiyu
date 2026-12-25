import type { DownloadSourceMessageKey } from '../downloadSource'

export default {
  title: "Download source",
  hint: "Applies immediately without restart; every model and pack is still SHA-256 verified.",
  autoLabel: "Auto (Recommended)",
  autoDesc: "Probes direct and mirror sources in 1–2s, prefers China mirrors on zh-CN locales, and remembers the fastest host.",
  chinaLabel: "China mirrors",
  chinaDesc: "Prefers ModelScope, HF-Mirror, and China GitHub mirrors for faster domestic downloads.",
  directLabel: "Global direct",
  directDesc: "Connects directly to official Hugging Face / GitHub origins without third-party mirrors.",
  saving: "Switching download source…",
  savedAuto: "Download source set to Auto (Recommended).",
  savedChina: "Download source set to China mirrors.",
  savedDirect: "Download source set to Global direct.",
  saveFailed: "Could not switch download source: {error}",
  systemDriveTitle: "Move AI workspace off the system drive?",
  systemDriveBody: "Your AI workspace is still on the default system-drive AppData folder. Models, media packs, outputs, and caches often take 15 GB or more. Switching to drive D: or another larger drive keeps C: free.",
  currentPathLabel: "Current default folder",
  switchDriveAction: "Choose another drive (Recommended)",
  continueOnCDrive: "Download here anyway",
  cancelAction: "Cancel",
} satisfies Readonly<Record<DownloadSourceMessageKey, string>>
