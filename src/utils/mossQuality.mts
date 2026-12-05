import qualityTags from '../../runtime-rs/src/images/moss-quality.json' with { type: 'json' }

export function withMossQuality(caption: string, separator: string) {
  const authored = new Set(caption.split(/[,\n]/).map(token => token.trim().toLowerCase()))
  const missing = qualityTags.filter(token => !authored.has(token))
  return [missing.join(', '), caption].filter(Boolean).join(separator)
}
