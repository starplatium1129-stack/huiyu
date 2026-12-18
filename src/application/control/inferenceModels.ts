export const recommendedNativeModel = 'anima-base-v1.0-sdcpp'

interface ModelChoice { id: string; family: string; installed: boolean; zeroPython?: boolean; localVideoImport?: boolean }

/** Respect the requested or saved model only if it is available for this task. */
export function initialInferenceModel(models: readonly ModelChoice[], video: boolean, requested: string, saved: string | null) {
  const choices = video ? models.filter(model => model.family === 'video') : models
  const available = video ? choices.find(model => model.installed) ?? choices.find(model => model.localVideoImport) : undefined
  const fallback = video ? choices[0] : choices.find(model => model.id === recommendedNativeModel) ?? choices.find(model => model.zeroPython) ?? choices[0]
  return [requested, saved, available?.id, fallback?.id].find(id => choices.some(model => model.id === id))
}
