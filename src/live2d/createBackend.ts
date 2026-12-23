import { getNativeLive2dCapabilities } from '../platform/desktop/nativeLive2d.ts'
import { tLive2dRuntime } from '../i18n/live2dRuntime.ts'
/**
 * 后端工厂与回退逻辑。
 *
 * 选择顺序：
 * 1. 显式请求 native 且桥可用（getNativeLive2dCapabilities()）→ native
 * 2. 显式请求 native 但桥缺失 → 自动回退 browser，并标记 fallback
 * 3. 默认/浏览器请求 → browser
 *
 * 回退信息通过返回值暴露（fallbackReason），useLive2D 把它写进
 * host.dataset 并提示用户当前是浏览器渲染。
 */

import { BROWSER_CAPABILITY, NATIVE_CAPABILITY, type Live2DBackendKind, type Live2DStageBackend } from './types.ts'

function createBrowserLive2DBackend(): Live2DStageBackend {
  return { kind: 'browser', capability: BROWSER_CAPABILITY, async connect(options) {
    const { createBrowserLive2DBackend: create } = await import('./browserBackend.ts')
    options.signal?.throwIfAborted()
    return create().connect(options)
  } }
}

interface BackendSelection {
  backend: Live2DStageBackend
  /** 实际生效的后端 */
  effectiveKind: Live2DBackendKind
  /** 请求 native 但不可用时的回退说明；否则为 null */
  fallbackReason: string | null
}

export function selectLive2DBackend(
  requestedKind: Live2DBackendKind = 'browser',
): BackendSelection {
  if (requestedKind !== 'native') {
    return { backend: createBrowserLive2DBackend(), effectiveKind: 'browser', fallbackReason: null }
  }
  if (getNativeLive2dCapabilities()) {
    const backend: Live2DStageBackend = { kind: 'native', capability: NATIVE_CAPABILITY, async connect(options) {
      const { createNativeLive2DBackend } = await import('./nativeBackend.ts')
      options.signal?.throwIfAborted()
      return createNativeLive2DBackend().connect(options)
    } }
    return { backend, effectiveKind: 'native', fallbackReason: null }
  }
  return {
    backend: createBrowserLive2DBackend(),
    effectiveKind: 'browser',
    fallbackReason: tLive2dRuntime('nativeFallback'),
  }
}
