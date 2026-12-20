import type { KeyframeDraftUiMessageKey } from '../keyframeDraftUi'

export default {
  landscape: "Landscape · 768 × 512",
  portrait: "Portrait · 512 × 768",
  square: "Square · 768 × 768",
  landscapeHd: "Landscape · 1024 × 768",
  portraitHd: "Portrait · 768 × 1024",
  squareHd: "Square · 1024 × 1024",
  guideInvalid: "Unreadable guided draft format",
  assetInvalid: "Invalid guided asset format",
  tagInvalid: "Invalid guided tag format",
  draftInvalid: "Unreadable keyframe studio draft",
  variationInvalid: "Invalid candidate variation instruction",
  sourceInvalid: "Invalid character or scene source",
  nameInvalid: "Invalid candidate name",
  stepsInvalid: "Invalid candidate step count",
  jobInvalid: "Unreadable candidate task record",
  needsUpdate: "This studio draft requires a newer version of HUIYU",
  batchInvalid: "Unreadable batch task record",
  portraitInvalid: "Unreadable portrait preparation record",
  mismatch: "Prepared portrait does not match candidate images",
  seedRange: "Enter an integer seed from 0 to 2147483647 with room to increment it once per candidate.",
} satisfies Readonly<Record<KeyframeDraftUiMessageKey, string>>
