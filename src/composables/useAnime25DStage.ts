import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { ANIME_EXPRESSIONS, ANIME_MOTIONS } from '@/anime25d/capabilities'
import type {
  Anime25DCapabilityItem,
  Anime25DModelRecord,
  IkiBuildResult,
  IkiRuntimeHandle,
  LegacyAnime25DRecord,
} from '@/anime25d/types'
import { observeWindowResourceIdle } from '@/platform/windowVisibility'
import { useMotionPreference } from '@/composables/useMotionPreference'
import { tComposablesRoot } from '@/i18n/composablesRoot'

const DB_NAME = 'huiyu-anime25d'
const DB_VERSION = 3
const MODEL_STORE = 'models'

const blockedMessage = tComposablesRoot('a25DbOccupied')
let blockedOpen: IDBOpenDBRequest | undefined

function openDb(): Promise<IDBDatabase> {
  if (blockedOpen) return Promise.reject(new Error(blockedMessage))
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onblocked = () => {
      blockedOpen = request
      reject(new Error(blockedMessage))
    }
    request.onupgradeneeded = () => {
      if (blockedOpen === request) {
        request.transaction?.abort()
        return
      }
      const db = request.result
      if (!db.objectStoreNames.contains(MODEL_STORE)) {
        db.createObjectStore(MODEL_STORE, { keyPath: 'characterId' })
      }
      if (db.objectStoreNames.contains('calibrations')) {
        db.deleteObjectStore('calibrations')
      }
    }
    request.onsuccess = () => {
      if (blockedOpen === request) {
        blockedOpen = undefined
        request.result.close()
      } else resolve(request.result)
    }
    request.onerror = () => {
      if (blockedOpen === request) blockedOpen = undefined
      reject(request.error || new Error(tComposablesRoot('a25DbOpenFailed')))
    }
  })
}

// A request can succeed and still be rolled back by its transaction.
async function modelRequest<T>(
  current: () => boolean,
  mode: 'readonly' | 'readwrite',
  issue: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  const db = await openDb()
  try {
    if (!current()) return
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE, mode)
      const request = issue(tx.objectStore(MODEL_STORE))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error || new Error(tComposablesRoot('a25DbAborted')))
      tx.onerror = () => reject(tx.error || request.error || new Error(tComposablesRoot('a25DbFailed')))
    })
  } finally {
    db.close()
  }
}

function isV3Record(record: Anime25DModelRecord | LegacyAnime25DRecord | null): record is Anime25DModelRecord {
  return Boolean(record && 'schemaVersion' in record && record.schemaVersion === 3 && typeof record.ikiJson === 'string')
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return tComposablesRoot('a25LoadFailed')
}

