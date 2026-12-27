import * as keys from '../../utils/storageKeys.ts'
import type { ProfileDomain } from '../../../types/profile'

const artworks = new Set<string>([keys.ARTWORK_HISTORY_KV_KEY, keys.ARTWORK_HISTORY_MIGRATED_KEY, keys.ARTWORK_PROJECTS_KV_KEY, keys.ARTWORK_TRASH_KV_KEY])
const sessions = new Set<string>([keys.VIDEO_CONTEXT_KEY, keys.VIDEO_SHOTS_CONTEXT_KEY, keys.VIDEO_SCENARIO_CONTEXT_KEY,
  keys.VIDEO_DRAFT_KEY, keys.VIDEO_SHOTS_DRAFT_KEY, keys.TEMP_RESULT_KEY, keys.IMAGE_REQUEST_DRAFT_KEY, keys.COMPANION_IMAGE_REQUEST_KEY, keys.COMPANION_DRAWING_BATCH_KEY, keys.MANGA_REQUEST_DRAFT_KEY, keys.QWEN_REQUEST_DRAFT_KEY, keys.QWEN_EDITOR_REQUEST_DRAFT_KEY, keys.MOSS_REQUEST_DRAFT_KEY, keys.VIDEO_REFERENCE_IMAGE_REQUEST_KEY, keys.VIDEO_REQUEST_DRAFT_KEY, keys.VIDEO_BATCH_REQUEST_DRAFT_KEY, keys.BATCH_DRAW_PLAN_KEY, keys.SD_PENDING_QUEUE_KEY])
const histories = new Set<string>([keys.TASK_CENTER_KV_KEY, keys.SD_QUEUE_SNAPSHOT_KEY, keys.VIDEO_TASK_KEY, keys.VIDEO_SHOTS_BATCH_KEY])
const transient = new Set<string>([keys.CHAT_ARCHIVE_CHANGED_KEY, keys.CHAT_TURN_KEY, keys.CHAT_RELAY_RECEIPT_KEY,
  keys.COMPANION_CHAT_LIVE_KEY, keys.ROOM_PRESENTATION_KEY, 'huiyu:migration:barrier'])
const chats = new Set<string>(['aics_chat_v1', keys.CHAT_ARCHIVE_KV_KEY, 'aics_chat_archive_v1', keys.CHAT_RESET_KEY,
  keys.CHAT_MEMORY_KEY, keys.CHAT_USER_PROFILE_KEY, keys.RETIRED_COMPANION_CHAT_KEY])

export function profileDomainForKey(key: string): ProfileDomain | null {
  if (key === 'model-id' || key === 'texture-id' || artworks.has(key)
    || key === keys.ARTWORK_HISTORY_QUARANTINE_KEY || keys.isDeadLocalKey(key)
    || histories.has(key) || key.startsWith(keys.LOCAL_IMAGE_IMPORT_RECEIPT_PREFIX)
    || transient.has(key) || key.startsWith(keys.COMPANION_TASK_DRAFT_PREFIX)
    || key.startsWith(keys.WORKSPACE_BACKUP_PENDING_PREFIX) || key.startsWith(keys.WORKSPACE_MEDIA_PENDING_PREFIX)
    || key.startsWith(keys.LOCAL_IMAGE_IMPORT_PENDING_PREFIX)) return null
  if (chats.has(key) || key.startsWith(keys.CHAT_CHAR_HISTORY_PREFIX)) return 'chat'
  if (sessions.has(key) || key.startsWith(keys.CHAT_DRAFT_PREFIX) || key.startsWith('aics-model-draft-') || key === 'aics_pb_last_draft') return 'draft'
  if (keys.isLiveLocalKey(key) || key === keys.BACKUP_AT_KEY) return 'settings'
  return null
}
