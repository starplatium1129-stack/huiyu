import { hostApi, offHostEvent, onHostEvent } from './desktop/hostApi'

const observers = new Set<(visible: boolean) => void>()
let visible = true
let disconnect: (() => void) | undefined

function connect() {
  const label = hostApi()?.window.getCurrentWindow().label
  const event = label === 'atelier' || label === 'companion' || label === 'companion-chat'
    ? `aics:${label}-visibility` : undefined
  let hostVisible = true
  visible = !document.hidden
  function update() {
    const next = hostVisible && !document.hidden
    if (next === visible) return
    visible = next
    for (const observer of observers) observer(visible)
  }
  const subscription = event ? onHostEvent<unknown>(event, payload => {
    if (typeof payload === 'boolean') { hostVisible = payload; update() }
  }, 'current-window') : undefined
  document.addEventListener('visibilitychange', update)
  return () => {
    document.removeEventListener('visibilitychange', update)
    if (subscription !== undefined) offHostEvent(subscription)
  }
}

// One-shot hints (for example a delayed hover) should respect a native hide
// without creating a new listener. Ignore stale host state after disconnect.
export function isWindowVisible(): boolean {
  return typeof document !== 'undefined' && !document.hidden && (!disconnect || visible)
}

export function observeWindowVisibility(onChange: (visible: boolean) => void): () => void {
  disconnect ??= connect()
  observers.add(onChange)
  onChange(visible)
  return () => {
    observers.delete(onChange)
    if (!observers.size) { disconnect?.(); disconnect = undefined }
  }
}

/** Expensive visual owners keep warm on brief tab/minimize switches. Never
 * park task observation, persistence or audio behind this UI-only threshold. */
export function observeWindowResourceIdle(onIdle: (idle: boolean) => void, graceMs = 30_000): () => void {
  let idle = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = observeWindowVisibility(shown => {
    clearTimeout(timer)
    if (shown) {
      if (idle) { idle = false; onIdle(false) }
    } else {
      timer = setTimeout(() => { idle = true; onIdle(true) }, graceMs)
    }
  })
  return () => { clearTimeout(timer); stop() }
}
