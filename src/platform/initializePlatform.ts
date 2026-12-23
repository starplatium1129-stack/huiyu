import { readAtelierBoot } from './desktop/bootVisuals'
import { tPlatformCore } from '../i18n/platformCore'
import { configureArtworkRepository } from '@/storage/artworkRepository'
import { assertMigrationAuthority, hasPendingArtworkSource, initializeMigrationParticipant, retireWebArtworkWrites } from './web/migrationBarrier'
import { activateProfileStorage, hasPendingProfileWrites, hasProfileRecoveryData, profileRuntimeActive, profileWriteStatus, refreshProfileStorage, setProfileConnectionBlocked, setProfileLegacyImportIncomplete } from './web/profileStorage'
import { createProfilePort } from './desktop/profilePort'
import { workspaceRequest } from '@/api/workspace'
import { getDesktopRuntime, getDesktopWindowRole, initializeDesktopRuntime, onDesktopRuntime, refreshDesktopRuntime } from './desktop/runtime'
import { isDesktopHost, isNativeDesktopOrigin } from './desktop/hostApi'
import { onProfileChange } from './desktop/profileChanges'
import type { ProfileDomain } from '../../types/profile'
import { artworkCleanupFrozen, consumeTaskReloadApproval, maintenanceFrozen, windowTasksBusy } from './maintenanceParticipants'

export { isDesktopHost }

// Capture display hints separately from the authoritative bootstrap. Calling this
// never configures a runtime URL, opens storage, or unblocks an operation.
export function readPlatformPresentation() { return readAtelierBoot() }

// A ready gateway may already belong to B while the profile cache is still A.
// Consumers showing a snapshot can check the same fence as the desktop sync.
let ownsDesktopSnapshot = () => false
export function profileSnapshotIsCurrent() {
  return !isDesktopHost() || ownsDesktopSnapshot()
}

