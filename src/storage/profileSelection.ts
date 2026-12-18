import { shallowRef } from 'vue'
import { profileLocalStorage, profileRuntimeActive, profileWriteStatus, subscribeProfileKey } from '../platform/web/profileStorage.ts'
import { saveSettingValue } from './settingWrites'

/** A renderer projection, not a second persistence layer. Read the selected authority
 * on admission, cross-window changes and outbox rollback. Never replay a read as a write. */
export function profileSelection<T>(key: string, decode: (raw: string | null) => T) {
  const value = shallowRef<T>(decode(null))
  let last: string | null | undefined
  function sync() {
    try {
      const raw = !profileRuntimeActive() && profileWriteStatus().blocked ? null : profileLocalStorage.getItem(key)
      if (raw === last) return
      value.value = decode(raw)
      last = raw
    } catch { /* Unreadable records stay intact. Never synthesize a write. */ }
  }
  sync()
  if (typeof window !== 'undefined') {
    const stop = subscribeProfileKey(key, sync)
    // A legacy Web host can finish startup without selecting a runtime port.
    window.addEventListener('huiyu:profile-sync-complete', sync)
    import.meta.hot?.dispose(() => { stop(); window.removeEventListener('huiyu:profile-sync-complete', sync) })
  }
  function select(raw: string | null) {
    if (last === raw || !profileRuntimeActive() && profileWriteStatus().blocked) return
    // The existing writer admits synchronously, and owns retry/unsaved feedback.
    void saveSettingValue(key, raw)
    sync()
  }
  return { value, select }
}
