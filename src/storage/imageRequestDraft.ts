import { confirmProfileKeys } from '@/platform/web/profileStorage'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { IMAGE_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { newRequestDraft, readRequestDraft, type RequestDraft } from './requestDraft'
import type { AnimaSubmission } from '@/types/animaSubmission'

/** A window's frozen image intent. Submitted means POST may have happened. */
export interface ImageRequestDraft extends RequestDraft {
  submission: AnimaSubmission
  resultId?: string
  signature?: string
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
export function readImageRequestDraft(slot: string): ImageRequestDraft | null {
  const value = readRequestDraft(slot)
  if (!value) return null
  if (!record(value.submission) || !['anima', 'krea2'].includes(String(value.submission.family))
    || !record(value.submission.request) || !(value.submission.context === null || record(value.submission.context))
    || value.resultId !== undefined && typeof value.resultId !== 'string'
    || value.signature !== undefined && typeof value.signature !== 'string') throw new Error(tStorageRuntime('imageReqIdUnreadable'))
  const request = value.submission.request
  if (!['prompt', 'negative', 'profileId', 'modelId'].every(key => typeof request[key] === 'string')
    || !['width', 'height', 'steps', 'cfg'].every(key => typeof request[key] === 'number' && Number.isFinite(request[key]))
    || !(request.character === null || typeof request.character === 'string')
    || !(request.loraId === null || typeof request.loraId === 'string')
    || !(request.loraStrength === null || typeof request.loraStrength === 'number' && Number.isFinite(request.loraStrength)))
    throw new Error(tStorageRuntime('imageReqParamsUnreadable'))
  return value as unknown as ImageRequestDraft
}
export function newImageRequestDraft(submission: AnimaSubmission, runtime: boolean): ImageRequestDraft {
  return { ...newRequestDraft(runtime), submission: JSON.parse(JSON.stringify(submission)) as AnimaSubmission }
}

export function confirmImageRequestDraft() {
  return confirmProfileKeys([IMAGE_REQUEST_DRAFT_KEY], true)
}
