import { resolve } from 'node:path'
import {
  SHA256_RE, api, apiRaw, checkOutOpts, checkPlainObject, checkSafeText, connection, digest,
  emitProgress, finiteNumber, intRange, newRequestKey, nonNegativeInt, oneOf,
  pollLoop, positiveInt, previewApi, problem, readFileBytes, readJsonInput, readStdin, requestKey,
  sniffMime, waitInterval, waitTimeout, writeAtomic,
} from './muse.mjs'
import { saveVerifiedMedia } from './download.mjs'

const ACTIVE_VIDEO = new Set(['waiting', 'queued', 'pending', 'running', 'cancelling'])
const VIDEO_KINDS = new Map([
  ['image', 'image'], ['first-frame', 'image'], ['last-frame', 'image'], ['frame', 'image'],
  ['studio-frame', 'studio-frame'], ['reference', 'reference'], ['ref', 'reference'],
  ['driving-video', 'driving-video'], ['video', 'driving-video'], ['motion', 'driving-video'],
  ['driving-audio', 'driving-audio'], ['audio', 'driving-audio'], ['studio-audio', 'studio-audio'],
])
import { parameterMapping } from './engines.mjs'
const VIDEO_TEXT_MAP = [
  ...[ 'modelId', 'mode', 'aspectRatio' ].map(key => [parameterMapping[key].cli, parameterMapping[key].mcp]), ['negative', 'negative'],
  ['camera', 'camera'], ['motion', 'motion'], ['quality', 'quality'], ['h3-decoder', 'h3Decoder'],
  ['video-attention', 'videoAttention'], ['image', 'image'], [parameterMapping.lastFrame.cli, parameterMapping.lastFrame.mcp],
  ['driving-audio', 'drivingAudio'], ['driving-video', 'drivingVideo'],
]
const EMOTIONS = new Set(['neutral', 'gentle', 'happy', 'shy', 'serious', 'sad'])
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

const parseDuration = raw => {
  const v = finiteNumber(raw, '--duration')
  if (v <= 0) throw new Error('--duration 需要正数。')
  return v
}
const isVideoTerminal = (r, isBatch) => r?.rejected || (typeof (isBatch ? (r?.batch ?? r) : (r?.job ?? r))?.status === 'string' && !ACTIVE_VIDEO.has((isBatch ? (r?.batch ?? r) : (r?.job ?? r)).status))

async function videoEndpoint(method, idOrKey, { byRequest = false, batch = false } = {}) {
  const target = requestKey(idOrKey, '任务标识')
  const primary = `/api/muse/video/${batch ? (byRequest ? 'batch-requests' : 'batches') : (byRequest ? 'requests' : 'jobs')}/${target}`
  try { return await api(method, primary) } catch (e) {
    if (byRequest || e.httpStatus !== 404) throw e
    return api(method, `/api/muse/video/${batch ? 'batch-requests' : 'requests'}/${target}`)
  }
}
export const videoJob = (id, opts) => videoEndpoint('GET', id, opts)
export const videoCancel = (id, opts) => videoEndpoint('DELETE', id, opts)

export const videoStatus = (opts = {}) => {
  const q = opts.model !== undefined ? `?modelId=${encodeURIComponent(checkSafeText(opts.model, 160, '--model'))}` : ''
  return api('GET', `/api/muse/video/status${q}`)
}

async function readVideoBody(opts) {
  const body = opts.file !== undefined ? { ...checkPlainObject(await readJsonInput(opts.file), '--file') } : {}
  for (const [f, k] of VIDEO_TEXT_MAP) if (opts[f] !== undefined) body[k] = opts[f]
  if (opts.prompt !== undefined) body.prompt = opts.prompt === '-' ? await readStdin(32 * 1024, '视频提示词') : opts.prompt
  if (opts.duration !== undefined) body.duration = parseDuration(opts.duration)
  return body
}

export async function videoPreview(opts) {
  const body = await readVideoBody(opts)
  if (typeof body.modelId !== 'string' || !body.modelId.trim()) throw new Error('请指定 --model 模型 ID 或在 --file 中提供 modelId。')
  return api('POST', '/api/muse/video/prompt/preview', body)
}

