import { ref } from 'vue'
import { NATIVE_RUNNER_MODE_KEY } from '@/utils/storageKeys'

export type NativeRunnerMode = 'sdcpp' | 'python'

export function isSdCppModelId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.endsWith('-sdcpp')
}

function isDualRunnerModelId(id: string | null | undefined): boolean {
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

/** A core switch changes only the runner, never the underlying model family or version. */
export function findRunnerCounterpart<T extends { id: string }>(
  currentId: string,
  models: readonly T[],
  targetMode: NativeRunnerMode,
): T | undefined {
  const wantSdCpp = targetMode === 'sdcpp'
  if (isSdCppModelId(currentId) === wantSdCpp) return undefined
  const exact = wantSdCpp ? `${currentId}-sdcpp` : currentId.replace(/-sdcpp$/, '')
  return models.find(model => model.id === exact)
}
