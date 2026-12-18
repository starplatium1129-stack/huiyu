import {
  isInferenceSettingsSnapshot, isInferenceSettingsWire, isInferenceStatusWire,
  type InferenceSettingsWire,
} from '../../types/runtime-http.generated.ts'
import type { ApiResponseObject } from '../types/api.ts'
import { isRecord } from '../utils/dataRecords.ts'

const ACCELERATION_MODES: readonly string[] = ['auto', 'native', 'compiled-fused', 'sage', 'compiled-sage', 'compiled-fused-sage']
function compatibleSettings(value: unknown): unknown {
  return isRecord(value) && value.adapterPython === null ? { ...value, adapterPython: undefined } : value
}
function supportedSettings(value: InferenceSettingsWire): boolean {
  return ['comfy', 'native', 'remote'].includes(value.engine)
    && (value.videoEngine === 'comfy' || value.videoEngine === 'native')
    && ACCELERATION_MODES.includes(value.acceleration)
    && ['auto', 'resident', 'offload'].includes(value.memoryPolicy)
    && ['resident', 'offload'].includes(value.adapterMemoryPolicy)
}
function snapshot(value: ApiResponseObject): ApiResponseObject {
  const active = compatibleSettings(value.active), configured = compatibleSettings(value.configured)
  return active === value.active && configured === value.configured ? value : { ...value, active, configured }
}
export function isInferenceSettingsReply(value: ApiResponseObject): boolean {
  const wire = snapshot(value)
  return isInferenceSettingsSnapshot(wire) && supportedSettings(wire.active) && supportedSettings(wire.configured)
}

/** Adapt *only the validation view* of older gateways. Never overwrite actual
 * missing addresses, suggestions, or candidate metadata in the UI or on disk. */
export function isInferenceStatusReply(value: ApiResponseObject): boolean {
  let wire = snapshot(value)
  if (!isRecord(wire.discovery)) return false
  const discovery = wire.discovery
  const suggested = compatibleSettings(discovery.suggested)
  if (!isInferenceSettingsWire(suggested) || !supportedSettings(suggested)) return false
  let candidates = discovery.pythonCandidates
  if (candidates === undefined) candidates = []
  else if (Array.isArray(candidates) && candidates.some(row => isRecord(row) && (row.version === undefined || row.cuda === undefined)))
    candidates = candidates.map(row => isRecord(row) ? { version: null, cuda: false, ...row } : row)
  if (candidates !== discovery.pythonCandidates || wire.remoteAddress === undefined || wire.museRelayUrl === undefined)
    wire = { ...wire, discovery: { ...discovery, pythonCandidates: candidates },
      remoteAddress: wire.remoteAddress ?? null, museRelayUrl: wire.museRelayUrl ?? null }
  return isInferenceStatusWire(wire) && supportedSettings(wire.active) && supportedSettings(wire.configured)
}