export async function videoUpload(filePath, { kind = 'image', mode = 'auto' } = {}) {
  const canonicalKind = VIDEO_KINDS.get(kind)
  if (!canonicalKind) throw new Error('--kind 须为 image、first-frame、last-frame、studio-frame、reference、driving-video、driving-audio 或 studio-audio。')
  if (!['auto', 'raw', 'json'].includes(mode)) throw new Error('--mode 须为 auto、raw 或 json。')
  const useJson = mode === 'json' || (mode === 'auto' && connection().mode === 'relay')
  const data = await readFileBytes(filePath, useJson ? 3 * 1024 * 1024 : 20 * 1024 * 1024, '视频素材')
  if (data.length < 16) throw new Error('视频素材文件过小或已损坏。')
  if (useJson) {
    const mimeType = sniffMime(data)
    const ok = ['image', 'studio-frame', 'reference'].includes(canonicalKind) ? ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)
      : canonicalKind === 'driving-video' ? mimeType === 'video/mp4' : mimeType === 'audio/wav'
    if (!mimeType || !ok) throw new Error(`素材格式 ${mimeType ?? '未知'} 与类型 ${canonicalKind} 不匹配。`)
    return { ...await api('POST', '/api/muse/video/inputs', { kind: canonicalKind, mimeType, data: data.toString('base64') }, { timeoutMs: 90_000 }), transport: 'json' }
  }
  return { ...await apiRaw('POST', `/api/muse/video/inputs?kind=${encodeURIComponent(canonicalKind)}`, data, 'application/octet-stream', { timeoutMs: 90_000 }), transport: 'raw' }
}

export async function videoWait(idOrKey, { byRequest = false, batch = false, timeout = 1800, interval = 3, initial } = {}) {
  const target = requestKey(idOrKey, '任务标识'), signal = AbortSignal.timeout(Math.ceil(timeout * 1000))
  let lastSt = ''
  const out = await pollLoop({
    timeout, interval, signal, initial,
    step: async () => ({ snap: await videoJob(target, { byRequest, batch }) }),
    onSnap: snap => {
      const ent = batch ? (snap.batch ?? snap) : (snap.job ?? snap)
      if (ent?.status && ent.status !== lastSt) { lastSt = ent.status; emitProgress({ event: 'progress', target, batch, status: ent.status, progress: ent.progress }) }
      return isVideoTerminal(snap, batch) ? { done: true, value: snap } : undefined
    },
  })
  return out.timedOut ? { ...(out.snap ?? { ok: true, id: target }), timedOut: true } : out
}

function saveVideoAsset(src, prefix, outputPath, singleConnection, partBytes) {
  const url = src?.[`${prefix}Url`]
  if (!src || src[`${prefix}Available`] !== true || typeof url !== 'string') {
    throw problem(src?.code || 'RESULT_UNAVAILABLE', `视频成片暂不可用，当前状态：${src?.status ?? 'unknown'}。`)
  }
  return saveVerifiedMedia({ url, bytes: src[`${prefix}Bytes`], sha256: src[`${prefix}Sha256`], mimeType: src[`${prefix}Mime`], partBytes: partBytes ?? src.partBytes, outputPath, singleConnection })
}