export function useAnime25DStage(
  characterId: () => string,
  host: Ref<HTMLElement | undefined>,
  captureFrame?: (canvas: HTMLCanvasElement) => void,
) {
  const active = ref(false)
  // Keep the retry source and the visible selection on the same committed record.
  const model = shallowRef<Anime25DModelRecord | null>(null)
  const selected = computed(() => !!model.value)
  const modelName = computed(() => model.value?.name ?? '')
  const sourceKind = computed(() => model.value?.sourceKind ?? null)
  const layerCount = computed(() => model.value?.layerCount ?? 0)
  const warnings = computed(() => model.value?.warnings ?? [])
  const operation = ref<'restore' | 'upload' | 'retry' | 'remove' | null>(null)
  const busy = computed(() => operation.value !== null)
  const restoring = computed(() => operation.value === 'restore')
  const recovering = ref(false)
  const error = ref('')
  const settingsError = ref('')

  const expressions = reactive<Anime25DCapabilityItem[]>([...ANIME_EXPRESSIONS])
  const motions = reactive<Anime25DCapabilityItem[]>([...ANIME_MOTIONS])

  const reducedMotion = useMotionPreference()

  let runtime: IkiRuntimeHandle | null = null
  let canvas: HTMLCanvasElement | null = null
  let mountRequest = 0
  let pendingImport: AbortController | null = null
  let visible = true
  let hiddenIdle = false
  let parked: Anime25DModelRecord | null = null
  let stopIdle: (() => void) | undefined
  let onBattery = false
  let currentEmotion = 'neutral'
  let globalPointerActive = false
  let pointerListenerBound = false
  let cachedHostRect: DOMRect | null = null
  let hostResizeObserver: ResizeObserver | null = null

  function invalidateHostRect() {
    cachedHostRect = null
  }

  function updateCapabilities(nextExpressions: Anime25DCapabilityItem[], nextMotions: Anime25DCapabilityItem[]) {
    expressions.splice(0, expressions.length, ...(nextExpressions.length ? nextExpressions : ANIME_EXPRESSIONS))
    motions.splice(0, motions.length, ...(nextMotions.length ? nextMotions : ANIME_MOTIONS))
  }

  function handleWindowPointerMove(event: PointerEvent) {
    if (globalPointerActive || !runtime || !host.value || !visible) return
    const rect = cachedHostRect ?? (cachedHostRect = host.value.getBoundingClientRect())
    if (!rect.width || !rect.height) {
      cachedHostRect = null
      return
    }
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1
    runtime.setGazeTarget(nx, ny)
  }

  function handleWindowPointerLeave() {
    if (globalPointerActive || !runtime) return
    runtime.clearGazeTarget()
  }

  function bindPointerListeners() {
    if (pointerListenerBound || typeof window === 'undefined') return
    pointerListenerBound = true
    cachedHostRect = null
    window.addEventListener('pointermove', handleWindowPointerMove, { passive: true })
    window.addEventListener('pointerleave', handleWindowPointerLeave)
    window.addEventListener('resize', invalidateHostRect, { passive: true })
    window.addEventListener('scroll', invalidateHostRect, { passive: true, capture: true })
    if (host.value && typeof ResizeObserver !== 'undefined') {
      hostResizeObserver = new ResizeObserver(invalidateHostRect)
      hostResizeObserver.observe(host.value)
    }
  }

  function unbindPointerListeners() {
    if (!pointerListenerBound || typeof window === 'undefined') return
    pointerListenerBound = false
    cachedHostRect = null
    hostResizeObserver?.disconnect()
    hostResizeObserver = null
    window.removeEventListener('pointermove', handleWindowPointerMove)
    window.removeEventListener('pointerleave', handleWindowPointerLeave)
    window.removeEventListener('resize', invalidateHostRect)
    window.removeEventListener('scroll', invalidateHostRect, true)
  }

  function unmountRuntime() {
    unbindPointerListeners()
    if (runtime) {
      runtime.destroy()
      runtime = null
    }
    if (canvas) {
      canvas.remove()
      canvas = null
    }
    active.value = false
    recovering.value = false
  }

  function captureTarget() {
    const id = characterId()
    const token = mountRequest
    return { id, current: () => token === mountRequest && id === characterId() }
  }

  function begin(kind: NonNullable<typeof operation.value>) {
    mountRequest++
    operation.value = kind
    return captureTarget()
  }

  async function mountModel(next: Anime25DModelRecord, current: () => boolean): Promise<boolean> {
    unmountRuntime()
    model.value = next
    error.value = ''
    updateCapabilities(ANIME_EXPRESSIONS, ANIME_MOTIONS)
    const nextCanvas = document.createElement('canvas')
    nextCanvas.className = 'anime25d-canvas'
    try {
      const { createIkiStageRuntime } = await import('@/anime25d/ikiPlayerRuntime')
      if (!current()) return false
      const container = host.value
      if (!container) throw new Error(tComposablesRoot('a25StageUnavailable'))
      container.appendChild(nextCanvas)
      const nextRuntime = await createIkiStageRuntime(nextCanvas, container, next.ikiJson, {
        captureFrame,
        onContextLost: () => {
          if (canvas === nextCanvas) recovering.value = true
        },
        onContextRestored: () => {
          if (canvas !== nextCanvas) return
          recovering.value = false
          if (busy.value) error.value = tComposablesRoot('a25ContextRestored')
          else void retry()
        },
      })
      if (!current()) {
        nextRuntime.destroy()
        nextCanvas.remove()
        return false
      }
      canvas = nextCanvas
      runtime = nextRuntime
      updateCapabilities(nextRuntime.expressions, nextRuntime.motions)
      nextRuntime.setBattery(onBattery)
      nextRuntime.setReducedMotion(reducedMotion.value)
      nextRuntime.setVisible(visible)
      if (currentEmotion && currentEmotion !== 'neutral') {
        nextRuntime.setEmotion(currentEmotion)
      }
      active.value = true
      recovering.value = false
      error.value = ''
      bindPointerListeners()
      return true
    } catch (err) {
      nextCanvas.remove()
      if (current()) {
        unmountRuntime()
        error.value = formatError(err)
      }
      return false
    }
  }

  function cancelImport() {
    if (!pendingImport) return
    pendingImport.abort()
    pendingImport = null
  }

  async function saveModel(
    { id, current }: ReturnType<typeof captureTarget>,
    name: string,
    built: IkiBuildResult,
  ): Promise<boolean> {
    const record: Anime25DModelRecord = {
      characterId: id,
      schemaVersion: 3,
      name,
      sourceKind: built.sourceKind,
      ikiJson: built.serialized,
      layerCount: built.layerCount,
      warnings: built.warnings,
      updatedAt: Date.now(),
    }
    await modelRequest(current, 'readwrite', store => store.put(record))
    return current() && mountModel(record, current)
  }

  async function installImport(name: string, load: (signal: AbortSignal) => Promise<IkiBuildResult>): Promise<boolean> {
    if (busy.value) return false
    const target = begin('upload')
    const { current } = target
    const controller = new AbortController()
    pendingImport = controller
    settingsError.value = ''
    try {
      const built = await load(controller.signal)
      if (!current()) return false

      return await saveModel(target, name, built)
    } catch (err) {
      if (current()) settingsError.value = tComposablesRoot('a25ImportFailed', { reason: formatError(err) })
      return false
    } finally {
      if (pendingImport === controller) pendingImport = null
      if (current()) operation.value = null
    }
  }

  function upload(file: File): Promise<boolean> {
    return installImport(file.name, async () => {
      const { importIkiOrPsdFile } = await import('@/anime25d/ikiFile')
      return importIkiOrPsdFile(file)
    })
  }

  function uploadBananaFolder(files: readonly File[]): Promise<boolean> {
    const name = files[0]?.webkitRelativePath.split('/')[0] || tComposablesRoot('a25BananaPack')
    return installImport(name, async signal => {
      const { importBananaRigFolderAsync } = await import('@/anime25d/bananaRigLauncher')
      return importBananaRigFolderAsync(files, signal)
    })
  }

  async function restore(): Promise<void> {
    cancelImport()
    const target = begin('restore')
    const { id, current } = target
    error.value = ''
    settingsError.value = ''
    unmountRuntime()
    model.value = null
    updateCapabilities(ANIME_EXPRESSIONS, ANIME_MOTIONS)
    try {
      const stored = await modelRequest<Anime25DModelRecord | LegacyAnime25DRecord | undefined>(
        current, 'readonly', store => store.get(id),
      )
      if (!current() || !stored) return
      if (isV3Record(stored)) {
        await mountModel(stored, current)
        return
      }

      // Migrate legacy PSD data only for the character still on stage.
      if (!(stored.file instanceof ArrayBuffer)) {
        error.value = tComposablesRoot('a25LegacyUnknown')
        return
      }
      try {
        const { buildIkiFromPsdAsync } = await import('@/anime25d/psdIkiLauncher')
        if (!current()) return
        const built = await buildIkiFromPsdAsync(stored.file)
        if (!current()) return
        await saveModel(target, stored.name || tComposablesRoot('a25MigratedPsd'), built)
      } catch (err) {
        if (current()) error.value = tComposablesRoot('a25LegacyMigrateFailed', { reason: formatError(err) })
      }
    } catch (err) {
      if (current()) error.value = tComposablesRoot('a25ReadFailed', { reason: formatError(err) })
    } finally {
      if (current()) operation.value = null
    }
  }

  async function retry(): Promise<boolean> {
    if (busy.value) return false
    const next = model.value
    if (!next || next.characterId !== characterId()) {
      await restore()
      return active.value
    }
    const { current } = begin('retry')
    try {
      return await mountModel(next, current)
    } finally {
      if (current()) operation.value = null
    }
  }

  async function remove(): Promise<void> {
    if (busy.value || model.value?.characterId !== characterId()) return
    const { id, current } = begin('remove')
    settingsError.value = ''
    try {
      await modelRequest(current, 'readwrite', store => store.delete(id))
      if (!current()) return
      unmountRuntime()
      model.value = null
      error.value = ''
      updateCapabilities(ANIME_EXPRESSIONS, ANIME_MOTIONS)
    } catch (err) {
      if (current()) settingsError.value = tComposablesRoot('a25RestoreFailed', { reason: formatError(err) })
    } finally {
      if (current()) operation.value = null
    }
  }

  function reconcileIdleModel() {
    // An import, save or restore owns its commit. Reclaim only a completely
    // mounted visual instance; the selected record remains in IndexedDB.
    if (busy.value) return
    if (hiddenIdle && runtime && active.value) {
      parked = model.value
      unmountRuntime()
    } else if (!hiddenIdle && visible && parked) {
      const restore = parked === model.value && parked.characterId === characterId() && !runtime
      parked = null
      if (restore) void retry()
    }
  }
  watch(operation, reconcileIdleModel)
  onMounted(() => { stopIdle = observeWindowResourceIdle(idle => { hiddenIdle = idle; reconcileIdleModel() }) })

  function setVisible(next: boolean) {
    visible = Boolean(next)
    runtime?.setVisible(visible)
    reconcileIdleModel()
  }

  function setBattery(next: boolean) {
    onBattery = Boolean(next)
    runtime?.setBattery(onBattery)
  }

  function setSpeaking(next: boolean) {
    runtime?.setSpeaking(next)
  }

  function setMouth(value: number) {
    runtime?.setMouth(value)
  }

  function setAudioLevel(level: number, peak = level) {
    runtime?.setAudioLevel(level, peak)
  }

  function setEmotion(value: string) {
    currentEmotion = value
    runtime?.setEmotion(value)
  }

  function setPresence(value?: string) {
    if (!runtime) return
    if (value === 'speaking' || value === 'replying') {
      runtime.setSpeaking(true)
    } else if (value === 'idle' || !value) {
      runtime.setSpeaking(false)
    }
  }

  function setExpression(id: string): boolean {
    return runtime?.setExpression(id) ?? false
  }

  function playMotion(group: string): boolean {
    return runtime?.playMotion(group) ?? false
  }

  function setGlobalPointer(
    screenX: number,
    screenY: number,
    windowBounds: { x: number; y: number; width: number; height: number },
  ) {
    globalPointerActive = true
    if (!runtime || !windowBounds.width || !windowBounds.height) return
    const nx = ((screenX - windowBounds.x) / windowBounds.width) * 2 - 1
    const ny = ((screenY - windowBounds.y) / windowBounds.height) * 2 - 1
    runtime.setGazeTarget(nx, ny)
  }

  function releasePointerFocus() {
    globalPointerActive = false
    runtime?.clearGazeTarget()
  }

  watch(reducedMotion, value => {
    runtime?.setReducedMotion(value)
  })

  onBeforeUnmount(() => {
    stopIdle?.()
    parked = null
    cancelImport()
    mountRequest++
    unmountRuntime()
  })

  return {
    active,
    selected,
    busy,
    operation,
    restoring,
    recovering,
    modelName,
    sourceKind,
    layerCount,
    warnings,
    error,
    settingsError,
    expressions,
    motions,
    captureTarget,
    upload,
    uploadBananaFolder,
    restore,
    retry,
    remove,
    setVisible,
    setBattery,
    setSpeaking,
    setMouth,
    setAudioLevel,
    setEmotion,
    setPresence,
    setExpression,
    playMotion,
    setGlobalPointer,
    releasePointerFocus,
  }
}
