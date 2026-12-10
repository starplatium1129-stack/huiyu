import { onBeforeUnmount, reactive, ref, watch, type Ref } from 'vue'
import { ANIME_EXPRESSIONS, ANIME_MOTIONS } from '@/anime25d/capabilities'
import type {
  Anime25DCapabilityItem,
  Anime25DModelRecord,
  IkiBuildResult,
  IkiRuntimeHandle,
  IkiSourceKind,
  LegacyAnime25DRecord,
} from '@/anime25d/types'
import { useMotionPreference } from '@/composables/useMotionPreference'

const DB_NAME = 'huiyu-anime25d'
const DB_VERSION = 3
const MODEL_STORE = 'models'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(MODEL_STORE)) {
        db.createObjectStore(MODEL_STORE, { keyPath: 'characterId' })
      }
      if (db.objectStoreNames.contains('calibrations')) {
        db.deleteObjectStore('calibrations')
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('无法打开 2.5D 本地模型库。'))
  })
}

async function readRecord(characterId: string): Promise<Anime25DModelRecord | LegacyAnime25DRecord | null> {
  try {
    const db = await openDb()
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(MODEL_STORE, 'readonly')
        const req = tx.objectStore(MODEL_STORE).get(characterId)
        req.onsuccess = () => resolve((req.result as Anime25DModelRecord | LegacyAnime25DRecord | undefined) ?? null)
        req.onerror = () => reject(req.error)
      })
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

async function writeRecord(record: Anime25DModelRecord): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE, 'readwrite')
      tx.objectStore(MODEL_STORE).put(record)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error || new Error('保存 2.5D 模型失败。'))
    })
  } finally {
    db.close()
  }
}

async function deleteRecord(characterId: string): Promise<void> {
  try {
    const db = await openDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(MODEL_STORE, 'readwrite')
        tx.objectStore(MODEL_STORE).delete(characterId)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  } catch { /* 忽略清理错误 */ }
}

function isV3Record(record: Anime25DModelRecord | LegacyAnime25DRecord | null): record is Anime25DModelRecord {
  return Boolean(record && 'schemaVersion' in record && record.schemaVersion === 3 && typeof record.ikiJson === 'string')
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return '2.5D 模型加载失败，请检查文件格式。'
}