export async function videoCreate(opts) {
  const out = opts.out, shouldWait = Boolean(opts.wait) || out !== undefined
  checkOutOpts(opts, out, shouldWait)
  const body = await readVideoBody(opts)
  if (opts.steps !== undefined) body.steps = positiveInt(opts.steps, '--steps')
  if (opts['wan-resolution'] !== undefined) body.wanResolution = Number(oneOf(opts['wan-resolution'], ['480', '720'], '--wan-resolution'))
  if (opts.seed !== undefined) body.seed = nonNegativeInt(opts.seed, '--seed')
  if (opts.ref !== undefined) {
    const refs = opts.ref.flatMap(v => v.split(',').map(s => s.trim())).filter(Boolean)
    if (refs.length) body.references = [...(Array.isArray(body.references) ? body.references : []), ...refs]
  }
  const uploads = []
  for (const [f, k, kind] of [['image-file', 'image', 'image'], ['last-frame-file', 'lastFrame', 'last-frame'], ['driving-audio-file', 'drivingAudio', 'driving-audio'], ['driving-video-file', 'drivingVideo', 'driving-video']]) {
    if (opts[f] !== undefined) uploads.push(videoUpload(opts[f], { kind }).then(r => { body[k] = r.inputId }))
  }
  if (opts['ref-file'] !== undefined) {
    uploads.push(Promise.all(opts['ref-file'].map(p => videoUpload(p, { kind: 'reference' }))).then(rs => { body.references = [...(Array.isArray(body.references) ? body.references : []), ...rs.map(r => r.inputId)] }))
  }
  if (uploads.length) await Promise.all(uploads)
  if (opts.key !== undefined && body.requestKey !== undefined && opts.key !== body.requestKey) throw new Error('--key 须与请求文件里的 requestKey 一致。')
  const key = requestKey(opts.key ?? body.requestKey ?? newRequestKey())
  body.requestKey = key
  let submitted
  try { submitted = await api('POST', '/api/muse/video/jobs', body) } catch (e) { e.requestKey = key; throw e }
  if (!shouldWait) return submitted
  emitProgress({ event: 'submitted', requestKey: key, jobId: submitted.job?.id })
  try {
    const settled = await videoWait(key, { byRequest: true, batch: false, timeout: waitTimeout(opts.timeout, 1800), initial: submitted })
    if (out === undefined || settled.timedOut) return settled
    const job = settled.job ?? settled
    return { ...settled, saved: { ok: true, jobId: job.id, ...await saveVideoAsset(job, 'result', out, Boolean(opts['single-connection'])) } }
  } catch (e) { e.requestKey = key; throw e }
}

export async function videoConcat(idOrKey, { byRequest = false, out, singleConnection = false } = {}) {
  checkOutOpts({ 'single-connection': singleConnection }, out, true)
  const target = requestKey(idOrKey, '任务标识')
  const resolveId = async () => (await api('GET', `/api/muse/video/batch-requests/${target}`))?.batch?.id || (() => { throw new Error('未能从请求编号解析分镜批次 ID。') })()
  let batchId = byRequest ? await resolveId() : target, res
  try { res = await api('POST', `/api/muse/video/batches/${batchId}/concat`, undefined, { timeoutMs: 180_000 }) } catch (e) {
    if (byRequest || e.httpStatus !== 404) throw e
    res = await api('POST', `/api/muse/video/batches/${await resolveId()}/concat`, undefined, { timeoutMs: 180_000 })
  }
  return out === undefined ? res : { ...res, saved: await saveVideoAsset(res.batch ?? res, 'concat', out, singleConnection) }
}

export async function videoBatch(opts, args) {
  const out = opts.out, shouldConcat = Boolean(opts.concat) || out !== undefined, shouldWait = Boolean(opts.wait) || shouldConcat
  checkOutOpts(opts, out, shouldWait)
  const input = checkPlainObject(await readJsonInput(args[0], 1024 * 1024, '视频分镜批次 JSON'), '视频分镜批次文件')
  if (opts.key !== undefined && input.requestKey !== undefined && opts.key !== input.requestKey) throw new Error('--key 须与请求文件里的 requestKey 一致。')
  const key = requestKey(opts.key ?? input.requestKey ?? newRequestKey())
  let submitted
  try { submitted = await api('POST', '/api/muse/video/batches', { ...input, requestKey: key }) } catch (e) { e.requestKey = key; throw e }
  if (!shouldWait) return submitted
  emitProgress({ event: 'submitted', requestKey: key, batchId: submitted.batch?.id })
  try {
    const settled = await videoWait(key, { byRequest: true, batch: true, timeout: waitTimeout(opts.timeout, 3600), initial: submitted })
    if (!shouldConcat || settled.timedOut || settled.rejected || !settled.batch?.id) return settled
    const concatted = settled.batch.concatAvailable ? settled : await api('POST', `/api/muse/video/batches/${settled.batch.id}/concat`, undefined, { timeoutMs: 180_000 })
    return out === undefined ? concatted : { ...concatted, saved: await saveVideoAsset(concatted.batch ?? concatted, 'concat', out, Boolean(opts['single-connection'])) }
  } catch (e) { e.requestKey = key; throw e }
}

