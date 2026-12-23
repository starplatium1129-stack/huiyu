import { mediaStatusApi } from '@/api/generationApi'
import { getDesktopRuntime, onDesktopRuntime } from '@/platform/desktop/runtime'
import { selectLive2DBackend } from '@/live2d/createBackend'
import { compileAdapterProfile, ENTRANCE_MAX_MS, LEAVE_PLAY_MS } from '@/live2d/adapterProfile'
import {
  live2DTextureScale,
  NATIVE_RENDER_STOPPED,
  normalizeLive2DQuality,
  type Live2DBackendKind,
  type Live2DModelHandle,
  type Live2DStageSession,
} from '@/live2d/types'
import {
  isRecord,
  isStageHidden,
  prefersReducedMotion,
  readLive2DCatalog,
  type Live2DCtx,
  type Live2DModelInfo,
  type Live2DStatus,
} from '@/composables/live2d/context'
import { normalizeCompanionOutfit } from '@/utils/companionRegistry'
import { resolveCompanionAvatar } from '@/utils/companionAvatarProfiles'
import { tComposablesLive2d } from '@/i18n/composablesLive2d'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isCatchable(value: unknown): value is { catch(handler: (error: unknown) => void): unknown } {
  return isRecord(value) && typeof value.catch === 'function'
}

/** The catalog belongs to one runtime, independently of a rendered model session. */
function createLifecycleCatalog(
  ctx: Live2DCtx,
  recover: () => Promise<void>,
  failed: (detail: string) => void,
  releaseRuntime: () => void,
) {
  let pending: Promise<boolean> | null = null
  let request: AbortController | null = null
  let unsubscribe: (() => void) | undefined
  let revision = 0
  function invalidate() {
    revision++
    ctx.catalog = null
    request?.abort(); request = null; pending = null
  }
  function load(): Promise<boolean> {
    if (ctx.catalog) return Promise.resolve(true)
    if (pending) return pending
    const controller = new AbortController()
    request = controller
    pending = (async () => {
      try {
        const catalog = readLive2DCatalog(await mediaStatusApi.getLive2DStatus({ signal: controller.signal }))
        if (ctx.destroyed.value || controller.signal.aborted || request !== controller) return false
        ctx.catalog = catalog
        ctx.extension.value = catalog.live2dExtension ?? null
        return true
      } catch (error) {
        if (!ctx.destroyed.value && !controller.signal.aborted) failed(errorMessage(error))
        return false
      } finally { if (request === controller) { request = null; pending = null } }
    })()
    return pending
  }
  function listen() {
    if (unsubscribe) return
    const identity = (state: ReturnType<typeof getDesktopRuntime>) => {
      const runtime = state.bootstrap?.runtime
      return `${runtime?.origin || ''}:${runtime?.runtimeEpoch || ''}`
    }
    let previous = getDesktopRuntime()
    unsubscribe = onDesktopRuntime(state => {
      const changed = identity(state) !== identity(previous)
        || previous.connection === 'ready' && state.connection !== 'ready'
      const reconnected = state.connection === 'ready' && previous.connection !== 'ready'
      previous = state
      if (ctx.destroyed.value) return
      if (changed) {
        invalidate(); releaseRuntime()
        failed(tComposablesLive2d('connectionChanged'))
      }
      if (state.connection !== 'ready' || !changed && !reconnected || ctx.catalog) return
      const current = revision
      // A ready event may race the failed initial request. Settle that request
      // first, then recover once; periodic bootstrap refreshes do not retry it.
      void (pending ?? Promise.resolve()).then(() => {
        if (current === revision && getDesktopRuntime().connection === 'ready' && !ctx.catalog) return recover()
      })
    })
  }
  function destroy() { invalidate(); unsubscribe?.(); unsubscribe = undefined }
  function modelInfo(char: string) {
    const info = ctx.catalog?.models?.[char]
    const registered = resolveCompanionAvatar(char)
    return info && registered ? { ...info, modelUrl: registered.avatar.modelPath } : null
  }
  return { load, invalidate, listen, destroy, modelInfo }
}

interface ConnectOptions {
  ctx: Live2DCtx
  char: string
  info: Live2DModelInfo
  signal: AbortSignal
  preferOptimizedBrowserModel: boolean
}

