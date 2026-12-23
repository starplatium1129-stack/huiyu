import { CHAT_ARCHIVE_KV_KEY, type collectLiveLocalSettings } from '../utils/storageKeys.ts'
import { apiErrorsText } from '../i18n/apiErrors.ts'

/** One lock for the library across tabs, including compensating image operations.
 * Do not nest this lock or fall back to a tab-local queue: that would silently lose writes.
 * KV transactions still commit related records atomically inside this lock.
 */
export async function withArtworkMutation<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks
  if (!locks) throw new Error(apiErrorsText('noCrossWindowSave'))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    return await locks.request('huiyu-artwork-library', { signal: controller.signal }, async () => {
      clearTimeout(timer)
      return work()
    })
  } catch (error) {
    if (controller.signal.aborted) throw new Error(apiErrorsText('otherWindowOrganizing'))
    throw error
  } finally { clearTimeout(timer) }
}

/** Conservatively protect every stored image ID mentioned by persisted drafts, projects or trash. */
export function collectImageReferences(values: unknown[]): Set<string> {
  const references = new Set<string>()
  const visit = (value: unknown) => {
    if (typeof value === 'string') references.add(value)
    else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') Object.values(value).forEach(visit)
  }
  values.forEach(visit)
  return references
}

/** Load only during cleanup, retaining the caller's lock and source guard. */
export async function readBrowserImageReferences(storage: Parameters<typeof collectLiveLocalSettings>[0], session: Pick<Storage, 'getItem'>, check: () => void): Promise<unknown[]> {
  check()
  const [reader, { kvGet }, { withChatArchiveMutation }] = await Promise.all([
    import('../utils/localImageReferences.ts'), import('../platform/web/kvStore.ts'), import('./chatArchiveRepository.ts'),
  ])
  check()
  // Chat trim/restore can move references between live storage and IndexedDB.
  // Read both while holding the archive lock, in the same order as backup restore.
  return withChatArchiveMutation(async () => {
    check()
    const archive = await kvGet(CHAT_ARCHIVE_KV_KEY)
    check()
    // Keep raw archive refs, including records not shown by the current UI.
    if (archive !== null && (typeof archive !== 'object' || Array.isArray(archive)
      || !('archived' in archive) || !archive.archived || typeof archive.archived !== 'object' || Array.isArray(archive.archived))) {
      throw new Error(apiErrorsText('archiveUnverifiedStopCleanup'))
    }
    return [...reader.readLocalImageReferences(storage), ...reader.readSessionImageReferences(session), archive]
  })
}