export async function videoRetry(idOrKey, { shots, key: explicitKey, wait = false, timeout } = {}) {
  const batchId = requestKey(idOrKey, '分镜批次 ID')
  const list = Array.isArray(shots) ? shots : shots !== undefined ? [shots] : []
  if (!list.length) throw new Error('请使用 --shots 指定要重试的 1-based 分镜序号，例如 --shots 1,3。')
  const indices = [...new Set(list.flatMap(v => String(v).split(',').map(s => positiveInt(s.trim(), '--shots'))))]
  if (timeout !== undefined && !wait) throw new Error('--timeout 需要搭配 --wait。')
  const key = requestKey(explicitKey ?? newRequestKey())
  let submitted
  try { submitted = await api('POST', `/api/muse/video/batches/${batchId}/retry`, { indices, requestKey: key }) } catch (e) { e.requestKey = key; throw e }
  return wait ? videoWait(batchId, { byRequest: false, batch: true, timeout: waitTimeout(timeout, 1800), initial: submitted }) : submitted
}

export async function videoSave(idOrKey, outputPath, { byRequest = false, batch = false, shot, singleConnection = false } = {}) {
  if (shot !== undefined && !batch) throw new Error('--shot 仅用于 --batch 分镜批次。')
  const r = await videoJob(idOrKey, { byRequest, batch })
  if (!batch) { const job = r.job ?? r; return { ok: true, jobId: job.id, ...await saveVideoAsset(job, 'result', outputPath, singleConnection) } }
  const b = r.batch ?? r
  if (shot !== undefined) {
    const idx = positiveInt(String(shot), '--shot')
    if (!b?.shots?.[idx - 1]) throw new Error(`分镜批次中不存在第 ${idx} 个分镜。`)
    return { ok: true, batchId: b.id, shot: idx, ...await saveVideoAsset(b.shots[idx - 1], 'result', outputPath, singleConnection, b.partBytes) }
  }
  return { ok: true, batchId: b.id, ...await saveVideoAsset(b, 'concat', outputPath, singleConnection) }
}

export function runVideo(sub, opts, args) {
  const c = { byRequest: Boolean(opts['by-request']), batch: Boolean(opts.batch) }
  const handlers = {
    status: () => videoStatus(opts), preview: () => videoPreview(opts),
    upload: () => videoUpload(args[0], { kind: opts.kind ?? 'image', mode: opts.mode ?? 'auto' }),
    create: () => videoCreate(opts), job: () => videoJob(args[0], c),
    wait: () => videoWait(args[0], { ...c, timeout: waitTimeout(opts.timeout, 1800), interval: waitInterval(opts.interval, 3) }),
    cancel: () => videoCancel(args[0], c),
    save: () => videoSave(args[0], args[1], { ...c, shot: opts.shot, singleConnection: Boolean(opts['single-connection']) }),
    batch: () => videoBatch(opts, args),
    concat: () => videoConcat(args[0], { byRequest: c.byRequest, out: opts.out, singleConnection: Boolean(opts['single-connection']) }),
    retry: () => videoRetry(args[0], { shots: opts.shots, key: opts.key, wait: Boolean(opts.wait), timeout: opts.timeout }),
  }
  if (!Object.hasOwn(handlers, sub)) throw new Error(`未知 video 子命令：${sub}`)
  return handlers[sub]()
}

