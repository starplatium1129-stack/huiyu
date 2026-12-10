import { createImageReadSlot } from '../utils/imageMedia'
import { validateAdapterProfile, type Live2DAdapterProfile } from './adapterProfile'
import { selectLive2DBackend } from './createBackend'
import type { Live2DModelHandle, Live2DStageSession } from './types'

/** Local, static inspection only. SDK integrity and visual verification happen at runtime. */
interface ModelIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  path?: string
}
interface ModelParameterCandidate {
  id: string
  name?: string
  sources: string[]
  semantics: string[]
}
export interface ModelInspection {
  valid: boolean
  entryPath: string
  entries: { path: string; file: File; sha256: string }[]
  fingerprint: string
  modelJson: Record<string, unknown> | null
  issues: ModelIssue[]
  candidates: {
    parameters: ModelParameterCandidate[]
    expressions: { name: string; path: string }[]
    motions: { group: string; index: number; path: string }[]
    hitAreas: { id: string; name: string }[]
  }
  totalBytes: number
}
const MODEL_IMPORT_LIMITS = Object.freeze({
  files: 512, fileBytes: 64 * 1024 * 1024, totalBytes: 256 * 1024 * 1024,
  jsonBytes: 4 * 1024 * 1024, depth: 32, textureSide: 8192,
  texturePixels: 32 * 1024 * 1024, readTimeoutMs: 10_000, inspectionTimeoutMs: 30_000,
})
// Closing/reopening the studio must not release an unfinished File read or digest.
const inspectionSlot = createImageReadSlot()

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value)

/** Strict portable paths: never decode attacker-controlled references or resolve parent segments. */
function normalizeModelPath(value: string): string | null {
  if (!value || value.length > 512 || /[\\:%?#<>|"*\u0000-\u001f\u007f]/.test(value) || value.startsWith('/')) return null
  const segments = value.split('/')
  if (segments.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return null
  return value.normalize('NFC') === value ? value : null
}

async function boundedRead(file: File, signal: AbortSignal, onTimeout: () => void): Promise<ArrayBuffer> {
  signal.throwIfAborted()
  const timer = setTimeout(onTimeout, MODEL_IMPORT_LIMITS.readTimeoutMs)
  const clearTimer = () => clearTimeout(timer)
  signal.addEventListener('abort', clearTimer, { once: true })
  try {
    const buffer = await file.arrayBuffer()
    signal.throwIfAborted()
    return buffer
  } finally { clearTimer(); signal.removeEventListener('abort', clearTimer) }
}
async function sha256(data: ArrayBuffer, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const digest = await crypto.subtle.digest('SHA-256', data)
  signal.throwIfAborted()
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
function checkJsonDepth(value: unknown, depth = 0): boolean {
  if (depth > MODEL_IMPORT_LIMITS.depth) return false
  if (value === null || typeof value !== 'object') return true
  return Object.entries(value).every(([key, child]) => !['__proto__', 'prototype', 'constructor'].includes(key) && checkJsonDepth(child, depth + 1))
}
function textureDimensions(bytes: Uint8Array): [number, number] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && [137,80,78,71,13,10,26,10].every((v, i) => bytes[i] === v)
    && String.fromCharCode(...bytes.slice(12,16)) === 'IHDR') return [view.getUint32(16), view.getUint32(20)]
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') {
    const kind = String.fromCharCode(...bytes.slice(12,16))
    const uint24 = (offset: number) => bytes[offset]! + (bytes[offset + 1]! << 8) + (bytes[offset + 2]! << 16)
    if (kind === 'VP8X' && bytes.length >= 30) return [uint24(24) + 1, uint24(27) + 1]
    if (kind === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
    }
    if (kind === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a)
      return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff]
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) return null
      const marker = bytes[offset + 1]!
      if (marker === 0xda || marker === 0xd9) return null
      if (marker === 0xff) { offset++; continue }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
      const size = view.getUint16(offset + 2)
      if (size < 2 || offset + size + 2 > bytes.length) return null
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && size >= 7)
        return [view.getUint16(offset + 7), view.getUint16(offset + 5)]
      offset += size + 2
    }
  }
  return null
}

