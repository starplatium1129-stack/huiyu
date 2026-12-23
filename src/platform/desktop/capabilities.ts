import type { CompanionAlphaMask, CompanionDesktopBridge, CompanionReadyKind, CompanionRect } from '../../types/desktop.d.ts'
import { hostApi, invokeCommand, invokeHost as invoke, onHostEvent as on, offHostEvent as off } from './hostApi.ts'
import { getDesktopWindowRole } from './runtime.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'

function decodeClipboardImage(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || !value.length || value.length > 4 * 1024 * 1024) return
  let binary: string
  try {
    binary = atob(value)
  } catch {
    return
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

const capabilities: CompanionDesktopBridge = {
  readChatCredential: endpoint => invokeCommand('chat_credential_read', { endpoint }),
  writeChatCredential: (endpoint, secret) => invokeCommand('chat_credential_write', { endpoint, secret }),
  startDragging: (request = { kind: 'pointer' }) => invoke<boolean>('start_companion_move', { request }),
  hide: () => { void invoke('hide') },
  openAtelier: (pathname = '/') => { void invoke('open_atelier', { pathname }) },
  openChat: () => invokeCommand('open_companion_chat'),
  hideChatWindow: () => invokeCommand('hide_companion_chat'),
  setChatDocked: docked => invokeCommand('set_chat_docked', { docked }), getChatDocked: () => invokeCommand('get_chat_docked'),
  chatRelay: payload => invoke('chat_relay', { payload }),
  onChatCommand: listener => on('aics:chat-command', listener), offChatCommand: off,
  setIgnoreMouseEvents: ignore => { void invoke('set_ignore_mouse_events_cmd', { ignore }) },
  setLive2dEnabled: enabled => { void invokeCommand('set_live2d_enabled', { enabled }) },
  getState: () => invoke('get_state'), toggleAlwaysOnTop: () => invokeCommand('toggle_always_on_top'),
  getStartupMode: () => invokeCommand('get_startup_mode'),
  setStartupMode: mode => invokeCommand('set_startup_mode', { mode }),
  isPackaged: () => invokeCommand('is_packaged'),
  saveImage: payload => {
    const host = hostApi()
    if (!host) return Promise.reject(new Error(tPlatformCore('desktopUnavailable')))
    const headers: Record<string, string> = {}
    if (payload.name !== undefined) headers['x-aics-image-name'] = btoa(String.fromCharCode(...new TextEncoder().encode(payload.name)))
    return host.core.invoke('save_image', payload.data, { headers })
  },
  pickExportDirectory: () => invoke('pick_export_directory'),
  saveImageToExportDir: payload => {
    const host = hostApi()
    if (!host) return Promise.reject(new Error(tPlatformCore('desktopUnavailable')))
    const encodeHeader = (value: string) => btoa(String.fromCharCode(...new TextEncoder().encode(value)))
    return host.core.invoke('save_image_to_export_dir', payload.data, {
      headers: {
        'x-aics-export-token': encodeHeader(payload.token),
        'x-aics-image-name': encodeHeader(payload.name),
      },
    })
  },
  finishExportDirectory: token => invoke<void>('finish_export_directory', { token }),
  openWorkspace: () => invoke('open_workspace'),
  pickWorkspace: root => invoke('pick_workspace', { root }),
  getWorkspace: () => invoke('get_workspace'), setWorkspace: async root => {
    const result = await invoke<Awaited<ReturnType<CompanionDesktopBridge['setWorkspace']>>>('set_workspace', { root })
    window.dispatchEvent(new Event('huiyu:ai-workspace-changed'))
    return result
  },
  restartForSetup: () => invoke('restart_for_setup'),
  notify: (title, body) => { void invokeCommand('notify', { title, body }) },
  onResume: listener => on('aics:resume', listener), offResume: off,
  onShown: listener => on('aics:shown', listener), offShown: off,
  onVisibilityChanged: listener => on('aics:visibility', listener), offVisibilityChanged: off,
  onWindowBoundsChanged: listener => on('aics:window-bounds', listener), offWindowBoundsChanged: off,
  onPowerModeChanged: listener => on('aics:power-mode', listener), offPowerModeChanged: off,
  onInteractionModeChanged: listener => on('aics:interaction-mode', listener), offInteractionModeChanged: off,
  onClipboardImage: listener => on<unknown>('aics:clipboard-image', value => {
    const bytes = decodeClipboardImage(value)
    if (bytes) listener(bytes)
  }, 'current-window'), offClipboardImage: off,
  onClipboardText: listener => on('aics:clipboard-text', listener, 'current-window'), offClipboardText: off,
  onGlobalMouse: listener => on('aics:global-mouse', listener, 'current-window'), offGlobalMouse: off,
  minimizeWindow: () => invoke('window_minimize'), toggleMaximizeWindow: () => invoke('window_maximize_toggle'),
  closeWindow: () => invoke('window_close'), getWindowState: () => invoke('get_window_state'),
  onMaximizedChanged: listener => on('aics:maximized', listener), offMaximizedChanged: off,
}
export function getDesktopCapabilities(role?: 'companion' | 'companion-chat'): CompanionDesktopBridge | undefined {
  return hostApi() && (!role || getDesktopWindowRole() === role) ? capabilities : undefined
}

type CompanionSignals = {
  prepare: void
  'startup-timeout': void
  'startup-recovered': void
  dismiss: void
  menu: void
  pin: boolean
}

export const companionWindow = {
  markReady: (ready: CompanionReadyKind) => invokeCommand('companion_mark_ready', { ready }),
  setInteractiveRegions: (regions: CompanionRect[], lock: boolean) => invokeCommand('companion_set_interactive_regions', { regions, lock }),
  setStaticMask: (mask: CompanionAlphaMask | null) => invokeCommand('companion_set_static_mask', { mask }),
  setCaptureExcluded: (excluded: boolean) => invoke<void>('companion_set_capture_excluded', { excluded }),
  on<K extends keyof CompanionSignals>(signal: K, listener: (payload: CompanionSignals[K]) => void) {
    const subscription = on<CompanionSignals[K]>(`aics:companion-${signal}`, listener, signal === 'dismiss' ? 'current-window' : undefined)
    return () => off(subscription)
  },
  onChatVisibility(listener: (visible: boolean) => void) {
    const subscription = on<boolean>('aics:chat-visibility', listener)
    return () => off(subscription)
  },
}

let captureExclusionRefs = 0

/** Temporarily exclude the desktop companion windows from screen capture with ref-counting. */
export async function acquireCompanionCaptureExclusion(): Promise<() => void> {
  const role = getDesktopWindowRole()
  if (!hostApi() || (role !== 'companion' && role !== 'companion-chat')) return () => {}
  captureExclusionRefs++
  if (captureExclusionRefs === 1) {
    try {
      await companionWindow.setCaptureExcluded(true)
      // Give DWM one composition frame so the immediate BitBlt sees the excluded state.
      await new Promise(resolve => window.setTimeout(resolve, 36))
    } catch { /* Non-fatal fallback if host command is unavailable. */ }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    captureExclusionRefs = Math.max(0, captureExclusionRefs - 1)
    if (captureExclusionRefs === 0) {
      void companionWindow.setCaptureExcluded(false).catch(() => {})
    }
  }
}
export function onDesktopNavigate(listener: (path: string) => void): () => void {
  const id = on<string>('aics:navigate', path => { if (getDesktopWindowRole() === 'atelier' && /^\/(?:[a-zA-Z0-9-]+(?:\?[a-zA-Z0-9_.%=&+~-]{1,4096})?)?$/.test(path)) listener(path) })
  return () => off(id)
}
