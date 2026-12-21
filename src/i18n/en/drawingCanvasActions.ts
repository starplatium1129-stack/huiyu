import type { DrawingCanvasActionsMessageKey } from '../drawingCanvasActions'

export default {
  sourceChanged: "The canvas source changed. Select an image from the current workspace.",
  saving: "The result is being saved. Please try again shortly.",
  notSaved: "This result has not been saved. Save it to My works and retry.",
  checkRecord: "Could not read the saved record for this result. Check My works.",
  backgroundFailed: "Could not save the room background. Try again.",
  backgroundSet: "Set as the background for {value1}. Open the character room to view it.",
  roomFailed: "Could not open this result in the character room. Try again.",
  resizeAssets: "Adjust asset panel width",
  resizeInspector: "Adjust settings panel width",
  pixels: "{value1} pixels",
  cancelNamed: "Cancel {title}",
  cancel: "Cancel",
  outfit: "Outfit changed to “{outfitOverrideLabel}”",
  restoreOutfit: "Restore original outfit",
  studioArtworkName: "{character} · Studio artwork",
  neneShort: "Nene",
  natsumeShort: "Natsume",
} satisfies Readonly<Record<DrawingCanvasActionsMessageKey, string>>