export async function inspectModelFiles(files: readonly File[], signal: AbortSignal, entryPath?: string): Promise<ModelInspection> {
  signal.throwIfAborted()
  const selectedFiles = [...files], controller = new AbortController()
  const cancel = () => controller.abort(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  let started = false
  // Waiting for an earlier real read is part of the same 30-second budget.
  const timer = setTimeout(() => controller.abort(new Error(started
    ? '模型检查超时，请减少资源数量后重试。'
    : '上次文件读取或指纹计算尚未结束，本次等待已超时，请稍后重新选择文件夹。')), MODEL_IMPORT_LIMITS.inspectionTimeoutMs)
  try {
    const result = await inspectionSlot.read(async currentSignal => {
      started = true
      return inspectFiles(selectedFiles, entryPath, currentSignal, () => controller.abort(new Error('资源读取超时，请稍后重新选择文件夹。')))
    }, { signal: controller.signal, current: () => !controller.signal.aborted })
    controller.signal.throwIfAborted()
    if (!result) throw new DOMException('文件检查已被更新的选择替代。', 'AbortError')
    return result
  } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel) }
}

async function inspectFiles(files: readonly File[], entryPath: string | undefined, signal: AbortSignal, onReadTimeout: () => void): Promise<ModelInspection> {
  signal.throwIfAborted()
  const report: ModelInspection = {
    valid: false, entryPath: '', entries: [], fingerprint: '', modelJson: null, issues: [],
    candidates: { parameters: [], expressions: [], motions: [], hitAreas: [] }, totalBytes: 0,
  }
  const issue = (code: string, message: string, path?: string, severity: ModelIssue['severity'] = 'error') => {
    report.issues.push({ severity, code, message, ...(path ? { path } : {}) })
  }
  if (!files.length || files.length > MODEL_IMPORT_LIMITS.files) {
    issue('file-count', '请选择包含 1–512 个文件的模型文件夹。'); return report
  }
  const rawPaths = files.map(file => file.webkitRelativePath || file.name)
  if (rawPaths.some(path => !normalizeModelPath(path))) {
    issue('unsafe-path', '文件路径包含不安全或不可移植的片段。'); return report
  }
  const root = rawPaths[0]!.split('/')[0]!
  const stripRoot = files.every(file => file.webkitRelativePath) && rawPaths.every(path => path.startsWith(`${root}/`))
  const entries = new Map<string, File>()
  const casePaths = new Set<string>()
  for (const [index, file] of files.entries()) {
    const path = stripRoot ? rawPaths[index]!.slice(root.length + 1) : rawPaths[index]!
    const folded = path.toLowerCase()
    if (casePaths.has(folded)) issue('duplicate-path', '存在重复或大小写冲突的文件路径。', path)
    casePaths.add(folded)
    if (!/\.(json|moc3|png|jpe?g|webp|wav|mp3|ogg)$/i.test(path)) issue('unsupported-file', '文件夹包含不支持的资源类型；请仅选择模型资源。', path)
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MODEL_IMPORT_LIMITS.fileBytes) issue('file-size', '资源为空或超过单文件 64 MiB 限制。', path)
    report.totalBytes += file.size
    entries.set(path, file)
  }
  if (report.totalBytes > MODEL_IMPORT_LIMITS.totalBytes) issue('total-size', '模型超过总资源 256 MiB 限制。')
  const models = [...entries.keys()].filter(path => /\.model3\.json$/i.test(path))
  const selected = entryPath && stripRoot && entryPath.startsWith(`${root}/`) ? entryPath.slice(root.length + 1) : entryPath
  if (selected && (!normalizeModelPath(selected) || !models.includes(selected))) issue('entry-invalid', '选择的入口不在合法 model3.json 清单内。')
  report.entryPath = selected || (models.length === 1 ? models[0]! : '')
  if (!report.entryPath) issue('entry-required', models.length > 1 ? '发现多个模型，请明确选择入口。' : '未发现 model3.json 模型入口。')
  if (report.issues.length) return report

  const jsonFiles = new Map<string, Record<string, unknown>>()
  const inspectionStarted = Date.now()
  for (const [path, file] of [...entries.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    signal.throwIfAborted()
    if (Date.now() - inspectionStarted > MODEL_IMPORT_LIMITS.inspectionTimeoutMs) {
      issue('inspection-timeout', '模型检查超时，请减少资源数量后重试。'); return report
    }
    try {
      if (/\.json$/i.test(path) && file.size > MODEL_IMPORT_LIMITS.jsonBytes) { issue('json-size', 'JSON 超过 4 MiB 限制。', path); continue }
      const buffer = await boundedRead(file, signal, onReadTimeout)
      signal.throwIfAborted()
      if (buffer.byteLength !== file.size) { issue('read-size', '读取的资源大小与清单不一致。', path); continue }
      const fingerprint = await sha256(buffer, signal)
      signal.throwIfAborted()
      report.entries.push({ path, file, sha256: fingerprint })
      if (/\.json$/i.test(path)) {
        const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
        if (!record(parsed) || !checkJsonDepth(parsed)) issue('json-shape', 'JSON 必须为对象，且不能超过深度限制或包含危险键。', path)
        else jsonFiles.set(path, parsed as Record<string, unknown>)
      }
      if (/\.(png|jpe?g|webp)$/i.test(path)) {
        const size = textureDimensions(new Uint8Array(buffer))
        if (!size || size.some(side => !side || side > MODEL_IMPORT_LIMITS.textureSide) || size[0] * size[1] > MODEL_IMPORT_LIMITS.texturePixels)
          issue('texture-size', '纹理头无效，或尺寸超过 8192 边长／32M 像素限制。', path)
      }
      if (/\.moc3$/i.test(path) && (buffer.byteLength < 8 || new TextDecoder().decode(buffer.slice(0, 4)) !== 'MOC3')) issue('moc-header', 'moc3 文件头无效。', path)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.name === 'AbortError') throw error
      issue('read-failed', '资源读取、指纹计算或 JSON 解析失败。', path)
    }
  }
  report.modelJson = jsonFiles.get(report.entryPath) || null
  const model = report.modelJson
  if (!model) { issue('model-json', '模型入口无法解析。'); return report }
  if (model.Version !== 3) issue('model-version', '仅支持 Cubism model3 格式 Version 3。')
  const refs = record(model.FileReferences)
  if (!refs) { issue('references', '模型入口缺少 FileReferences。'); return report }
  for (const field of ['Expressions']) if (refs[field] !== undefined && !Array.isArray(refs[field])) issue('reference-shape', '表情引用必须为数组。')
  if (refs.Motions !== undefined && !record(refs.Motions)) issue('reference-shape', '动作引用必须为分组对象。')
  for (const field of ['Groups', 'HitAreas']) if (model[field] !== undefined && !Array.isArray(model[field])) issue('model-shape', '参数分组和命中区域必须为数组。')
  const directory = report.entryPath.includes('/') ? report.entryPath.slice(0, report.entryPath.lastIndexOf('/') + 1) : ''
  const reference = (value: unknown, extension: RegExp): string | null => {
    if (typeof value !== 'string' || !normalizeModelPath(value)) { issue('unsafe-reference', '模型引用缺失或含越界／远程路径。'); return null }
    const path = `${directory}${value}`
    if (!extension.test(path)) { issue('reference-type', '模型引用资源类型不受支持。', path); return null }
    if (!entries.has(path)) { issue('missing-reference', '找不到模型引用的资源。', path); return null }
    return path
  }
  reference(refs.Moc, /\.moc3$/i)
  if (!Array.isArray(refs.Textures) || !refs.Textures.length) issue('textures-required', '模型至少需要一张纹理。')
  for (const texture of list(refs.Textures)) reference(texture, /\.(png|jpe?g|webp)$/i)
  for (const field of ['Physics', 'Pose', 'UserData']) if (refs[field] !== undefined) reference(refs[field], /\.json$/i)
  const parameterMap = new Map<string, ModelParameterCandidate>()
  const parameter = (id: unknown, source: string, semantic?: string, name?: unknown) => {
    if (!identifier(id)) return
    const item = parameterMap.get(id) || { id, sources: [], semantics: [] }
    if (!item.sources.includes(source)) item.sources.push(source)
    if (semantic && !item.semantics.includes(semantic)) item.semantics.push(semantic)
    if (identifier(name)) item.name = name
    parameterMap.set(id, item)
  }
  for (const groupValue of list(model.Groups)) {
    const group = record(groupValue)
    if (group?.Target === 'Parameter') for (const id of list(group.Ids)) parameter(id, 'model3-group', typeof group.Name === 'string' ? group.Name : undefined)
  }
  if (refs.DisplayInfo !== undefined) {
    const cdi = reference(refs.DisplayInfo, /\.json$/i)
    for (const value of list(cdi && jsonFiles.get(cdi)?.Parameters)) {
      const item = record(value)
      if (item) parameter(item.Id, 'cdi', undefined, item.Name)
    }
  }
  for (const value of list(refs.Expressions)) {
    const item = record(value)
    const path = reference(item?.File, /\.exp3\.json$/i)
    if (path && identifier(item?.Name)) {
      report.candidates.expressions.push({ name: item.Name, path })
      for (const value of list(jsonFiles.get(path)?.Parameters)) parameter(record(value)?.Id, 'expression')
    } else if (path) issue('expression-name', '表情缺少合法名称。', path)
  }
  for (const [group, motions] of Object.entries(record(refs.Motions) || {})) {
    if (!identifier(group) || !Array.isArray(motions)) { issue('motion-group', '动作组定义无效。'); continue }
    for (const [index, value] of motions.entries()) {
      const motion = record(value)
      const path = reference(motion?.File, /\.motion3\.json$/i)
      if (motion?.Sound !== undefined) reference(motion.Sound, /\.(wav|ogg|mp3)$/i)
      if (path) {
        report.candidates.motions.push({ group, index, path })
        for (const value of list(jsonFiles.get(path)?.Curves)) {
          const curve = record(value)
          if (curve?.Target === 'Parameter') parameter(curve.Id, 'motion')
        }
      }
    }
  }
  for (const value of list(model.HitAreas)) {
    const hit = record(value)
    if (identifier(hit?.Id) && identifier(hit?.Name)) report.candidates.hitAreas.push({ id: hit.Id, name: hit.Name })
  }
  const semantics: Record<string, string> = { ParamMouthOpenY: 'LipSync', ParamEyeLOpen: 'EyeBlink', ParamEyeROpen: 'EyeBlink', ParamAngleX: 'GazeX', ParamAngleY: 'GazeY' }
  for (const candidate of parameterMap.values()) if (semantics[candidate.id] && !candidate.semantics.includes(semantics[candidate.id]!)) candidate.semantics.push(semantics[candidate.id]!)
  report.candidates.parameters = [...parameterMap.values()]
  try {
    report.fingerprint = await sha256(new TextEncoder().encode(`${report.entryPath}\n${report.entries.map(entry => `${entry.path}\0${entry.sha256}`).join('\n')}`).buffer, signal)
    signal.throwIfAborted()
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && error.name === 'AbortError') throw error
    issue('fingerprint-failed', '无法生成资源指纹；请在本地安全环境中重新导入。')
  }
  issue('runtime-required', '文件检查通过后，请加载预览，确认模型能正确显示，并逐项观察参数与动作的实际效果。', undefined, 'warning')
  report.valid = !report.issues.some(item => item.severity === 'error')
  return report
}

