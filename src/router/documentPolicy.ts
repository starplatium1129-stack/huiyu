const LIVE2D_PATHS = new Set(['/chat', '/companion'])
const UNIFIED_DESKTOP_ORIGINS = new Set([
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
  'https://huiyu.localhost',
])

function documentPolicy(path: string): string {
  const normalized = path.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/'
  if (LIVE2D_PATHS.has(normalized)) return 'live2d-voice'
  return normalized === '/companion-chat' ? 'voice' : 'standard'
}

/**
 * Bundled Tauri windows and the desktop-managed local gateway both serve one
 * unified CSP/microphone policy across atelier routes, so SPA navigation into
 * and out of /chat never needs a full document reload.
 */
export function hasUnifiedDocumentPolicy(): boolean {
  if (import.meta.env.MODE === 'desktop') return true
  if (typeof window === 'undefined') return false
  const host = window as Window & { __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown }
  return Boolean(host.__TAURI_INTERNALS__ || host.__TAURI__) || UNIFIED_DESKTOP_ORIGINS.has(window.location.origin)
}

/** CSP and microphone policy belong to the document, not sessionStorage or the SPA URL. */
export function needsDocumentReload(fromPath: string, toPath: string): boolean {
  return documentPolicy(fromPath) !== documentPolicy(toPath)
}
