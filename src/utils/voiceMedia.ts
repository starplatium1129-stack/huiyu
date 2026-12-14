const audioExtensions: Readonly<Record<string, string>> = {
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/flac': 'flac', 'audio/webm': 'webm',
  'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', 'audio/basic': 'au',
}

function containerType(bytes: Uint8Array): string | undefined {
  const head = String.fromCharCode(...bytes)
  if (/^(RIFF|RF64|BW64|RIFX)/.test(head) && head.slice(8, 12) === 'WAVE') return 'audio/wav'
  if (head.startsWith('OggS')) return 'audio/ogg'
  if (head.startsWith('fLaC')) return 'audio/flac'
  if (head.startsWith('FORM') && /^AIF[FC]/.test(head.slice(8))) return 'audio/aiff'
  if (head.startsWith('.snd')) return 'audio/basic'
  if (head.slice(4, 8) === 'ftyp' && /^(M4A |isom|iso2|mp4[12])/.test(head.slice(8))) return 'audio/mp4'
  if (head.startsWith('\x1a\x45\xdf\xa3') && head.includes('webm')) return 'audio/webm'
  // The layer bits distinguish AAC in ADTS from MPEG layer III, including MPEG 2.5.
  if (bytes.length >= 7 && bytes[0] === 0xff) {
    const [, next, third] = bytes
    if ((next & 0xf6) === 0xf0 && ((third >> 2) & 15) <= 12) return 'audio/aac'
    if ((next & 0xe6) === 0xe2 && (next & 0x18) !== 8 && (third & 12) !== 12 && third < 240) return 'audio/mpeg'
  }
}

/** Some providers send an error page with HTTP 200; the runtime may assign the configured audio MIME. */
export async function readVoiceMedia(source: Blob) {
  const declared = source.type.split(';')[0].trim().toLowerCase()
  const bytes = new Uint8Array(await source.slice(0, 256).arrayBuffer())
  let detected = containerType(bytes)
  // ID3 metadata can precede MP3 or AAC. Skip its synchsafe size without reading album art.
  if (bytes.length >= 10 && String.fromCharCode(...bytes.subarray(0, 3)) === 'ID3') {
    const offset = 10 + bytes.subarray(6, 10).reduce((size, digit) => size * 128 + digit, 0)
    if (offset + 7 <= source.size) {
      const prefix = offset + 7 <= bytes.length ? bytes.subarray(offset)
        : new Uint8Array(await source.slice(offset, offset + 12).arrayBuffer())
      detected = containerType(prefix)
    }
  }
  if (!detected) {
    if (declared && declared !== 'application/octet-stream' && !declared.startsWith('audio/')) return null
    // Keep unfamiliar binary audio downloadable, but don't replace a previous take with a text response.
    const hint = new TextDecoder().decode(bytes, { stream: source.size > bytes.length })
    const printable = !hint.includes('\ufffd') && [...hint].every(c => c >= ' ' || /\s/.test(c))
    const possibleTextHeader = declared.startsWith('audio/') && !audioExtensions[declared] && bytes.length < source.size
    if (printable && (!possibleTextHeader || /^\s*(?:<|\{|\[|error\b)/i.test(hint))) return null
  }
  const type = detected ?? declared
  const blob = type === declared ? source : source.slice(0, source.size, type)
  return { blob, extension: audioExtensions[type] ?? 'bin' }
}