// ── 模型校准与浏览器安全预览 ────────────────────────────────────────────────

export interface ModelParameter { id: string; min: number; max: number; default: number; value?: number }
export interface CalibrationBinding { id: string; closed: number; open: number }

export function calibratedBinding(binding: CalibrationBinding, parameters: readonly ModelParameter[]) {
  const parameter = parameters.find(item => item.id === binding.id)
  if (!parameter || ![parameter.min, parameter.max, parameter.default].every(Number.isFinite)
    || parameter.min > parameter.max || parameter.default < parameter.min || parameter.default > parameter.max
    || ![binding.closed, binding.open].every(value => Number.isFinite(value) && value >= parameter.min && value <= parameter.max)
    || binding.closed === binding.open) throw new Error(`参数 ${binding.id} 的端点无效，请按实际范围校准`)
  return { closed: binding.closed, open: binding.open, range: [parameter.min, parameter.max] as [number, number] }
}

export function buildCalibratedProfile(id: string, parameters: readonly ModelParameter[], mouth: CalibrationBinding,
  eyes: readonly CalibrationBinding[], previous?: Live2DAdapterProfile): Live2DAdapterProfile {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)) throw new Error('请先填写有效的角色 ID')
  const channels = [mouth, ...eyes].filter(binding => binding.id).map(binding => binding.id)
  if (new Set(channels).size !== channels.length) throw new Error('口型和双眼不能重复控制同一参数')
  const profile: Live2DAdapterProfile = previous ? structuredClone(previous) : {
    schemaVersion: 1, profileId: `profile-${id}-local-v1`, avatarId: `avatar-${id}-local`, profileVersion: '1.0.0',
    backendCompatibility: ['browser'], parameterBindings: {}, verification: { status: 'needs-confirmation' },
  }
  profile.backendCompatibility = ['browser']
  profile.verification = { status: 'needs-confirmation', reason: '已保存本机校准；真实音画同步和原生设备仍待验收' }
  delete profile.parameterBindings.mouth
  if (mouth.id) profile.parameterBindings.mouth = { id: mouth.id, scale: 1, ...calibratedBinding(mouth, parameters) }
  profile.parameterBindings.blink = eyes.filter(item => item.id).map(item => item.id)
  profile.parameterBindings.blinkCalibration = Object.fromEntries(eyes.filter(item => item.id).map(item => [item.id, calibratedBinding(item, parameters)]))
  const validation = validateAdapterProfile(profile)
  if (!validation.valid) throw new Error(validation.errors.join('；'))
  return profile
}

