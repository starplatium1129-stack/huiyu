import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import { normalizeCalibration, sameCalibration, type AnimeCalibration, type CalibrationKey } from '@/anime25d/calibration'
import { loadAnimeRenderer, parseAnimePsd } from '@/anime25d/loader'
import { readAnimeCalibration, readAnimeModel, writeAnimeCalibration, writeAnimeModel, type AnimeModel } from '@/anime25d/modelStore'
import type { AnimeRenderer, AnimeRig } from '@/anime25d/types'
import type { AnimePerformance } from '@/anime25d/performance'
import { ANIME_EXPRESSIONS, ANIME_MOTIONS } from '@/anime25d/capabilities'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

const CONTEXT_RESTORE_MS = 5_000

function useAnimeCalibration(apply: (value: AnimeCalibration) => void) {
  const value = ref(normalizeCalibration()), saved = ref(normalizeCalibration())
  const saving = ref(false), message = ref(''), error = ref('')
  let fingerprint = '', revision = 0
  let preview: HTMLCanvasElement | null = null, previewTime = 0
  const dirty = computed(() => !sameCalibration(value.value, saved.value))
  function attach(id: string, initial: AnimeCalibration) {
    revision++; fingerprint = id; saving.value = false; message.value = ''; error.value = ''
    value.value = normalizeCalibration(initial); saved.value = normalizeCalibration(initial)
    apply(value.value)
  }
  function update(key: CalibrationKey, number: number) {
    value.value = normalizeCalibration({ ...value.value, [key]: number })
    message.value = ''; error.value = ''; apply(value.value)
  }
  function reset() {
    value.value = normalizeCalibration(); message.value = ''; error.value = ''; apply(value.value)
  }
  function revert() {
    value.value = normalizeCalibration(saved.value); message.value = ''; error.value = ''; apply(value.value)
  }
  async function save() {
    if (!fingerprint || saving.value) return
    const id = fingerprint, ticket = revision, snapshot = normalizeCalibration(value.value)
    saving.value = true; error.value = ''; message.value = ''
    try {
      await writeAnimeCalibration(id, snapshot)
      if (ticket !== revision) return
      saved.value = snapshot; message.value = '校准已保存到本机'
    } catch (reason) {
      if (ticket === revision) error.value = `校准保存失败：${reason instanceof Error ? reason.message : String(reason)}`
    } finally { if (ticket === revision) saving.value = false }
  }
  return { value, dirty, saving, message, error, attach, update, reset, revert, save,
    setPreview(canvas: HTMLCanvasElement | null) { preview = canvas; previewTime = 0 },
    drawPreview(source: HTMLCanvasElement, face: { x0: number; x1: number; y0: number; y1: number }, time: number) {
      if (!preview || time - previewTime < 1 / 30) return
      previewTime = time
      const context = preview.getContext('2d')
      if (!context) return
      const width = face.x1 - face.x0, height = face.y1 - face.y0
      const size = Math.max(width * 3.4, height * 3.2)
      context.clearRect(0, 0, preview.width, preview.height)
      context.drawImage(source, (face.x0 + face.x1 - size) / 2, face.y0 - height * .8,
        size, size, 0, 0, preview.width, preview.height)
    },
    clear() { revision++; fingerprint = ''; previewTime = 0; saving.value = false; message.value = ''; error.value = '' } }
}

