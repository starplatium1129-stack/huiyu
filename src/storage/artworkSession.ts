import { withArtworkMutation } from './artworkMutation.ts'
import { apiErrorsText } from '../i18n/apiErrors.ts'

/** A document keeps a shared lease before mounting the app. Destructive orphan
 * cleanup requires the only open document, because sessionStorage drafts cannot
 * be inspected across tabs. This lease is separate from the short library lock:
 * normal reads/writes remain concurrent; never acquire these in reverse order.
 */
const ARTWORK_SESSION_LOCK = 'huiyu-artwork-documents'

function createArtworkSession(locks: LockManager | undefined) {
  let held: { ready: Promise<void>; done: Promise<unknown>; release: () => void } | null = null
  let tail = Promise.resolve()
  let stopVersion = 0

  function start(): Promise<void> {
    if (held) return held.ready
    if (!locks) return Promise.reject(new Error(apiErrorsText('noCrossWindowCleanup')))
    let enter!: () => void, fail!: (error: unknown) => void, release!: () => void
    const ready = new Promise<void>((resolve, reject) => { enter = resolve; fail = reject })
    const released = new Promise<void>(resolve => { release = resolve })
    const entry = { ready, release, done: Promise.resolve() as Promise<unknown> }
    held = entry
    entry.done = Promise.resolve().then(() => locks.request(ARTWORK_SESSION_LOCK, { mode: 'shared' }, async () => {
      enter()
      await released
    })).catch(error => {
      if (held === entry) held = null
      fail(error)
      throw error
    })
    // Rejection is also observed by start()/stop(); never leak a background rejection.
    void entry.done.catch(() => {})
    return ready
  }

  async function releaseLease(): Promise<void> {
    const entry = held
    if (!entry) return
    entry.release()
    try { await entry.done } finally { if (held === entry) held = null }
  }
  async function stop(): Promise<void> { stopVersion++; await releaseLease() }

  function exclusively<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      await start()
      const version = stopVersion
      await releaseLease()
      try {
        return await locks!.request(ARTWORK_SESSION_LOCK, { mode: 'exclusive', ifAvailable: true }, async lock => {
          if (!lock) throw new Error(apiErrorsText('otherWindowUsingGallery'))
          return work()
        })
      } finally { if (stopVersion === version) await start() }
    })
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  return { start, stop, exclusively }
}

let session: ReturnType<typeof createArtworkSession> | undefined
export function assertArtworkCleanupCurrent(): void {}
export function readArtworkCleanupImageReferences(): string[] { return [] }
function current() { return session ??= createArtworkSession(globalThis.navigator?.locks) }
export function startArtworkSession(): Promise<void> { return current().start() }
export function stopArtworkSession(): Promise<void> { return session?.stop() ?? Promise.resolve() }
export function withArtworkCleanup<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return current().exclusively(() => withArtworkMutation(async () => {
    signal?.throwIfAborted()
    return work()
  }))
}

/** Protect the gap between Blob creation and publishing its history/draft ID,
 * including staging in this very document. Unsupported environments cannot run
 * cleanup at all, so temporary result capture may retain its existing fallback.
 */
export async function withArtworkStaging<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks
  return locks ? locks.request(ARTWORK_SESSION_LOCK, { mode: 'shared' }, work) : work()
}
