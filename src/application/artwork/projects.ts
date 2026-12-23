export interface ArtworkProjectDraft {
  /** Stable identity lets an uncertain creation retry without making another album. */
  id: string
  title: string
}

export const ARTWORK_PROJECT_TITLE_LIMIT = 120

import { tAppArtwork } from '../../i18n/appArtwork.ts'

export function normalizeNewArtworkProject(input: ArtworkProjectDraft) {
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new Error(tAppArtwork('albumIdInvalid'))
  if (!title) throw new Error(tAppArtwork('albumTitleRequired'))
  if (title.length > ARTWORK_PROJECT_TITLE_LIMIT) throw new Error(tAppArtwork('albumTitleTooLong'))
  return { id, title, history_ids: [] as Array<string | number> }
}
