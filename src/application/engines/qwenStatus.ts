import { qwenModels } from '../../config/directImageModels.ts'
import { ModelCapabilityError, readImageModels } from './imageModelStatus.ts'

export function readQwenModels(rows: readonly unknown[]) {
  return readImageModels(qwenModels, rows, (_model, _selected, status) => {
    if (!status.licenseUrl.startsWith('https://huggingface.co/Qwen/')) throw new ModelCapabilityError('Qwen 模型信息无效，请更新并重启后端')
    return status
  })
}