export async function initializePlatform(): Promise<{ stop: () => void; afterMount: () => Promise<void> }> {
  let alive = true
  let stopRuntime = () => {}, stopConnection = () => {}, stopMaintenance = () => {}, stopArtworkCleanup = () => {}
  let stopChanges = () => {}, stopImports = () => {}
  let deferredDesktop: (() => Promise<void>) | undefined
  // Browser startup needs only its own adapter; resolve the native adapter before
  // selecting it so a desktop handshake failure still cannot enable IDB writes.
  const desktopHost = isDesktopHost()
  if (desktopHost) setProfileConnectionBlocked(true)
  // Tauri's synchronous window label is the same identity as bootstrap.windowId.
  // Join the migration barrier before requesting the single authority snapshot.
  try { initializeMigrationParticipant({ windowId: getDesktopWindowRole(), isBusy: () => windowTasksBusy() || hasPendingProfileWrites() }) }
  catch (error) { console.warn('跨窗口迁移当前不可用', error) }
  const desktopRuntime = desktopHost ? initializeDesktopRuntime() : undefined
  if (desktopRuntime) stopRuntime = desktopRuntime.stop
  const createDesktopArtworkRepository = desktopHost
    ? (await import('./desktop/artworkRepository')).createDesktopArtworkRepository : null
  if (createDesktopArtworkRepository) {
    // While identity is unknown, every artwork call goes to a disconnected
    // desktop adapter. A failed handshake never authorizes writes to old IDB.
    configureArtworkRepository(createDesktopArtworkRepository())
    let selected = '', webSelected = false, syncing = Promise.resolve(), syncedAuthority = '', syncedEpoch = '', syncQueued = false
    const authorityKey = () => {
      const bootstrap = getDesktopRuntime().bootstrap, session = bootstrap?.runtime?.workspace
      return JSON.stringify([bootstrap?.sourceProfileId, bootstrap?.sourceOrigin, session?.workspaceId, session?.principalId, session?.generation, session?.activeMigrationId, session?.domains])
    }
    const profileEpoch = () => getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch ?? ''
    ownsDesktopSnapshot = () => {
      const { connection, bootstrap } = getDesktopRuntime()
      return alive && connection === 'ready' && !profileWriteStatus().blocked
        && syncedAuthority === authorityKey() && syncedEpoch === profileEpoch()
        && (!profileRuntimeActive() || bootstrap?.runtime?.workspace?.domains.includes('draft') === true)
    }
    const sync = async (domains: ProfileDomain[]) => {
      if (!alive || maintenanceFrozen()) return
      const state = getDesktopRuntime(), session = state.bootstrap?.runtime?.workspace, authority = authorityKey()
      if (state.connection !== 'ready') { setProfileConnectionBlocked(true); return }
      if (session?.domains.includes('artwork')) {
        if (!selected) { configureArtworkRepository(createDesktopArtworkRepository()); retireWebArtworkWrites() }
        selected = session.workspaceId
      } else if (!selected && !webSelected && !isNativeDesktopOrigin(location.origin)) {
        const { createWebArtworkRepository } = await import('./web/artworkRepository')
        configureArtworkRepository(createWebArtworkRepository())
        webSelected = true
      }
      if (session && ['settings', 'chat', 'draft'].every(domain => session.domains.includes(domain as 'settings' | 'chat' | 'draft'))) {
        if (!profileRuntimeActive() || syncedAuthority !== authority) {
          const { windowId, sourceOrigin } = state.bootstrap!
          const check = () => {
            if (!alive || getDesktopRuntime().connection !== 'ready' || authorityKey() !== authority)
              throw new Error(tPlatformCore('initSourceChanged'))
          }
          const attached = profileRuntimeActive()
          if (attached && hasPendingProfileWrites()) throw new Error(tPlatformCore('initPendingWrites'))
          if (!attached && sourceOrigin === location.origin) {
            try {
              const { bootstrapLegacyProfile } = await import('./desktop/profileLegacyBootstrap')
              setProfileLegacyImportIncomplete((await bootstrapLegacyProfile(globalThis.localStorage, workspaceRequest, check)).length > 0)
            } catch { setProfileLegacyImportIncomplete(true) }
          }
          check()
          await activateProfileStorage(createProfilePort(command => { check(); return workspaceRequest(command) }, profileEpoch), windowId)
        } else { setProfileConnectionBlocked(false); await refreshProfileStorage(domains) }
      } else if (!profileRuntimeActive() && !isNativeDesktopOrigin(location.origin)) setProfileConnectionBlocked(false)
      syncedAuthority = authority; syncedEpoch = profileEpoch()
      if (alive && !profileWriteStatus().blocked) window.dispatchEvent(new Event('huiyu:profile-sync-complete'))
      return state
    }
    const failure = () => { setProfileConnectionBlocked(true); window.dispatchEvent(new CustomEvent('huiyu:profile-write-error', { detail: tPlatformCore('initNotConnected') })) }
    let syncFailure: unknown
    const pendingDomains = new Set<ProfileDomain>()
    const queueSync = (domains: ProfileDomain[] = ['settings', 'chat', 'draft']) => {
      if (!alive) return
      for (const domain of domains) pendingDomains.add(domain)
      if (syncQueued) return
      syncQueued = true
      syncing = syncing.then(async () => {
        const domains = [...pendingDomains]; pendingDomains.clear()
        syncQueued = false; syncFailure = undefined; await sync(domains)
      }).catch(error => { syncFailure = error; failure() })
    }
    ;[stopChanges] = await Promise.all([onProfileChange(queueSync), desktopRuntime?.ready])
    queueSync()
    await syncing
    let connected = getDesktopRuntime().connection === 'ready'
    stopConnection = onDesktopRuntime(state => {
      if (state.connection !== 'ready') { connected = false; setProfileConnectionBlocked(true); return }
      // Token renewal changes the transport credentials, not profile content.
      if (!connected || syncedAuthority !== authorityKey() || syncedEpoch !== profileEpoch()) queueSync()
      connected = true
    })
    initializeMigrationParticipant({ reconcileAuthority: async target => {
      if (!alive || maintenanceFrozen()) throw new Error(tPlatformCore('initMaintenanceWindow'))
      await refreshDesktopRuntime()
      assertMigrationAuthority(getDesktopRuntime(), target)
      queueSync()
      await syncing
      if (syncFailure) throw syncFailure
      if (!alive || maintenanceFrozen() || syncedAuthority !== authorityKey()) throw new Error(tPlatformCore('initAdapterNotSynced'))
      assertMigrationAuthority(getDesktopRuntime(), target)
    } })
    deferredDesktop = async () => {
      const [{ installDesktopMaintenance }, { installDesktopArtworkCleanup }] = await Promise.all([
        import('./desktop/maintenance'), import('./desktop/artworkCleanup'),
      ])
      if (!alive) return
      stopMaintenance = installDesktopMaintenance({ isBusy: () => windowTasksBusy() || artworkCleanupFrozen(), waitForSync: () => syncing })
      const stop = await installDesktopArtworkCleanup({ isBusy: windowTasksBusy, waitForSync: () => syncing })
      if (alive) stopArtworkCleanup = stop
      else stop()
    }
  }
  const preventLoss = (event: BeforeUnloadEvent) => {
    const approved = consumeTaskReloadApproval(event)
    if (hasPendingProfileWrites() || hasProfileRecoveryData() || hasPendingArtworkSource() && !approved) { event.preventDefault(); event.returnValue = '' }
  }
  window.addEventListener('beforeunload', preventLoss)
  return {
    afterMount: async () => {
      await Promise.all([
        deferredDesktop?.(),
        import('../utils/desktopImport').then(({ initializeLocalImageImports }) => { if (alive) stopImports = initializeLocalImageImports() }),
      ])
    },
    stop: () => { alive = false; stopImports(); stopArtworkCleanup(); stopMaintenance(); stopChanges(); stopConnection(); stopRuntime(); window.removeEventListener('beforeunload', preventLoss) },
  }
}
