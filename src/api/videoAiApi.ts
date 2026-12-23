import { isRecord as record } from '../utils/dataRecords.ts'
import { buildChatCompletionContext, type ChatCompletionConfig } from '../utils/chatTranslateRequest.ts'
import { apiClient, ApiClientError } from './client'
import { tApiVideo } from '../i18n/apiVideo'
import type { VideoDefaults, VideoShotSize } from './videoApi'
import { isVideoShotSize, isVideoCamera, isVideoMotion, isVideoDuration } from './videoRequests'

export type VideoAiSource = 'api' | 'ollama' | 'chatgpt' | 'strata'

export interface VideoAiStatusResponse {
  ok: true
  available: boolean
  source: VideoAiSource | null
  model: string
  label: string
  reason?: string
}

interface VideoAiRewriteInput {
  /** 角色锚点（仅作身份参考，LLM 不在描述里重复它）。 */
  identity?: string
  prompt: string
  shotSize?: VideoShotSize | null
  camera?: VideoDefaults['camera']
  motion?: VideoDefaults['motion']
  dialogue?: string
}

interface VideoAiRewriteResponse {
  ok: true
  source: VideoAiSource
  model: string
  shot: {
    prompt: string
    shotSize: VideoShotSize | null
    camera: VideoDefaults['camera']
    motion: VideoDefaults['motion']
    dialogue: string
  }
}

interface VideoAiPolishShotInput {
  prompt: string
  shotSize?: VideoShotSize | null
  camera?: VideoDefaults['camera']
  motion?: VideoDefaults['motion']
  dialogue?: string
}

interface VideoAiPolishInput {
  identity?: string
  shots: VideoAiPolishShotInput[]
}

interface VideoAiPolishShot {
  /** null = 保持当前值（AI 认为不需要动）。 */
  shotSize: VideoShotSize | null
  camera: VideoDefaults['camera'] | null
  motion: VideoDefaults['motion'] | null
  dialogue: string | null
}

interface VideoAiPolishResponse {
  ok: true
  source: VideoAiSource
  model: string
  shots: VideoAiPolishShot[]
}

interface VideoAiDialogueInput {
  identity?: string
  prompt: string
  currentDialogue?: string
  mood?: string
}

interface VideoAiDialogueOption {
  text: string
  label: string
}

interface VideoAiDialogueResponse {
  ok: true
  source: VideoAiSource
  model: string
  options: VideoAiDialogueOption[]
}

interface VideoAiReviewShotInput {
  prompt: string
  shotSize?: VideoShotSize | null
  camera?: VideoDefaults['camera']
  motion?: VideoDefaults['motion']
  dialogue?: string
}

export interface VideoAiIssue {
  index: number
  severity: 'error' | 'warn'
  field: 'prompt' | 'shotSize' | 'camera' | 'motion' | 'dialogue' | 'continuity'
  message: string
  suggestion: string
}

interface VideoAiReviewResponse {
  ok: true
  source: VideoAiSource
  model: string
  issues: VideoAiIssue[]
}

interface VideoAiScriptInput {
  identity?: string
  story: string
  shotCount?: number
  totalSeconds?: number
  characterLabels?: string[]
}

export interface VideoAiScriptShot {
  prompt: string
  shotSize: VideoShotSize | null
  camera: VideoDefaults['camera']
  motion: VideoDefaults['motion']
  dialogue: string
  duration: Exclude<VideoDefaults['duration'], 2>
}

interface VideoAiScriptResponse {
  ok: true
  source: VideoAiSource
  model: string
  shots: VideoAiScriptShot[]
}

const text = (value: unknown): value is string => typeof value === 'string'
function invalid(detail: string): never {
  throw new ApiClientError(tApiVideo('aiInvalidResponse', { detail }), { kind: 'invalid-response' })
}
const isVideoAiSource = (value: unknown): value is VideoAiSource =>
  value === 'api' || value === 'ollama' || value === 'chatgpt' || value === 'strata'

function responseHeader(value: Record<string, unknown>): Pick<VideoAiRewriteResponse, 'ok' | 'source' | 'model'> {
  if (value.ok !== true || !isVideoAiSource(value.source) || !text(value.model)) invalid(tApiVideo('aiHeaderIncomplete'))
  return { ok: true, source: value.source, model: value.model }
}
function responseList(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) invalid(tApiVideo('aiNotList', { field }))
  return value
}
function readShot(value: unknown): VideoAiRewriteResponse['shot'] {
  if (!record(value) || !text(value.prompt) || value.prompt.length > 4000
    || !(value.shotSize === null || isVideoShotSize(value.shotSize))
    || !isVideoCamera(value.camera) || !isVideoMotion(value.motion)
    || !text(value.dialogue) || value.dialogue.length > 300) invalid(tApiVideo('aiShotInvalid'))
  return { prompt: value.prompt, shotSize: value.shotSize, camera: value.camera, motion: value.motion, dialogue: value.dialogue }
}
function readPolishShot(value: unknown): VideoAiPolishShot {
  if (!record(value) || !(value.shotSize === null || isVideoShotSize(value.shotSize))
    || !(value.camera === null || isVideoCamera(value.camera))
    || !(value.motion === null || isVideoMotion(value.motion))
    || !(value.dialogue === null || text(value.dialogue) && value.dialogue.length <= 300)) invalid(tApiVideo('aiPolishInvalid'))
  // null keeps the original field; an empty dialogue deliberately clears it.
  return { shotSize: value.shotSize, camera: value.camera, motion: value.motion, dialogue: value.dialogue }
}
function readDialogueOption(value: unknown): VideoAiDialogueOption {
  if (!record(value) || !text(value.text) || !value.text.trim() || value.text.length > 60
    || !text(value.label) || value.label.length > 12) invalid(tApiVideo('aiDialogueInvalid'))
  return { text: value.text, label: value.label }
}
function readIssue(value: unknown, shotCount: number): VideoAiIssue {
  if (!record(value) || typeof value.index !== 'number' || !Number.isSafeInteger(value.index) || value.index < 0 || value.index >= shotCount
    || (value.severity !== 'error' && value.severity !== 'warn')
    || (value.field !== 'prompt' && value.field !== 'shotSize' && value.field !== 'camera'
      && value.field !== 'motion' && value.field !== 'dialogue' && value.field !== 'continuity')
    || !text(value.message) || !value.message.trim() || value.message.length > 120
    || !text(value.suggestion) || value.suggestion.length > 120) invalid(tApiVideo('aiIssueInvalid'))
  return { index: value.index, severity: value.severity, field: value.field, message: value.message, suggestion: value.suggestion }
}
function readScriptShot(value: unknown): VideoAiScriptShot {
  const shot = readShot(value)
  if (!shot.prompt.trim() || !record(value) || !isVideoDuration(value.duration)) invalid(tApiVideo('aiScriptInvalid'))
  return { ...shot, duration: value.duration }
}

