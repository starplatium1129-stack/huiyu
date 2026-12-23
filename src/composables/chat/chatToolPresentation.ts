import type { CompanionToolResult } from './executeCompanionTool'
import { tComposablesChatLazy, type ComposablesChatLazyMessageKey } from '@/i18n/composablesChatLazy'

const READ_ONLY_TOOLS = new Set([
  'search_drawing_catalog',
  'search_web',
  'get_workspace_info',
  'list_files',
  'read_file',
  'huiyu_query',
])

const CATALOG_KIND_KEYS: Record<string, ComposablesChatLazyMessageKey> = {
  outfit: 'catalogOutfit',
  scene: 'catalogScene',
  blueprint: 'catalogBlueprint',
  character: 'catalogCharacter',
  media: 'catalogMedia',
}

const HUIYU_ACTION_KEYS: Record<string, ComposablesChatLazyMessageKey> = {
  status: 'actionStatus',
  health: 'actionHealth',
  key: 'actionKey',
  models: 'actionModels',
  catalog: 'actionCatalog',
  detail: 'actionDetail',
  queue: 'actionQueue',
  recent: 'actionRecent',
  job: 'actionJob',
  errors: 'actionErrors',
  gallery_list: 'actionGalleryList',
  gallery_show: 'actionGalleryShow',
  preview: 'actionPreview',
  memory_search: 'actionMemorySearch',
  studio_projects: 'actionStudioProjects',
  studio_project: 'actionStudioProject',
  card_list: 'actionCardList',
  card_show: 'actionCardShow',
  draw: 'actionDraw',
  draw_preview: 'actionDrawPreview',
  batch: 'actionBatch',
  cancel: 'actionCancel',
  save: 'actionSave',
  upscale: 'actionUpscale',
  interrogate_status: 'actionInterrogateStatus',
  interrogate: 'actionInterrogate',
  voice_status: 'actionVoiceStatus',
  voice_say: 'actionVoiceSay',
  video_status: 'actionVideoStatus',
  video_preview: 'actionVideoPreview',
  video_create: 'actionVideoCreate',
  video_job: 'actionVideoJob',
  video_cancel: 'actionVideoCancel',
  video_batch: 'actionVideoBatch',
  video_concat: 'actionVideoConcat',
  video_retry: 'actionVideoRetry',
  storyboard: 'actionStoryboard',
}

