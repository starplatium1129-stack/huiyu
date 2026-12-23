import {
  isMossAcceleration, isMossMemoryMode, validMossSpectrumFlexWindow, mossModels, qwenModels, validDirectSize, validDirectSteps, validDirectCfg,
  type DirectImageModelStatus,
} from '../../config/directImageModels.ts'
import type { DirectImageForm } from '../../types/directImageForm'
import { compileMossPrompt } from '../../utils/mossPrompt.ts'
import { tAppEngines } from '../../i18n/appEngines.ts'

export const directImageEngines = {
  moss: { family: 'moss-image', label: 'MOSS', alignment: mossModels[0].spec.alignment, maxSize: mossModels[0].spec.maxSize, modelOptions: mossModels },
  qwen: { family: 'qwen-image', label: 'Qwen', alignment: qwenModels[0].spec.alignment, maxSize: qwenModels[0].spec.maxSize, modelOptions: qwenModels },
} as const

function mossOptions(form: DirectImageForm, selected?: DirectImageModelStatus) {
  if (!validDirectCfg(form.cfg)) throw new Error(tAppEngines('cfgRange'))
  if (form.mossSampler === 'er-sde' && !selected?.mossErSde) throw new Error(tAppEngines('mossErSdeUnavailable'))
  if (!isMossAcceleration(form.mossAcceleration)
    || form.mossAcceleration === 'spectrum' && !selected?.mossSpectrum
    || form.mossAcceleration === 'spectrum-adaptive' && !selected?.mossAdaptiveSpectrum) throw new Error(tAppEngines('mossAccelUnsupported'))
  if (!validMossSpectrumFlexWindow(form.mossSpectrumFlexWindow)
    || form.mossAcceleration !== 'off' && !selected?.mossFlexWindow) throw new Error(tAppEngines('mossFlexWindowInvalid'))
  if (!['auto', 'bf16', 'fp8', 'int8'].includes(form.mossTextPrecision)
    || form.mossTextPrecision === 'bf16' && selected?.mossTextBf16Ready === false
    || form.mossTextPrecision === 'fp8' && !selected?.mossFp8
    || form.mossTextPrecision === 'int8' && !selected?.mossTextInt8Ready) throw new Error(tAppEngines('mossTextPrecisionUnavailable'))
  if (typeof form.mossCompile !== 'boolean' || form.mossCompile && !selected?.mossCompile) throw new Error(tAppEngines('mossCompileUnavailable'))
  if (!['auto', 'fp16', 'int8'].includes(form.mossWeightPrecision)
    || form.mossWeightPrecision === 'fp16' && !selected?.mossFp16Ready
    || form.mossWeightPrecision === 'int8' && !selected?.mossInt8Ready) throw new Error(tAppEngines('mossWeightUnavailable'))
  return {
    mossAcceleration: form.mossAcceleration,
    ...(selected?.zeroPython && isMossMemoryMode(form.mossMemoryMode) && form.mossMemoryMode !== 'auto'
      ? { mossMemoryMode: form.mossMemoryMode } : {}),
    ...(selected?.mossErSde ? { mossSampler: form.mossSampler } : {}),
    ...(selected?.mossFlexWindow ? { mossSpectrumFlexWindow: form.mossSpectrumFlexWindow } : {}),
    mossTextPrecision: form.mossTextPrecision === 'auto' && !selected?.zeroPython
      ? (selected?.mossTextInt8Ready ? 'int8' : 'bf16') : form.mossTextPrecision,
    mossCompile: form.mossCompile, mossWeightPrecision: form.mossWeightPrecision,
  }
}

export function buildDirectImageRequest(mode: keyof typeof directImageEngines, form: DirectImageForm, options: {
  selected?: DirectImageModelStatus
  randomSeed: boolean
  hasImages: boolean
  recipe?: { negative: string }
}): Record<string, unknown> {
  const { selected, randomSeed, recipe, hasImages } = options
  const { modelOptions } = directImageEngines[mode]
  const moss = mode === 'moss'
  const spec = modelOptions.find(model => model.value === form.modelId)?.spec
  if (!spec || form.prompt.trim().length > 12000 || (recipe?.negative ?? form.negative).length > 8000) throw new Error(tAppEngines('modelOrPromptInvalid'))
  const { alignment, maxSize, distilled: turbo } = spec
  if (![form.width, form.height].every(n => validDirectSize(n, spec))) throw new Error(tAppEngines('sizeInvalid', { maxSize, alignment }))
  if (!randomSeed && (!Number.isInteger(form.seed) || form.seed < 0 || form.seed > 2147483647)) throw new Error(tAppEngines('seedInvalid'))
  const negative = !spec.negative ? '' : (recipe?.negative ?? form.negative).trim()
  if (!turbo && (!validDirectSteps(form.steps)
    || !moss && negative && (!validDirectCfg(form.cfg) || form.cfg <= 1))) throw new Error(tAppEngines('stepsOrCfgInvalid'))
  const controls = moss ? mossOptions(form, selected) : {}
  const compiled = moss && !recipe ? compileMossPrompt(form.prompt, negative, form) : { prompt: form.prompt.trim(), negative }
  if (compiled.prompt.length > 12000) throw new Error(tAppEngines('compiledPromptTooLong'))
  if (!spec.edit && hasImages) throw new Error(tAppEngines('mossTextOnly'))
  return {
    modelId: form.modelId, ...compiled, ...controls,
    width: form.width, height: form.height, steps: turbo ? spec.steps : form.steps, cfg: moss || negative ? form.cfg : spec.cfg,
    ...(randomSeed ? {} : { seed: form.seed }),
  }
}
