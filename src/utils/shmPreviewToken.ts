export const SHM_PREVIEW_TOKEN_PREFIX = 'shm-preview:'

export function isShmPreviewToken(value: string): boolean {
  return value.startsWith(SHM_PREVIEW_TOKEN_PREFIX)
}
