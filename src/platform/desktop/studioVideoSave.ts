import { tPlatformRuntime } from '../../i18n/platformRuntime'

/** Native portable-backup video save was retired; callers fall back to browser download. */
export function hasNativeStudioVideoSave(): boolean {
  return false
}

export async function saveStudioVideo(
  _projectId: string, _exportId: string, _versionId: string,
  _signal: AbortSignal, _progress: (completed: number, total: number) => void,
): Promise<boolean> {
  throw new Error(tPlatformRuntime('svSaveUnconfirmed'))
}
