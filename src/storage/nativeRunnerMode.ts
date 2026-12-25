import { computed } from 'vue'
import { profileSelection } from './profileSelection'
import { NATIVE_RUNNER_MODE_KEY } from '@/utils/storageKeys'

export type NativeRunnerMode = 'sdcpp' | 'python'

export function isSdCppModelId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.endsWith('-sdcpp')
}

function isDualRunnerModelId(id: string | null | undefined): boolean {
  return typeof id === 'string' && (id.startsWith('anima-') || id.startsWith('moss-'))
}

const selection = profileSelection<NativeRunnerMode | null>(NATIVE_RUNNER_MODE_KEY, raw => raw === 'sdcpp' || raw === 'python' ? raw : null)
export const nativeRunnerMode = computed<NativeRunnerMode>(() => selection.value.value ?? 'sdcpp')

export function setNativeRunnerMode(mode: NativeRunnerMode) { selection.select(mode) }

export function syncNativeRunnerModeFromModel(modelId: string | null | undefined, force = false) {
  if (!isDualRunnerModelId(modelId)) return
  const inferred: NativeRunnerMode = isSdCppModelId(modelId) ? 'sdcpp' : 'python'
  if (force || selection.value.value === null) setNativeRunnerMode(inferred)
}

export function stripSdCppLabelSuffix(label: string): string {
  return label.replace(/\s*·\s*(?:免 Python 原生|sd\.cpp)$/i, '')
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
