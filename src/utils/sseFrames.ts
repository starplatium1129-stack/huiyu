import { createStreamLineReader } from './streamLines'
import { tShellUtils } from '../i18n/shellUtils.ts'

/** Rebuild complete snapshots before publishing them. A new subscription
 * never inherits pixels from the previous connection, task or workspace. */
export function createPreviewReader() {
  let previous: string | undefined
  return (progress: { previewDataUrl?: string | null } | null | undefined, reuse: unknown) => {
    if (reuse === true) {
      if (!progress || !previous || progress.previewDataUrl !== undefined)
        throw new Error(tShellUtils('sseMissingPreview'))
      progress.previewDataUrl = previous
    } else {
      previous = typeof progress?.previewDataUrl === 'string' ? progress.previewDataUrl : undefined
    }
  }
}

/** Group complete SSE lines while leaving any unfinished event buffered. */
export function createSseLineBlocks() {
  const reader = createStreamLineReader()
  let lines: string[] = []
  return (chunk: string): string[][] => {
    const blocks: string[][] = []
    for (const raw of reader.read(chunk)) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line) lines.push(line)
      else if (lines.length) {
        blocks.push(lines)
        lines = []
      }
    }
    return blocks
  }
}
