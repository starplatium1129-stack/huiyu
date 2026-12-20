import type { CatalogDiffMessageKey } from '../catalogDiff'

export default {
  title: "Change preview",
  result: "Checked {checkedFields} prompt source fields. Compiled prompts and actual images still need review.",
  pending: "Content awaiting organization",
  added: "Newly added",
  archived: "Will be archived",
  edited: "Edited",
  review: "Needs review · {field}: {message}",
  before: "Before",
  empty: "Not filled in",
  after: "After",
  reordered: "Display position changed.",
  full: "View all changes",
  identity: "Register archived identity",
  keep: "The archived ID is retained so future content will not reuse it.",
  yes: "Yes",
  no: "No",
} satisfies Readonly<Record<CatalogDiffMessageKey, string>>
