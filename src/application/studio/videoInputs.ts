import type { FirstFrameRequest, DrivingInput } from '@/types/generation'
import { tAppStudio } from '@/i18n/appStudio'

export function readFirstFrameRequest(value: FirstFrameRequest): FirstFrameRequest {
  if (!value || typeof value.key !== 'string' || !/^[\w-]{1,160}$/.test(value.key) || !['direct', 'runtime'].includes(value.transport)
    || typeof value.authority !== 'string' || !['pending', 'succeeded', 'failed', 'cancelled'].includes(value.state)
    || !value.input || typeof value.input.prompt !== 'string' || !value.input.prompt.trim()
    || !['krea2-turbo', 'krea2-turbo-fp8'].includes(value.input.modelId)
    || ![1024, 1536].includes(value.input.width) || ![1024, 1536].includes(value.input.height)
    || value.input.width === 1536 && value.input.height === 1536) throw new Error(tAppStudio('studioFirstFrameInvalid'))
  return { key: value.key, transport: value.transport, authority: value.authority, state: value.state,
    input: { prompt: value.input.prompt, modelId: value.input.modelId, width: value.input.width, height: value.input.height } }
}

export function validVideoDriverName(kind: DrivingInput, name: string): boolean {
  return kind === 'audio' ? /^(?:aics|huiyu)_video_audio_[a-f0-9]{40}\.wav$/.test(name)
    : /^aics_video_motion_[a-f0-9]{40}\.mp4$/.test(name)
}
