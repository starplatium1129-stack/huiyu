import type { BrowseControlsMessageKey } from '../browseControls'

export default {
  clearSearch: '検索をクリア',
  pages: 'ページ送り',
  previous: '前のページ',
  next: '次のページ',
  position: '{pages} ページ中 {page} ページ目',
  pageNumbers: '{label}のページ番号',
  goToPage: '{page} ページ',
  choose: '選択してください',
  searchOptions: '選択肢を検索…',
  noOptions: '条件に合う選択肢がありません',
} satisfies Readonly<Record<BrowseControlsMessageKey, string>>
