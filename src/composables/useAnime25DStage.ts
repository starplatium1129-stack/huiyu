import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import { normalizeCalibration, sameCalibration, type AnimeCalibration, type CalibrationKey } from '@/anime25d/calibration'
import type { AnimeRenderer, AnimeRig } from '@/anime25d/types'
import type { AnimePerformance } from '@/anime25d/performance'
import { ANIME_EXPRESSIONS, ANIME_MOTIONS } from '@/anime25d/capabilities'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

const CONTEXT_RESTORE_MS = 5_000
const ANIME25D_ROOT = '/vendor/anime25d/'
const PSD_ERRORS: Record<string, string> = {
  'PSDファイルが短すぎます': 'PSD 文件不完整，请重新导出',
  '対応するPSDファイルではありません（PSBは未対応）': '文件不是受支持的 PSD，暂不支持 PSB',
  'PSDのサイズは一辺16384px・2400万画素以内にしてください': 'PSD 单边不能超过 16384 像素，总面积不能超过 2400 万像素',
  'PSDをRGB・8bit/チャンネルで保存し直してください': '请将 PSD 重新保存为 RGB、每通道 8 位',
}
let rendererScripts: Promise<void> | undefined
const loadedRendererScripts = new Set<string>()
function loadAnimeRenderer(): Promise<void> {
  return rendererScripts ??= (async () => {
    for (const file of ['runtime.js', 'rigger.js', 'renderer.js', 'stage.js']) {
      const url = ANIME25D_ROOT + file
      if (loadedRendererScripts.has(url)) continue
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script')
        script.src = url
        const finish = (error?: string) => {
          clearTimeout(timeout)
          script.onload = script.onerror = null
          if (error) { script.remove(); reject(new Error(error)) }
          else { loadedRendererScripts.add(url); resolve() }
        }
        const timeout = window.setTimeout(() => finish('2.5D 渲染器加载超时，请重试'), 15_000)
        script.onload = () => finish()
        script.onerror = () => finish('2.5D 渲染器加载失败，请重试')
        document.head.append(script)
      })
    }
  })().catch(error => { rendererScripts = undefined; throw error })
}

function parseAnimePsd(file: Blob, signal: AbortSignal, progress: (text: string) => void): Promise<AnimeRig> {
  if (file.size > 128 * 1024 * 1024) return Promise.reject(new Error('PSD 不能超过 128 MB'))
  return new Promise((resolve, reject) => {
    let fingerprint = ''
    const worker = new Worker(ANIME25D_ROOT + 'psd-worker.js')
    const finish = (error?: unknown, rig?: AnimeRig) => {
      worker.terminate()
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve({ ...rig!, fingerprint })
    }
    const abort = () => finish(new DOMException('已取消 PSD 加载', 'AbortError'))
    const timeout = window.setTimeout(() => finish(new Error('PSD 解析超时，请缩小图片或减少图层后重试')), 120_000)
    signal.addEventListener('abort', abort, { once: true })
    worker.onmessage = ({ data }) => {
      if (data.progress) progress(data.progress)
      else if (data.error) {
        const message = String(data.error)
        const knownMessage = PSD_ERRORS[message] || (message.startsWith('请导入包含 face') ? message : '')
        if (!knownMessage) console.error('PSD 解析失败:', message)
        finish(new Error(knownMessage || 'PSD 解析失败，请检查文件格式和图层后重试'))
      } else if (data.rig) finish(undefined, data.rig)
    }
    worker.onerror = event => { event.preventDefault(); finish(new Error('PSD 解析进程失败，请检查文件或缩小图片')) }
    if (signal.aborted) { abort(); return }
    void file.arrayBuffer().then(async buffer => {
      const digest = await crypto.subtle.digest('SHA-256', buffer)
      fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      if (!signal.aborted) worker.postMessage({ buffer }, [buffer])
    }).catch(finish)
  })
}

interface AnimeModel {
  characterId: string
  name: string
  file: Blob
  enabled: boolean
}

let animeDb: Promise<IDBDatabase> | undefined
function openAnimeDb() {
  return animeDb ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('huiyu-anime25d', 2)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains('models')) db.createObjectStore('models', { keyPath: 'characterId' })
      db.createObjectStore('calibrations', { keyPath: 'fingerprint' })
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); animeDb = undefined }
      resolve(db)
    }
    request.onerror = () => { animeDb = undefined; reject(request.error) }
    request.onblocked = () => { animeDb = undefined; reject(new Error('请关闭旧版桌宠窗口后重试')) }
  })
}

async function readAnimeCalibration(fingerprint: string): Promise<AnimeCalibration> {
  const db = await openAnimeDb()
  return new Promise((resolve, reject) => {
    const request = db.transaction('calibrations').objectStore('calibrations').get(fingerprint)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const record = request.result
      if (record && (record.fingerprint !== fingerprint || record.version !== 1)) {
        reject(new Error('模型校准数据版本不受支持')); return
      }
      resolve(normalizeCalibration(record?.value))
    }
  })
}

async function writeAnimeCalibration(fingerprint: string, value: AnimeCalibration) {
  const db = await openAnimeDb()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('calibrations', 'readwrite')
    transaction.objectStore('calibrations').put({ fingerprint, version: 1, value: normalizeCalibration(value) })
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

async function readAnimeModel(characterId: string): Promise<AnimeModel | null> {
  const db = await openAnimeDb()
  return new Promise((resolve, reject) => {
    const request = db.transaction('models').objectStore('models').get(characterId)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const value = request.result
      if (value == null) { resolve(null); return }
      if (value.characterId !== characterId || typeof value.name !== 'string'
        || !(value.file instanceof Blob) || typeof value.enabled !== 'boolean') {
        reject(new Error('保存的 2.5D 模型无效，请重新导入 PSD')); return
      }
      resolve(value)
    }
  })
}

async function writeAnimeModel(characterId: string, model: AnimeModel | null) {
  const db = await openAnimeDb()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('models', 'readwrite')
    const store = transaction.objectStore('models')
    if (model) store.put(model)
    else store.delete(characterId)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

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
