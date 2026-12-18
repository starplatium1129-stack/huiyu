import type { ControlStatus, VoiceProfileView } from '../../types/api'

export interface VoiceEdit { id: string; patch: VoiceProfileView; imported?: VoiceProfileView }

/** Keep other profiles, saved reference slots and unedited metadata when applying a draft. */
export function mergeVoiceEdits(current: NonNullable<ControlStatus['voices']>, changes: readonly VoiceEdit[]) {
  const voices = { ...current }
  const refs = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  for (const { id, patch, imported } of changes) {
    const saved = voices[id], profile = { ...imported, ...saved, ...patch }
    if (imported) profile.references = { ...refs(imported.references), ...refs(saved?.references) }
    if (!saved) {
      profile.promptLang ??= 'ja'
      profile.textLang ??= 'ja'
    }
    voices[id] = profile
  }
  return voices
}