export function calibrationValue(binding: CalibrationBinding, level: number): number {
  if (![binding.closed, binding.open, level].every(Number.isFinite)) throw new Error('校准端点和电平必须为有效数字')
  return binding.closed + Math.max(0, Math.min(1, level)) * (binding.open - binding.closed)
}

const MODEL_PREVIEW_LIMITS = Object.freeze({ dependencyBytes: 96 * 1024 * 1024, encodedBytes: 128 * 1024 * 1024 })

function dataUrl(file: File, type: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const finish = (error?: Error, result?: string) => {
      clearTimeout(timer); signal.removeEventListener('abort', abort)
      reader.onload = reader.onerror = reader.onabort = null
      if (error) reject(error); else resolve(result!)
    }
    const abort = () => { reader.abort(); finish(new Error('预览已取消')) }
    const timer = setTimeout(() => { reader.abort(); finish(new Error('预览资源读取超时')) }, 10000)
    reader.onload = () => typeof reader.result === 'string' ? finish(undefined, reader.result) : finish(new Error('预览资源读取失败'))
    reader.onerror = () => finish(new Error('预览资源读取失败'))
    reader.onabort = () => finish(new Error('预览已取消'))
    signal.addEventListener('abort', abort, { once: true })
    try { reader.readAsDataURL(new Blob([file], { type })) } catch { finish(new Error('预览资源读取失败')) }
  })
}

