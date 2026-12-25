import { hostApi, waitForStartupListeners } from './hostApi'
import { getDesktopRuntime } from './runtime'
import type { ProfileDomain } from '../../../types/profile'
import { createProfileInvalidationReceiver, makeProfileInvalidation, type ProfileAuthority, type ProfileInvalidation } from './profileInvalidation'

const EVENT = 'huiyu:profile-changed'
let channel: BroadcastChannel | undefined

function authority(): ProfileAuthority | undefined {
  const runtime = getDesktopRuntime(), bootstrap = runtime.bootstrap, session = bootstrap?.runtime?.workspace
  if (runtime.connection !== 'ready' || !bootstrap || !session) return
  const { workspaceId, principalId, runtimeEpoch, generation } = session
  return { workspaceId, principalId, runtimeEpoch, generation, windowId: bootstrap.windowId }
}

/** Invalidation contains identity only; private profile content stays in the runtime.
 * Tauri bridges different app origins. BroadcastChannel handles same-origin windows. */
export function publishProfileChange(domain?: ProfileDomain): void {
  const source = authority()
  if (!source) return
  const signal = makeProfileInvalidation(source, domain)
  try { channel?.postMessage(signal) } catch { /* The host bridge remains available. */ }
  void hostApi()?.event.emit<ProfileInvalidation>(EVENT, signal).catch(error => console.warn('资料更新通知未送达', error))
}

export async function onProfileChange(refresh: (domains?: ProfileDomain[]) => void): Promise<() => void> {
  const receive = createProfileInvalidationReceiver(authority, refresh)
  let local: BroadcastChannel | undefined
  try { if (typeof BroadcastChannel === 'function') local = new BroadcastChannel(EVENT) } catch { /* Use the host bridge. */ }
  channel = local
  let disposed = false
  let unlisten: (() => void) | undefined
  if (local) local.onmessage = event => { if (!disposed) receive(event.data) }
  const registration = (async () => {
    try {
      const remove = await hostApi()?.event.listen<ProfileInvalidation>(EVENT, ({ payload }) => {
        if (!disposed) receive(payload)
      })
      if (disposed) remove?.()
      else unlisten = remove
    } catch (error) { if (!local) console.warn('资料更新通知不可用', error) }
  })()
  if (!await waitForStartupListeners(registration)) {
    void registration.then(() => {
      if (!disposed && unlisten && authority()) refresh()
    })
  }
  return () => {
    disposed = true
    if (channel === local) channel = undefined
    local?.close()
    unlisten?.()
  }
}
