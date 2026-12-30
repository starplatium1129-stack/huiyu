import { mossModels } from '../../config/directImageModels.ts'
import { ModelCapabilityError, readImageModels } from './imageModelStatus.ts'
import { tAppEngines } from '../../i18n/appEngines.ts'

export function readMossModels(rows: readonly unknown[]) {
  return readImageModels(mossModels, rows, (model, selected, status) => {
    if (status.licenseUrl !== selected.licenseUrl) throw new ModelCapabilityError(tAppEngines('mossInfoInvalid'))
    const { zeroPython } = status
    if ('runner' in selected.spec && selected.spec.runner === 'sd-cpp' && !zeroPython) throw new ModelCapabilityError(tAppEngines('mossRuntimeInvalid'))
    const acceleration = model.mossAcceleration
    if (acceleration !== undefined && acceleration !== null && (!Array.isArray(acceleration)
      || acceleration[0] !== 'off' || (!(zeroPython && acceleration.length === 1)
        && (acceleration.length !== 2 || acceleration[1] !== 'spectrum')))) throw new ModelCapabilityError(tAppEngines('mossAccelInvalid'))
    const precision = model.mossTextPrecision
    if (model.mossAdaptiveSpectrum != null && typeof model.mossAdaptiveSpectrum !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossAdaptiveInvalid'))
    if (model.mossErSde != null && typeof model.mossErSde !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossErSdeInvalid'))
    if (model.mossRemacri !== undefined && typeof model.mossRemacri !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossRemacriInvalid'))
    if (model.mossSpectrumFlexWindow !== undefined && typeof model.mossSpectrumFlexWindow !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossFlexInvalid'))
    if (precision !== undefined && precision !== null && (!Array.isArray(precision)
      || !(precision.length === 2 || precision.length === 3) || precision[0] !== 'bf16' || precision[1] !== 'fp8'
      || precision.length === 3 && precision[2] !== 'int8')) throw new ModelCapabilityError(tAppEngines('mossPrecisionInvalid'))
    if (model.mossCompile !== undefined && model.mossCompile !== null && typeof model.mossCompile !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossCompileInvalid'))
    if (model.mossFp16Ready !== undefined && typeof model.mossFp16Ready !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossFp16Invalid'))
    if (model.mossInt8Ready !== undefined && typeof model.mossInt8Ready !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossWeightInvalid'))
    if (model.mossTextInt8Ready !== undefined && typeof model.mossTextInt8Ready !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossTextWeightInvalid'))
    if (model.mossTextBf16Ready !== undefined && typeof model.mossTextBf16Ready !== 'boolean') throw new ModelCapabilityError(tAppEngines('mossTextWeightInvalid'))
    const mossTextBf16Ready = model.mossTextBf16Ready !== false
    const mossUpscalers = Array.isArray(model.mossUpscalers)
      ? model.mossUpscalers.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : []
    return { ...status, mossSpectrum: Array.isArray(acceleration) && acceleration.includes('spectrum'),
      mossAdaptiveSpectrum: model.mossAdaptiveSpectrum === true, mossErSde: model.mossErSde === true,
      mossFlexWindow: model.mossSpectrumFlexWindow === true, mossRemacri: model.mossRemacri === true || mossUpscalers.length > 0,
      mossUpscalers,
      mossTextBf16Ready, mossFp8: mossTextBf16Ready && Array.isArray(precision) && precision.includes('fp8'), mossCompile: model.mossCompile === true,
      mossFp16Ready: model.mossFp16Ready === true,
      mossInt8Ready: model.mossInt8Ready === true,
      mossTextInt8Ready: Array.isArray(precision) && precision.includes('int8') && model.mossTextInt8Ready === true }
  })
}