export const voiceStatus = () => api('GET', '/api/muse/voice/status')
export async function voiceSynthesize(payload, explicitKey) {
  checkPlainObject(payload, '语音合成参数')
  if (payload.engine !== undefined) oneOf(payload.engine, ['voxcpm2', 'gpt-sovits-native'], '--engine')
  if (payload.voice !== undefined && (typeof payload.voice !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(payload.voice))) {
    throw new Error('--voice 需要有效的声线 ID，可用 voice status 查看。')
  }
  const key = requestKey(explicitKey ?? payload.requestKey ?? newRequestKey())
  let r
  try { r = await api('POST', '/api/muse/voice/synthesize', { language: 'ja', ...payload, requestKey: key }, { timeoutMs: 420_000 }) } catch (e) { e.requestKey = key; throw e }
  if (payload.engine !== undefined && r?.engineId !== payload.engine) {
    throw problem('VOICE_ENGINE_MISMATCH', '主机回执中的引擎与请求不符，请检查主机版本。', { requestKey: key })
  }
  if (typeof r?.data !== 'string' || !r.data.length || r.data.length % 4 !== 0 || !BASE64_RE.test(r.data) || !Number.isSafeInteger(r.bytes) || r.bytes < 1 || !SHA256_RE.test(r.sha256 ?? '')) {
    throw problem('VOICE_RECEIPT_INVALID', '语音回执缺少有效的音频数据、字节数或 SHA-256。', { requestKey: key })
  }
  const audio = Buffer.from(r.data, 'base64')
  if (audio.length !== r.bytes || digest(audio) !== r.sha256) throw problem('VOICE_INTEGRITY_MISMATCH', '解码后的语音字节数或 SHA-256 与回执不一致。', { requestKey: key })
  return { receipt: r, audio, key }
}

export async function runVoice(sub, opts, args) {
  if (sub === 'status') return voiceStatus()
  if (sub !== 'say') throw new Error(`未知 voice 子命令：${sub}`)
  const text = (args[0] === '-' ? await readStdin(16 * 1024, '日语台词') : args[0]).trim()
  if ([...text].length < 1 || [...text].length > 500) throw new Error('日语台词长度须为 1–500 字。')
  const payload = { text, language: 'ja' }
  if (opts.engine !== undefined) payload.engine = opts.engine
  if (opts.voice !== undefined) payload.voice = opts.voice
  for (const [f, k] of [['emotion', 'emotion'], ['reference-emotion', 'referenceEmotion']]) if (opts[f] !== undefined) payload[k] = oneOf(opts[f], [...EMOTIONS], `--${f}`)
  if (opts.consistency !== undefined) payload.consistency = oneOf(opts.consistency, ['locked', 'adaptive'], '--consistency')
  if (opts.speed !== undefined) payload.speed = finiteNumber(opts.speed, '--speed', 0.25, 4.0)
  if (opts.format !== undefined) payload.format = oneOf(opts.format, ['mp3', 'wav'], '--format')
  if (opts.out !== undefined && !opts.out.trim()) throw new Error('--out 需要有效的输出音频路径。')
  const { receipt, audio } = await voiceSynthesize(payload, opts.key)
  if (opts.out !== undefined) { const { data: _d, ...meta } = receipt; return { ...meta, path: await writeAtomic(resolve(opts.out), audio, 'voice'), verified: true } }
  return { ...receipt, verified: true }
}

export const runHealth = () => api('GET', '/api/muse/health')

function optionalText(query, key, value, max) {
  if (value === undefined || (typeof value === 'string' && !value.trim())) return
  query.set(key, checkSafeText(value, max, key))
}

export async function galleryList(opts = {}) {
  const q = new URLSearchParams()
  if (opts.page !== undefined) q.set('page', String(intRange(opts.page, 1, 200, '--page')))
  if (opts['page-size'] !== undefined) q.set('pageSize', String(intRange(opts['page-size'], 1, 50, '--page-size')))
  if (opts.semantic !== undefined) q.set('semantic', String(opts.semantic))
  if (opts.sort !== undefined) q.set('sort', oneOf(opts.sort, ['newest', 'relevance'], '--sort'))
  if (opts.kind !== undefined) q.set('kind', oneOf(opts.kind.trim().toLowerCase(), ['all', 'image', 'video', 'audio'], '--kind'))
  if (opts.favorite !== undefined) q.set('favorite', oneOf(opts.favorite.trim().toLowerCase(), ['true', 'false', '1', '0'], '--favorite'))
  if (opts['review-state'] !== undefined) q.set('reviewState', oneOf(opts['review-state'], ['candidate', 'preferred', 'rejected'], '--review-state'))
  for (const [f, max] of [['character', 160], ['search', 200], ['tag', 160], ['engine', 80], ['model', 160]]) {
    optionalText(q, f, opts[f], max)
  }
  return api('GET', q.size ? `/api/muse/gallery?${q}` : '/api/muse/gallery')
}

