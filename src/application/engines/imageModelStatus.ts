import type { DirectImageModelStatus } from '../../config/directImageModels.ts'
import { isRecord } from '../../utils/dataRecords.ts'

/** Match by local identity. Ambiguous or incompatible metadata must never enable a model. */
export function readImageModels<T extends { value: string; licenseUrl?: string; spec: { family: string } }>(
  catalog: readonly T[], rows: readonly unknown[],
  decode: (model: Record<string, unknown>, selected: T, status: DirectImageModelStatus) => DirectImageModelStatus,
): DirectImageModelStatus[] {
  const indexed = new Map<string, Record<string, unknown> | null>()
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== 'string') continue
    indexed.set(row.id, indexed.has(row.id) ? null : row)
  }
  return catalog.map(selected => {
    const model = indexed.get(selected.value)
    function unavailable(unavailableReason: string): DirectImageModelStatus {
      return { id: selected.value, available: false, unavailableReason, licenseUrl: selected.licenseUrl ?? '' }
    }
    if (model === undefined) return unavailable('后端未登记此版本，请更新并重启绘遇')
    if (!model) return unavailable('模型标识重复，请核对后端版本')
    if (model.family !== selected.spec.family || typeof model.available !== 'boolean'
      || !(model.unavailableReason === null || typeof model.unavailableReason === 'string')
      || typeof model.licenseUrl !== 'string') return unavailable('模型信息无效，请更新并重启后端')
    try {
      return decode(model, selected, {
        id: selected.value, available: model.available, unavailableReason: model.unavailableReason,
        licenseUrl: model.licenseUrl, zeroPython: model.zeroPython === true,
      })
    }
    catch (error) {
      if (!(error instanceof ModelCapabilityError)) throw error
      return unavailable(error.message)
    }
  })
}

export class ModelCapabilityError extends Error {}
