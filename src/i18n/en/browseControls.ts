import type { BrowseControlsMessageKey } from '../browseControls'

export default {
  clearSearch: 'Clear search',
  pages: 'Pagination',
  previous: 'Previous page',
  next: 'Next page',
  position: 'Page {page} of {pages}',
  pageNumbers: '{label}: page numbers',
  goToPage: 'Page {page}',
  choose: 'Please select',
  searchOptions: 'Search options…',
  noOptions: 'No matching options',
} satisfies Readonly<Record<BrowseControlsMessageKey, string>>