function galleryItemPath(id, idType, query) {
  if (Number.isSafeInteger(id)) {
    id = String(id)
    if (idType === undefined) idType = 'number'
  }
  if (typeof id !== 'string' || !id.trim() || [...id].length > 256 || /[\p{Cc}/\\]/u.test(id) || id.trim() === '.' || id.includes('..')) throw new Error('作品 ID 格式无效。')
  if (idType !== undefined) query.set('idType', oneOf(idType, ['string', 'number'], '--id-type'))
  return `/api/muse/gallery/${encodeURIComponent(id.trim())}`
}

export async function fetchPreview({ batchKey, item, id, idType, maxEdge = 512, format = 'jpeg', quality = 78, out }, { mcp = false } = {}) {
  const batch = batchKey !== undefined
  if (batch === (id !== undefined)) throw new Error('preview 需要批次编号或作品 ID，两者只能选一个。')
  if (batch && idType !== undefined) throw new Error('--id-type 只用于作品册缩略图。')
  if (!batch && item !== undefined) throw new Error('--item 只用于批次缩略图。')
  checkOutOpts({}, out, false)
  const q = new URLSearchParams()
  const path = batch ? `/api/muse/preview/batch/${requestKey(batchKey)}` : `${galleryItemPath(id, idType, q)}/preview`
  if (batch) {
    item = positiveInt(item ?? 1, '--item')
    q.set('item', String(item))
  }
  q.set('maxEdge', String(intRange(maxEdge, 128, 768, '--max-edge')))
  q.set('format', oneOf(format, ['jpeg', 'webp'], '--format'))
  q.set('quality', String(intRange(quality, 40, 92, '--quality')))
  const { data, ...meta } = await previewApi('GET', `${path}?${q}`)
  if (batch && (meta.batchKey !== batchKey || meta.item !== item)) throw problem('PREVIEW_RECEIPT_INVALID', '缩略图与请求的批次或序号不符。')
  if (!Number.isSafeInteger(meta.bytes) || meta.bytes < 1 || typeof data !== 'string' || data.length !== 4 * Math.ceil(meta.bytes / 3) || !BASE64_RE.test(data)) {
    throw problem('PREVIEW_RECEIPT_INVALID', '缩略图回执的字节数或 Base64 数据无效。')
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length !== meta.bytes || !['image/jpeg', 'image/webp'].includes(meta.mimeType) || sniffMime(bytes) !== meta.mimeType) {
    throw problem('PREVIEW_RECEIPT_INVALID', '缩略图数据与回执中的大小或图片类型不符。')
  }
  if (out !== undefined) return { ...meta, path: await writeAtomic(out, bytes, 'preview'), saved: true }
  if (mcp) return { ...meta, __mcpImages: [{ data, mimeType: meta.mimeType }] }
  return { ...meta, data }
}