/** Starts one backend connection without adding an extra promise hop. */
function connectSession(options: ConnectOptions): Promise<Live2DStageSession> {
  const { ctx, char, info, signal, preferOptimizedBrowserModel } = options
  if (!ctx.backend) throw new Error('Live2D backend is not initialized')
  return ctx.backend.connect({
    signal,
    selector: ctx.hostSelector,
    modelUrl: preferOptimizedBrowserModel && ctx.quality.value !== 'original'
      ? `/api/live2d-model/${char}/${ctx.quality.value}`
      : info.modelUrl,
    textureScale: live2DTextureScale(ctx.quality.value),
    canvasWidth: info.canvas?.width || 420,
    canvasHeight: info.canvas?.height || 610,
    character: char,
    adapter: ctx.adapter || undefined,
  })
}

interface BrowserFallbackOptions extends ConnectOptions {
  error: unknown
  isCurrent: () => boolean
  selectAdapter: (char: string, backendKind?: 'browser' | 'native') => boolean
  fallback: (text: string, detail: string) => void
}

/** Performs the one authoritative native→browser retry after a native connect failure. */
async function recoverBrowserAfterNativeFailure(options: BrowserFallbackOptions): Promise<Live2DStageSession | null> {
  const { ctx, char, error, isCurrent, selectAdapter, fallback } = options
  if (!isCurrent()) return null
  const message = errorMessage(error)
  if (ctx.backendKind.value !== 'native' || ctx.backend?.kind !== 'native') {
    fallback(tComposablesLive2d('initFailed'), message)
    return null
  }

  const selection = selectLive2DBackend('browser')
  ctx.backend = selection.backend
  ctx.backendKind.value = 'browser'
  if (!selectAdapter(char, 'browser')) {
    fallback(tComposablesLive2d('adaptFailed'), tComposablesLive2d('profileNoBrowserFallback'))
    return null
  }
  ctx.backendFallback.value = tComposablesLive2d('nativeFallbackReason', { message })
  if (ctx.hostEl) ctx.hostEl.dataset.backend = 'browser-fallback'
  console.warn('[live2d]', ctx.backendFallback.value)

  try {
    return await connectSession({ ...options, preferOptimizedBrowserModel: true })
  } catch (browserError) {
    if (isCurrent()) fallback(tComposablesLive2d('initFailed'), errorMessage(browserError))
    return null
  }
}

/** Owns the browser-side entrance-motion retry loop and its cancellable timer. */
function createEntranceController(ctx: Live2DCtx, getGeneration: () => number) {
  let timer = 0

  function cancel() {
    clearTimeout(timer)
    timer = 0
  }

  function play() {
    cancel()
    if (prefersReducedMotion() || !ctx.model) return
    const motionFn = ctx.model.motion
    const generation = getGeneration()
    if (typeof motionFn !== 'function') return
    // Native backends own entrance playback; this loop is browser-only.
    const entranceGroup = ctx.adapter?.entranceGroup
    if (!entranceGroup || !(ctx.model.hasMotionGroup?.(entranceGroup) ?? false)) return

    let attempts = 0
    const tryStart = () => {
      if (attempts++ > 40 || generation !== getGeneration() || !ctx.enabled.value || ctx.destroyed.value || !ctx.model) return
      const result = motionFn.call(ctx.model, entranceGroup, undefined, 2)
      const started = isCatchable(result)
        ? result.then((value: unknown) => value === true).catch(() => false)
        : Promise.resolve(result === true)
      void started.then((ok: boolean) => {
        if (generation !== getGeneration() || !ctx.enabled.value || ctx.destroyed.value) return
        if (ok) {
          ctx.entranceUntil = performance.now() + ENTRANCE_MAX_MS
          return
        }
        timer = window.setTimeout(tryStart, 250)
      })
    }
    tryStart()
  }

  return { play, cancel }
}