export function isReadOnlyCompanionTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name)
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function str(value: unknown, max = 60): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function describeCompanionToolCall(name: string, rawArgs: string): { label: string; detail?: string } {
  const args = safeParseArgs(rawArgs)
  if (name === 'search_drawing_catalog') {
    const kindKey = CATALOG_KIND_KEYS[str(args.kind)]
    const kind = kindKey ? tComposablesChatLazy(kindKey) : ''
    const query = str(args.search) || str(args.character)
    const detail = [kind, query].filter(Boolean).join(' · ')
    return { label: tComposablesChatLazy('actionCatalog'), ...(detail ? { detail } : {}) }
  }
  if (name === 'generate_drawing_batch') {
    const action = str(args.action)
    const label = action === 'preview' ? tComposablesChatLazy('toolBatchPreview')
      : action === 'resume' ? tComposablesChatLazy('toolBatchResume')
        : action === 'cancel' ? tComposablesChatLazy('toolBatchCancel')
          : tComposablesChatLazy('toolBatchDraw')
    const ids = Array.isArray(args.ids) ? args.ids.map(item => str(item, 48)).filter(Boolean) : []
    const items = Array.isArray(args.items)
      ? args.items.map(item => item && typeof item === 'object' ? str((item as Record<string, unknown>).id || (item as Record<string, unknown>).outfitId || (item as Record<string, unknown>).prompt, 48) : '').filter(Boolean)
      : []
    const targets = ids.length ? ids : items
    const detail = targets.length > 1 ? tComposablesChatLazy('toolTargetsSummary', { first: targets[0], count: targets.length }) : targets[0] || ''
    return { label, ...(detail ? { detail } : {}) }
  }
  if (name === 'generate_character_image') {
    const detail = str(args.outfit) || str(args.description, 48) || str(args.character)
    return { label: tComposablesChatLazy('toolCharImage'), ...(detail ? { detail } : {}) }
  }
  if (name === 'generate_image_from_reference') {
    const detail = str(args.outfit) || str(args.description, 48)
    return { label: tComposablesChatLazy('toolRefImage'), ...(detail ? { detail } : {}) }
  }
  if (name === 'search_web') {
    const detail = str(args.query || args.q, 60)
    return { label: tComposablesChatLazy('toolSearchWeb'), ...(detail ? { detail } : {}) }
  }
  if (name === 'huiyu_query' || name === 'huiyu_draw' || name === 'huiyu_vision' || name === 'huiyu_media' || name === 'huiyu_drawing') {
    const action = str(args.action)
    const actionKey = HUIYU_ACTION_KEYS[action]
    const label = actionKey ? tComposablesChatLazy(actionKey) : name
    const detail = str(args.id) || str(args.search) || str(args.outfitId) || str(args.modelId) || str(args.batchKey, 36)
    return { label, ...(detail ? { detail } : {}) }
  }
  if (name === 'read_file' || name === 'write_file' || name === 'list_files' || name === 'read_image') {
    const labels: Record<string, string> = { read_file: tComposablesChatLazy('toolReadFile'), write_file: tComposablesChatLazy('toolWriteFile'), list_files: tComposablesChatLazy('toolListFiles'), read_image: tComposablesChatLazy('toolReadImage') }
    const detail = str(args.path, 60)
    return { label: labels[name] || name, ...(detail ? { detail } : {}) }
  }
  if (name === 'run_command') return { label: tComposablesChatLazy('toolRunCommand'), ...(str(args.command, 48) ? { detail: str(args.command, 48) } : {}) }
  if (name === 'capture_screen') return { label: tComposablesChatLazy('toolCaptureScreen') }
  if (name === 'get_workspace_info') return { label: tComposablesChatLazy('toolWorkspaceInfo') }
  return { label: name }
}

export function summarizeCompanionToolResult(name: string, result: CompanionToolResult): string {
  if (!result.ok) return result.output.replace(/\s+/g, ' ').trim().slice(0, 120) || tComposablesChatLazy('toolCallFailed')
  if (name === 'generate_drawing_batch' && result.drawingBatchId) return tComposablesChatLazy('toolDrawingCardMounted')
  if (result.images?.length) return tComposablesChatLazy('toolGeneratedImagesCount', { count: result.images.length })
  if (result.image) return tComposablesChatLazy('toolGeneratedImage')
  if (name === 'search_drawing_catalog') {
    try {
      const parsed = JSON.parse(result.output) as { items?: unknown[]; total?: number }
      if (Array.isArray(parsed.items)) {
        const count = parsed.items.length
        return count ? tComposablesChatLazy('toolFoundAssetsCount', { count: parsed.total ?? count }) : tComposablesChatLazy('toolNoMatchingAssets')
      }
    } catch { /* fall through */ }
  }
  if (name.startsWith('huiyu_')) {
    try {
      const parsed = JSON.parse(result.output) as Record<string, unknown>
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 120)
      if (typeof parsed.batchKey === 'string' && parsed.batchKey.trim()) return tComposablesChatLazy('toolReceiptKey', { key: parsed.batchKey.trim() })
      if (Array.isArray(parsed.items)) return tComposablesChatLazy('toolReturnedRecords', { count: parsed.items.length })
      if (Array.isArray(parsed.models)) return tComposablesChatLazy('toolReturnedModels', { count: parsed.models.length })
    } catch { /* fall through */ }
  }
  return result.output.replace(/\s+/g, ' ').trim().slice(0, 100) || tComposablesChatLazy('toolCompleted')
}