export function useAnime25DStage(characterId: () => string, host: Ref<HTMLElement | undefined>, captureFrame?: (canvas: HTMLCanvasElement) => void) {
  const selected = ref(false), ready = ref(false), busy = ref(false), restoring = ref(false)
  const recovering = ref(false)
  const modelName = ref(''), status = ref(''), error = ref('')
  const warnings = ref<string[]>([])
  let renderer: AnimeRenderer | undefined, controller: AbortController | undefined
  let performance: AnimePerformance | undefined
  const calibration = useAnimeCalibration(value => renderer?.calibrate(value))
  let focus: { width: number; height: number; x: number; y: number } | undefined
  let faceBounds: { x0: number; x1: number; y0: number; y1: number } | undefined
  let saved: AnimeModel | null = null, rendererCanvas: HTMLCanvasElement | undefined
  let retryModel: AnimeModel | null = null, rendererRig: AnimeRig | undefined
  let contextRestoreTimer: ReturnType<typeof setTimeout> | undefined
  let contextRecoveryAttempted = false
  let generation = 0, restoreRequest = 0, alive = true, activeLifecycle = false, frame = 0, lastFrame = 0, elapsed = 0
  let mouth = 0, gazeX = 0, gazeY = 0, visible = true, battery = false
  let gazeChangedAt = -Infinity, emotion = 'neutral', presence = 'available', speaking = false
  let mouthPreviewUntil = 0
  let cachedBounds: { x: number; y: number; width: number; height: number } | null = null
  let boundsDirty = true
  let pendingPointer: { x: number; y: number } | null = null
  let pointerFrame = 0
  let boundsObserver: ResizeObserver | null = null
  const active = computed(() => selected.value && ready.value)
  function cancelPointerFrame() {
    if (pointerFrame) { cancelAnimationFrame(pointerFrame); pointerFrame = 0 }
    pendingPointer = null
  }
  function invalidateBounds() { boundsDirty = true }
  function readBounds() {
    if (!boundsDirty && cachedBounds) return cachedBounds
    const rect = host.value?.getBoundingClientRect()
    cachedBounds = rect && rect.width > 0 && rect.height > 0
      ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
      : null
    boundsDirty = false
    return cachedBounds
  }
  function observeHost() {
    boundsObserver?.disconnect()
    boundsDirty = true
    cachedBounds = null
    if (!activeLifecycle || !host.value || typeof ResizeObserver === 'undefined') return
    boundsObserver ??= new ResizeObserver(invalidateBounds)
    boundsObserver.observe(host.value)
  }
  function stop() { cancelAnimationFrame(frame); frame = 0; lastFrame = 0 }
  function dispose() {
    stop(); ready.value = false
    clearTimeout(contextRestoreTimer)
    contextRestoreTimer = undefined
    recovering.value = false
    contextRecoveryAttempted = false
    rendererCanvas?.removeEventListener('webglcontextlost', contextLost)
    rendererCanvas?.removeEventListener('webglcontextrestored', contextRestored)
    renderer?.destroy(); renderer = undefined; rendererCanvas?.remove(); rendererCanvas = undefined
    rendererRig = undefined
    performance = undefined
    mouthPreviewUntil = 0
    calibration.clear()
    focus = undefined
    faceBounds = undefined
  }
  function fail(reason: unknown) {
    dispose(); selected.value = false
    error.value = reason instanceof Error ? reason.message : String(reason)
    status.value = ''
  }
  function drawFrame(dt: number, reduced: boolean) {
    if (!renderer || !performance || !rendererCanvas) return
    const previewMouth = !speaking && elapsed < mouthPreviewUntil ? .5 + .5 * Math.sin(elapsed * 12) : mouth
    const pose = performance.sample({ time: elapsed, dt, mouth: previewMouth, gazeX, gazeY, reduced, presence,
      attention: clamp((6 - (elapsed - gazeChangedAt)) / 2) })
    renderer.render({ time: elapsed, pose, reduced })
    captureFrame?.(rendererCanvas)
    if (faceBounds) calibration.drawPreview(rendererCanvas, faceBounds, elapsed)
  }
  function tick(now: number) {
    frame = 0
    if (!activeLifecycle || !ready.value || !visible || document.hidden) return
    const interval = battery || prefersReducedMotion() ? 1000 / 30 : 1000 / 60
    if (!lastFrame || now - lastFrame >= interval - 1) {
      const dt = lastFrame ? Math.min(.05, (now - lastFrame) / 1000) : 1 / 60
      elapsed += dt
      lastFrame = now
      try { drawFrame(dt, prefersReducedMotion()) }
      catch (reason) {
        if (!rendererCanvas?.getContext('webgl')?.isContextLost()) fail(reason)
        return
      }
    }
    frame = requestAnimationFrame(tick)
  }
  function resume() {
    stop()
    if (activeLifecycle && ready.value && visible && !document.hidden) frame = requestAnimationFrame(tick)
  }
  function cancel() {
    generation++; controller?.abort(); controller = undefined; busy.value = false
    status.value = ''
  }
  async function load(model: AnimeModel, persist: boolean) {
    cancel()
    const ticket = generation, id = characterId()
    const abort = new AbortController(); controller = abort
    retryModel = model
    busy.value = true; error.value = ''; status.value = '正在读取 PSD…'
    let next: AnimeRenderer | undefined
    const nextCanvas = document.createElement('canvas')
    let nextContext: WebGLRenderingContext | null = null
    const current = () => alive && generation === ticket && characterId() === id
    try {
      // Use the renderer's WebGL profile before reading or transferring the PSD.
      nextContext = nextCanvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: true })
      if (!nextContext || nextContext.isContextLost()) throw new Error('此设备无法初始化 WebGL，2.5D 暂不可用')
      const parsed = await parseAnimePsd(model.file, abort.signal, text => { if (current()) status.value = text })
      const [performanceModule, , corrections] = await Promise.all([
        import('@/anime25d/performance'), loadAnimeRenderer(), readAnimeCalibration(parsed.fingerprint),
      ])
      if (!current() || !host.value) return
      next = window.HuiyuAnime25D!.create(nextCanvas, parsed)
      next.calibrate(corrections)
      const nextPerformance = performanceModule.createAnimePerformance(model.name)
      nextPerformance.setEmotion(emotion); nextPerformance.setSpeaking(speaking)
      // Draw before accepting the import, so unsupported GPU/masks keep the old model.
      const firstPose = nextPerformance.sample({ time: 0, dt: 0, mouth: 0, gazeX: 0, gazeY: 0, attention: 0, reduced: true, presence })
      next.render({ time: 0, pose: firstPose, reduced: true })
      if (nextContext.isContextLost()) throw new Error('2.5D 加载时 WebGL 连接丢失，请重试')
      if (persist) await writeAnimeModel(id, model)
      if (!current() || !host.value) return
      if (nextContext.isContextLost()) throw new Error('2.5D 加载时 WebGL 连接丢失，请重试')
      dispose(); renderer = next; next = undefined; elapsed = 0
      rendererRig = parsed
      performance = nextPerformance; gazeChangedAt = -Infinity
      calibration.attach(parsed.fingerprint, corrections)
      focus = { width: parsed.canvas.w, height: parsed.canvas.h, x: parsed.anchors.face.cx, y: parsed.anchors.face.cy }
      faceBounds = { ...parsed.anchors.face }
      rendererCanvas = nextCanvas; host.value.append(nextCanvas)
      invalidateBounds()
      nextCanvas.addEventListener('webglcontextlost', contextLost)
      nextCanvas.addEventListener('webglcontextrestored', contextRestored)
      saved = model; selected.value = true; ready.value = true
      modelName.value = model.name; warnings.value = [...parsed.warnings]
      status.value = `${parsed.layers.length} 个图层 · 2.5D 已加载`
      if (captureFrame) {
        await nextTick()
        if (!current() || rendererCanvas !== nextCanvas || !ready.value || !renderer) return
        renderer.render({ time: 0, pose: firstPose, reduced: true })
        captureFrame(nextCanvas)
      }
      resume()
    } catch (reason) {
      if (current() && !abort.signal.aborted) {
        error.value = reason instanceof Error ? reason.message : String(reason)
        status.value = ''
        if (!ready.value && !recovering.value) selected.value = false
      }
    } finally {
      if (next) next.destroy()
      else if (nextCanvas !== rendererCanvas && nextContext && !nextContext.isContextLost()) {
        nextContext.getExtension('WEBGL_lose_context')?.loseContext()
      }
      if (current()) { busy.value = false; controller = undefined }
    }
  }
  async function restore() {
    const request = ++restoreRequest
    restoring.value = true
    cancel(); dispose(); selected.value = false; saved = null; retryModel = null; mouth = 0; gazeX = 0; gazeY = 0
    emotion = 'neutral'; speaking = false
    modelName.value = ''; warnings.value = []; error.value = ''
    const ticket = generation, id = characterId()
    try {
      const model = await readAnimeModel(id)
      if (!alive || ticket !== generation || id !== characterId()) return
      saved = model; modelName.value = model?.name || ''
      if (model?.enabled) await load(model, false)
    } catch (reason) { if (alive && ticket === generation) fail(reason) }
    finally { if (alive && request === restoreRequest) restoring.value = false }
  }
  async function importFile(file: File) {
    if (busy.value) return
    await load({ characterId: characterId(), file, name: file.name, enabled: true }, true)
  }
  async function useOriginal() {
    cancel()
    const model = saved, id = characterId(), ticket = generation
    try {
      if (model) await writeAnimeModel(id, { ...model, enabled: false })
      if (!alive || ticket !== generation) return
      saved = model ? { ...model, enabled: false } : null
      retryModel = null
      dispose(); selected.value = false; status.value = ''; error.value = ''
    } catch (reason) { if (alive && ticket === generation) error.value = String(reason) }
  }
  async function retry() {
    if (busy.value || recovering.value || restoring.value) return
    const model = retryModel ?? saved
    if (model?.characterId === characterId()) await load({ ...model, enabled: true }, true)
    else await restore()
  }
  async function remove() {
    cancel()
    const id = characterId(), ticket = generation
    try {
      await writeAnimeModel(id, null)
      if (!alive || ticket !== generation) return
      dispose(); selected.value = false; saved = null; retryModel = null; modelName.value = ''; status.value = ''; error.value = ''; warnings.value = []
    } catch (reason) { if (alive && ticket === generation) error.value = String(reason) }
  }
  const clamp = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
  function setMouth(value: number) { mouth = clamp(value) }
  function setGlobalPointer(x: number, y: number, bounds: { x: number; y: number; width: number; height: number }) {
    if (!focus) return
    // Aim relative to the actual face within the contained PSD, rather than the
    // window centre (usually the torso of a full-body model).
    const scale = Math.min(bounds.width / focus.width, bounds.height / focus.height)
    const fx = (bounds.width - focus.width * scale) / 2 + focus.x * scale
    const fy = (bounds.height - focus.height * scale) / 2 + focus.y * scale
    const nx = Math.max(-1, Math.min(1, (x - bounds.x - fx) / Math.max(1, bounds.width * .45)))
    const ny = Math.max(-1, Math.min(1, (y - bounds.y - fy) / Math.max(1, bounds.height * .45)))
    if (Math.hypot(nx - gazeX, ny - gazeY) > .005) gazeChangedAt = elapsed
    gazeX = nx; gazeY = ny
  }
  function flushPointer() {
    pointerFrame = 0
    const next = pendingPointer
    pendingPointer = null
    if (!next || !focus || !activeLifecycle || !visible || document.hidden) return
    const bounds = readBounds()
    if (bounds) setGlobalPointer(next.x, next.y, bounds)
  }
  function pointer(event: PointerEvent) {
    if (!focus || !activeLifecycle || !visible || document.hidden) return
    pendingPointer = { x: event.clientX, y: event.clientY }
    if (!pointerFrame) pointerFrame = requestAnimationFrame(flushPointer)
  }
  function touchHead(event: MouseEvent) {
    if (!active.value || event.defaultPrevented || event.button !== 0 || event.detail > 1 || !focus || !faceBounds) return
    const target = event.target instanceof Element ? event.target : null
    if (!target?.closest('.portrait-stage') || target.closest('button,a,input,textarea,select,summary,[role="button"]')) return
    const bounds = readBounds()
    if (!bounds) return
    const scale = Math.min(bounds.width / focus.width, bounds.height / focus.height)
    const x = (event.clientX - bounds.x - (bounds.width - focus.width * scale) / 2) / scale
    const y = (event.clientY - bounds.y - (bounds.height - focus.height * scale) / 2) / scale
    const width = faceBounds.x1 - faceBounds.x0, height = faceBounds.y1 - faceBounds.y0
    if (Math.abs(x - focus.x) <= width * .8 && y >= faceBounds.y0 - height * .8 && y <= faceBounds.y1) performance?.playMotion('headpat')
  }
  function contextLost(event: Event) {
    event.preventDefault()
    if (event.currentTarget !== rendererCanvas || !selected.value) return
    if (contextRecoveryAttempted) {
      fail(new Error('2.5D 图形连接反复中断，请重试'))
      return
    }
    contextRecoveryAttempted = true
    recovering.value = true
    ready.value = false
    stop()
    contextRestoreTimer = setTimeout(() => fail(new Error('2.5D 图形连接恢复超时，请重试')), CONTEXT_RESTORE_MS)
  }
  function contextRestored(event: Event) {
    if (!recovering.value || !rendererCanvas || event.currentTarget !== rendererCanvas || !rendererRig) return
    clearTimeout(contextRestoreTimer)
    contextRestoreTimer = undefined
    // A restored WebGL context needs fresh GPU resources. The old renderer's
    // destroy method forces context loss, so let its invalid resources go.
    renderer = undefined
    try {
      renderer = window.HuiyuAnime25D!.create(rendererCanvas, rendererRig)
      renderer.calibrate(calibration.value.value)
      drawFrame(0, true)
      if (rendererCanvas.getContext('webgl')?.isContextLost()) throw new Error('2.5D 图形连接恢复失败，请重试')
      recovering.value = false
      ready.value = true
      resume()
    } catch (reason) { fail(reason) }
  }
  let removeMotionListener: (() => void) | undefined
  function activateLifecycle() {
    if (activeLifecycle) return
    activeLifecycle = true
    removeMotionListener ??= listenMotionChanges(resume)
    window.addEventListener('pointermove', pointer, { passive: true })
    window.addEventListener('click', touchHead)
    window.addEventListener('scroll', invalidateBounds, { passive: true, capture: true })
    window.addEventListener('resize', invalidateBounds, { passive: true })
    document.addEventListener('visibilitychange', resume)
    observeHost()
    resume()
  }
  function deactivateLifecycle() {
    activeLifecycle = false
    stop()
    cancelPointerFrame()
    boundsObserver?.disconnect()
    boundsObserver = null
    cachedBounds = null
    boundsDirty = true
    removeMotionListener?.()
    removeMotionListener = undefined
    window.removeEventListener('pointermove', pointer)
    window.removeEventListener('click', touchHead)
    window.removeEventListener('scroll', invalidateBounds, true)
    window.removeEventListener('resize', invalidateBounds)
    document.removeEventListener('visibilitychange', resume)
  }
  watch(host, observeHost, { flush: 'post' })
  onMounted(activateLifecycle)
  onActivated(activateLifecycle)
  onDeactivated(deactivateLifecycle)
  onBeforeUnmount(() => {
    alive = false
    deactivateLifecycle()
    cancel()
    dispose()
  })
  return {
    selected, active, ready, busy, restoring, recovering, modelName, status, error, warnings, calibration, restore, importFile, cancel, useOriginal, retry, remove,
    expressions: ANIME_EXPRESSIONS, motions: ANIME_MOTIONS,
    previewMouth() { if (active.value && !speaking) mouthPreviewUntil = elapsed + 2.4 },
    setExpression: async (id: string) => performance?.setExpression(id) ?? false,
    playMotion(id: string) { performance?.playMotion(id) },
    setEmotion(value: string) { emotion = value; performance?.setEmotion(value) },
    setPresence(value: string) { presence = value },
    setAudioLevel(level: number, peak = level) { performance?.setAudioLevel(level, peak) },
    setMouth, setGlobalPointer,
    setSpeaking(value: boolean) { speaking = value; performance?.setSpeaking(value); if (!value) mouth = 0 },
    setVisible(value: boolean) { visible = value; resume() },
    setBattery(value: boolean) { battery = value; resume() },
    releasePointerFocus() { gazeChangedAt = -Infinity; gazeX = 0; gazeY = 0 },
  }
}
