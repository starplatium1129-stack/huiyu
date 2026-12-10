/** Split each chunk once, joining a fragmented line only when it is complete. */
export function createStreamLineReader() {
  let pieces: string[] = []
  return {
    read(chunk: string): string[] {
      const lines: string[] = []
      let start = 0
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
        const line = chunk.slice(start, end)
        if (pieces.length) {
          pieces.push(line)
          lines.push(pieces.join(''))
          pieces = []
        } else {
          lines.push(line)
        }
        start = end + 1
      }
      if (start < chunk.length) pieces.push(chunk.slice(start))
      return lines
    },
    takeTail(suffix = ''): string {
      if (suffix) pieces.push(suffix)
      const tail = pieces.join('')
      pieces = []
      return tail
    },
  }
}
