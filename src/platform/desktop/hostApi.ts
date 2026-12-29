import type { DesktopCommands } from '../../../types/runtime.generated'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import { bloodShellHostApi } from './bloodShellAdapter.ts'

/** Exact bundled application origins; a hostname substring never grants access. */
const NATIVE_DESKTOP_ORIGINS: readonly string[] = Object.freeze([
  'http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost', 'https://huiyu.localhost',
])
export function isNativeDesktopOrigin(origin: unknown): origin is string {
  return NATIVE_DESKTOP_ORIGINS.includes(origin as string)
}

interface DesktopHostApi {
  core: { invoke<T>(command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers?: HeadersInit }): Promise<T> }
  event: {
    listen<T>(name: string, listener: (event: { payload: T }) => void, options?: { target: string }): Promise<() => void>
    emit<T>(name: string, payload: T): Promise<void>
  }
  window: { getCurrentWindow(): { label: string; startDragging(): Promise<void> } }
}
const eventUnavailable = () => Promise.reject(new Error(tPlatformCore('desktopEventUnavailable')))
const unavailableEvents: DesktopHostApi['event'] = { listen: eventUnavailable, emit: eventUnavailable }
export function hostApi(): DesktopHostApi | undefined {
  if (typeof window === 'undefined') return undefined
  const host = (window as Window & { __TAURI__?: DesktopHostApi }).__TAURI__
  // No event bridge is a failed subscription, not proof that this is a web
  // window. Keep the real invocation channel and require the same handshake.
  if (host) return !host.event ? { core: host.core, window: host.window, event: unavailableEvents } : host
  return bloodShellHostApi()
}
/** Synchronous host identity is available even before the workspace handshake. */
export function isDesktopHost(): boolean {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || Boolean(hostApi()) || isNativeDesktopOrigin(window.location?.origin))
}
// Kept private to desktop adapters; application consumers import named capabilities.
export function invokeHost<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const host = hostApi()
  return host ? (args === undefined ? host.core.invoke<T>(command) : host.core.invoke<T>(command, args)) : Promise.reject(new Error(tPlatformCore('desktopUnavailable')))
}

export const invokeCommand: <K extends keyof DesktopCommands>(
  command: K, ...params: DesktopCommands[K]['params']
) => Promise<DesktopCommands[K]['result']> = invokeHost

/** Subscribe before taking the first snapshot in the normal case. A host that
 * never acknowledges a listener must not keep the workspace on its skeleton. */
export async function waitForStartupListeners(registration: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      registration.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1000) }),
    ])
  } finally { clearTimeout(timer) }
}

let nextId = 0
const subscriptions = new Map<number, { cancelled: boolean; remove?: () => void }>()
export function onHostEvent<T>(name: string, listener: (payload: T) => void, scope?: 'current-window'): number {
  const id = ++nextId
  const entry: { cancelled: boolean; remove?: () => void } = { cancelled: false }
  subscriptions.set(id, entry)
  const host = hostApi()
  const options = host && scope === 'current-window' ? { target: host.window.getCurrentWindow().label } : undefined
  void host?.event.listen<T>(name, event => { if (!entry.cancelled) listener(event.payload) }, options).then(remove => {
    if (entry.cancelled) remove(); else entry.remove = remove
  }).catch(() => subscriptions.delete(id))
  return id
}
export function offHostEvent(id: number): void {
  const entry = subscriptions.get(id)
  if (entry) { entry.cancelled = true; entry.remove?.(); subscriptions.delete(id) }
}

const recoveryPhases = ['starting', 'ready', 'reconnecting', 'failed'] as const
export interface GatewayRecovery {
  revision: number
  phase: typeof recoveryPhases[number]
  reason: string
}

export function getDesktopRecovery() {
  const host = hostApi()
  if (!host || host.window.getCurrentWindow().label !== 'atelier') return null
  return {
    retryGateway: () => invokeHost<void>('desktop_gateway_retry'),
    exportDiagnostics: () => invokeHost<boolean>('desktop_export_diagnostics'),
    getRendererIsolation: () => invokeHost<boolean>('desktop_live2d_isolation'),
    setRendererIsolation: (enabled: boolean) => invokeHost<void>('desktop_set_live2d_isolation', { enabled }),
    getClipboardAwareness: () => invokeHost<boolean>('desktop_get_clipboard_awareness'),
    setClipboardAwareness: (enabled: boolean) => invokeHost<void>('desktop_set_clipboard_awareness', { enabled }),
    observeGateway(listener: (state: GatewayRecovery) => void) {
      let current = -1, disposed = false
      const accept = (raw: unknown) => {
        const value = raw as Partial<GatewayRecovery> | undefined
        if (disposed || !value || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision)
          || value.revision <= current || !value.phase || !recoveryPhases.includes(value.phase) || typeof value.reason !== 'string') return
        current = value.revision
        listener({ revision: value.revision, phase: value.phase, reason: value.reason })
      }
      let unlisten: (() => void) | undefined
      const ready = host.event.listen<unknown>('aics:gateway-recovery', event => accept(event.payload), { target: 'atelier' }).then(async remove => {
        if (disposed) { remove(); return }
        unlisten = remove
        accept(await invokeHost<unknown>('desktop_gateway_recovery'))
      })
      return { ready, dispose() { disposed = true; unlisten?.() } }
    },
  }
}

/**
 * 运行环境判定 —— 本机直连语义的唯一来源。
 *
 * 「本机」= localhost / 127.0.0.1 / [::1] 直连（非隧道分享链接）。
 * 消费方：成人内容传输层授权（useChatConversation → /api/desktop-tools）、
 * 访客引导、场景页成人内容默认值。此前该判断以内联正则/数组形式散落 4 处，
 * 现统一到这里。
 */

const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]', 'tauri.localhost'] as const

export function isLocalStudioHost(hostname?: string): boolean {
  if (hostname === undefined) {
    if (typeof window === 'undefined') return false
    if (isNativeDesktopOrigin(window.location.origin)) return true
    if (!['http:', 'https:', 'tauri:'].includes(window.location.protocol)) return false
    hostname = window.location.hostname
  }
  // 桌面桥对象和包含 tauri 的公网域名都不能授予本机权限。
  // Windows WebView 使用 http(s)://tauri.localhost，其他桌面端使用 tauri://localhost。
  return (LOCAL_HOSTNAMES as readonly string[]).includes(hostname.toLowerCase())
}
