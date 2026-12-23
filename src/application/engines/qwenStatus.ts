import { qwenModels } from '../../config/directImageModels.ts'
import { ModelCapabilityError, readImageModels } from './imageModelStatus.ts'
import { tAppEngines } from '../../i18n/appEngines.ts'

export function readQwenModels(rows: readonly unknown[]) {
  return readImageModels(qwenModels, rows, (_model, _selected, status) => {
    if (!status.licenseUrl.startsWith('https://huggingface.co/Qwen/')) throw new ModelCapabilityError(tAppEngines('qwenInfoInvalid'))
    return status
  })
}
