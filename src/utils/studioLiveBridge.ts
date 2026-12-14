/**
 * 画室 ↔ 桌宠 零显存实时联动桥（BroadcastChannel + storage 兜底）。
 *
 * 只传递轻量元数据（角色 / 场景标题 / 精修标记），不触碰 GPU、不拉起本地 LLM/TTS，
 * 在 8 GB 显存或批量出图期间同样安全可用。
 */

import { imageMediaSession } from '@/platform/imageMediaSession'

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
        name: typeof parsed.image.name === 'string' ? parsed.image.name : '画室成片',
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
        '灵感笔记翻到新点子啦？快画出来给我看看！',
        '这个组合听起来很有意思呢，我在这边等你出图哦。',
      ])
    }
    if (activeChar === 'natsume') {
      return pick([
        '我的灵感笔记派上用场了？选好就动笔吧。',
        '唔，这次抽到的氛围不错，很期待成片。',
      ])
    }
    return pick([
      '抽到新灵感了，试试把它画出来吧！',
      '这组灵感配方看起来不错，期待新画面。',
    ])
  }

  if (event.refined) {
    if (activeChar === 'nene') {
      return pick([
        `${scene ? `${scene}的` : ''}精修完成啦，细节一下子精致了好多！`,
        '哇，精修升格之后的光影和质感好漂亮！',
      ])
    }
    if (activeChar === 'natsume') {
      return pick([
        `${scene ? `${scene}` : '这张图'}精修得很干净，比草稿更有味道了。`,
        '细节提上来了，这张值得收进作品册。',
      ])
    }
    return pick([
      `${scene ? `${scene}` : '作品'}精修升格完成啦，快去看看细节！`,
      '精修后的成片已经就绪，效果很棒。',
    ])
  }

  if (activeChar === 'nene') {
    return pick([
      `${scene || '新的一幕'}画好啦！要不要先收进作品册？`,
      `出图完成～${scene ? `${scene}的氛围` : '这次的光影'}我好喜欢！`,
    ])
  }
  if (activeChar === 'natsume') {
    return pick([
      `${scene || '新成片'}出来了，构图和气氛都挺顺眼。`,
      `刚画好的${scene || '这一张'}不错，要带进房间聊聊吗？`,
    ])
  }
  return pick([
    `${scene || '新画面'}已经画好了，快回画室看看吧。`,
    `画室刚完成${scene || '一张新作品'}，要不要收进作品册？`,
  ])
}
