import { tPlatformRuntime } from '../../i18n/platformRuntime'
import { invokeHost, onHostEvent, offHostEvent } from './hostApi'
import { flushProfileWrites, hasPendingProfileWrites } from '../web/profileStorage'
import { maintenanceParticipants, setMaintenancePhase } from '../maintenanceParticipants'

interface Preparation { requestId: string; deadlineAt: number }
interface Result { requestId: string; state: 'cancelled' | 'blocked'; reason?: string }
interface Acknowledgement { requestId: string; ok: boolean; error?: string }
interface Active { request: Preparation; ack?: Acknowledgement; blocked: boolean }
const INPUT_EVENTS = ['beforeinput', 'input', 'change', 'click', 'dblclick', 'pointerdown', 'mousedown', 'keydown', 'keyup', 'submit', 'paste', 'cut', 'drop', 'wheel']
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

/** Desktop-only controller, loaded after host bootstrap; ordinary Web does not install it. */
export function installDesktopMaintenance(options: { isBusy: () => boolean; waitForSync?: () => Promise<unknown> }): () => void {
  let active: Active | undefined, notice: HTMLElement | undefined, composing = false
  const blockInput = (event: Event) => { if (active) { event.preventDefault(); event.stopImmediatePropagation() } }
  const compositionStart = () => { composing = true }
  const compositionEnd = () => { composing = false }
  function message(text: string) {
    if (!notice) {
      notice = document.createElement('aside')
      notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite')
      notice.dataset.desktopMaintenance = 'true'
      notice.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-content:center;padding:24px;background:var(--bg-surface,#fff);color:var(--text-primary,#14121c);font:inherit;text-align:center;'
      document.body.append(notice)
    }
    notice.textContent = text
  }
  function thaw() { active = undefined; setMaintenancePhase('idle'); notice?.remove(); notice = undefined }
  function guard() {
    if (composing) throw new Error('INPUT_COMPOSING')
    if (options.isBusy()) throw new Error('WINDOW_BUSY')
    if (!document.getElementById('app')?.childElementCount) throw new Error('WINDOW_NOT_READY')
  }
  async function acknowledge(entry: Active, value: Acknowledgement) {
    if (active !== entry || entry.blocked) return
    entry.ack ||= value
    try { await invokeHost('desktop_maintenance_ack', { ...entry.ack }) }
    catch { if (active === entry) message(tPlatformRuntime('mntUnconfirmedCancel')) }
  }
  async function prepare(entry: Active) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (entry.request.deadlineAt <= Date.now()) throw new Error('FLUSH_TIMEOUT')
      await Promise.race([
        (async () => {
          guard()
          await options.waitForSync?.()
          if (active !== entry || entry.blocked) throw new Error('MAINTENANCE_CANCELLED')
          for (const flush of maintenanceParticipants()) {
            if (active !== entry || entry.blocked) throw new Error('MAINTENANCE_CANCELLED')
            await flush()
          }
          await flushProfileWrites()
          guard()
          if (hasPendingProfileWrites()) throw new Error('PERSISTENCE_PENDING')
          if (active !== entry || entry.blocked) throw new Error('MAINTENANCE_CANCELLED')
          setMaintenancePhase('sealed')
        })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('FLUSH_TIMEOUT')), Math.max(0, entry.request.deadlineAt - Date.now())) }),
      ])
      message(tPlatformRuntime('mntWaitingFinish'))
      await acknowledge(entry, { requestId: entry.request.requestId, ok: true })
    } catch (error) {
      if (active !== entry || entry.blocked) return
      const code = error instanceof Error && /^[A-Z_]{1,48}$/.test(error.message) ? error.message : 'SAVE_FAILED'
      message(tPlatformRuntime('mntStillEditing'))
      await acknowledge(entry, { requestId: entry.request.requestId, ok: false, error: code })
    } finally { clearTimeout(timer) }
  }
  const preparation = onHostEvent<Preparation>('aics:maintenance-prepare', request => {
    if (!request || !validId(request.requestId) || !Number.isSafeInteger(request.deadlineAt)) return
    if (active) {
      if (active.request.requestId === request.requestId && active.ack) void acknowledge(active, active.ack)
      return
    }
    active = { request, blocked: false }; setMaintenancePhase('preparing')
    message(tPlatformRuntime('mntSavingEdits'))
    void prepare(active)
  })
  const result = onHostEvent<Result>('aics:maintenance-result', response => {
    if (!active || response?.requestId !== active.request.requestId) return
    if (response.state === 'cancelled' && !active.blocked) thaw()
    else if (response.state === 'blocked') {
      active.blocked = true; setMaintenancePhase('sealed')
      message(tPlatformRuntime('mntPausedExit'))
    }
  })
  for (const event of INPUT_EVENTS) window.addEventListener(event, blockInput, { capture: true, passive: false })
  window.addEventListener('compositionstart', compositionStart, true)
  window.addEventListener('compositionend', compositionEnd, true)
  return () => {
    offHostEvent(preparation); offHostEvent(result)
    for (const event of INPUT_EVENTS) window.removeEventListener(event, blockInput, true)
    window.removeEventListener('compositionstart', compositionStart, true); window.removeEventListener('compositionend', compositionEnd, true)
    thaw()
  }
}