function createStageVisibility(ctx: Live2DCtx, controllers: {
  layoutFit: { layout(): void }
  emotionClock: { start(): void; stop(): void }
  interactions: { stopAudio(): void }
}, recover: () => Promise<void>) {
  let removeMotionListener: (() => void) | undefined

  function observeSize() {
    if (!ctx.hostEl) return
    if ('ResizeObserver' in window && !ctx.resizeObserver) {
      ctx.resizeObserver = new ResizeObserver(() => controllers.layoutFit.layout()); ctx.resizeObserver.observe(ctx.hostEl)
    } else {
      window.addEventListener('resize', (ctx.onResize = () => controllers.layoutFit.layout()))
    }
  }

  function bindVisibility() {
    if (ctx.visibilityHandler) return
    ctx.visibilityHandler = syncPause
    document.addEventListener('visibilitychange', ctx.visibilityHandler)
    ctx.motionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
    ctx.motionPreferenceHandler = syncPause
    const media = ctx.motionQuery
    if (typeof media?.addEventListener === 'function') {
      media.addEventListener('change', syncPause); removeMotionListener = () => media.removeEventListener('change', syncPause)
    } else if (typeof media?.addListener === 'function') {
      media.addListener(syncPause); removeMotionListener = () => media.removeListener(syncPause)
    }
    window.addEventListener('atelier:motion-preference', syncPause)
  }

  function resumeRendering(refreshLayout = true) {
    if (!ctx.session || isStageHidden(ctx) || prefersReducedMotion()) return
    if (refreshLayout) controllers.layoutFit.layout()
    if (ctx.session.capability.parameterOverride === false && !ctx.nativeOverlayReady) return
    ctx.session.setPaused(false)
    controllers.emotionClock.start()
  }

  function syncPause() {
    if (!ctx.session) { void recover(); return }
    // 减少动态效果：渲染一帧把立绘摆正，然后停住，不做待机循环
    const waitingForNativeBounds = ctx.session?.capability.parameterOverride === false && !ctx.nativeOverlayReady
    const shouldPause = isStageHidden(ctx) || prefersReducedMotion() || waitingForNativeBounds
    if (ctx.session.kind === 'browser' && ctx.ready.value && ctx.model?.visible
      && prefersReducedMotion() && !isStageHidden(ctx)) ctx.session.setPaused(true, true)
    else ctx.session.setPaused(shouldPause)
    if (shouldPause) {
      controllers.emotionClock.stop()
      if (ctx.frames.gaze) window.cancelAnimationFrame(ctx.frames.gaze)
      ctx.frames.gaze = 0
      ctx.lastParamFrame = 0
      if (isStageHidden(ctx)) controllers.interactions.stopAudio()
    }
    else controllers.emotionClock.start()
  }

  function dispose() {
    ctx.resizeObserver?.disconnect()
    if (ctx.onResize) window.removeEventListener('resize', ctx.onResize)
    if (ctx.visibilityHandler) { document.removeEventListener('visibilitychange', ctx.visibilityHandler); ctx.visibilityHandler = null }
    removeMotionListener?.(); removeMotionListener = undefined
    window.removeEventListener('atelier:motion-preference', syncPause)
    ctx.motionQuery = null; ctx.motionPreferenceHandler = null
  }
  return { observeSize, bindVisibility, resumeRendering, syncPause, dispose }
}

function bindStageContextEvents(ctx: Live2DCtx, fallback: (text: string, detail: string) => void, retry: () => void) {
  if (!ctx.hostEl) return
  const cvs = ctx.session?.canvasElement?.() as HTMLCanvasElement | null
  if (!cvs || cvs.dataset.contextEvents === '1') return
  cvs.dataset.contextEvents = '1'
  cvs.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    // 销毁/卸载阶段（disable、角色切换）移除 canvas 也会触发该事件，
    // 此时模型已经下线，不能再用"图形上下文已暂停"覆盖退出提示。
    if (!ctx.ready.value || !ctx.model) return
    fallback(tComposablesLive2d('contextLost'), 'WebGL context lost')
  })
  cvs.addEventListener('webglcontextrestored', () => retry())
}

/**
 * 生命周期域（拆分 Step 7 自 useLive2D.ts 原样搬出）：
 * init / load / enable / disable / retry / recover / setOutfit / setPaused /
 * destroyRuntime / destroy。
 * destroyRuntime 是全库唯一权威复位点——按冻结顺序（Pixi-first）清理
 * 4 个域的 timer、3 个 rAF 循环、适配器、参数表、DOM 类与 session/model，
 * 各子模块严禁自带清理副本。lifecycleToken 竞态卫兵语义不变，存于 ctx。
 */
