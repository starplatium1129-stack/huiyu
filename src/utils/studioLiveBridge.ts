/**
 * 画室 ↔ 桌宠 零显存实时联动桥（BroadcastChannel + storage 兜底）。
 *
 * 只传递轻量元数据（角色 / 场景标题 / 精修标记），不触碰 GPU、不拉起本地 LLM/TTS，
 * 在 8 GB 显存或批量出图期间同样安全可用。
 */

import { imageMediaSession } from '@/platform/imageMediaSession'
import { tStudioLiveBridge } from '../i18n/studioLiveBridge.ts'

export type StudioLiveEvent =
  | {
      kind: 'drawing-completed'
      id: string
      character?: string
      sceneTitle?: string
      refined?: boolean
      at: number
    }
  | {
      kind: 'inspiration-rolled'
      id: string
      character?: string
      at: number
    }

const CHANNEL_NAME = 'huiyu:studio-live-bridge'
const STORAGE_KEY = 'huiyu:studio-live-event'
const ROOM_HANDOFF_KEY = 'huiyu:studio-room-handoff'
const MAX_EVENT_AGE_MS = 15_000
const MAX_HANDOFF_AGE_MS = 5 * 60_000

export interface StudioRoomHandoff {
  character: string
  image: {
    path: string
    name: string
    imageId?: string
  }
  sceneTitle?: string
  at: number
}

/** Roll back only this handoff if navigation fails, never a newer selection. */
export function stageStudioRoomHandoff(handoff: Omit<StudioRoomHandoff, 'at'>): (() => void) | null {
  try {
    const raw = JSON.stringify({ ...handoff, at: Date.now(), mediaSession: imageMediaSession() })
    sessionStorage.setItem(ROOM_HANDOFF_KEY, raw)
    return () => {
      if (sessionStorage.getItem(ROOM_HANDOFF_KEY) === raw) sessionStorage.removeItem(ROOM_HANDOFF_KEY)
    }
  } catch { return null }
}

export function takeStudioRoomHandoff(character?: string): StudioRoomHandoff | null {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(ROOM_HANDOFF_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as (Partial<StudioRoomHandoff> & { mediaSession?: string }) | null
    if (!parsed || typeof parsed.at !== 'number' || Date.now() - parsed.at > MAX_HANDOFF_AGE_MS
      || (parsed.mediaSession !== undefined && parsed.mediaSession !== imageMediaSession())) {
      sessionStorage.removeItem(ROOM_HANDOFF_KEY)
      return null
    }
    if (character && parsed.character && parsed.character !== character) return null
    if (!parsed.image || typeof parsed.image.path !== 'string' || !parsed.image.path) {
      sessionStorage.removeItem(ROOM_HANDOFF_KEY)
      return null
    }
    sessionStorage.removeItem(ROOM_HANDOFF_KEY)
    return {
      character: typeof parsed.character === 'string' ? parsed.character : '',
      image: {
        path: parsed.image.path,
        name: typeof parsed.image.name === 'string' ? parsed.image.name : tStudioLiveBridge('liveArtworkFallback'),
        ...(typeof parsed.image.imageId === 'string' ? { imageId: parsed.image.imageId } : {}),
      },
      ...(typeof parsed.sceneTitle === 'string' && parsed.sceneTitle ? { sceneTitle: parsed.sceneTitle } : {}),
      at: parsed.at,
    }
  } catch {
    return null
  }
}

function isValidEvent(value: unknown): value is StudioLiveEvent {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id || typeof record.at !== 'number') return false
  return record.kind === 'drawing-completed' || record.kind === 'inspiration-rolled'
}

export function publishStudioLiveEvent(
  payload: Omit<Extract<StudioLiveEvent, { kind: 'drawing-completed' }>, 'id' | 'at'>
    | Omit<Extract<StudioLiveEvent, { kind: 'inspiration-rolled' }>, 'id' | 'at'>,
): StudioLiveEvent {
  const event: StudioLiveEvent = {
    ...payload,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: Date.now(),
  } as StudioLiveEvent

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL_NAME)
      channel.postMessage(event)
      channel.close()
    }
  } catch { /* ignore unsupported environments */ }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(event))
    }
  } catch { /* ignore private-mode quota errors */ }

  return event
}

