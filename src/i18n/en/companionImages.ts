import type { CompanionImagesMessageKey } from '../companionImages'

export default {
  chatImages: "Chat images",
  openOriginalNamed: "View original: {name}",
  loadingPreview: "Loading preview…",
  noThumbnail: "No thumbnail · View original",
  openOriginal: "View original",
  retryThumbnail: "Reload thumbnail",
  chatImagePreview: "Chat image preview",
  movePreviewKeys: "Drag the title bar or use the arrow keys to move the preview. Press Home to center it.",
  movePreviewMouse: "Drag the title bar or use the arrow keys to move. Double-click to center.",
  loadingOriginal: "Loading original…",
  resetRoomBackground: "Remove this character’s chat background and restore the default",
  setRoomBackground: "Set as this character’s chat background",
  backgroundSelected: "Current chat background · Click to restore default",
  centerPreviewWindow: "Center preview window",
  centerWindow: "Center window",
  closeImagePreview: "Close image preview",
  closeWithEsc: "Close (Esc)",
  imageRegion: "Image viewer",
  retryOriginal: "Reload original image",
} satisfies Readonly<Record<CompanionImagesMessageKey, string>>
