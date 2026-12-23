import { runtimeFetch } from '@/platform/runtimeUrl'
import { tApiRuntime } from '@/i18n/apiRuntime'

export interface NativeScreenSource {
  id: string
  kind: 'monitor' | 'window'
  title: string
  width: number
  height: number
  primary: boolean
}

export interface NativeScreenFrame {
  width: number
  height: number
  changed: boolean
  luma: string
  sourceTitle: string
  activeWindowTitle?: string
  imageDataUrl?: string
}

export class NativeScreenError extends Error {
  code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'NativeScreenError'
    this.code = code
  }
}

export async function listNativeScreenSources(signal?: AbortSignal): Promise<NativeScreenSource[]> {
  const response = await runtimeFetch('/api/desktop-tools/screen-sources', {
    method: 'GET',
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  })
  const raw: unknown = await response.json()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NativeScreenError(tApiRuntime('screenListInvalid'))
  const value = raw as { ok?: boolean; sources?: unknown; error?: string; output?: string; code?: string }
  if (!response.ok || !value.ok || !Array.isArray(value.sources)) {
    throw new NativeScreenError(value.error || value.output || tApiRuntime('screenListFailed'), value.code)
  }
  return value.sources.filter((item): item is NativeScreenSource => (
    Boolean(item) && typeof item === 'object'
    && typeof (item as NativeScreenSource).id === 'string'
    && ((item as NativeScreenSource).kind === 'monitor' || (item as NativeScreenSource).kind === 'window')
    && typeof (item as NativeScreenSource).title === 'string'
    && typeof (item as NativeScreenSource).width === 'number'
    && typeof (item as NativeScreenSource).height === 'number'
  ))
}

export async function captureNativeScreenFrame(
  options: {
    sourceId?: string
    baselineLuma?: string
    forceImage?: boolean
    maxDim?: number
    quality?: number
  },
  signal?: AbortSignal,
): Promise<NativeScreenFrame> {
  const response = await runtimeFetch('/api/desktop-tools/screen-frame', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    body: JSON.stringify({
      userInitiated: true,
      ...(options.sourceId ? { sourceId: options.sourceId } : {}),
      ...(options.baselineLuma ? { baselineLuma: options.baselineLuma } : {}),
      forceImage: Boolean(options.forceImage),
      ...(options.maxDim ? { maxDim: options.maxDim } : {}),
      ...(options.quality ? { quality: options.quality } : {}),
    }),
  })
  const raw: unknown = await response.json()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NativeScreenError(tApiRuntime('screenFrameInvalid'))
  const value = raw as {
    ok?: boolean
    width?: number
    height?: number
    changed?: boolean
    luma?: string
    sourceTitle?: string
    activeWindowTitle?: string
    imageDataUrl?: string
    error?: string
    output?: string
    code?: string
  }
  if (!response.ok || !value.ok || typeof value.luma !== 'string') {
    throw new NativeScreenError(value.error || value.output || tApiRuntime('screenCaptureFailed'), value.code)
  }
  return {
    width: typeof value.width === 'number' ? value.width : 0,
    height: typeof value.height === 'number' ? value.height : 0,
    changed: value.changed === true,
    luma: value.luma,
    sourceTitle: typeof value.sourceTitle === 'string' ? value.sourceTitle : tApiRuntime('primaryMonitor'),
    ...(typeof value.activeWindowTitle === 'string' && value.activeWindowTitle.trim()
      ? { activeWindowTitle: value.activeWindowTitle.trim() } : {}),
    ...(typeof value.imageDataUrl === 'string' && value.imageDataUrl.startsWith('data:image/')
      ? { imageDataUrl: value.imageDataUrl } : {}),
  }
}
