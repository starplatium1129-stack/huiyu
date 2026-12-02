/** Keep the object URL alive long enough for the browser to start reading large downloads. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  let anchor: HTMLAnchorElement | undefined
  let started = false
  try {
    anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    document.body.appendChild(anchor)
    anchor.click()
    started = true
  } finally {
    try { anchor?.remove() } finally {
      if (started) window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      else URL.revokeObjectURL(url)
    }
  }
}

/** Shared by normal export and the unsaved-draft recovery action. */
export function exportDirectorBlueprint(data: Record<string, unknown>): void {
  const payload = { ...data, schema: 'aics-director-blueprint-v1', exportedAt: Date.now() }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)
  downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }), `aics-blueprint-${stamp}.json`)
}
