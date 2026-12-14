import {
  isMossAcceleration, isMossMemoryMode, validMossSpectrumFlexWindow, mossModels, qwenModels, validDirectSize, validDirectSteps, validDirectCfg,
  type DirectImageModelStatus,
} from '../../config/directImageModels.ts'
import type { DirectImageForm } from '../../types/directImageForm'
import { compileMossPrompt } from '../../utils/mossPrompt.ts'

export const directImageEngines = {
  moss: { family: 'moss-image', label: 'MOSS', alignment: mossModels[0].spec.alignment, maxSize: mossModels[0].spec.maxSize, modelOptions: mossModels },
  qwen: { family: 'qwen-image', label: 'Qwen', alignment: qwenModels[0].spec.alignment, maxSize: qwenModels[0].spec.maxSize, modelOptions: qwenModels },
} as const

function mossOptions(form: DirectImageForm, selected?: DirectImageModelStatus) {
  if (!validDirectCfg(form.cfg)) throw new Error('CFG 需为 0—20 内的数值')
  if (form.mossSampler === 'er-sde' && !selected?.mossErSde) throw new Error('当前后端尚未提供 ER-SDE 预览，请选择 Euler 或更新后端')
  if (!isMossAcceleration(form.mossAcceleration)
    || form.mossAcceleration === 'spectrum' && !selected?.mossSpectrum
    || form.mossAcceleration === 'spectrum-adaptive' && !selected?.mossAdaptiveSpectrum) throw new Error('当前后端不支持所选预测模式，请更换缓存加速模式')
  if (!validMossSpectrumFlexWindow(form.mossSpectrumFlexWindow)
    || form.mossAcceleration !== 'off' && !selected?.mossFlexWindow) throw new Error('请选择 0–2 之间的 Spectrum 加速强度，并确认后端支持窗口调节')
  if (!['auto', 'bf16', 'fp8', 'int8'].includes(form.mossTextPrecision)
    || form.mossTextPrecision === 'bf16' && selected?.mossTextBf16Ready === false
    || form.mossTextPrecision === 'fp8' && !selected?.mossFp8
    || form.mossTextPrecision === 'int8' && !selected?.mossTextInt8Ready) throw new Error('请选择已准备好的 MOSS 文本编码器')
  if (typeof form.mossCompile !== 'boolean' || form.mossCompile && !selected?.mossCompile) throw new Error('当前后端尚未提供 MOSS 编译，请更新并重启或关闭内核编译')
  if (!['auto', 'fp16', 'int8'].includes(form.mossWeightPrecision)
    || form.mossWeightPrecision === 'fp16' && !selected?.mossFp16Ready
    || form.mossWeightPrecision === 'int8' && !selected?.mossInt8Ready) throw new Error('所选主模型权重未准备，请选择自动或已导入的精度')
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
  if (!spec || form.prompt.trim().length > 12000 || (recipe?.negative ?? form.negative).length > 8000) throw new Error('模型或提示词参数无效')
  const { alignment, maxSize, distilled: turbo } = spec
  if (![form.width, form.height].every(n => validDirectSize(n, spec))) throw new Error(`宽高需为 512—${maxSize} 内的 ${alignment} 倍数`)
  if (!randomSeed && (!Number.isInteger(form.seed) || form.seed < 0 || form.seed > 2147483647)) throw new Error('种子需为 0—2147483647 的整数')
  const negative = !spec.negative ? '' : (recipe?.negative ?? form.negative).trim()
  if (!turbo && (!validDirectSteps(form.steps)
    || !moss && negative && (!validDirectCfg(form.cfg) || form.cfg <= 1))) throw new Error('步数需为 1—100；有负向描述时 CFG 需大于 1 且不超过 20')
  const controls = moss ? mossOptions(form, selected) : {}
  const compiled = moss && !recipe ? compileMossPrompt(form.prompt, negative, form) : { prompt: form.prompt.trim(), negative }
  if (compiled.prompt.length > 12000) throw new Error('编译后的提示词超过 12000 字符，请精简描述')
  if (!spec.edit && hasImages) throw new Error('MOSS 当前仅支持文生图，请移除编辑输入')
  return {
    modelId: form.modelId, ...compiled, ...controls,
    width: form.width, height: form.height, steps: turbo ? spec.steps : form.steps, cfg: moss || negative ? form.cfg : spec.cfg,
    ...(randomSeed ? {} : { seed: form.seed }),
  }
}
