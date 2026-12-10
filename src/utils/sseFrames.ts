import { createStreamLineReader } from './streamLines'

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
