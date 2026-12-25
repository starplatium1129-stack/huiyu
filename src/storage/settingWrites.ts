import { readonly, shallowRef, type ShallowRef } from 'vue'
import { apiErrorsText } from '@/i18n/apiErrors'
import { profileLocalStorage, writeProfileLocal } from '@/platform/web/profileStorage'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'

type SaveState = 'idle' | 'saving' | 'saved' | 'failed'
type SettingErrorCode = 'settingsQuota' | 'settingsSaveFailed'
type SettingNotice = SettingErrorCode | { key: 'namedSaveFailed'; label: string; appearance: boolean }
interface Feedback { label: string; appearance: boolean; state: ShallowRef<SaveState> }
type SlotEdit = (stored: string) => string | undefined
interface Write {
  edits?: Map<string, SlotEdit>
  key: string
  value: string | null
  error: string
  flight?: Promise<boolean>
  feedback?: Feedback
  notice?: SettingNotice
  timer?: ReturnType<typeof setTimeout>
}

const writes = new Map<string, Write>()
export const settingWriteState = shallowRef({
  pending: false,
  error: '',
  notice: undefined as SettingNotice | undefined,
  profileUnconfirmed: false,
})

function publish() {
  const failed = [...writes.values()].find(write => write.error)
  settingWriteState.value = {
    pending: writes.size > 0,
    error: failed?.error || '',
    notice: failed?.notice,
    profileUnconfirmed: false,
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
      if (write.edits) {
        const stored = profileLocalStorage.getItem(write.key) ?? '{}'
        let value = stored
        for (const edit of write.edits.values()) value = edit(value) ?? value
        if (value === stored) {
          writes.delete(write.key)
          return true
        }
        write.value = value
      }
      await writeProfileLocal(write.key, write.value)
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
        feedback.state.value = 'failed'
        write.error = feedback.label + apiErrorsText('settingsUnsavedDiscardable')
        write.notice = { key: 'namedSaveFailed', label: feedback.label, appearance: feedback.appearance }
      }
      return false
    } finally {
      publish()
    }
  })()
  void write.flight.finally(() => { write.flight = undefined })
  return write.flight
}

export function saveSettingSlot(key: string, slot: string, edit: SlotEdit): Promise<boolean> {
  const previous = writes.get(key)
  if (previous?.value && edit(previous.value) === undefined) {
    return previous.flight ?? Promise.resolve(true)
  }
  const edits = new Map(previous?.edits)
  edits.delete(slot)
  edits.set(slot, edit)
  const write: Write = { key, value: '', error: '', edits }
  writes.set(key, write)
  publish()
  return attempt(write)
}

export function saveSettingValue(key: string, value: string | null): Promise<boolean> {
  const write: Write = { key, value, error: '' }
  writes.set(key, write)
  publish()
  return attempt(write)
}

export function createSettingWriter(key: string, label: string, labelKind?: 'appearance') {
  const feedback: Feedback = { label, appearance: labelKind === 'appearance', state: shallowRef<SaveState>('idle') }
  return {
    state: readonly(feedback.state),
    holdsPreview: () => writes.has(key),
    save(value: string, delay = 0) {
      const previous = writes.get(key)
      clearTimeout(previous?.timer)
      const write: Write = { key, value, error: '', feedback }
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
