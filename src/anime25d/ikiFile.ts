import { loadIkiModel } from '@ikijs/format'
import { tAnime25d } from '../i18n/anime25d'
import type { IkiBuildResult } from './types'

export function parseIkiText(jsonText: string): IkiBuildResult {
  const model = loadIkiModel(jsonText)
  return {
    serialized: jsonText,
    sourceKind: 'iki',
    layerCount: model.parts.length,
    warnings: [],
  }
}

export async function importIkiOrPsdFile(file: File): Promise<IkiBuildResult> {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.iki') || lower.endsWith('.json')) {
    return parseIkiText(await file.text())
  }
  if (lower.endsWith('.psd')) {
    const [{ buildIkiFromPsdAsync }, buffer] = await Promise.all([import('./psdIkiLauncher'), file.arrayBuffer()])
    return buildIkiFromPsdAsync(buffer)
  }
  throw new Error(tAnime25d('unsupportedFileType'))
}
