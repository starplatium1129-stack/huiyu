import { readonly, shallowRef, type ShallowRef } from 'vue'
import { apiErrorsText } from '@/i18n/apiErrors'
import { getRejectedSettingDiscard, profileLocalStorage, writeProfileLocal, type ProfileWriteReceipt } from '@/platform/web/profileStorage'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { isDefinitiveProfileWriteRejection } from '@/platform/desktop/profileQueryCache'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'

type SaveState = 'idle' | 'saving' | 'saved' | 'failed' | 'unconfirmed'
type SettingErrorCode = 'settingsWorkspace' | 'settingsWorkspaceChanged' | 'settingsQuota' | 'settingsSaveFailed'
type SettingNotice = SettingErrorCode | { key: 'namedSaveFailed' | 'namedSaveUnconfirmed'; label: string; appearance: boolean }
interface Feedback { label: string; appearance: boolean; state: ShallowRef<SaveState> }
type SlotEdit = (stored: string) => string | undefined
interface Write {
  edits?: Map<string, SlotEdit>
  key: string; value: string | null; owner: string; receipt?: ProfileWriteReceipt; error: string; flight?: Promise<boolean>
  feedback?: Feedback; notice?: SettingNotice; timer?: ReturnType<typeof setTimeout>
}
const writes = new Map<string, Write>()
export const settingWriteState = shallowRef({ pending: false, error: '', notice: undefined as SettingNotice | undefined, profileUnconfirmed: false })
function owner() {
  const bootstrap = getDesktopRuntime().bootstrap, workspace = bootstrap?.runtime?.workspace
  return JSON.stringify([location.origin, bootstrap?.sourceProfileId, workspace?.workspaceId, workspace?.principalId])
}
function publish() {
  const failed = [...writes.values()].find(write => write.error)
  settingWriteState.value = {
    pending: writes.size > 0, error: failed?.error || '', notice: failed?.notice,
    profileUnconfirmed: failed?.feedback?.state.value === 'unconfirmed',
  }
}
function attempt(write: Write): Promise<boolean> {
  if (writes.get(write.key) !== write) return Promise.resolve(false)
  if (write.flight) return write.flight
  clearTimeout(write.timer)
  write.timer = undefined
  const feedback = write.feedback
  write.notice = undefined
  if (feedback) feedback.state.value = 'saving'
  write.flight = (async () => {
    try {
      if (owner() !== write.owner) { write.notice = 'settingsWorkspace'; throw new Error(apiErrorsText('settingsOtherWorkspace')) }
      if (!write.receipt && write.edits) {
        // Rebase only edits that never reached storage. Another window may
        // have saved other models since a synchronous failure.
        const stored = profileLocalStorage.getItem(write.key) ?? '{}'
        let value = stored
        for (const edit of write.edits.values()) value = edit(value) ?? value
        if (value === stored) {
          writes.delete(write.key)
          return true
        }
        write.value = value
      }
      // A final rejection retired the operation. Only that case permits a new
      // submission; disconnected writes must resume their original identity.
      if (!write.receipt || getRejectedSettingDiscard(write.receipt)) write.receipt = writeProfileLocal(write.key, write.value)
      // A synchronous browser write flushed on beforeunload needs no prompt.
      if (!feedback || write.receipt.state !== 'confirmed') await write.receipt.confirm()
      if (owner() !== write.owner) { write.notice = 'settingsWorkspaceChanged'; throw new Error(apiErrorsText('settingsWorkspaceChanged')) }
      if (writes.get(write.key) === write) {
        writes.delete(write.key)
        if (feedback) feedback.state.value = 'saved'
      }
      return true
    } catch (error) {
      const quota = Boolean(write.edits && error instanceof DOMException && error.name === 'QuotaExceededError')
      if (quota) write.notice = 'settingsQuota'
      else if (!(error instanceof Error)) write.notice = 'settingsSaveFailed'
      write.error = quota
        ? apiErrorsText('settingsStorageFull')
        : error instanceof Error ? error.message : apiErrorsText('settingsUnsavedRetry')
      if (feedback && writes.get(write.key) === write) {
        const failed = !write.receipt || getRejectedSettingDiscard(write.receipt)
        feedback.state.value = failed ? 'failed' : 'unconfirmed'
        if (owner() === write.owner) {
          write.error = feedback.label + (failed ? apiErrorsText('settingsUnsavedDiscardable') : apiErrorsText('settingsSaveUnconfirmed'))
          write.notice = { key: failed ? 'namedSaveFailed' : 'namedSaveUnconfirmed', label: feedback.label, appearance: feedback.appearance }
        }
      }
      return false
    } finally { publish() }
  })()
  void write.flight.finally(() => { write.flight = undefined })
  return write.flight
}
// Keep one immutable edit per model/sampler, with the latest selection last.
// Once admitted, an operation is retried through its receipt, never rebuilt.
export function saveSettingSlot(key: string, slot: string, edit: SlotEdit): Promise<boolean> {
  const previous = writes.get(key)
  const identity = owner()
  if (previous && previous.owner !== identity) return Promise.resolve(false)
  if (previous?.value && edit(previous.value) === undefined) {
    return previous.flight ?? Promise.resolve(previous.receipt?.state === 'confirmed')
  }
  const edits = new Map(previous?.receipt ? undefined : previous?.edits)
  edits.delete(slot)
  edits.set(slot, edit)
  const write: Write = { key, value: '', owner: identity, error: '', edits }
  writes.set(key, write); publish()
  return attempt(write)
}

