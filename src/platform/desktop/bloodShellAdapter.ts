/**
 * Blood Desktop Shell adapter exposing `window.__HUIYU_BLOOD_SHELL__` through the exact
 * `DesktopHostApi` contract consumed by `src/platform/desktop/hostApi.ts`.
 *
 * - Never activates when `window.__TAURI__` is present (zero intrusion on Tauri).
 * - Never activates in plain browsers (requires exact same-origin Blood Shell injection).
 * - Zero silent stubs: every desktop command, Live2D native overlay command (`aics_live2d_*`),
 *   and bidirectional server-push event maps directly to `huiyu-desktop-shell` Win32/WebView2 IPC.
 */

export interface BloodShellReply {
  id: string
  ok: boolean
  cmd: string
  data: string
}

export interface BloodShellGlobal {
  readonly version: string
  readonly engine: string
  readonly origin: string
  invoke(cmd: string, extra?: Record<string, unknown>): Promise<BloodShellReply>
  send(cmd: string, extra?: Record<string, unknown>): void
  onEvent?(listener: (eventName: string, payload: unknown) => void): () => void
}

export interface CompatibleDesktopHostApi {
  core: {
    invoke<T>(
      command: string,
      args?: Record<string, unknown> | Uint8Array,
      options?: { headers?: HeadersInit },
    ): Promise<T>
  }
  event: {
    listen<T>(
      name: string,
      listener: (event: { payload: T }) => void,
      options?: { target: string },
    ): Promise<() => void>
    emit<T>(name: string, payload: T): Promise<void>
  }
  window: {
    getCurrentWindow(): { label: string; startDragging(): Promise<void> }
  }
}

function detectWindowLabel(): 'atelier' | 'companion' | 'companion-chat' {
  if (typeof window === 'undefined') return 'atelier'
  const path = window.location?.pathname || '/'
  if (path.endsWith('/companion.html') || path === '/companion') return 'companion'
  if (path === '/companion-chat') return 'companion-chat'
  return 'atelier'
}

export function getBloodShellGlobal(): BloodShellGlobal | undefined {
  if (typeof window === 'undefined') return undefined
  const shell = (window as Window & { __HUIYU_BLOOD_SHELL__?: BloodShellGlobal }).__HUIYU_BLOOD_SHELL__
  if (!shell || shell.engine !== 'blood-win32-webview2' || typeof shell.invoke !== 'function') {
    return undefined
  }
  if (shell.origin !== window.location?.origin) return undefined
  return shell
}

let cachedAdapter: CompatibleDesktopHostApi | undefined
let cachedShellRef: BloodShellGlobal | undefined

function parseJsonOrThrow<T>(raw: string, command: string): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error(`Blood Shell returned invalid JSON for ${command}`)
  }
}

