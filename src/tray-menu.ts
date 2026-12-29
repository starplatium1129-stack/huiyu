import './assets/css/tray-menu.css'

type TrayActionId =
  | 'open_atelier'
  | 'open_chat'
  | 'show_companion'
  | 'open_workspace'
  | 'check_updates'
  | 'quit'

interface TrayMenuItemState {
  id: TrayActionId
  label: string
  group: 'primary' | 'utility' | 'danger'
  emphasis?: 'primary' | 'danger'
  active?: boolean
  badge?: string
  disabled?: boolean
}

interface TrayMenuSnapshot {
  brand: string
  version: string
  menuLabel: string
  locale: string
  dark: boolean
  items: TrayMenuItemState[]
}

interface TauriInternals {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>
}

interface TauriEventModule {
  listen?: <T = unknown>(event: string, handler: (payload: { payload: T }) => void, options?: { target: string }) => Promise<() => void>
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals
    __TAURI__?: {
      core?: { invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T> }
      event?: TauriEventModule
    }
  }
}

const ICONS: Record<TrayActionId, string> = {
  open_atelier:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 0 18h1.2a2.3 2.3 0 0 0 2.3-2.3c0-.6-.24-1.15-.63-1.55a1.9 1.9 0 0 1 1.38-3.2H18a3 3 0 0 0 3-3A7.95 7.95 0 0 0 12 3Z"/><circle cx="7.5" cy="10.5" r="1"/><circle cx="11.5" cy="7.5" r="1"/><circle cx="16" cy="9.5" r="1"/></svg>',
  open_chat:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z"/></svg>',
  show_companion:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 4.5L18.5 9l-4.6 1.5L12 15l-1.9-4.5L5.5 9l4.6-1.5L12 3Z"/><path d="M18.5 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1Z"/></svg>',
  open_workspace:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.4.58l1.32 1.32a2 2 0 0 0 1.41.58H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>',
  check_updates:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
  quit:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v8"/><path d="M17.66 6.34a8 8 0 1 1-11.32 0"/></svg>',
}

const BRAND_MARK_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.6c1.5 2.7 3.7 4.9 6.4 6.4-2.7 1.5-4.9 3.7-6.4 6.4-1.5-2.7-3.7-4.9-6.4-6.4 2.7-1.5 4.9-3.7 6.4-6.4Z"/><circle cx="18.2" cy="17.8" r="2.1"/></svg>'

import { bloodShellHostApi } from './platform/desktop/bloodShellAdapter.ts'

function invokeHost<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const fn = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke ?? bloodShellHostApi()?.core?.invoke
  if (!fn) return Promise.reject(new Error('Desktop IPC unavailable'))
  return fn<T>(cmd, args)
}

const root = document.getElementById('app')
let currentSnapshot: TrayMenuSnapshot | null = null
let activeAction = false

function hideMenu() {
  void invokeHost('tray_menu_hide').catch(() => {})
}

function triggerAction(id: TrayActionId) {
  if (activeAction) return
  activeAction = true
  void invokeHost('tray_menu_action', { action: id })
    .catch(() => {})
    .finally(() => {
      window.setTimeout(() => { activeAction = false }, 120)
    })
}

function createItemButton(item: TrayMenuItemState): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'tray-item'
  button.setAttribute('role', 'menuitem')
  button.dataset.action = item.id
  if (item.emphasis === 'primary') button.classList.add('tray-item--primary')
  if (item.emphasis === 'danger') button.classList.add('tray-item--danger')
  if (item.disabled) button.disabled = true

  const icon = document.createElement('span')
  icon.className = 'tray-icon'
  icon.innerHTML = ICONS[item.id] ?? ''

  const label = document.createElement('span')
  label.className = 'tray-label'
  label.textContent = item.label

  button.append(icon, label)

  if (item.badge) {
    const badge = document.createElement('span')
    badge.className = item.active ? 'tray-badge is-on' : 'tray-badge'
    const dot = document.createElement('span')
    dot.className = 'tray-dot'
    dot.setAttribute('aria-hidden', 'true')
    const text = document.createElement('span')
    text.textContent = item.badge
    badge.append(dot, text)
    button.append(badge)
  }

  button.addEventListener('click', () => {
    if (!button.disabled) triggerAction(item.id)
  })

  return button
}

function render(snapshot: TrayMenuSnapshot, animate = false) {
  currentSnapshot = snapshot
  document.documentElement.lang = snapshot.locale || 'zh-CN'
  document.documentElement.dataset.theme = snapshot.dark ? 'dark' : 'light'

  if (!root) return

  const card = document.createElement('section')
  card.className = animate ? 'tray-card is-entering' : 'tray-card'

  const header = document.createElement('header')
  header.className = 'tray-header'

  const brand = document.createElement('div')
  brand.className = 'tray-brand'

  const mark = document.createElement('span')
  mark.className = 'tray-mark'
  mark.innerHTML = BRAND_MARK_SVG

  const title = document.createElement('span')
  title.className = 'tray-title'
  title.textContent = snapshot.brand

  brand.append(mark, title)

  const version = document.createElement('span')
  version.className = 'tray-version'
  version.textContent = snapshot.version

  header.append(brand, version)

  const menu = document.createElement('div')
  menu.className = 'tray-menu'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', snapshot.menuLabel)

  let lastGroup: TrayMenuItemState['group'] | null = null
  for (const item of snapshot.items) {
    if (lastGroup !== null && lastGroup !== item.group) {
      const divider = document.createElement('div')
      divider.className = 'tray-divider'
      divider.setAttribute('role', 'separator')
      menu.append(divider)
    }
    menu.append(createItemButton(item))
    lastGroup = item.group
  }

  card.append(header, menu)
  root.replaceChildren(card)
}

function replayOpenAnimation() {
  const card = root?.querySelector<HTMLElement>('.tray-card')
  if (!card) return
  card.classList.remove('is-entering')
  void card.offsetWidth
  card.classList.add('is-entering')
}

function focusableItems(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>('.tray-item:not(:disabled)')]
}

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault()
    hideMenu()
    return
  }
  const items = focusableItems()
  if (!items.length) return
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    items[(index + 1 + items.length) % items.length]?.focus()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    items[(index - 1 + items.length) % items.length]?.focus()
  } else if (event.key === 'Home') {
    event.preventDefault()
    items[0]?.focus()
  } else if (event.key === 'End') {
    event.preventDefault()
    items[items.length - 1]?.focus()
  }
})

window.addEventListener('contextmenu', (event) => {
  event.preventDefault()
})

async function refresh(animate = false) {
  try {
    const snapshot = await invokeHost<TrayMenuSnapshot>('tray_menu_state')
    render(snapshot, animate)
  } catch {
    // Host not ready yet; wait for event push.
  }
}

void (async () => {
  const listen = window.__TAURI__?.event?.listen ?? bloodShellHostApi()?.event?.listen
  if (listen) {
    await listen<TrayMenuSnapshot>('aics:tray-menu-state', (event) => {
      if (event.payload) render(event.payload, false)
    }, { target: 'tray-menu' })
    await listen<TrayMenuSnapshot>('aics:tray-menu-open', (event) => {
      activeAction = false
      if (event.payload) render(event.payload, true)
      else if (currentSnapshot) replayOpenAnimation()
    }, { target: 'tray-menu' })
  }
  await refresh(false)
})()
