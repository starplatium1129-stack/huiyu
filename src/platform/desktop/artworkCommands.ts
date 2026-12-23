import { WorkspaceRequestError } from '../../api/workspace.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
import { ArtworkMutationUnconfirmedError } from '../../application/artwork/artworkMutationOutcome.ts'
import { parseArtworkSearchSummaries } from '../../application/artwork/searchIndex.ts'
import { parseArtworkRecords } from '../../application/artwork/artworkRepository.ts'
import type { ArtworkRecord } from '../../types/artwork.ts'

interface Command { kind: string; operationId: string; [key: string]: unknown }
type Request = <T>(command: Record<string, unknown>) => Promise<T>

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function receipt<T>(value: unknown, command: Command, decode?: (value: Record<string, unknown>) => T): T {
  if (!record(value) || value.operationId !== command.operationId || value.kind !== command.kind
    || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0) throw new Error(tPlatformRuntime('cmdReceiptInvalid'))
  return decode ? decode(value) : structuredClone(value) as T
}

/** Single and batch edits share one confirmation boundary. Never replay a write:
 * an unreadable, absent or prepared receipt does not prove the worker stopped.
 * Recovery is pinned to the original workspace, principal and runtime session.
 */
export function createArtworkCommandWriter(request: Request, authority: () => string, invalidate: () => void) {
  return async function write<T>(input: Command, decode?: (value: Record<string, unknown>) => T): Promise<T> {
    const command = structuredClone(input), owner = authority()
    const check = () => { if (authority() !== owner) throw new Error(tPlatformRuntime('cmdWorkspaceChanged')) }
    try {
      try {
        const result = await request<unknown>(command)
        check()
        return receipt(result, command, decode)
      } catch (error) {
        if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500 && error.code !== 'COMMIT_UNKNOWN') throw error
        try {
          check()
          const operation = await request<unknown>({ kind: 'getOperation', operationId: command.operationId })
          check()
          if (record(operation) && operation.operationId === command.operationId && operation.kind === command.kind
            && operation.state === 'committed') return receipt(operation.receipt, command, decode)
        } catch { /* Preserve the original identity and uncertainty, not a recovery read error. */ }
        throw new ArtworkMutationUnconfirmedError(command.operationId, command.kind, error)
      }
    } finally {
      invalidate()
    }
  }
}

const key = (id: string | number) => String(id).trim()
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** SQLite BINARY compares UTF-8/scalar order, not JavaScript UTF-16 or locale order. */
export function compareArtworkKeys(a: string | number, b: string | number): number {
  const left = Array.from(key(a)), right = Array.from(key(b))
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = left[i].codePointAt(0)! - right[i].codePointAt(0)!
    if (difference) return difference
  }
  return left.length - right.length
}

export function parseArtworkSearchPage(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new Error(tPlatformRuntime('cmdSearchInvalid'))
  const page = raw as { items: unknown; artworkRevision: unknown; nextCursor: unknown }
  if (!revision(page.artworkRevision) || !(page.nextCursor === null || typeof page.nextCursor === 'string' && page.nextCursor.trim())) {
    throw new Error(tPlatformRuntime('cmdSearchInvalid'))
  }
  return { items: parseArtworkSearchSummaries(page.items), revision: page.artworkRevision, nextCursor: page.nextCursor as string | null }
}

export interface ArtworkRow { id: string | number; body: ArtworkRecord; revision: number; deletedAt: number | null }
interface ArtworkRecentEntry { id: string | number; timestamp: unknown; revision: number }

export function parseArtworkRow(raw: unknown, expectedId: string | number): ArtworkRow | null {
  if (!parseArtworkRecords([{ id: expectedId }]).length) throw new Error(tPlatformRuntime('cmdArtworkIdInvalid'))
  if (raw === null) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(tPlatformRuntime('cmdArtworkRespInvalid'))
  const row = raw as ArtworkRow
  if (!parseArtworkRecords([row]).length || key(row.id) !== key(expectedId) || !revision(row.revision)
    || !(row.deletedAt === null || typeof row.deletedAt === 'number' && Number.isFinite(row.deletedAt))
    || !parseArtworkRecords([row.body]).length || key(row.body.id) !== key(row.id)) throw new Error(tPlatformRuntime('cmdArtworkRespInvalid'))
  return row
}

/** Validate the complete atomic projection before publishing or selecting any rows. */
export function parseArtworkRecentIndex(raw: unknown): ArtworkRecentEntry[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(tPlatformRuntime('cmdRecentIndexInvalid'))
  const result = raw as { items: unknown; revision: unknown }
  if (!Array.isArray(result.items) || !revision(result.revision)) throw new Error(tPlatformRuntime('cmdRecentIndexInvalid'))
  const ids = new Set<string>()
  const parsed: ArtworkRecentEntry[] = []
  for (const rawItem of result.items as unknown[]) {
    const item = parseArtworkRecords([rawItem])[0]
    if (!item || !revision(item.revision) || item.revision > result.revision || ids.has(key(item.id))) {
      throw new Error(tPlatformRuntime('cmdRecentIndexInvalid'))
    }
    ids.add(key(item.id))
    parsed.push({ id: item.id, timestamp: item.timestamp, revision: item.revision })
  }
  return parsed
}