export async function attachPreview(receipt, target, context) {
  const unavailable = (reason, code) => ({ ...receipt, preview: { available: false, reason, ...(code && { code }) } })
  if (process.env.HUIYU_CLI_SCOPE) return unavailable('群聊仅可查询批次状态，缩略图仅在机主私聊可用。')
  try {
    const row = receipt.items?.[(target.item ?? 1) - 1]
    if (target.batchKey !== undefined && Array.isArray(receipt.items)) {
      if (!row) return unavailable('批次中没有这一张图。')
      if (!row.resultAvailable && !['succeeded', 'completed'].includes(row.status)) return unavailable(`该图当前状态为 ${row.status}。`)
    }
    if (['audio', 'video'].includes(receipt.item?.mediaType ?? receipt.item?.kind)) return unavailable('该作品是音频或视频，无法提供图片缩略图。')
    const { __mcpImages, ...preview } = await fetchPreview(target, context)
    const saved = receipt.saved?.find(file => file.item === target.item)
    const originalHash = row?.resultSha256 ?? receipt.item?.sha256 ?? receipt.sha256 ?? saved?.sha256
    if (originalHash && originalHash !== (preview.resultSha256 ?? preview.sha256)) return unavailable('原图已变化，请重新获取回执和缩略图。')
    return { ...receipt, preview: { ...preview, available: true }, ...(__mcpImages && { __mcpImages }) }
  } catch (error) {
    return unavailable(error.message, error.code)
  }
}

export async function galleryShow(id, { idType, includePreview, previewMaxEdge } = {}, context) {
  const q = new URLSearchParams()
  const path = galleryItemPath(id, idType, q)
  const receipt = await api('GET', q.size ? `${path}?${q}` : path)
  return includePreview ? attachPreview(receipt, { id, idType: idType ?? receipt?.item?.idType, maxEdge: previewMaxEdge }, context) : receipt
}

export async function runGallery(sub, opts, args) {
  if (sub === 'list') return galleryList(opts)
  if (sub === 'show') return galleryShow(args[0], { idType: opts['id-type'], includePreview: opts.preview, previewMaxEdge: opts['max-edge'] })
  if (sub === 'save') {
    const item = (await galleryShow(args[0], { idType: opts['id-type'] }))?.item
    if (!item || item.hasFile !== true || typeof item.fileUrl !== 'string') throw problem('GALLERY_MEDIA_NOT_FOUND', '该作品当前没有可下载的关联原文件。')
    return {
      ok: true, id: item.id, mediaType: item.mediaType,
      ...await saveVerifiedMedia({ url: item.fileUrl, bytes: item.bytes, sha256: item.sha256, mimeType: item.mimeType, partBytes: item.partBytes, outputPath: args[1], singleConnection: Boolean(opts['single-connection']) }),
    }
  }
  throw new Error(`未知 gallery 子命令：${sub}`)
}

export function memorySearch({ search, character, limit = 10, includeArchive = true }) {
  if (typeof includeArchive !== 'boolean') throw new Error('includeArchive 须为布尔值。')
  const q = new URLSearchParams({ search: checkSafeText(search, 200, '记忆搜索词') })
  optionalText(q, 'character', character, 160)
  q.set('limit', String(intRange(limit, 1, 30, '--limit')))
  q.set('includeArchive', String(includeArchive))
  return api('GET', `/api/muse/memories/search?${q}`)
}

function studioId(id, label) {
  const value = checkSafeText(Number.isSafeInteger(id) ? String(id) : id, 160, label)
  if (value === '.' || value.includes('..') || /[/\\]/.test(value)) throw new Error(`${label} 格式无效。`)
  return encodeURIComponent(value)
}

export const studioProjects = () => api('GET', '/api/muse/studio/projects')
export const studioProject = id => api('GET', `/api/muse/studio/projects/${studioId(id, '项目 ID')}`)

export function studioStoryboard({ blueprintId, intent }) {
  if (typeof blueprintId !== 'string' || !blueprintId.trim()) throw new Error('storyboard 需要目录蓝图 ID。')
  const body = { blueprintId: blueprintId.trim() }
  if (intent !== undefined) {
    if (typeof intent !== 'string' || [...intent].length > 120) throw new Error('导演意图须为 120 字以内的文本。')
    body.intent = intent
  }
  return api('POST', '/api/muse/studio/storyboard', body)
}

export function cardList({ search } = {}) {
  const q = new URLSearchParams()
  optionalText(q, 'search', search, 160)
  return api('GET', q.size ? `/api/muse/studio/cards?${q}` : '/api/muse/studio/cards')
}

export const cardShow = id => api('GET', `/api/muse/studio/cards/${studioId(id, '角色卡 ID')}`)
