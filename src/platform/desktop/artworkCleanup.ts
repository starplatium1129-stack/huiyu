import { nextTick } from 'vue'
import { tPlatformRuntime } from '../../i18n/platformRuntime'
import { installArtworkCleanupCoordinator, startArtworkSession, stopArtworkSession } from '../../storage/artworkSession'
import { collectImageReferences } from '../../storage/artworkMutation'
import { readSessionImageReferences } from '../../utils/localImageReferences'
import { maintenanceFrozen, maintenanceParticipants, setArtworkCleanupPhase } from '../maintenanceParticipants'
import { flushProfileWrites, hasPendingProfileWrites, hasProfileRecoveryData, profileDraftStorage } from '../web/profileStorage'
import { assertMigrationWritable } from '../web/migrationBarrier'
import { getDesktopRuntime, onDesktopRuntime } from './runtime'

const CHANNEL = 'huiyu:desktop-artwork-cleanup:v1'
const REGISTRY = 'huiyu:desktop-artwork-document:'
const COORDINATOR = 'huiyu:desktop-artwork-cleanup'
const INPUT_EVENTS = ['beforeinput', 'input', 'change', 'click', 'dblclick', 'pointerdown', 'mousedown', 'keydown', 'keyup', 'submit', 'paste', 'cut', 'drop', 'wheel']
type Message = { type: 'pause' | 'ack' | 'resume'; requestId: string; scope: string; participant?: string; references?: string[]; error?: string; deadlineAt?: number }
type Paused = { request: Message; timer: ReturnType<typeof setTimeout>; stopping?: Promise<void>; restoring?: Promise<void> }
const busyMessage = tPlatformRuntime('dcOtherWindowEditing')
type Options = { isBusy: () => boolean; waitForSync?: () => Promise<unknown> }
function identity() {
  const state = getDesktopRuntime(), bootstrap = state.bootstrap
  if (state.connection !== 'ready' || !bootstrap?.runtime || bootstrap.runtime.workspace?.domains.includes('artwork')) return null
  const scope = [bootstrap.sourceProfileId, bootstrap.sourceOrigin, bootstrap.runtime.runtimeEpoch].map(encodeURIComponent).join(':')
  return { scope, role: bootstrap.windowRole }
}

/** Legacy desktop origins still share IndexedDB with the host's hidden
 * companion documents. Pause only verified sibling roles, then retain the
 * original exclusive lock: foreign documents and in-flight staging still veto. */
export async function installDesktopArtworkCleanup(options: Options): Promise<() => void> {
  if (!navigator.locks || typeof BroadcastChannel === 'undefined') return () => {}
  let current: { identity: NonNullable<ReturnType<typeof identity>>; stop: (rejoin?: boolean) => Promise<void> } | undefined
  let disposed = false, pending = Promise.resolve()
  // The first handshake can fail, and a restarted runtime has a new scope.
  // Retire the old coordinator fully before publishing its replacement.
  const sync = () => {
    pending = pending.catch(() => {}).then(async () => {
      const selected = disposed ? null : identity()
      if (current && selected?.scope === current.identity.scope && selected.role === current.identity.role) return
      if (current) { await current.stop(!disposed); current = undefined }
      const next = disposed ? null : identity()
      if (next) current = { identity: next, stop: await installScope(next, options) }
    })
    void pending.catch(() => {})
  }
  const removeRuntime = onDesktopRuntime(sync)
  try { await pending } catch (error) { disposed = true; removeRuntime(); throw error }
  return () => {
    disposed = true; removeRuntime()
    void current?.stop(false).catch(() => {})
    sync()
  }
}