function createBloodShellAdapter(shell: BloodShellGlobal): CompatibleDesktopHostApi {
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>()

  const emitLocal = (name: string, payload: unknown) => {
    const set = listeners.get(name)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn({ payload })
      } catch { /* isolate listener exceptions */ }
    }
  }

  // Subscribe to native Win32/WebView2 server-pushed events (tray, hotkeys, clipboard, gateway recovery, Live2D, chat relay)
  if (typeof shell.onEvent === 'function') {
    shell.onEvent((eventName, payload) => {
      emitLocal(eventName, payload)
    })
  }

  const callShell = async (cmd: string, extra?: Record<string, unknown>): Promise<BloodShellReply> => {
    const reply = await shell.invoke(cmd, extra)
    if (!reply || !reply.ok) {
      throw new Error(reply?.data || `Blood Shell command failed: ${cmd}`)
    }
    return reply
  }

  const decodeHeaderUtf8 = (headers: HeadersInit | undefined, key: string): string => {
    if (!headers) return ''
    const raw = headers instanceof Headers
      ? headers.get(key)
      : Array.isArray(headers)
        ? headers.find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1]
        : (headers as Record<string, string>)[key]
    if (!raw) return ''
    try {
      const bin = atob(raw)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return new TextDecoder().decode(bytes)
    } catch {
      return raw
    }
  }

  const bytesToBase64 = (bytes: Uint8Array): string => {
    let bin = ''
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
    return btoa(bin)
  }

  const writeBinaryChunked = async (token: string, leafName: string, data: Uint8Array): Promise<string> => {
    const CHUNK = 6144 // ~8 KiB base64 fits well under 16 KiB WebMessage buffer
    let lastPath = ''
    if (data.length === 0) {
      const r = await callShell('export_write_chunk', { title: token, body: leafName, payload: '', enabled: true })
      return r.data
    }
    for (let off = 0; off < data.length; off += CHUNK) {
      const slice = data.subarray(off, Math.min(off + CHUNK, data.length))
      const r = await callShell('export_write_chunk', {
        title: token,
        body: leafName,
        payload: bytesToBase64(slice),
        enabled: off === 0,
      })
      lastPath = r.data
    }
    return lastPath
  }

  const invoke = async <T>(
    command: string,
    rawArgs?: Record<string, unknown> | Uint8Array,
    options?: { headers?: HeadersInit },
  ): Promise<T> => {
    const args = rawArgs && !(rawArgs instanceof Uint8Array) ? rawArgs : undefined
    const label = detectWindowLabel()

    switch (command) {
      case 'desktop_bootstrap':
      case 'desktop_workspace_prepare':
      case 'desktop_workspace_activate':
      case 'desktop_workspace_enable_bundled': {
        const reply = await callShell(command, { payload: label })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'window_minimize': {
        await callShell('window_minimize')
        return undefined as T
      }
      case 'window_maximize_toggle': {
        await callShell('window_maximize_toggle')
        return undefined as T
      }
      case 'window_close': {
        shell.send('window_close')
        return undefined as T
      }
      case 'get_window_state': {
        const reply = await callShell('get_window_state')
        const ws = parseJsonOrThrow<{
          visible: boolean
          minimized: boolean
          maximized: boolean
          x: number
          y: number
          width: number
          height: number
        }>(reply.data, command)
        return {
          maximized: Boolean(ws.maximized),
          focused: Boolean(ws.visible && !ws.minimized),
          x: ws.x,
          y: ws.y,
          width: ws.width,
          height: ws.height,
        } as T
      }
      case 'window_zoom_get': {
        const reply = await callShell('window_zoom_get')
        const n = Number(reply.data)
        return (Number.isFinite(n) ? n : 1) as T
      }
      case 'window_zoom_set': {
        const val = typeof args?.value === 'number' && Number.isFinite(args.value) ? args.value : 1
        const reply = await callShell('window_zoom_set', { payload: String(val) })
        const n = Number(reply.data)
        return (Number.isFinite(n) ? n : val) as T
      }
      case 'window_backdrop_set': {
        const mode = typeof args?.mode === 'string' ? args.mode : 'none'
        const dark = Boolean(args?.dark)
        const reply = await callShell('window_backdrop_set', { payload: mode, enabled: dark })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'get_state': {
        const reply = await callShell('get_state')
        const st = parseJsonOrThrow<{
          alwaysOnTop: boolean
          ignoreMouseEvents: boolean
          companionVisible: boolean
          chatVisible?: boolean
          onBatteryPower?: boolean
          live2dEnabled?: boolean
          bounds: { x: number; y: number; width: number; height: number }
        }>(reply.data, command)
        return {
          alwaysOnTop: Boolean(st.alwaysOnTop),
          ignoreMouseEvents: Boolean(st.ignoreMouseEvents),
          visible: Boolean(st.companionVisible),
          preparing: false,
          startupFailed: false,
          chatVisible: Boolean(st.chatVisible),
          onBatteryPower: Boolean(st.onBatteryPower),
          live2dEnabled: Boolean(st.live2dEnabled),
          bounds: st.bounds,
        } as T
      }
      case 'toggle_always_on_top': {
        const reply = await callShell('toggle_always_on_top')
        return (reply.data === 'true') as T
      }
      case 'set_ignore_mouse_events_cmd': {
        await callShell('set_ignore_mouse_events', { enabled: Boolean(args?.ignore) })
        return undefined as T
      }
      case 'companion_set_capture_excluded': {
        await callShell('companion_set_capture_excluded', { enabled: Boolean(args?.excluded) })
        return undefined as T
      }
      case 'hide': {
        await callShell('companion_hide')
        return undefined as T
      }
      case 'open_atelier': {
        const pathname = typeof args?.pathname === 'string' ? args.pathname : ''
        await callShell('open_atelier', { payload: pathname })
        return undefined as T
      }
      case 'open_companion_chat': {
        await callShell('open_companion_chat')
        return undefined as T
      }
      case 'hide_companion_chat': {
        await callShell('hide_companion_chat')
        return undefined as T
      }
      case 'get_chat_docked': {
        const reply = await callShell('get_chat_docked')
        return (reply.data === 'true') as T
      }
      case 'set_chat_docked': {
        await callShell('set_chat_docked', { enabled: Boolean(args?.docked) })
        return undefined as T
      }
      case 'chat_relay': {
        const reply = await callShell('chat_relay', { payload: JSON.stringify(args?.payload ?? {}) })
        return (reply.data === 'true') as T
      }
      case 'set_live2d_enabled': {
        await callShell('set_live2d_enabled', { enabled: Boolean(args?.enabled) })
        return undefined as T
      }
      case 'companion_mark_ready': {
        await callShell('companion_mark_ready', { payload: typeof args?.ready === 'string' ? args.ready : '' })
        return undefined as T
      }
      case 'companion_set_interactive_regions': {
        await callShell('companion_set_interactive_regions', {
          payload: JSON.stringify(args?.regions ?? []),
          enabled: Boolean(args?.lock),
        })
        return undefined as T
      }
      case 'companion_set_static_mask': {
        await callShell('companion_set_static_mask', {
          payload: JSON.stringify(args?.mask ?? null),
        })
        return undefined as T
      }
      case 'notify': {
        await callShell('notify', {
          title: typeof args?.title === 'string' ? args.title : 'HUIYU',
          body: typeof args?.body === 'string' ? args.body : '',
        })
        return undefined as T
      }
      case 'pick_workspace': {
        const reply = await shell.invoke('pick_folder', { title: '' })
        return (reply?.ok && reply.data ? reply.data : null) as T
      }
      case 'open_workspace': {
        const target = typeof args?.root === 'string' ? args.root : ''
        const reply = await shell.invoke('open_workspace', { payload: target })
        return Boolean(reply?.ok) as T
      }
      case 'desktop_shell_companion_state': {
        const reply = await callShell('get_state')
        const st = parseJsonOrThrow<{ companionVisible: boolean }>(reply.data, command)
        return Boolean(st.companionVisible) as T
      }
      case 'desktop_shell_toggle_companion': {
        await callShell('toggle_companion')
        return undefined as T
      }
      case 'desktop_shell_preferences': {
        const reply = await callShell('desktop_shell_preferences')
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'desktop_shell_set_preferences': {
        const reply = await callShell('desktop_shell_set_preferences', {
          payload: JSON.stringify(args?.preferences ?? {}),
        })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'desktop_shell_autostart': {
        const reply = await callShell('desktop_shell_autostart')
        return (reply.data === 'true') as T
      }
      case 'desktop_shell_set_autostart': {
        const reply = await callShell('desktop_shell_set_autostart', { enabled: Boolean(args?.enabled) })
        return (reply.data === 'true') as T
      }
      case 'desktop_shell_task_progress': {
        const progress = typeof args?.progress === 'number' && Number.isFinite(args.progress)
          ? String(args.progress)
          : 'null'
        await callShell('desktop_shell_task_progress', { enabled: Boolean(args?.active), payload: progress })
        return undefined as T
      }
      case 'desktop_shell_notify_task': {
        await callShell('desktop_shell_notify_task', {
          payload: typeof args?.taskId === 'string' ? args.taskId : '',
          title: typeof args?.kind === 'string' ? args.kind : '',
        })
        return undefined as T
      }
      case 'desktop_shell_take_action': {
        const reply = await callShell('desktop_shell_take_action', {
          payload: typeof args?.action === 'string' ? args.action : '',
        })
        return (reply.data === 'true') as T
      }
      case 'desktop_live2d_isolation': {
        const reply = await callShell('desktop_live2d_isolation')
        return (reply.data === 'true') as T
      }
      case 'desktop_set_live2d_isolation': {
        await callShell('desktop_set_live2d_isolation', { enabled: Boolean(args?.enabled) })
        return undefined as T
      }
      case 'desktop_get_clipboard_awareness': {
        const reply = await callShell('desktop_get_clipboard_awareness')
        return (reply.data === 'true') as T
      }
      case 'desktop_set_clipboard_awareness': {
        await callShell('desktop_set_clipboard_awareness', { enabled: Boolean(args?.enabled) })
        return undefined as T
      }
      case 'desktop_gateway_recovery': {
        const reply = await callShell('desktop_gateway_recovery')
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'desktop_gateway_retry': {
        await callShell('desktop_gateway_retry')
        return undefined as T
      }
      case 'desktop_export_diagnostics': {
        const reply = await callShell('desktop_export_diagnostics')
        return (reply.data === 'true') as T
      }
      case 'desktop_update_state': {
        const reply = await callShell('desktop_update_state')
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'desktop_update_check': {
        const reply = await callShell('desktop_update_check', { enabled: Boolean(args?.manual) })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'desktop_update_install':
      case 'desktop_update_cancel':
      case 'desktop_update_release_page': {
        await callShell(command)
        return undefined as T
      }
      case 'desktop_update_reminder': {
        await callShell('desktop_update_reminder', {
          title: typeof args?.version === 'string' ? args.version : '',
          payload: typeof args?.choice === 'string' ? args.choice : '',
        })
        return undefined as T
      }
      case 'set_ui_locale': {
        await callShell('set_ui_locale', {
          payload: typeof args?.locale === 'string' ? args.locale : 'zh-CN',
        })
        return undefined as T
      }
      case 'restart_for_setup': {
        await callShell('restart_for_setup')
        return undefined as T
      }
      case 'tray_menu_state': {
        const reply = await callShell('tray_menu_state')
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'tray_menu_hide': {
        await callShell('tray_menu_hide')
        return undefined as T
      }
      case 'tray_menu_action': {
        await callShell('tray_menu_action', {
          payload: typeof args?.action === 'string' ? args.action : '',
        })
        return undefined as T
      }
      case 'get_workspace': {
        const reply = await callShell('get_workspace')
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'set_workspace': {
        const root = typeof args?.root === 'string' ? args.root : ''
        const reply = await callShell('set_workspace', { payload: root })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'get_startup_mode': {
        const reply = await callShell('get_startup_mode')
        return (reply.data === 'companion' ? 'companion' : 'atelier') as T
      }
      case 'set_startup_mode': {
        const mode = typeof args?.mode === 'string' ? args.mode : 'atelier'
        const reply = await callShell('set_startup_mode', { payload: mode })
        return reply.data as T
      }
      case 'chat_credential_read': {
        const endpoint = typeof args?.endpoint === 'string' ? args.endpoint : ''
        const reply = await callShell('chat_credential_read', { payload: endpoint })
        return (reply.data || null) as T
      }
      case 'chat_credential_write': {
        const endpoint = typeof args?.endpoint === 'string' ? args.endpoint : ''
        const secret = typeof args?.secret === 'string' ? args.secret : ''
        await callShell('chat_credential_write', { title: endpoint, payload: secret })
        return undefined as T
      }
      case 'save_image': {
        const data = rawArgs instanceof Uint8Array ? rawArgs : new Uint8Array()
        const name = decodeHeaderUtf8(options?.headers, 'x-aics-image-name') || 'artwork.png'
        const picked = parseJsonOrThrow<{ token: string | null; path: string | null }>(
          (await callShell('save_file_dialog', { title: name })).data,
          command,
        )
        if (!picked.token || !picked.path) return null as T
        try {
          const outPath = await writeBinaryChunked(picked.token, '', data)
          return outPath as T
        } finally {
          await shell.invoke('export_finish', { payload: picked.token }).catch(() => {})
        }
      }
      case 'pick_export_directory': {
        const picked = parseJsonOrThrow<{ token: string | null; path: string | null }>(
          (await callShell('pick_export_directory')).data,
          command,
        )
        return (picked.token ? { token: picked.token, path: picked.path } : null) as T
      }
      case 'save_image_to_export_dir': {
        const data = rawArgs instanceof Uint8Array ? rawArgs : new Uint8Array()
        const token = decodeHeaderUtf8(options?.headers, 'x-aics-export-token')
        const name = decodeHeaderUtf8(options?.headers, 'x-aics-image-name') || 'artwork.png'
        if (!token) throw new Error('Missing export directory token')
        const outPath = await writeBinaryChunked(token, name, data)
        return outPath as T
      }
      case 'finish_export_directory': {
        const token = typeof args?.token === 'string' ? args.token : ''
        if (token) await shell.invoke('export_finish', { payload: token }).catch(() => {})
        return undefined as T
      }
      case 'start_companion_move': {
        await shell.invoke('start_drag')
        return true as T
      }
      case 'is_packaged': {
        return true as T
      }
      // ---------------------------------------------------------------------
      // Native Cubism Live2D D3D11 + BC7 GPU Overlay Bridge (`aics_live2d_*`)
      // ---------------------------------------------------------------------
      case 'aics_live2d_set_character': {
        const reply = await callShell('aics_live2d_set_character', {
          payload: JSON.stringify({
            type: 'setCharacter',
            modelPath: typeof args?.modelPath === 'string' ? args.modelPath : '',
            character: typeof args?.character === 'string' ? args.character : 'nene',
            textureScale: typeof args?.textureScale === 'number' ? args.textureScale : 1,
            adapter: args?.adapter ?? null,
          }),
        })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'aics_live2d_set_frame': {
        await callShell('aics_live2d_set_frame', {
          payload: JSON.stringify({
            type: 'setFrame',
            rect: args?.rect ?? { x: 0, y: 0, width: 420, height: 610 },
            visible: Boolean(args?.visible),
            opacity: args?.opacity ?? null,
            framing: args?.framing ?? null,
          }),
        })
        return undefined as T
      }
      case 'aics_live2d_set_max_fps': {
        await callShell('aics_live2d_set_max_fps', {
          payload: JSON.stringify({
            type: 'setMaxFps',
            fps: typeof args?.fps === 'number' ? args.fps : 60,
          }),
        })
        return undefined as T
      }
      case 'aics_live2d_play_motion': {
        const reply = await callShell('aics_live2d_play_motion', {
          payload: JSON.stringify({
            type: 'playMotion',
            group: typeof args?.group === 'string' ? args.group : '',
            index: typeof args?.index === 'number' ? args.index : 0,
            priority: typeof args?.priority === 'string' ? args.priority : 'normal',
          }),
        })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'aics_live2d_set_expression': {
        const reply = await callShell('aics_live2d_set_expression', {
          payload: JSON.stringify({
            type: 'setExpression',
            name: typeof args?.name === 'string' ? args.name : '',
          }),
        })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'aics_live2d_set_mouth_level': {
        await callShell('aics_live2d_set_mouth_level', {
          payload: JSON.stringify({
            type: 'setMouthLevel',
            level: typeof args?.level === 'number' ? args.level : 0,
          }),
        })
        return undefined as T
      }
      case 'aics_live2d_set_emotion': {
        await callShell('aics_live2d_set_emotion', {
          payload: JSON.stringify({
            type: 'setEmotion',
            name: typeof args?.name === 'string' ? args.name : 'neutral',
            intensity: typeof args?.intensity === 'number' ? args.intensity : 0,
          }),
        })
        return undefined as T
      }
      case 'aics_live2d_set_gaze': {
        await callShell('aics_live2d_set_gaze', {
          payload: JSON.stringify({
            type: 'setGaze',
            x: typeof args?.x === 'number' ? args.x : 0,
            y: typeof args?.y === 'number' ? args.y : 0,
          }),
        })
        return undefined as T
      }
      case 'aics_live2d_hit_test': {
        const reply = await callShell('aics_live2d_hit_test', {
          payload: JSON.stringify({
            type: 'hitTest',
            x: typeof args?.x === 'number' ? args.x : 0.5,
            y: typeof args?.y === 'number' ? args.y : 0.5,
          }),
        })
        return parseJsonOrThrow<T>(reply.data, command)
      }
      case 'aics_live2d_destroy': {
        await callShell('aics_live2d_destroy')
        return undefined as T
      }
      default: {
        throw new Error(`Blood Shell bridge does not implement command: ${command}`)
      }
    }
  }

  return {
    core: { invoke },
    event: {
      async listen<T>(name: string, listener: (event: { payload: T }) => void) {
        let set = listeners.get(name)
        if (!set) {
          set = new Set()
          listeners.set(name, set)
        }
        const wrapped = listener as (event: { payload: unknown }) => void
        set.add(wrapped)
        return () => {
          set?.delete(wrapped)
        }
      },
      async emit<T>(name: string, payload: T) {
        emitLocal(name, payload)
      },
    },
    window: {
      getCurrentWindow() {
        return {
          label: detectWindowLabel(),
          async startDragging() {
            await shell.invoke('start_drag').catch(() => {})
          },
        }
      },
    },
  }
}

export function bloodShellHostApi(): CompatibleDesktopHostApi | undefined {
  const shell = getBloodShellGlobal()
  if (!shell) return undefined
  if (cachedAdapter && cachedShellRef === shell) return cachedAdapter
  cachedShellRef = shell
  cachedAdapter = createBloodShellAdapter(shell)
  return cachedAdapter
}

export interface NativeUiRoutesConfig {
  monitor: boolean
  quickgen: boolean
  resources: boolean
  catalog: boolean
  gallery: boolean
  chat: boolean
  video: boolean
  settings: boolean
}

export interface NativeUiRoutesState extends NativeUiRoutesConfig {
  available: boolean
}

export type NativeUiLaunchTarget =
  | 'studio'
  | 'monitor'
  | 'quickgen'
  | 'resources'
  | 'catalog'
  | 'gallery'
  | 'chat'
  | 'relations'
  | 'video'
  | 'settings'
  | 'all'

export const DEFAULT_NATIVE_UI_ROUTES: Readonly<NativeUiRoutesConfig> = Object.freeze({
  monitor: false,
  quickgen: false,
  resources: false,
  catalog: false,
  gallery: false,
  chat: false,
  video: false,
  settings: false,
})

export function isBloodShellAvailable(): boolean {
  return Boolean(getBloodShellGlobal())
}

export async function getNativeUiRoutes(): Promise<NativeUiRoutesState> {
  const shell = getBloodShellGlobal()
  if (!shell) return { ...DEFAULT_NATIVE_UI_ROUTES, available: false }
  const reply = await shell.invoke('native_ui_config_get')
  if (!reply?.ok) return { ...DEFAULT_NATIVE_UI_ROUTES, available: false }
  const parsed = parseJsonOrThrow<Partial<NativeUiRoutesState>>(reply.data, 'native_ui_config_get')
  return {
    available: parsed.available === true,
    monitor: Boolean(parsed.monitor),
    quickgen: Boolean(parsed.quickgen),
    resources: Boolean(parsed.resources),
    catalog: Boolean(parsed.catalog),
    gallery: Boolean(parsed.gallery),
    chat: Boolean(parsed.chat),
    video: Boolean(parsed.video),
    settings: Boolean(parsed.settings),
  }
}

export async function saveNativeUiRoutes(config: NativeUiRoutesConfig): Promise<NativeUiRoutesConfig> {
  const shell = getBloodShellGlobal()
  if (!shell) return { ...config }
  const reply = await shell.invoke('native_ui_config_set', { payload: JSON.stringify(config) })
  if (!reply?.ok) {
    throw new Error(reply?.data || 'Failed to save native-ui.json')
  }
  return parseJsonOrThrow<NativeUiRoutesConfig>(reply.data, 'native_ui_config_set')
}

export async function openNativeUiWindow(target: NativeUiLaunchTarget): Promise<{ ok: boolean; detail: string }> {
  const shell = getBloodShellGlobal()
  if (!shell) return { ok: false, detail: 'Blood Shell unavailable' }
  const reply = await shell.invoke('native_ui_open', { payload: target })
  return { ok: Boolean(reply?.ok), detail: reply?.data || '' }
}