export function createLifecycleController(
  ctx: Live2DCtx,
  controllers: {
    pointerGaze: { bind(): void }
    emotionClock: { start(): void; stop(): void }
    layoutFit: { fit(): void; layout(): void; scheduleNativeLayout(reset?: boolean): void; resetWindowBounds(): void }
    interactions: { bind(): void; stopAudio(): void }
    parameterFrame: { bindMouthOverride(): void }
  },
  hooks: {
    setState: (state: Live2DStatus['state'], text: string, detail?: string, retryable?: boolean) => void
  },
) {
  const setState = hooks.setState
  const desktopHidden = () => ctx.desktopVisible === false
  const { observeSize, bindVisibility, resumeRendering, syncPause, dispose: disposeVisibility } = createStageVisibility(ctx, controllers, recover)
  /**
   * 原生渲染线程停止（GPU 设备丢失 / swapchain 不可恢复）后的自动重试。
   * 桌宠是长期挂机场景，渲染挂掉时不应只留一个"点我重试"的按钮等人来点；
   * 这里退避重试最多 3 次（1.2s / 2.4s / 3.6s），成功（模型重新加载完成）后
   * 计数归零。超过上限则停在 retryable 状态交回用户，避免无效循环。
   */
  const NATIVE_STOPPED_RETRY_LIMIT = 3
  let nativeStoppedRetries = 0
  let nativeRetryTimer = 0
  let runtimeGeneration = 0
  let outfitRequest = 0
  const entrance = createEntranceController(ctx, () => runtimeGeneration)
  let finishPendingLoad: ((value: boolean) => void) | null = null
  let pendingConnection: AbortController | null = null
  let pendingNativeConnection: Promise<void> | null = null
  let loadingCharacter: string | null = null
  let requestedBackendKind: Live2DBackendKind = 'browser'
  const catalog = createLifecycleCatalog(ctx, recover, detail => fallback(tComposablesLive2d('notReady'), detail), destroyRuntime)
  function useBackend(kind: Live2DBackendKind, fallback?: string) {
    const selection = selectLive2DBackend(kind)
    ctx.backend = selection.backend
    ctx.backendKind.value = selection.effectiveKind
    ctx.backendFallback.value = fallback || selection.fallbackReason
    if (ctx.hostEl) ctx.hostEl.dataset.backend = ctx.backendFallback.value ? 'browser-fallback' : selection.effectiveKind
  }
  function selectAdapter(char: string, backendKind = ctx.backendKind.value): boolean {
    const resolved = resolveCompanionAvatar(char)
    if (!resolved) {
      ctx.adapter = null
      ctx.adapterReport.value = null
      return false
    }
    if (backendKind === 'native' && !resolved.profile.backendCompatibility.includes('native')
      && resolved.profile.backendCompatibility.includes('browser')) {
      destroyRuntime()
      useBackend('browser', tComposablesLive2d('useBrowserBackend'))
      backendKind = ctx.backendKind.value
    }
    const compiled = compileAdapterProfile(resolved.profile, backendKind)
    ctx.adapterReport.value = compiled.ok ? compiled.adapter.report : compiled.report
    ctx.adapter = compiled.ok ? compiled.adapter : null
    return compiled.ok
  }
  function scheduleNativeStoppedRetry() {
    if (ctx.destroyed.value || !ctx.enabled.value) return
    if (nativeRetryTimer) return
    if (nativeStoppedRetries >= NATIVE_STOPPED_RETRY_LIMIT) return
    nativeStoppedRetries += 1
    const delay = 1200 * nativeStoppedRetries
    nativeRetryTimer = window.setTimeout(() => {
      nativeRetryTimer = 0
      if (ctx.destroyed.value || !ctx.enabled.value || ctx.ready.value) return
      void retry()
    }, delay)
  }

  async function init(
    char: string,
    host: HTMLElement,
    stage: HTMLElement,
    options: { autoLoad?: boolean; outfit?: string; backendKind?: Live2DBackendKind } = {},
  ) {
    ctx.hostEl = host; ctx.stageEl = stage
    requestedBackendKind = options.backendKind || 'browser'
    // wl-live2d 只接受 CSS selector，这里保证宿主节点有稳定 id 可选中
    if (!ctx.hostEl.id) ctx.hostEl.id = 'live2dHost'
    ctx.hostSelector = '#' + ctx.hostEl.id
    if (!resolveCompanionAvatar(char)) {
      setState('static', tComposablesLive2d('staticPortrait'), tComposablesLive2d('unregisteredCharacter'))
      return
    }
    ctx.character.value = char
    ctx.enabled.value = options.autoLoad === true
    controllers.pointerGaze.bind()
    ctx.outfit.value = normalizeCompanionOutfit(char, options.outfit || ctx.outfit.value)
    setState('checking', tComposablesLive2d('checking'))
    try {
      useBackend(requestedBackendKind)
      if (!selectAdapter(char)) {
        setState('static', tComposablesLive2d('staticPortrait'), tComposablesLive2d('backendUnsupported', { backend: ctx.backendKind.value }))
        return
      }
      if (ctx.backendFallback.value) console.warn('[live2d]', ctx.backendFallback.value)
      ctx.catalog = null
      catalog.listen()
      const available = await catalog.load()
      if (ctx.destroyed.value) return
      observeSize()
      bindVisibility()
      if (!available) return
      if (ctx.enabled.value) { if (!isStageHidden(ctx)) await setCharacter(ctx.character.value) }
      else {
        setVisible(false)
        setState('idle', tComposablesLive2d('enable'), tComposablesLive2d('clickToDownload'), true)
      }
    } catch (e) {
      if (ctx.destroyed.value) return
      fallback(tComposablesLive2d('notReady'), errorMessage(e))
    }
  }

  async function setCharacter(char: string): Promise<void> {
    if (ctx.destroyed.value) return
    ctx.character.value = char
    if (!resolveCompanionAvatar(char)) {
      destroyRuntime()
      ctx.adapter = null
      ctx.adapterReport.value = null
      setVisible(false)
      ctx.interactionHint.value = ''
      setState('static', tComposablesLive2d('staticPortrait'), tComposablesLive2d('unregisteredCharacter'))
      return
    }
    // Cancel both the connection and the first-frame wait for a superseded model.
    if (ctx.loading) {
      if (loadingCharacter === char) { await ctx.loading; return }
      destroyRuntime()
    }
    if (!ctx.catalog) {
      setState('checking', tComposablesLive2d('checkingAssets'))
      if (!await catalog.load()) return
      if (ctx.destroyed.value || char !== ctx.character.value) return
      // Disabled stages still need the settled idle/fallback state below.
      if (ctx.enabled.value && isStageHidden(ctx)) return
    }
    if (requestedBackendKind === 'native' && ctx.backendKind.value === 'browser'
      && ctx.loadedCharacter.value !== char && resolveCompanionAvatar(char)?.profile.backendCompatibility.includes('native')) {
      destroyRuntime()
      useBackend('native')
    }
    if (!selectAdapter(char)) {
      destroyRuntime()
      setVisible(false)
      ctx.interactionHint.value = ''
      setState('static', tComposablesLive2d('staticPortrait'), tComposablesLive2d('backendUnsupported', { backend: ctx.backendKind.value }))
      return
    }
    const info = catalog.modelInfo(char)
    if (!info?.available || !info?.modelUrl) {
      destroyRuntime()
      setVisible(false)
      ctx.interactionHint.value = ''
      const ext = ctx.extension.value
      if (ext?.state === 'restart-required') {
        setState('fallback', tComposablesLive2d('restartRequired'), tComposablesLive2d('restartRequiredDetail'))
      } else if (ext && ext.state !== 'ready') {
        setState(
          'fallback',
          ext.state === 'invalid' ? tComposablesLive2d('extNeedsUpdate') : tComposablesLive2d('extMissing'),
          tComposablesLive2d('extInstallGuide'),
          true,
        )
      } else {
        setState('fallback', tComposablesLive2d('assetsNotReady'), tComposablesLive2d('assetsNotReadyDetail'), true)
      }
      return
    }
    if (!ctx.enabled.value || desktopHidden()) {
      setVisible(false)
      ctx.interactionHint.value = ''
      setState('idle', tComposablesLive2d('enable'), tComposablesLive2d('clickToDownload'), true)
      return
    }
    if (ctx.ready.value && ctx.loadedCharacter.value === char) {
      setVisible(true); setState('ready', tComposablesLive2d('connected'))
      syncPause(); controllers.layoutFit.layout(); return
    }
    await load(char, info)
  }

  async function retry() {
    if (ctx.destroyed.value || isStageHidden(ctx)) return
    if (ctx.loading) return ctx.loading
    catalog.invalidate()
    if (!ctx.enabled.value) return enable()
    destroyRuntime()
    await setCharacter(ctx.character.value)
  }

  async function enable() {
    if (ctx.destroyed.value) return false
    ctx.lifecycleToken += 1
    clearTimeout(ctx.timers.leave)
    ctx.timers.leave = 0
    ctx.enabled.value = true
    return setCharacter(ctx.character.value)
  }

  async function setQuality(value: string) {
    const quality = normalizeLive2DQuality(value)
    if (quality === ctx.quality.value || ctx.destroyed.value) return
    ctx.quality.value = quality
    if (!ctx.enabled.value) return
    destroyRuntime()
    await setCharacter(ctx.character.value)
  }

  function disable(skipLeave = false) {
    const token = ++ctx.lifecycleToken
    ctx.enabled.value = false
    ctx.interactionHint.value = ''
    // 告别动作：先播一小段 Leave 再销毁，避免"切换回静态立绘"瞬间硬切。
    // 切换至其他渲染器、减少动态效果或无动作时直接销毁，避免覆盖新角色。
    const leaveGroup = ctx.adapter?.leaveGroup
    const playable = !skipLeave && leaveGroup && ctx.ready.value && ctx.model && typeof ctx.model.motion === 'function' && !prefersReducedMotion()
      ? ctx.model.motion(leaveGroup, undefined, 3)
      : null
    const started = isCatchable(playable) ? playable.then((v: unknown) => v === true).catch(() => false) : Promise.resolve(playable === true)
    void started.then((ok: boolean) => {
      if (token !== ctx.lifecycleToken || ctx.enabled.value) return
      if (!ok) {
        destroyRuntime()
        setState('idle', tComposablesLive2d('enable'), tComposablesLive2d('releasedClickReload'), true)
        return
      }
      resumeRendering()
      setState('idle', tComposablesLive2d('leaving'), tComposablesLive2d('leavingDetail'), false)
      clearTimeout(ctx.timers.leave)
      ctx.timers.leave = window.setTimeout(() => {
        if (token !== ctx.lifecycleToken || ctx.enabled.value) return
        destroyRuntime()
        setState('idle', tComposablesLive2d('enable'), tComposablesLive2d('releasedClickReload'), true)
      }, LEAVE_PLAY_MS)
    })
  }

  function load(char: string, info: Live2DModelInfo): Promise<boolean> {
    if (ctx.loading) return ctx.loading
    if (!ctx.backend) return Promise.resolve(false)
    // connect 会创建 canvas，必须先释放旧会话，再启动新连接。
    destroyRuntime()
    loadingCharacter = char
    ctx.loading = new Promise((resolve) => {
      void (async () => {
        const generation = runtimeGeneration
        const connection = new AbortController()
        pendingConnection = connection
        let settled = false
        const finish = (v: boolean) => {
          if (settled) return
          settled = true
          if (finishPendingLoad === finish) {
            finishPendingLoad = null
            loadingCharacter = null
            if (pendingConnection === connection) pendingConnection = null
            clearTimeout(ctx.timers.load)
            ctx.timers.load = 0
            ctx.loading = null
          }
          resolve(v)
        }
        finishPendingLoad = finish
        // 连接（含原生模型加载）与首帧共用截止时间，不能等 connect 返回后才计时。
        ctx.timers.load = window.setTimeout(() => { destroyRuntime(); fallback(tComposablesLive2d('loadTimeout'), tComposablesLive2d('loadTimeoutDetail')) }, 20000)
        const isCurrent = () => !connection.signal.aborted && generation === runtimeGeneration && !ctx.destroyed.value
          && ctx.enabled.value && char === ctx.character.value
        ctx.hostEl?.replaceChildren()
        // 加载状态必须在 connect 之前显示：原生后端 setCharacter 在渲染线程
        // 加载模型与纹理可能耗时数秒，期间 UI 线程保持空闲，loading 立即可见。
        setState('loading', tComposablesLive2d('loading'))
        let nextSession: Live2DStageSession | null
        try {
          // Native sessions share an overlay. Release a stale native connection
          // before starting the next one so its cleanup cannot close the new model.
          if (ctx.backendKind.value === 'native' && pendingNativeConnection) await pendingNativeConnection
          if (!isCurrent()) { finish(false); return }
          const connecting = connectSession({
            ctx,
            char,
            info,
            signal: connection.signal,
            preferOptimizedBrowserModel: ctx.backendKind.value === 'browser',
          })
          if (ctx.backendKind.value === 'native') {
            const nativeSession = connecting.then(session => {
              if (isCurrent()) return session
              session.destroy()
              return null
            })
            const settledConnection = nativeSession.then(() => {}, () => {})
            pendingNativeConnection = settledConnection
            try { nextSession = await nativeSession }
            finally { if (pendingNativeConnection === settledConnection) pendingNativeConnection = null }
          } else {
            nextSession = await connecting
          }
        } catch (error) {
          nextSession = await recoverBrowserAfterNativeFailure({
            ctx, char, info, error, signal: connection.signal, isCurrent, selectAdapter, fallback,
            preferOptimizedBrowserModel: true,
          })
        }
        if (!nextSession) {
          finish(false)
          return
        }
        if (!isCurrent()) {
          nextSession.destroy()
          finish(false); return
        }
        if (pendingConnection === connection) pendingConnection = null
        ctx.session = nextSession
        const nativeCapability = ctx.session.kind === 'native' ? ctx.session.capability : null
        ctx.session.onModelLoaded((m: Live2DModelHandle) => {
          if (!isCurrent()) { finish(false); return }
          if (settled) return
          ctx.model = m; ctx.loadedCharacter.value = char; ctx.ready.value = true
          ctx.session?.setMaxFps(ctx.maxFps)
          // 模型重新加载成功 = 渲染已恢复（含自动重试路径），清零重试计数
          nativeStoppedRetries = 0
          ctx.mouthValue.value = 0; ctx.mouthHooked = false
          controllers.parameterFrame.bindMouthOverride(); bindStageContextEvents(ctx, fallback, retry); controllers.interactions.bind(); controllers.layoutFit.fit(); controllers.layoutFit.scheduleNativeLayout()
          setVisible(true); syncPause(); setState('ready', tComposablesLive2d('connected'))
          // Absolute companion stages do not resize when a model arrives. Fit after
          // visibility is enabled, otherwise the hidden-stage guard skips centering.
          controllers.layoutFit.layout()
          if (!nativeCapability?.entranceNative) entrance.play()
          void setOutfit(ctx.outfit.value)
          finish(true)
        })
        ctx.session.onModelError((e: Error) => {
          if (!isCurrent()) return
          const detail = errorMessage(e)
          // 原生渲染线程停止：overlay 已销毁，模型不可用，必须提示并允许
          // 重试重新拉起线程（与"动作/换装失败但模型仍显示"的退化不同）。
          if (e.name === NATIVE_RENDER_STOPPED) {
            destroyRuntime()
            setState('degraded', tComposablesLive2d('renderStopped'), detail, true)
            scheduleNativeStoppedRetry()
            return
          }
          // wl-live2d 复用这一个回调报告初始载入和之后的 outfit/motion
          // 错误。后者不代表已经显示的模型失效，不能因此切回静态立绘。
          if (ctx.ready.value && ctx.loadedCharacter.value === char) {
            setState('degraded', tComposablesLive2d('motionOrOutfitUnavailable'), detail, true)
            return
          }
          fallback(tComposablesLive2d('modelLoadFailed'), detail); finish(false)
        })
      })()
    })
    return ctx.loading
  }

  function setPaused(paused: boolean) {
    ctx.desktopVisible = !paused
    // Explicit desktop hiding releases the model; a background browser tab or
    // reduced-motion preference still only pauses. Keep the enabled preference
    // so recover() reloads the latest character/outfit when the pet is reopened.
    if (paused) { destroyRuntime(); return }
    syncPause()
  }

  async function recover() {
    if (ctx.destroyed.value || !ctx.enabled.value || isStageHidden(ctx)) return
    if (ctx.loading) await ctx.loading
    if (ctx.destroyed.value || !ctx.enabled.value || isStageHidden(ctx)) return
    if (!ctx.ready.value || !ctx.model || ctx.loadedCharacter.value !== ctx.character.value) {
      await retry()
      return
    }
    setVisible(true)
    syncPause()
    controllers.layoutFit.layout()
  }

  function setVisible(value: boolean) {
    const visible = Boolean(value && ctx.ready.value && ctx.loadedCharacter.value === ctx.character.value)
    if (ctx.model) ctx.model.visible = visible
    if (!visible && ctx.session?.capability.parameterOverride === false) ctx.session.setPaused(true)
  }

  async function setOutfit(id: string): Promise<boolean> {
    if (ctx.destroyed.value) return false
    const request = ++outfitRequest, generation = runtimeGeneration, character = ctx.character.value
    const targetId = normalizeCompanionOutfit(ctx.character.value, id)
    const avatar = resolveCompanionAvatar(ctx.character.value)?.avatar
    const target = avatar?.outfits?.find(outfit => outfit.id === targetId)
    if (!target) return false
    ctx.outfit.value = target.id
    // 无 expression 的外观由模型本身或作者 motion 管理，不伪造换装能力。
    if (!target.expression) return true
    if (!ctx.ready.value || !ctx.model?.visible) return true
    const model = ctx.model, token = ctx.lifecycleToken
    if (typeof model.expression !== 'function') {
      setState('degraded', tComposablesLive2d('outfitUnavailable'), tComposablesLive2d('noExpressionApi'), true)
      return false
    }
    const isCurrent = () => request === outfitRequest && generation === runtimeGeneration && token === ctx.lifecycleToken
      && character === ctx.character.value && model === ctx.model && ctx.ready.value && ctx.enabled.value && !ctx.destroyed.value
    try {
      resumeRendering()
      const started = await Promise.resolve(model.expression(target.expression))
      if (!isCurrent()) return false
      if (started === false) {
        setState('degraded', tComposablesLive2d('outfitIncomplete'), tComposablesLive2d('expressionRejected', { label: target.label }), true)
        return false
      }
      setState('ready', tComposablesLive2d('connected'))
      return true
    } catch (error) {
      if (!isCurrent()) return false
      setState('degraded', tComposablesLive2d('outfitUnavailable'), errorMessage(error), true)
      return false
    }
  }

  function fallback(text: string, detail: string) {
    controllers.interactions.stopAudio()
    ctx.ready.value = false; ctx.mouthValue.value = 0; ctx.interactionHint.value = ''; setVisible(false)
    setState('fallback', text || tComposablesLive2d('staticPortrait'), detail || '', true)
  }

  function destroyRuntime() {
    runtimeGeneration += 1
    pendingConnection?.abort()
    pendingConnection = null
    clearTimeout(nativeRetryTimer); nativeRetryTimer = 0
    entrance.cancel()
    finishPendingLoad?.(false)
    controllers.interactions.stopAudio()
    clearTimeout(ctx.timers.load); ctx.timers.load = 0
    clearTimeout(ctx.timers.interaction); ctx.timers.interaction = 0; ctx.activeInteraction = ''
    clearTimeout(ctx.timers.leave); ctx.timers.leave = 0
    controllers.emotionClock.stop()
    if (ctx.frames.nativeLayout) window.cancelAnimationFrame(ctx.frames.nativeLayout)
    ctx.frames.nativeLayout = 0
    ctx.nativeLayoutAttempts = 0
    if (ctx.frames.gaze) window.cancelAnimationFrame(ctx.frames.gaze)
    ctx.frames.gaze = 0
    ctx.gaze.lastFrame = 0
    ctx.entranceUntil = 0
    ctx.overlaySettle = null
    ctx.overlayWasByMotion = false
    // Stop Pixi before clearing model state. Otherwise an authored motion can
    // tick once during character switching and read arrays already released by
    // wl-live2d's destroy path.
    const currentSession = ctx.session
    const currentModel = ctx.model
    if (currentSession) currentSession.setPaused(true)
    if (currentModel) currentModel.visible = false
    ctx.ready.value = false; ctx.mouthValue.value = 0; ctx.mouthHooked = false; ctx.speaking = false
    for (const key of Object.keys(ctx.emotionCurrent)) delete ctx.emotionCurrent[key]
    ctx.expressionParamIds.clear()
    ctx.nativeAnimationAdapter.reset()
    ctx.blinkScheduler.reset()
    ctx.lastParamFrame = 0
    ctx.loadedCharacter.value = ''
    if (ctx.nativeHitTestUnsubscribe) { ctx.nativeHitTestUnsubscribe(); ctx.nativeHitTestUnsubscribe = null }
    if (ctx.nativeMotionFailedUnsubscribe) { ctx.nativeMotionFailedUnsubscribe(); ctx.nativeMotionFailedUnsubscribe = null }
    if (currentSession && typeof currentSession.destroy === 'function') { try { currentSession.destroy() } catch {} }
    ctx.model = null
    ctx.session = null
    ctx.gaze.currentX = 0
    ctx.gaze.currentY = 0
    ctx.gaze.x = 0
    ctx.gaze.y = 0
    ctx.gaze.active = false
    ctx.gaze.kind = 'idle'
    ctx.nativeOverlayReady = false
    ctx.hostEl?.replaceChildren()
  }

  function destroy() {
    ctx.lifecycleToken += 1
    ctx.destroyed.value = true; ctx.enabled.value = false; destroyRuntime()
    catalog.destroy()
    ctx.adapter = null
    ctx.adapterReport.value = null
    controllers.layoutFit.resetWindowBounds()
    disposeVisibility()
    if (ctx.stageEl && ctx.pointerClickHandler) ctx.stageEl.removeEventListener('click', ctx.pointerClickHandler)
    if (ctx.stageEl && ctx.pointerGazeHandler) ctx.stageEl.removeEventListener('mousemove', ctx.pointerGazeHandler)
    if (ctx.stageEl && ctx.pointerGazeLeaveHandler) ctx.stageEl.removeEventListener('mouseleave', ctx.pointerGazeLeaveHandler)
    ctx.pointerClickHandler = null
    ctx.pointerGazeHandler = null
    ctx.pointerGazeLeaveHandler = null
  }

  return { init, setCharacter, enable, disable, retry, recover, setOutfit, setQuality, setPaused, resumeRendering, fallback, destroy }
}
