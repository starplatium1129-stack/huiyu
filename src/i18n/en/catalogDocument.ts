import type { CatalogDocumentMessageKey } from '../catalogDocument'

export default {
  search: "Search tags",
  searchHint: "Search tags…",
  updateHint: "Renaming or removing a term also updates related stories. Review the changes before saving.",
  retired: "Archived terms: {retiredCount}. Existing story references are preserved; this list shows active terms only.",
  weight: "Weight",
  delete: "Remove tag",
  add: "Add tag",
  pages: "Tag pages",
  idHint: "Enter one story ID per line, in display order.",
  conflicts: "Use the advanced fields to manage duplicate terms and aliases. Preview and save them with term edits. New conflicts require an explicit choice.",
  readonly: "This record is maintained separately and can be viewed here.",
  keywords: "Drawing keywords",
  name: "Display name",
  category: "Category",
  core: "Character core scenes",
  signature: "Signature scenes",
  featured: "Featured scenes",
  review: "Scenes awaiting review",
} satisfies Readonly<Record<CatalogDocumentMessageKey, string>>