async function resolveVideoChatConfig(signal?: AbortSignal): Promise<ChatCompletionConfig | undefined> {
  const ctx = await buildChatCompletionContext(signal)
  return ctx.provider ? ctx : undefined
}

export async function fetchVideoAiStatus(signal?: AbortSignal): Promise<VideoAiStatusResponse> {
  const value = await apiClient.request<Record<string, unknown>>('/api/video-ai/status', { cache: 'no-store', signal, timeoutMs: 8_000 })
  if (value.ok !== true || typeof value.available !== 'boolean'
    || !(value.source === null || isVideoAiSource(value.source))
    || (value.available && value.source === null) || !text(value.model) || !text(value.label)
    || (value.reason !== undefined && !text(value.reason))) invalid(tApiVideo('aiStatusInvalid'))
  if (!value.available) {
    const personal = await resolveVideoChatConfig(signal)
    if (personal?.provider === 'api' && personal.api?.model) {
      return { ok: true, available: true, source: 'api', model: personal.api.model, label: `API · ${personal.api.model}` }
    }
  }
  return { ok: true, available: value.available, source: value.source, model: value.model, label: value.label,
    ...(value.reason === undefined ? {} : { reason: value.reason }) }
}

export async function rewriteVideoShot(input: VideoAiRewriteInput, signal?: AbortSignal): Promise<VideoAiRewriteResponse> {
  const chatConfig = await resolveVideoChatConfig(signal)
  const value = await apiClient.request<Record<string, unknown>>('/api/video-ai/rewrite', {
    method: 'POST', body: chatConfig ? { ...input, chatConfig } : input, signal, timeoutMs: 150_000,
  })
  return { ...responseHeader(value), shot: readShot(value.shot) }
}

export async function polishVideoShots(input: VideoAiPolishInput, signal?: AbortSignal): Promise<VideoAiPolishResponse> {
  const shotCount = input.shots.length
  const chatConfig = await resolveVideoChatConfig(signal)
  const value = await apiClient.request<Record<string, unknown>>('/api/video-ai/polish', {
    method: 'POST', body: chatConfig ? { ...input, chatConfig } : input, signal, timeoutMs: 150_000,
  })
  const header = responseHeader(value), suggestions = responseList(value.shots, tApiVideo('aiFieldPolish'))
  if (suggestions.length > shotCount) invalid(tApiVideo('aiPolishOverflow'))
  return { ...header, shots: suggestions.map(readPolishShot) }
}

export async function suggestDialogue(input: VideoAiDialogueInput, signal?: AbortSignal): Promise<VideoAiDialogueResponse> {
  const chatConfig = await resolveVideoChatConfig(signal)
  const value = await apiClient.request<Record<string, unknown>>('/api/video-ai/dialogue', {
    method: 'POST', body: chatConfig ? { ...input, chatConfig } : input, signal, timeoutMs: 150_000,
  })
  return { ...responseHeader(value), options: responseList(value.options, tApiVideo('aiFieldDialogue')).map(readDialogueOption) }
}

export async function reviewVideoShots(shots: VideoAiReviewShotInput[], signal?: AbortSignal): Promise<VideoAiReviewResponse> {
  const shotCount = shots.length
  const chatConfig = await resolveVideoChatConfig(signal)
  const value = await apiClient.request<Record<string, unknown>>('/api/video-ai/review', {
    method: 'POST', body: chatConfig ? { shots, chatConfig } : { shots }, signal, timeoutMs: 150_000,
  })
  return { ...responseHeader(value), issues: responseList(value.issues, tApiVideo('aiFieldIssues')).map(issue => readIssue(issue, shotCount)) }
}

export async function generateVideoScript(input: VideoAiScriptInput, signal?: AbortSignal): Promise<VideoAiScriptResponse> {
  const chatConfig = await resolveVideoChatConfig(signal)
  const value = await apiClient.request<Record<string, unknown>>('/api/video-ai/script', {
    method: 'POST', body: chatConfig ? { ...input, chatConfig } : input, signal, timeoutMs: 180_000,
  })
  return { ...responseHeader(value), shots: responseList(value.shots, tApiVideo('aiFieldScript')).map(readScriptShot) }
}
