import { hostApi } from './hostApi.ts'
import type { ShmChannelName } from '../../utils/webviewShmProtocol.ts'
import type { ShmPreviewFrameDescriptor } from './webviewShm.ts'

type ShmModule = typeof import('./webviewShm.ts')

let loaded: ShmModule | null = null
let pending: Promise<ShmModule> | undefined

function hasWebViewBridge(): boolean {
  if (typeof window === 'undefined' || !hostApi()) return false
  const chrome = (window as unknown as {
    chrome?: { webview?: { addEventListener?: unknown; releaseBuffer?: unknown } }
  }).chrome
  const bridge = chrome?.webview
  return Boolean(bridge && typeof bridge.addEventListener === 'function' && typeof bridge.releaseBuffer === 'function')
}

function loadShm(): Promise<ShmModule> {
  if (loaded) return Promise.resolve(loaded)
  return (pending ??= import('./webviewShm.ts').then(mod => {
    loaded = mod
    return mod
  }).catch(error => {
    pending = undefined
    throw error
  }))
}

export function isWebViewShmSupported(): boolean {
  return loaded ? loaded.isWebViewShmSupported() : hasWebViewBridge()
}

export async function readDesktopCatalogSlice(
  url: string,
  signal?: AbortSignal,
): Promise<{ text: string; status: number } | null> {
  if (signal?.aborted || !isWebViewShmSupported()) return null
  try {
    return await (await loadShm()).readDesktopCatalogSlice(url, signal)
  } catch {
    return null
  }
}

export async function readDesktopPreviewFrame(
  path: string,
  version: string,
  sessionToken?: string,
  signal?: AbortSignal,
): Promise<ShmPreviewFrameDescriptor | null> {
  if (signal?.aborted || !isWebViewShmSupported()) return null
  try {
    return await (await loadShm()).readDesktopPreviewFrame(path, version, sessionToken, signal)
  } catch {
    return null
  }
}

export function isLiveShmPreviewToken(url: string): boolean {
  return loaded ? loaded.isLiveShmPreviewToken(url) : false
}

export function dropShmPreviewToken(token: string): void {
  loaded?.dropShmPreviewToken(token)
}

export async function releaseShmChannel(channel?: ShmChannelName): Promise<void> {
  if (!loaded) return
  await loaded.releaseShmChannel(channel)
}

export function releaseShmOnRouteLeave(): void {
  loaded?.releaseShmOnRouteLeave()
}
