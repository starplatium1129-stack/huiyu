import type { ListFiltersMessageKey } from '../listFilters'

export default {
  search: "Search this category",
  searchHint: "Search name, ID or keyword",
  sort: "Sort order",
  filterContent: "Filter content",
  activeCount: "Filters, {length} applied",
  filters: "Filters",
  all: "All: {label}",
  clear: "Clear filters",
  active: "Applied filters",
  remove: "Remove {label} filter: {value}",
  order: "Catalog order",
  byName: "By name",
  newest: "Recently added",
  updated: "Recently edited",
  character: "Character",
  category: "Category",
  rating: "Rating",
} satisfies Readonly<Record<ListFiltersMessageKey, string>>
