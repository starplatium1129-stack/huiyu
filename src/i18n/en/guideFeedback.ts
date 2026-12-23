import type { GuideFeedbackMessageKey } from '../guideFeedback'

export default {
  wardrobeFailed: "Character wardrobe unavailable.",
  originalLook: "Original character look",
  background: "Project background shots",
  scenePresets: "Scene presets",
  autoFace: "Find a close-up of the same character automatically",
  noFace: "No close-up",
  tagsOnly: "Use selected tags only",
  needPortrait: "Choose a character portrait first.",
  needOutfit: "Choose one to four outfits or combine outfit pieces.",
  needVariation: "Choose one to four variations.",
  needScene: "Choose a scene.",
  needComposition: "Choose at least one composition.",
  alreadyClean: "This character portrait is already prepared.",
  unsupported: "The local model does not support this combination of references or image size.",
  defaultCharacterName: "Character",
  cleanPortraitTitle: "{name} · Clean portrait",
  customPartsLabel: "Custom pieces",
} satisfies Readonly<Record<GuideFeedbackMessageKey, string>>
