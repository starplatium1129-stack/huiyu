/** A retry identity, not proof that the caller owns a committed image. */
export interface PendingMediaUpload {
  operationId: string
  imageId: string
  workspaceId: string
  principalId: string
}
import { tAppArtwork } from '../../i18n/appArtwork.ts'

export class PendingMediaUploadError extends Error {
  readonly pending: Readonly<PendingMediaUpload>
  constructor(pending: PendingMediaUpload, cause: unknown) {
    super(tAppArtwork('mediaUploadUnconfirmed', { operationId: pending.operationId }), { cause })
    this.name = 'PendingMediaUploadError'
    this.pending = Object.freeze({ ...pending })
  }
}
