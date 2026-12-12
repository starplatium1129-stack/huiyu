import { mossModels } from '../../config/directImageModels.ts'
import { ModelCapabilityError, readImageModels } from './imageModelStatus.ts'

export function readMossModels(rows: readonly unknown[]) {
  return readImageModels(mossModels, rows, (model, selected, status) => {
    if (status.licenseUrl !== selected.licenseUrl) throw new ModelCapabilityError('MOSS 模型信息无效，请更新并重启后端')
    const { zeroPython } = status
    if ('runner' in selected.spec && selected.spec.runner === 'sd-cpp' && !zeroPython) throw new ModelCapabilityError('MOSS 原生运行库状态无效，请更新并重启后端')
    const acceleration = model.mossAcceleration
    if (acceleration !== undefined && acceleration !== null && (!Array.isArray(acceleration)
      || acceleration[0] !== 'off' || (!(zeroPython && acceleration.length === 1)
        && (acceleration.length !== 2 || acceleration[1] !== 'spectrum')))) throw new ModelCapabilityError('MOSS 加速选项无效，请更新并重启后端')
    const precision = model.mossTextPrecision
    if (model.mossAdaptiveSpectrum != null && typeof model.mossAdaptiveSpectrum !== 'boolean') throw new ModelCapabilityError('MOSS 自适应预测能力无效，请更新并重启后端')
    if (model.mossErSde != null && typeof model.mossErSde !== 'boolean') throw new ModelCapabilityError('MOSS 预览采样能力无效，请更新并重启后端')
    if (model.mossRemacri !== undefined && typeof model.mossRemacri !== 'boolean') throw new ModelCapabilityError('MOSS 超分能力无效，请更新并重启后端')
    if (model.mossSpectrumFlexWindow !== undefined && typeof model.mossSpectrumFlexWindow !== 'boolean') throw new ModelCapabilityError('MOSS Spectrum 参数能力无效，请更新并重启后端')
    if (precision !== undefined && precision !== null && (!Array.isArray(precision)
      || !(precision.length === 2 || precision.length === 3) || precision[0] !== 'bf16' || precision[1] !== 'fp8'
      || precision.length === 3 && precision[2] !== 'int8')) throw new ModelCapabilityError('MOSS 精度选项无效，请更新并重启后端')
    if (model.mossCompile !== undefined && model.mossCompile !== null && typeof model.mossCompile !== 'boolean') throw new ModelCapabilityError('MOSS 编译选项无效，请更新并重启后端')
    if (model.mossFp16Ready !== undefined && typeof model.mossFp16Ready !== 'boolean') throw new ModelCapabilityError('MOSS FP16 权重状态无效，请更新并重启后端')
    if (model.mossInt8Ready !== undefined && typeof model.mossInt8Ready !== 'boolean') throw new ModelCapabilityError('MOSS 权重状态无效，请更新并重启后端')
    if (model.mossTextInt8Ready !== undefined && typeof model.mossTextInt8Ready !== 'boolean') throw new ModelCapabilityError('MOSS 文本权重状态无效，请更新并重启后端')
    if (model.mossTextBf16Ready !== undefined && typeof model.mossTextBf16Ready !== 'boolean') throw new ModelCapabilityError('MOSS 文本权重状态无效，请更新并重启后端')
    const mossTextBf16Ready = model.mossTextBf16Ready !== false
    return { ...status, mossSpectrum: Array.isArray(acceleration) && acceleration.includes('spectrum'),
      mossAdaptiveSpectrum: model.mossAdaptiveSpectrum === true, mossErSde: model.mossErSde === true,
      mossFlexWindow: model.mossSpectrumFlexWindow === true, mossRemacri: model.mossRemacri === true,
      mossTextBf16Ready, mossFp8: mossTextBf16Ready && Array.isArray(precision) && precision.includes('fp8'), mossCompile: model.mossCompile === true,
      mossFp16Ready: model.mossFp16Ready === true,
      mossInt8Ready: model.mossInt8Ready === true,
      mossTextInt8Ready: Array.isArray(precision) && precision.includes('int8') && model.mossTextInt8Ready === true }
  })
}
