import { apiErrorsText } from '../../i18n/apiErrors.ts'

/** A live record and a separate trash snapshot are not an idempotent restore. */
export class ArtworkTrashConflictError extends Error {
  static readonly code = 'ARTWORK_TRASH_CONFLICT'
  constructor() {
    super(apiErrorsText('trashConflict'))
    this.name = 'ArtworkTrashConflictError'
  }
}
