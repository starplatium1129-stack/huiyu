import { isDefinitiveProfileWriteRejection } from '@/platform/desktop/profileQueryCache'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { profileDraftStorage, writeProfileDraft } from '@/platform/web/profileStorage'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'

/** Window-owned acceptance identity; submitted means execution may have been admitted. */
export interface RequestDraft {
  version: 1
  key: string
  transport: 'runtime' | 'direct'
  owner: TempResultOwner
  submitted: boolean
}
export function readRequestDraft(slot: string): (RequestDraft & Record<string, unknown>) | null {
  const raw = profileDraftStorage.getItem(slot)
  if (!raw) return null
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(tStorageRuntime('reqRecordInvalid'))
  const draft = value as Record<string, unknown>, owner = draft.owner as Partial<TempResultOwner> | undefined
  if (draft.version !== 1 || typeof draft.key !== 'string' || !/^[\w-]{1,160}$/.test(draft.key)
    || !['runtime', 'direct'].includes(String(draft.transport)) || typeof draft.submitted !== 'boolean'
    || !owner || !(owner.kind === 'web' && typeof owner.origin === 'string'
      || owner.kind === 'workspace' && typeof owner.workspaceId === 'string' && typeof owner.principalId === 'string'))
    throw new Error(tStorageRuntime('reqIdUnreadable'))
  return draft as RequestDraft & Record<string, unknown>
}
export function newRequestDraft(runtime: boolean): RequestDraft {
  return { version: 1, key: crypto.randomUUID(), transport: runtime ? 'runtime' : 'direct', owner: tempResultOwner(), submitted: false }
}
export function assertRequestOwner(draft: RequestDraft, runtime: boolean) {
  if (!sameTempResultOwner(draft.owner) || (draft.transport === 'runtime') !== runtime)
    throw new Error(tStorageRuntime('reqOtherWorkspace'))
}

/** A missing key alone is not proof: an uncertain save still owns its request. */
export function initialRequestWriteRejected(slot: string, error: unknown): boolean {
  return (isDefinitiveProfileWriteRejection(error) || error instanceof DOMException && error.name === 'QuotaExceededError')
    && profileDraftStorage.getItem(slot) === null
}

export async function writeRequestDraft(slot: string, draft: RequestDraft) {
  if (!sameTempResultOwner(draft.owner)) throw new Error(tStorageRuntime('reqSourceChanged'))
  const current = readRequestDraft(slot)
  if (current && current.key !== draft.key) throw new Error(tStorageRuntime('reqSuperseded'))
  await writeProfileDraft(slot, JSON.stringify(draft)).confirm()
  if (!sameTempResultOwner(draft.owner) || readRequestDraft(slot)?.key !== draft.key) throw new Error(tStorageRuntime('reqSaveUnconfirmed'))
}
export async function clearRequestDraft(slot: string, draft: RequestDraft) {
  if (!sameTempResultOwner(draft.owner) || readRequestDraft(slot)?.key !== draft.key) throw new Error(tStorageRuntime('reqIdChanged'))
  await writeProfileDraft(slot, null).confirm()
  if (!sameTempResultOwner(draft.owner) || readRequestDraft(slot)) throw new Error(tStorageRuntime('reqTakeoverUnconfirmed'))
}