/** Only the manifest uses an owned blob URL. data: dependencies survive legacy URL resolution. */
export async function createModelPreviewUrls(inspection: ModelInspection, signal = new AbortController().signal) {
  if (!inspection.valid || !inspection.modelJson) throw new Error('请先通过文件检查')
  signal.throwIfAborted()
  const files = new Map(inspection.entries.map(entry => [entry.path, entry.file]))
  if (!normalizeModelPath(inspection.entryPath) || !files.has(inspection.entryPath)) throw new Error('模型入口不在文件清单中')
  const model = structuredClone(inspection.modelJson)
  const base = inspection.entryPath.slice(0, inspection.entryPath.lastIndexOf('/') + 1)
  const slots: { target: Record<string, unknown> | unknown[]; key: string | number; path: string; type: string }[] = []
  const dependencies = new Map<string, File>()
  let encodedBytes = files.get(inspection.entryPath)!.size
  const include = (target: Record<string, unknown> | unknown[], key: string | number) => {
    const reference = (target as Record<string | number, unknown>)[key]
    if (typeof reference !== 'string' || !normalizeModelPath(reference)) throw new Error('无效模型引用')
    const path = base + reference, file = files.get(path)
    if (!file) throw new Error(`缺少引用：${reference}`)
    const extension = path.split('.').at(-1)!.toLowerCase()
    const type = ({ json: 'application/json', moc3: 'application/octet-stream', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' } as Record<string, string>)[extension]
    if (!type) throw new Error('预览引用了不支持的文件类型')
    dependencies.set(path, file)
    encodedBytes += Math.ceil(file.size / 3) * 4 + type.length + 32
    if (encodedBytes > MODEL_PREVIEW_LIMITS.encodedBytes) throw new Error('预览编码超过 128 MiB 限制，请精简模型资源')
    slots.push({ target, key, path, type })
  }
  const refs = model.FileReferences as Record<string, unknown>
  for (const key of ['Moc', 'Physics', 'Pose', 'DisplayInfo', 'UserData']) if (refs[key]) include(refs, key)
  for (let index = 0; index < (refs.Textures as unknown[]).length; index++) include(refs.Textures as unknown[], index)
  for (const entry of (refs.Expressions || []) as Record<string, unknown>[]) include(entry, 'File')
  for (const group of Object.values(refs.Motions || {}) as Record<string, unknown>[][]) {
    for (const entry of group) { include(entry, 'File'); delete entry.Sound }
  }
  if ([...dependencies.values()].reduce((total, file) => total + file.size, 0) > MODEL_PREVIEW_LIMITS.dependencyBytes) throw new Error('浏览器预览仅支持最多 96 MiB 的模型依赖，请精简资源')
  delete model.Controllers; delete model.Options
  const encoded = new Map<string, string>()
  for (const slot of slots) {
    if (!encoded.has(slot.path)) encoded.set(slot.path, await dataUrl(dependencies.get(slot.path)!, slot.type, signal))
    ;(slot.target as Record<string | number, unknown>)[slot.key] = encoded.get(slot.path)!
  }
  signal.throwIfAborted()
  const json = JSON.stringify(model)
  if (json.length > MODEL_PREVIEW_LIMITS.encodedBytes) throw new Error('预览配置超过内存限制')
  const modelUrl = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  let released = false
  const release = () => {
    if (released) return
    released = true; signal.removeEventListener('abort', release); URL.revokeObjectURL(modelUrl)
  }
  signal.addEventListener('abort', release, { once: true })
  return { modelUrl, release }
}

export async function connectModelPreview(selector: string, modelUrl: string, signal: AbortSignal,
  loaded: (model: Live2DModelHandle) => void, failed: (error: Error) => void): Promise<Live2DStageSession> {
  const host = document.querySelector<HTMLElement>(selector)
  const dimensions = () => ({ width: host?.clientWidth || 440, height: host?.clientHeight || 480 })
  const initialSize = dimensions()
  // Local preview uses the same lazy browser backend as the character stage.
  const session = await selectLive2DBackend('browser').backend.connect({ selector, modelUrl,
    character: 'preview', canvasWidth: initialSize.width, canvasHeight: initialSize.height, signal })
  if (signal.aborted) { session.destroy(); throw new Error('预览已取消') }
  let disposed = false
  let currentModel: Live2DModelHandle | null = null
  let observer: ResizeObserver | null = null
  const destroy = () => {
    if (disposed) return
    disposed = true; currentModel = null; observer?.disconnect(); signal.removeEventListener('abort', destroy); session.destroy()
  }
  const fail = (error: Error) => {
    if (disposed || signal.aborted) return
    try { failed(error) } finally { destroy() }
  }
  signal.addEventListener('abort', destroy, { once: true })
  const fit = () => {
    if (disposed || !currentModel) return
    const size = currentModel.getNaturalSize(), canvas = dimensions()
    if (![size.width, size.height].every(value => Number.isFinite(value) && value > 0)) throw new Error('模型尺寸无效')
    session.resizeCanvas?.(canvas.width, canvas.height)
    const scale = Math.min(Math.max(1, canvas.width - 40) / size.width, Math.max(1, canvas.height - 40) / size.height)
    // Pixi Live2DModel defaults to top-left anchor (0, 0), matching layoutFit.ts.
    currentModel.applyFit(scale, (canvas.width - size.width * scale) / 2, (canvas.height - size.height * scale) / 2)
  }
  try {
    session.setMaxFps(30)
    session.onModelError(fail)
    session.onModelLoaded(model => {
      if (disposed || signal.aborted) return
      try {
        currentModel = model; fit()
        loaded(model)
      } catch (error) { fail(error instanceof Error ? error : new Error('预览初始化失败')) }
    })
    if (!disposed && host && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        try { fit() } catch (error) { fail(error instanceof Error ? error : new Error('预览尺寸更新失败')) }
      })
      observer.observe(host)
    }
    return { ...session, destroy }
  } catch (error) { destroy(); throw error }
}