export function useAnime25DStage(
  characterId: () => string,
  host: Ref<HTMLElement | undefined>,
  captureFrame?: (canvas: HTMLCanvasElement) => void,
) {
  const active = ref(false)
  const selected = ref(false)
  const busy = ref(false)
  const restoring = ref(false)
  const recovering = ref(false)
  const modelName = ref('')
  const sourceKind = ref<IkiSourceKind | null>(null)
  const layerCount = ref(0)
  const warnings = ref<string[]>([])
  const error = ref('')

  const expressions = reactive<Anime25DCapabilityItem[]>([...ANIME_EXPRESSIONS])
  const motions = reactive<Anime25DCapabilityItem[]>([...ANIME_MOTIONS])

  const reducedMotion = useMotionPreference()

  let runtime: IkiRuntimeHandle | null = null
  let canvas: HTMLCanvasElement | null = null
  let currentIkiJson = ''
  let mountRequest = 0
  let pendingImport: AbortController | null = null
  let visible = true
  let onBattery = false
  let currentEmotion = 'neutral'
  let globalPointerActive = false
  let pointerListenerBound = false

  function updateCapabilities(nextExpressions: Anime25DCapabilityItem[], nextMotions: Anime25DCapabilityItem[]) {
    expressions.splice(0, expressions.length, ...(nextExpressions.length ? nextExpressions : ANIME_EXPRESSIONS))
    motions.splice(0, motions.length, ...(nextMotions.length ? nextMotions : ANIME_MOTIONS))
  }

  function handleWindowPointerMove(event: PointerEvent) {
    if (globalPointerActive || !runtime || !host.value || !visible) return
    const rect = host.value.getBoundingClientRect()
    if (!rect.width || !rect.height) return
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
    window.addEventListener('pointermove', handleWindowPointerMove, { passive: true })
    window.addEventListener('pointerleave', handleWindowPointerLeave)
  }

  function unbindPointerListeners() {
    if (!pointerListenerBound || typeof window === 'undefined') return
    pointerListenerBound = false
    window.removeEventListener('pointermove', handleWindowPointerMove)
    window.removeEventListener('pointerleave', handleWindowPointerLeave)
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

  async function mountIkiJson(ikiJson: string, token: number): Promise<boolean> {
    const container = host.value
    if (!container) return false

    const { createIkiStageRuntime } = await import('@/anime25d/ikiPlayerRuntime')
    if (token !== mountRequest) return false

    unmountRuntime()
    const nextCanvas = document.createElement('canvas')
    nextCanvas.className = 'anime25d-canvas'
    container.appendChild(nextCanvas)

    try {
      const nextRuntime = await createIkiStageRuntime(nextCanvas, container, ikiJson, {
        captureFrame,
        onContextLost: () => {
          recovering.value = true
        },
        onContextRestored: () => {
          if (currentIkiJson) {
            void retry()
          }
        },
      })
      if (token !== mountRequest) {
        nextRuntime.destroy()
        nextCanvas.remove()
        return false
      }
      canvas = nextCanvas
      runtime = nextRuntime
      currentIkiJson = ikiJson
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
      if (token === mountRequest) {
        active.value = false
        recovering.value = false
        error.value = formatError(err)
      }
      return false
    }
  }

  function cancelImport() {
    if (!pendingImport) return
    pendingImport.abort()
    pendingImport = null
    busy.value = false
  }

  async function installImport(name: string, load: (signal: AbortSignal) => Promise<IkiBuildResult>): Promise<boolean> {
    if (busy.value || restoring.value) return false
    const id = characterId()
    const token = ++mountRequest
    const controller = new AbortController()
    pendingImport = controller
    busy.value = true
    error.value = ''
    try {
      const built = await load(controller.signal)
      if (token !== mountRequest || characterId() !== id) return false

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
      await writeRecord(record)
      if (token !== mountRequest || characterId() !== id) return false

      selected.value = true
      modelName.value = record.name
      sourceKind.value = record.sourceKind
      layerCount.value = built.layerCount
      warnings.value = built.warnings
      return await mountIkiJson(built.serialized, token)
    } catch (err) {
      if (token === mountRequest) {
        error.value = formatError(err)
      }
      return false
    } finally {
      if (pendingImport === controller) {
        pendingImport = null
        busy.value = false
      }
    }
  }

  function upload(file: File): Promise<boolean> {
    return installImport(file.name, async () => {
      const { importIkiOrPsdFile } = await import('@/anime25d/ikiLoader')
      return importIkiOrPsdFile(file)
    })
  }

  function uploadBananaFolder(files: readonly File[]): Promise<boolean> {
    const name = files[0]?.webkitRelativePath.split('/')[0] || 'Banana 3 拆件包'
    return installImport(name, async signal => {
      const { importBananaRigFolder } = await import('@/anime25d/bananaRigImport')
      return importBananaRigFolder(files, signal)
    })
  }

  async function restore(): Promise<void> {
    cancelImport()
    const id = characterId()
    const token = ++mountRequest
    restoring.value = true
    error.value = ''
    warnings.value = []
    unmountRuntime()
    currentIkiJson = ''
    try {
      const stored = await readRecord(id)
      if (token !== mountRequest || characterId() !== id) return

      if (!stored) {
        selected.value = false
        modelName.value = ''
        sourceKind.value = null
        layerCount.value = 0
        return
      }

      // Auto-migrate legacy v1/v2 PSD ArrayBuffer records into Iki format once.
      if (!isV3Record(stored)) {
        if (stored.file instanceof ArrayBuffer) {
          try {
            const { buildIkiFromPsd } = await import('@/anime25d/ikiLoader')
            const built = buildIkiFromPsd(stored.file)
            if (token !== mountRequest || characterId() !== id) return
            const migrated: Anime25DModelRecord = {
              characterId: id,
              schemaVersion: 3,
              name: stored.name || '已迁移模型.psd',
              sourceKind: 'psd',
              ikiJson: built.serialized,
              layerCount: built.layerCount,
              warnings: built.warnings,
              updatedAt: Date.now(),
            }
            await writeRecord(migrated)
            selected.value = true
            modelName.value = migrated.name
            sourceKind.value = migrated.sourceKind
            layerCount.value = built.layerCount
            warnings.value = built.warnings
            await mountIkiJson(migrated.ikiJson, token)
            return
          } catch (err) {
            selected.value = false
            modelName.value = ''
            sourceKind.value = null
            layerCount.value = 0
            error.value = `旧版 PSD 无法自动迁移到 Iki：${formatError(err)}`
            return
          }
        }
        selected.value = false
        modelName.value = ''
        sourceKind.value = null
        layerCount.value = 0
        return
      }

      selected.value = true
      modelName.value = stored.name
      sourceKind.value = stored.sourceKind
      layerCount.value = stored.layerCount ?? 0
      warnings.value = stored.warnings ?? []
      await mountIkiJson(stored.ikiJson, token)
    } finally {
      if (token === mountRequest) restoring.value = false
    }
  }

  async function retry(): Promise<boolean> {
    if (!selected.value) return false
    const token = ++mountRequest
    busy.value = true
    error.value = ''
    try {
      if (currentIkiJson) {
        return await mountIkiJson(currentIkiJson, token)
      }
      await restore()
      return active.value
    } finally {
      if (token === mountRequest) busy.value = false
    }
  }

  async function remove(): Promise<void> {
    cancelImport()
    const id = characterId()
    mountRequest++
    unmountRuntime()
    currentIkiJson = ''
    selected.value = false
    modelName.value = ''
    sourceKind.value = null
    layerCount.value = 0
    warnings.value = []
    error.value = ''
    updateCapabilities(ANIME_EXPRESSIONS, ANIME_MOTIONS)
    await deleteRecord(id)
  }

  function setVisible(next: boolean) {
    visible = Boolean(next)
    runtime?.setVisible(visible)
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
    cancelImport()
    mountRequest++
    unmountRuntime()
  })

  return {
    active,
    selected,
    busy,
    restoring,
    recovering,
    modelName,
    sourceKind,
    layerCount,
    warnings,
    error,
    expressions,
    motions,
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
