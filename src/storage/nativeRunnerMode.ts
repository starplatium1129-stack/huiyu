import { ref } from 'vue'
import { NATIVE_RUNNER_MODE_KEY } from '@/utils/storageKeys'

export type NativeRunnerMode = 'sdcpp' | 'python'

export function isSdCppModelId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.endsWith('-sdcpp')
}

export function isDualRunnerModelId(id: string | null | undefined): boolean {
  return typeof id === 'string' && (id.startsWith('anima-') || id.startsWith('moss-'))
}

function readStoredRunnerMode(): NativeRunnerMode | null {
  try {
    const value = localStorage.getItem(NATIVE_RUNNER_MODE_KEY)
    return value === 'sdcpp' || value === 'python' ? value : null
  } catch {
    return null
  }
}

const initialStored = readStoredRunnerMode()
export const nativeRunnerMode = ref<NativeRunnerMode>(initialStored ?? 'sdcpp')
let explicitRunnerMode = initialStored !== null

export function setNativeRunnerMode(mode: NativeRunnerMode) {
  nativeRunnerMode.value = mode
  explicitRunnerMode = true
  try { localStorage.setItem(NATIVE_RUNNER_MODE_KEY, mode) } catch { /* ignore storage restrictions */ }
}

export function syncNativeRunnerModeFromModel(modelId: string | null | undefined, force = false) {
  if (!isDualRunnerModelId(modelId)) return
  const inferred: NativeRunnerMode = isSdCppModelId(modelId) ? 'sdcpp' : 'python'
  if (force || !explicitRunnerMode) setNativeRunnerMode(inferred)
}

export function stripSdCppLabelSuffix(label: string): string {
  return label.replace(/\s*·\s*免 Python 原生$/, '')
}

export function counterpartModelId<T extends { id: string; available?: boolean }>(
  currentId: string,
  models: readonly T[],
  targetMode: NativeRunnerMode,
): string {
  const wantSdCpp = targetMode === 'sdcpp'
  const filtered = models.filter(model => isSdCppModelId(model.id) === wantSdCpp)
  if (!filtered.length) return currentId
  if (filtered.some(model => model.id === currentId)) return currentId
  const exact = wantSdCpp ? `${currentId}-sdcpp` : currentId.replace(/-sdcpp$/, '')
  return filtered.find(model => model.id === exact && model.available !== false)?.id
    ?? filtered.find(model => model.id === exact)?.id
    ?? filtered.find(model => model.available !== false)?.id
    ?? filtered[0]?.id
    ?? currentId
}