async function installScope(selected: NonNullable<ReturnType<typeof identity>>, options: Options): Promise<(rejoin?: boolean) => Promise<void>> {
  const locks = navigator.locks
  const channel = new BroadcastChannel(CHANNEL)
  const participant = `${REGISTRY}${selected.scope}:${selected.role}:${crypto.randomUUID()}`
  let releaseRegistry!: () => void, enterRegistry!: () => void, failRegistry!: (error: unknown) => void
  const registered = new Promise<void>((resolve, reject) => { enterRegistry = resolve; failRegistry = reject })
  const registryLease = new Promise<void>(resolve => { releaseRegistry = resolve })
  const registry = locks.request(participant, async () => { enterRegistry(); await registryLease })
  void registry.catch(failRegistry)
  let paused: Paused | undefined, disposed = false, composing = false
  let cancelCleanup: (() => void) | undefined
  let activeRequest: string | undefined
  const activeJobs = new Set<Promise<unknown>>()
  let rejoinOnStop = true, stopping: Promise<void> | undefined
  const blockInput = (event: Event) => { if (paused || activeRequest) { event.preventDefault(); event.stopImmediatePropagation() } }
  const compositionStart = () => { composing = true }, compositionEnd = () => { composing = false }
  function check() {
    const current = identity()
    if (current?.scope !== selected!.scope || current.role !== selected!.role || disposed) throw new Error(tPlatformRuntime('dcDesktopConnChanged'))
  }
  function guard() {
    check(); assertMigrationWritable()
    if (composing || options.isBusy() || hasProfileRecoveryData() || !document.getElementById('app')?.childElementCount) throw new Error(busyMessage)
    for (const dialog of document.querySelectorAll('dialog[open], [role="dialog"]:not([aria-hidden="true"])')) {
      if (dialog.getClientRects().length && dialog.querySelector('input:not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly]), [contenteditable="true"]')) throw new Error(busyMessage)
    }
  }
  async function flushWindow(activeGuard: () => void) {
    activeGuard(); await options.waitForSync?.()
    for (let pass = 0; pass < 2; pass++) {
      await nextTick(); activeGuard()
      for (const flush of maintenanceParticipants()) { activeGuard(); await flush() }
    }
    await nextTick(); activeGuard(); await flushProfileWrites(); activeGuard()
    if (hasPendingProfileWrites() || !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))) throw new Error(busyMessage)
  }
  async function resume(entry: Paused) {
    if (paused !== entry) return
    if (entry.restoring) return entry.restoring
    clearTimeout(entry.timer)
    // Rejoin before allowing input. If the requester already holds exclusive
    // cleanup access, even a timeout cannot reopen writes until it releases it.
    entry.restoring = (async () => {
      await entry.stopping
      if (!disposed || rejoinOnStop) await startArtworkSession()
      if (paused === entry) { paused = undefined; setArtworkCleanupPhase('idle') }
    })()
    return entry.restoring
  }
  async function pause(request: Message) {
    if (selected!.role === 'atelier') return
    if (paused || maintenanceFrozen()) {
      channel.postMessage({ type: 'ack', requestId: request.requestId, scope: selected!.scope, participant, error: busyMessage } satisfies Message)
      return
    }
    if (!Number.isSafeInteger(request.deadlineAt) || request.deadlineAt! <= Date.now() || request.deadlineAt! > Date.now() + 10_000) return
    const entry: Paused = { request, timer: setTimeout(() => { void resume(entry).catch(() => {}) }, request.deadlineAt! - Date.now()) }
    paused = entry; setArtworkCleanupPhase('preparing')
    const activeGuard = () => {
      if (paused !== entry || entry.restoring) throw new Error(busyMessage)
      guard()
    }
    try {
      await flushWindow(activeGuard)
      const references = [...collectImageReferences(readSessionImageReferences(profileDraftStorage))]
      setArtworkCleanupPhase('sealed')
      entry.stopping = stopArtworkSession()
      await entry.stopping
      if (paused !== entry || entry.restoring) return
      channel.postMessage({ type: 'ack', requestId: request.requestId, scope: selected!.scope, participant, references } satisfies Message)
    } catch {
      if (!disposed) channel.postMessage({ type: 'ack', requestId: request.requestId, scope: selected!.scope, participant, error: busyMessage } satisfies Message)
      await resume(entry)
    }
  }
  channel.addEventListener('message', event => {
    const message = event.data as Message
    if (!message || message.scope !== selected!.scope || typeof message.requestId !== 'string' || !/^[\w-]{36}$/.test(message.requestId)) return
    if (message.type === 'pause') void pause(message).catch(() => {})
    else if (message.type === 'resume' && paused?.request.requestId === message.requestId) void resume(paused).catch(() => {})
  })
  const removeCoordinator = selected.role === 'atelier' ? installArtworkCleanupCoordinator(async (work, signal) => {
    check(); signal?.throwIfAborted()
    if (maintenanceFrozen()) throw new Error(busyMessage)
    const job = locks.request(COORDINATOR, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error(busyMessage)
      check(); signal?.throwIfAborted()
      setArtworkCleanupPhase('preparing')
      const requestId = crypto.randomUUID(), epoch = new AbortController()
      activeRequest = requestId
      cancelCleanup = () => epoch.abort(new Error(tPlatformRuntime('dcCleanupCancelled')))
      const combined = signal ? AbortSignal.any([signal, epoch.signal]) : epoch.signal
      const removeRuntime = onDesktopRuntime(() => { if (identity()?.scope !== selected.scope) epoch.abort(new Error(tPlatformRuntime('dcDesktopConnChanged'))) })
      const references = new Set<string>()
      try {
        const held = await locks.query(), prefix = REGISTRY + selected.scope + ':'
        const expected = new Set((held.held ?? []).map(info => info.name ?? '').filter(name => name.startsWith(prefix)
          && /^(companion|companion-chat):[\w-]{36}$/.test(name.slice(prefix.length))))
        if (expected.size) await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => finish(new Error(busyMessage)), 5000)
            const abort = () => finish(combined.reason)
            function finish(error?: unknown) {
              clearTimeout(timer); channel.removeEventListener('message', onAck); combined.removeEventListener('abort', abort)
              if (error) reject(error); else resolve()
            }
            const onAck = (event: MessageEvent<Message>) => {
              const ack = event.data
              if (ack?.type !== 'ack' || ack.requestId !== requestId || ack.scope !== selected.scope || !expected.has(ack.participant ?? '')) return
              if (ack.error || !Array.isArray(ack.references) || ack.references.some(value => typeof value !== 'string')) { finish(new Error(busyMessage)); return }
              ack.references.forEach(value => references.add(value)); expected.delete(ack.participant!)
              if (!expected.size) finish()
            }
            channel.addEventListener('message', onAck); combined.addEventListener('abort', abort, { once: true })
            if (combined.aborted) { abort(); return }
            channel.postMessage({ type: 'pause', requestId, scope: selected.scope, deadlineAt: Date.now() + 5000 } satisfies Message)
          })
        // Only preparation may be abandoned. Actual destructive work must keep
        // its leases until it settles, even after cancellation or reconnecting.
        let rejectPreparation!: (error: unknown) => void
        const cancelled = new Promise<never>((_, reject) => { rejectPreparation = reject })
        const abortPreparation = () => rejectPreparation(combined.reason)
        const timer = setTimeout(() => epoch.abort(new Error(busyMessage)), 5000)
        combined.addEventListener('abort', abortPreparation, { once: true })
        try {
          combined.throwIfAborted()
          await Promise.race([flushWindow(() => { check(); combined.throwIfAborted(); guard() }), cancelled])
        } finally { clearTimeout(timer); combined.removeEventListener('abort', abortPreparation) }
        setArtworkCleanupPhase('sealed')
        return await work([...references], combined)
      } finally {
        removeRuntime(); cancelCleanup = undefined; activeRequest = undefined; setArtworkCleanupPhase('idle')
        channel.postMessage({ type: 'resume', requestId, scope: selected.scope } satisfies Message)
      }
    })
    activeJobs.add(job)
    try { return await job } finally { activeJobs.delete(job) }
  }) : () => {}
  const removeRuntime = onDesktopRuntime(() => { if (paused && identity()?.scope !== selected.scope) void resume(paused).catch(() => {}) })
  for (const event of INPUT_EVENTS) window.addEventListener(event, blockInput, { capture: true, passive: false })
  window.addEventListener('compositionstart', compositionStart, true); window.addEventListener('compositionend', compositionEnd, true)
  function stop(rejoin = true): Promise<void> {
    if (!rejoin) rejoinOnStop = false
    if (stopping) return stopping
    rejoinOnStop = rejoin; disposed = true; cancelCleanup?.(); removeCoordinator(); removeRuntime()
    stopping = (async () => {
      // A replacement must not thaw a sibling before its shared lease returns,
      // or overlap a deletion still finishing under the previous coordinator.
      await Promise.allSettled([...activeJobs])
      if (paused) await resume(paused)
      releaseRegistry()
      for (const event of INPUT_EVENTS) window.removeEventListener(event, blockInput, true)
      window.removeEventListener('compositionstart', compositionStart, true); window.removeEventListener('compositionend', compositionEnd, true)
      await registry.catch(() => {}); channel.close()
    })()
    return stopping
  }
  try { await registered } catch (error) { await stop(); throw error }
  return stop
}