export function subscribeStudioLiveEvents(handler: (event: StudioLiveEvent) => void): () => void {
  const seen = new Set<string>()
  const deliver = (raw: unknown) => {
    if (!isValidEvent(raw)) return
    if (seen.has(raw.id) || Date.now() - raw.at > MAX_EVENT_AGE_MS) return
    seen.add(raw.id)
    if (seen.size > 64) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    handler(raw)
  }

  let channel: BroadcastChannel | null = null
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL_NAME)
      channel.onmessage = msg => deliver(msg.data)
    }
  } catch { channel = null }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY || !event.newValue) return
    try { deliver(JSON.parse(event.newValue)) } catch { /* ignore malformed payload */ }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
  }

  return () => {
    try { channel?.close() } catch { /* ignore */ }
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage)
    }
  }
}

export function buildStudioReactionLine(activeChar: string, event: StudioLiveEvent, offset = 0): string {
  const pick = (lines: readonly string[]) => lines[Math.abs(offset) % lines.length] ?? lines[0]!
  const scene = event.kind === 'drawing-completed' && event.sceneTitle?.trim()
    ? `「${event.sceneTitle.trim()}」`
    : ''

  if (event.kind === 'inspiration-rolled') {
    if (activeChar === 'nene') {
      return pick([
        tStudioLiveBridge('liveNeneIdea1'),
        tStudioLiveBridge('liveNeneIdea2'),
      ])
    }
    if (activeChar === 'natsume') {
      return pick([
        tStudioLiveBridge('liveNatsumeIdea1'),
        tStudioLiveBridge('liveNatsumeIdea2'),
      ])
    }
    return pick([
      tStudioLiveBridge('liveOtherIdea1'),
      tStudioLiveBridge('liveOtherIdea2'),
    ])
  }

  if (event.refined) {
    if (activeChar === 'nene') {
      return pick([
        scene ? tStudioLiveBridge('liveNeneRefineScene', { scene }) : tStudioLiveBridge('liveNeneRefinePlain'),
        tStudioLiveBridge('liveNeneRefine2'),
      ])
    }
    if (activeChar === 'natsume') {
      return pick([
        scene ? tStudioLiveBridge('liveNatsumeRefineScene', { scene }) : tStudioLiveBridge('liveNatsumeRefinePlain'),
        tStudioLiveBridge('liveNatsumeRefine2'),
      ])
    }
    return pick([
      scene ? tStudioLiveBridge('liveOtherRefineScene', { scene }) : tStudioLiveBridge('liveOtherRefinePlain'),
      tStudioLiveBridge('liveOtherRefine2'),
    ])
  }

  if (activeChar === 'nene') {
    return pick([
      scene ? tStudioLiveBridge('liveNeneGenScene', { scene }) : tStudioLiveBridge('liveNeneGenPlain'),
      scene ? tStudioLiveBridge('liveNeneGen2Scene', { scene }) : tStudioLiveBridge('liveNeneGen2Plain'),
    ])
  }
  if (activeChar === 'natsume') {
    return pick([
      scene ? tStudioLiveBridge('liveNatsumeGenScene', { scene }) : tStudioLiveBridge('liveNatsumeGenPlain'),
      scene ? tStudioLiveBridge('liveNatsumeGen2Scene', { scene }) : tStudioLiveBridge('liveNatsumeGen2Plain'),
    ])
  }
  return pick([
    scene ? tStudioLiveBridge('liveOtherGenScene', { scene }) : tStudioLiveBridge('liveOtherGenPlain'),
    scene ? tStudioLiveBridge('liveOtherGen2Scene', { scene }) : tStudioLiveBridge('liveOtherGen2Plain'),
  ])
}
