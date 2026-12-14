import type { CompanionToolResult } from './executeCompanionTool'

const READ_ONLY_TOOLS = new Set([
  'search_drawing_catalog',
  'search_web',
  'get_workspace_info',
  'list_files',
  'read_file',
  'huiyu_query',
])

const CATALOG_KIND_LABELS: Record<string, string> = {
  outfit: '服装',
  scene: '场景',
  blueprint: '蓝图',
  character: '角色',
  media: '场景/蓝图',
}

const HUIYU_ACTION_LABELS: Record<string, string> = {
  status: '检查连接',
  health: '检查健康',
  key: '申请编号',
  models: '查绘图模型',
  catalog: '查素材库',
  detail: '查素材详情',
  queue: '查绘图队列',
  recent: '查近期任务',
  job: '查批次进度',
  errors: '查近期报错',
  gallery_list: '查作品册',
  gallery_show: '查作品详情',
  preview: '生成缩略图',
  memory_search: '查角色记忆',
  studio_projects: '查工作室项目',
  studio_project: '查项目详情',
  card_list: '查角色卡',
  card_show: '查角色卡详情',
  draw: '提交高级绘图',
  draw_preview: '预览绘图配方',
  batch: '批量绘图',
  cancel: '取消任务',
  save: '归档成图',
  upscale: '独立放大',
  interrogate_status: '查反推状态',
  interrogate: '图像反推',
  voice_status: '查语音状态',
  voice_say: '合成日语语音',
  video_status: '查视频状态',
  video_preview: '预览视频方案',
  video_create: '创建短视频',
  video_job: '查视频进度',
  video_cancel: '取消视频',
  video_batch: '分镜批量视频',
  video_concat: '拼接视频',
  video_retry: '重试视频镜头',
  storyboard: '生成分镜',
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
    const kind = CATALOG_KIND_LABELS[str(args.kind)] || ''
    const query = str(args.search) || str(args.character)
    const detail = [kind, query].filter(Boolean).join(' · ')
    return { label: '查素材库', ...(detail ? { detail } : {}) }
  }
  if (name === 'generate_drawing_batch') {
    const action = str(args.action)
    const label = action === 'preview' ? '准备出图方案'
      : action === 'resume' ? '继续出图批次'
        : action === 'cancel' ? '停止出图批次'
          : '对话出图'
    const ids = Array.isArray(args.ids) ? args.ids.map(item => str(item, 48)).filter(Boolean) : []
    const items = Array.isArray(args.items)
      ? args.items.map(item => item && typeof item === 'object' ? str((item as Record<string, unknown>).id || (item as Record<string, unknown>).outfitId || (item as Record<string, unknown>).prompt, 48) : '').filter(Boolean)
      : []
    const targets = ids.length ? ids : items
    const detail = targets.length > 1 ? `${targets[0]} 等 ${targets.length} 项` : targets[0] || ''
    return { label, ...(detail ? { detail } : {}) }
  }
  if (name === 'generate_character_image') {
    const detail = str(args.outfit) || str(args.description, 48) || str(args.character)
    return { label: '角色出图', ...(detail ? { detail } : {}) }
  }
  if (name === 'generate_image_from_reference') {
    const detail = str(args.outfit) || str(args.description, 48)
    return { label: '参考图重绘', ...(detail ? { detail } : {}) }
  }
  if (name === 'search_web') {
    const detail = str(args.query || args.q, 60)
    return { label: '联网检索', ...(detail ? { detail } : {}) }
  }
  if (name === 'huiyu_query' || name === 'huiyu_draw' || name === 'huiyu_vision' || name === 'huiyu_media' || name === 'huiyu_drawing') {
    const action = str(args.action)
    const label = HUIYU_ACTION_LABELS[action] || name
    const detail = str(args.id) || str(args.search) || str(args.outfitId) || str(args.modelId) || str(args.batchKey, 36)
    return { label, ...(detail ? { detail } : {}) }
  }
  if (name === 'read_file' || name === 'write_file' || name === 'list_files' || name === 'read_image') {
    const labels: Record<string, string> = { read_file: '读取文件', write_file: '写入文件', list_files: '浏览目录', read_image: '读取图片' }
    const detail = str(args.path, 60)
    return { label: labels[name] || name, ...(detail ? { detail } : {}) }
  }
  if (name === 'run_command') return { label: '执行命令', ...(str(args.command, 48) ? { detail: str(args.command, 48) } : {}) }
  if (name === 'capture_screen') return { label: '截取屏幕' }
  if (name === 'get_workspace_info') return { label: '查看工作区' }
  return { label: name }
}

export function summarizeCompanionToolResult(name: string, result: CompanionToolResult): string {
  if (!result.ok) return result.output.replace(/\s+/g, ' ').trim().slice(0, 120) || '调用失败'
  if (name === 'generate_drawing_batch' && result.drawingBatchId) return '已挂出图卡（后台绘制中）'
  if (result.images?.length) return `已生成 ${result.images.length} 张图片`
  if (result.image) return '已生成图片'
  if (name === 'search_drawing_catalog') {
    try {
      const parsed = JSON.parse(result.output) as { items?: unknown[]; total?: number }
      if (Array.isArray(parsed.items)) {
        const count = parsed.items.length
        return count ? `找到 ${parsed.total ?? count} 条素材` : '未找到匹配素材'
      }
    } catch { /* fall through */ }
  }
  if (name.startsWith('huiyu_')) {
    try {
      const parsed = JSON.parse(result.output) as Record<string, unknown>
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 120)
      if (typeof parsed.batchKey === 'string' && parsed.batchKey.trim()) return `回执编号 ${parsed.batchKey.trim()}`
      if (Array.isArray(parsed.items)) return `返回 ${parsed.items.length} 条记录`
      if (Array.isArray(parsed.models)) return `返回 ${parsed.models.length} 个模型`
    } catch { /* fall through */ }
  }
  return result.output.replace(/\s+/g, ' ').trim().slice(0, 100) || '已完成'
}
