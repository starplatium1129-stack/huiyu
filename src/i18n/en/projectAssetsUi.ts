import type { ProjectAssetsUiMessageKey } from '../projectAssetsUi'

export default {
  character: "Character portrait",
  outfit: "Outfit variation",
  scene: "Scene background",
  expression: "Expression variation",
  pose: "Pose variation",
  keyframe: "Shot keyframe",
  audio: "Voiceover",
  clip: "Video clip",
  imageRequired: "Select an image version from the asset library.",
  format: "This original can be bound to a storyboard. To generate with it, save it as PNG, JPEG or WebP and import it.",
  limit: "Reduce the reference image to 16 MiB or less before importing.",
  versionFailed: "Could not load asset version",
  urlFailed: "The original image URL is unavailable",
  imageFailed: "Could not load original image ({status})",
  portraitPending: "This character’s portrait is not ready",
  portraitMissing: "Character profile has no original portrait",
  workMissing: "This artwork was moved or belongs to another library",
  legacyMissing: "The old artwork record has no original image. Choose a local original in the asset library.",
} satisfies Readonly<Record<ProjectAssetsUiMessageKey, string>>
