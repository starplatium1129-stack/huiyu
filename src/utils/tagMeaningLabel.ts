const GENERIC_MEANINGS = new Set(['场景词条', '场景成人词', 'v18 训练服装词'])

/** Only an actual catalogue label can bypass the offline glossary. */
export function suppliedTagMeaning(label = ''): string {
  const supplied = String(label || '').trim()
  return supplied && !GENERIC_MEANINGS.has(supplied) ? supplied : ''
}
