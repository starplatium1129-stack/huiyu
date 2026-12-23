import type { DirectImageModelStatus } from '../../config/directImageModels.ts'
import { isRecord } from '../../utils/dataRecords.ts'
import { tAppEngines } from '../../i18n/appEngines.ts'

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
    if (model === undefined) return unavailable(tAppEngines('modelUnregistered'))
    if (!model) return unavailable(tAppEngines('modelIdDuplicate'))
    if (model.family !== selected.spec.family || typeof model.available !== 'boolean'
      || !(model.unavailableReason === null || typeof model.unavailableReason === 'string')
      || typeof model.licenseUrl !== 'string') return unavailable(tAppEngines('modelInfoInvalid'))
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