/** Preferences update immediately; the returned result confirms durable storage. */
export function saveSettingValue(key: string, value: string | null): Promise<boolean> {
  const write: Write = { key, value, owner: owner(), error: '' }
  writes.set(key, write); publish()
  return attempt(write)
}
// Opt-in per-setting feedback shares the same retry, maintenance and unload
// guards as other preferences, including edits staged during slider input.
export function createSettingWriter(key: string, label: string, labelKind?: 'appearance') {
  const feedback: Feedback = { label, appearance: labelKind === 'appearance', state: shallowRef<SaveState>('idle') }
  return {
    state: readonly(feedback.state),
    holdsPreview: () => writes.get(key)?.owner === owner(),
    save(value: string, delay = 0) {
      const previous = writes.get(key)
      clearTimeout(previous?.timer)
      const write: Write = { key, value, owner: owner(), error: '', feedback }
      writes.set(key, write)
      feedback.state.value = 'saving'
      if (previous?.timer === undefined) publish()
      if (delay) write.timer = setTimeout(() => { void attempt(write) }, delay)
      else void attempt(write)
    },
    retry() {
      const write = writes.get(key)
      if (write) void attempt(write)
    },
    discard() {
      const write = writes.get(key)
      if (!write || write.flight || feedback.state.value !== 'failed') return
      if (write.receipt) {
        const discard = getRejectedSettingDiscard(write.receipt)
        if (!discard) return
        discard()
      }
      writes.delete(key)
      feedback.state.value = 'idle'
      publish()
    },
  }
}
export async function retrySettingWrites(): Promise<boolean> {
  for (const write of [...writes.values()]) if (!await attempt(write)) return false
  return !writes.size
}
// Capture exactly the failed selection, not any later edit of this key.
// Only a definitive rejection retired the operation; an unknown response
// must reuse its original receipt for both local and global retries.
export function prepareSettingRetry(key: string, value: string) {
  const write = writes.get(key)
  if (!write || write.value !== value || !write.error) return
  return {
    reconcile(): 'saved' | 'unconfirmed' | 'failed' {
      if (write.owner !== owner()) return 'unconfirmed'
      if (!writes.has(key) && write.receipt?.state === 'confirmed') return 'saved'
      if (writes.get(key) === write && isDefinitiveProfileWriteRejection(write.receipt?.error)) write.receipt = undefined
      return write.receipt ? 'unconfirmed' : 'failed'
    },
    retry: () => writes.get(key) === write ? attempt(write) : Promise.resolve(false),
  }
}
registerMaintenanceParticipant(async () => {
  if (!await retrySettingWrites()) throw new Error(apiErrorsText('settingsSaveFirst'))
})
function flushStaged() {
  for (const write of writes.values()) if (write.timer !== undefined) void attempt(write)
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushStaged)
  window.addEventListener('beforeunload', event => {
    flushStaged()
    if (writes.size) { event.preventDefault(); event.returnValue = '' }
  })
}
