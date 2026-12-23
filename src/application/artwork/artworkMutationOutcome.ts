import { apiErrorsText } from '../../i18n/apiErrors.ts'

/** A rejected transport is not proof that an admitted artwork command failed. */
export class ArtworkMutationUnconfirmedError extends Error {
  constructor(readonly operationId: string, readonly kind: string, cause: unknown) {
    super(apiErrorsText('mutationUnconfirmed'), { cause })
    this.name = 'ArtworkMutationUnconfirmedError'
  }
}

/** A live record and a separate trash snapshot are not an idempotent restore. */
export class ArtworkTrashConflictError extends Error {
  static readonly code = 'ARTWORK_TRASH_CONFLICT'
  constructor() {
    super(apiErrorsText('trashConflict'))
    this.name = 'ArtworkTrashConflictError'
  }
}
