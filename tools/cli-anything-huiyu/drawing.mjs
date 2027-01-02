import {
  FAMILY_TO_ROUTE, api, apiRaw, bytes, checkOutOpts, checkPlainObject, connection, digest,
  emitProgress, exchange, finiteNumber, intRange, newRequestKey, nonNegativeInt,
  oneOf, pollLoop, positiveInt, previewApi, problem, readFileBytes, readJsonInput, readStdin, requestKey,
  retryAfterSeconds, runPool, sniffMime, submit, waitInterval, waitTimeout, writeAtomic,
} from './muse.mjs'
import { saveAll, saveOriginal } from './download.mjs'

const UPLOADED_HANDLE = /^aics_anima_input_[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp)$/i
const STOPPED = new Set(['failed', 'cancelled', 'interrupted'])
const DELIVERY_STOPPED = new Set(['expired', 'storageFull', 'integrityError', 'invalidReceipt'])
const DELIVERY_PENDING = new Set(['onDemand', 'transferring'])
const DRAWING_TEXT = { model: 'modelId', upscale: 'upscale', sampler: 'sampler', scheduler: 'scheduler', 'moss-sampler': 'mossSampler', 'moss-acceleration': 'mossAcceleration', 'style-lora': 'styleLoraId' }
const DRAWING_NUMS = {
  'style-lora-strength': ['styleLoraStrength', -2, 2], 'tea-cache-thresh': ['teaCacheThresh', 0, 1],
  'moss-spectrum-flex-window': ['mossSpectrumFlexWindow', 0, 2], denoise: ['denoisingStrength', 0.1, 1],
  'mask-threshold': ['maskThreshold', 0.05, 0.95],
}
const PROMPT_TEXT = { negative: 'negative', character: 'character', lora: 'loraId', operation: 'operation', 'pen-lines-polarity': 'penLinesPolarity', 'pen-lines-fit': 'penLinesFit' }

export const isTerminalItem = it =>
  STOPPED.has(it.status) || DELIVERY_STOPPED.has(it.deliveryStatus)
  || (it.status === 'succeeded' && !DELIVERY_PENDING.has(it.deliveryStatus))

function inferFamily(opts, input) {
  const m = (opts.model ?? input?.modelId ?? '').toLowerCase()
  if ((opts.kind ?? input?.kind) === 'manga' || m === 'manga-screen') return 'manga'
  if (m.startsWith('qwen')) return 'qwen'
  if (m.startsWith('flux-kontext') || m.startsWith('minimax-h3')) return 'keyframe'
  if (m.startsWith('moss')) return 'moss'
  return m.startsWith('krea2') ? 'krea2' : 'anima'
}

export async function uploadImages(entries) {
  const prepared = await Promise.all(entries.map(async ({ filePath, family = 'anima' }) => {
    const route = FAMILY_TO_ROUTE.get(family)
    if (!route) throw new Error('--family 须为 anima、krea2、moss、qwen、keyframe 或 manga。')
    const data = await readFileBytes(filePath, 16 * 1024 * 1024, '参考图')
    if (!data.length) throw new Error('图片文件为空。')
    return { family, route, data, sha256: digest(data) }
  }))
  const hashes = [...new Set(prepared.map(p => p.sha256))]
  const found = {}
  for (let i = 0; i < hashes.length; i += 16) {
    try { Object.assign(found, (await api('POST', '/api/muse/inputs/lookup', hashes.slice(i, i + 16)))?.inputs) } catch (e) {
      if (![404, 405].includes(e.httpStatus)) throw e
      break
    }
  }
  return runPool(prepared, 4, async item => {
    const existing = found[item.sha256]
    if (typeof existing === 'string' && existing.length > 0 && existing.length <= 128) {
      return { ok: true, name: existing, reused: true, sha256: item.sha256, bytes: item.data.length, family: item.family, route: item.route }
    }
    if (connection().mode === 'relay') {
      if (item.data.length > 8 * 1024 * 1024) {
        throw problem('CLI_RELAY_UPLOAD_TOO_LARGE', 'HTTPS 中转上传新参考图上限为 8 MiB；更大原图请使用本机或 Tailscale 直连。')
      }
      const mimeType = sniffMime(item.data)
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) {
        throw problem('INVALID_INPUT_IMAGE', '仅支持 PNG、JPEG 或 WebP 参考图。')
      }
      const up = await api('POST', '/api/muse/inputs', { imageBase64: item.data.toString('base64'), mimeType }, { timeoutMs: 90_000 })
      if (typeof up?.name !== 'string' || !up.name.length || up.name.length > 128) throw problem('CLI_RESPONSE_INVALID', '中转上传接口未返回有效的文件名。')
      return { ok: true, name: up.name, reused: false, inputReuse: typeof up.inputReuse === 'boolean' ? up.inputReuse : null, sha256: item.sha256, bytes: item.data.length, family: item.family, route: item.route, transport: 'relay-json' }
    }
    const up = await apiRaw('POST', `/api/${item.route}/images/raw`, item.data, 'application/octet-stream', { timeoutMs: 90_000 })
    if (typeof up?.name !== 'string' || !up.name.length || up.name.length > 128) throw problem('CLI_RESPONSE_INVALID', '上传接口未返回有效的文件名。')
    return { ok: true, name: up.name, reused: false, inputReuse: typeof up.inputReuse === 'boolean' ? up.inputReuse : null, sha256: item.sha256, bytes: item.data.length, family: item.family, route: item.route }
  })
}
export const uploadImage = async (filePath, { family = 'anima' } = {}) => (await uploadImages([{ filePath, family }]))[0]

function checkedBatch(r, key) {
  if (r?.batchKey !== key || !Array.isArray(r.items) || !r.items.length || r.items.some(i => !i || typeof i !== 'object' || typeof i.status !== 'string')) {
    throw problem('CLI_RESPONSE_INVALID', '绘遇未返回与查询编号相符的完整批次回执。')
  }
  return r
}
async function fetchBatch(key, signal) {
  const res = await exchange('GET', `/api/muse/batches/${key}`, undefined, { signal })
  let r
  try { r = JSON.parse((await bytes(res, 16 * 1024 * 1024)).toString('utf8')) } catch { throw problem('CLI_RESPONSE_INVALID', '绘遇未返回完整的 JSON 回执。') }
  return { receipt: checkedBatch(r, key), retrySeconds: retryAfterSeconds(res.headers['retry-after']) ?? 0 }
}
export const readBatch = async (key, { signal } = {}) => (await fetchBatch(requestKey(key), signal)).receipt

function wakePath(pending, mode, batchPath, key, completed) {
  for (const [row, num] of pending) {
    if (mode === 'relay') {
      const p = `${batchPath}/original/${num}`
      if (row.receivePath === p) return p
    } else {
      const route = FAMILY_TO_ROUTE.get(row.family)
      if (route && typeof row.requestKey === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(row.requestKey)) {
        const req = `/api/${route}/requests/${row.requestKey}`
        if (row.statusPath === `${batchPath}/${row.requestKey}` || (row.statusPath === req && row.requestKey === key)) {
          const p = `${req}/completion`
          if (!completed.has(p)) return row.jobId ? p : `${p}?assignment=1`
        }
      }
    }
  }
}

export async function waitForBatch(key, { item, timeout = 300, interval = 2, initial } = {}) {
  key = requestKey(key)
  const batchPath = `/api/muse/batches/${key}`, { mode } = connection(), signal = AbortSignal.timeout(Math.ceil(timeout * 1000))
  const completed = new Set()
  let canWake = true, receiptRetryAt = 0, lastSig = ''
  const out = await pollLoop({
    timeout, interval, signal, initial: initial ? checkedBatch(initial, key) : undefined,
    step: async () => { const r = await fetchBatch(key, signal); receiptRetryAt = performance.now() + r.retrySeconds * 1000; return { snap: r.receipt, retrySeconds: r.retrySeconds } },
    onSnap: async (snap, pollAt) => {
      const targets = item === undefined ? snap.items.map((r, i) => [r, i + 1])
        : (snap.items[item - 1] ? [[snap.items[item - 1], item]] : (() => { throw problem('MUSE_ITEM_NOT_FOUND', '批次中没有这一张图，请用 job 核对各项。') })())
      const pending = targets.filter(([r]) => !isTerminalItem(r))
      const sig = targets.map(([r]) => `${r.status}:${r.progress ?? ''}:${r.deliveryStatus ?? ''}`).join('|')
      if (sig !== lastSig) { lastSig = sig; emitProgress({ event: 'progress', batchKey: key, pending: pending.length, total: targets.length, statuses: targets.map(([r]) => r.status) }) }
      if (!pending.length) return { done: true, value: snap }
      const nextDelay = pending.reduce((s, [r]) => (r.next?.method === 'GET' && r.next.path === batchPath && Number.isFinite(r.next.retryAfterSeconds) ? Math.max(s, r.next.retryAfterSeconds) : s), 0)
      const retryAt = Math.max(receiptRetryAt, performance.now() + nextDelay * 1000)
      let nextAt = Math.max(pollAt, retryAt)
      const path = canWake && wakePath(pending, mode, batchPath, key, completed)
      if (path) {
        try {
          const res = await exchange('GET', path, undefined, { headers: mode === 'relay' ? { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' } : undefined, signal })
          const retry = retryAfterSeconds(res.headers['retry-after']) ?? 0
          res.destroy()
          if (mode !== 'relay' && res.statusCode === 204) { completed.add(path.split('?')[0]); nextAt = retryAt }
          nextAt = Math.max(nextAt, performance.now() + retry * 1000)
        } catch (e) {
          if (signal.aborted) return { nextAt }
          if ([404, 405, 501].includes(e.httpStatus)) canWake = false
          else if ([401, 403].includes(e.httpStatus)) throw e
          nextAt = Math.max(nextAt, performance.now() + (e.retryAfterSeconds ?? 0) * 1000)
        }
      }
      return { nextAt }
    },
  })
  return out.timedOut ? { ...(out.snap ?? { batchKey: key, requestKey: key, statusPath: batchPath, items: [] }), timedOut: true } : out
}

function parseCastSpec(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('--cast 成员不能为空。')
  const c1 = raw.indexOf(':')
  if (c1 < 0) return { characterId: raw.trim() }
  const characterId = raw.slice(0, c1).trim()
  if (!characterId) throw new Error('--cast 缺少角色 ID，格式为 角色ID[:服装ID|=自定义服装|none][:动作]。')
  const rest = raw.slice(c1 + 1), c2 = rest.indexOf(':')
  const outfit = (c2 < 0 ? rest : rest.slice(0, c2)).trim(), action = c2 < 0 ? '' : rest.slice(c2 + 1).trim()
  const member = { characterId, ...(action && { action }) }
  if (outfit.startsWith('=')) {
    const custom = outfit.slice(1).trim()
    if (!custom) throw new Error('--cast 中 = 后需要填写自定义服装描述。')
    Object.assign(member, { outfitPrompt: custom, outfitExplicit: true })
  } else if (outfit) Object.assign(member, { outfitId: outfit, outfitExplicit: true })
  return member
}

const extractLayout = (loaded, fallbackCap) => {
  const base = loaded.assistLayout && typeof loaded.assistLayout === 'object' ? loaded.assistLayout : loaded
  const hasCap = (typeof base.caption === 'string' && base.caption.trim()) || (typeof base.summary?.caption === 'string' && base.summary.caption.trim())
  const cap = fallbackCap ?? (loaded.assistLayout && typeof loaded.caption === 'string' ? loaded.caption.trim() : '')
  return !hasCap && cap ? { ...base, caption: cap } : base
}

function buildFromInterrogate(data, modelId, hasCast) {
  checkPlainObject(data, '--from-interrogate 反推结果')
  const m = (modelId ?? '').toLowerCase()
  const isNatural = ['moss', 'krea2', 'qwen', 'flux', 'minimax'].some(p => m.startsWith(p))
  const strs = v => Array.isArray(v) ? v.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()) : []
  const tags = strs(data.tags), tagsPrompt = tags.join(', ') || undefined
  const cap = typeof data.caption === 'string' && data.caption.trim() ? data.caption.trim() : undefined
  const prompt = isNatural ? (cap ?? tagsPrompt) : (tagsPrompt ?? cap)
  const out = {}
  if (data.assistLayout && typeof data.assistLayout === 'object' && (m.startsWith('moss') || (hasCast && (!m || m.startsWith('anima'))))) {
    out[m.startsWith('moss') ? 'layout' : 'referenceLayout'] = extractLayout(data, cap)
  }
  if (hasCast && (prompt || out.layout || out.referenceLayout)) {
    if (tags.length) out.referenceTags = tags
    if (cap) out.referenceCaption = cap
    const names = [...new Set([...strs(data.characterTags), ...strs(data.copyrightTags)])]
    if (names.length) out.referenceIdentityTerms = names
  } else if (prompt) out.prompt = prompt
  if (!out.prompt && !out.layout && !out.referenceLayout && !out.referenceCaption && !out.referenceTags) {
    throw new Error('反推 JSON 中未找到可用的 tags、caption 或 assistLayout。')
  }
  return out
}

function buildOverrides(opts, batch) {
  const p = {}
  for (const [f, k] of Object.entries(DRAWING_TEXT)) if (opts[f] !== undefined) p[k] = opts[f]
  for (const f of ['seed', 'variants', 'width', 'height']) if (opts[f] !== undefined) p[f] = nonNegativeInt(opts[f], `--${f}`)
  if (opts['grow-mask-by'] !== undefined) p.growMaskBy = intRange(opts['grow-mask-by'], 0, 32, '--grow-mask-by')
  for (const [f, [k, min, max]] of Object.entries(DRAWING_NUMS)) if (opts[f] !== undefined) p[k] = finiteNumber(opts[f], `--${f}`, min, max)
  if (opts['style-loras'] !== undefined) { const s = JSON.parse(opts['style-loras']); if (!Array.isArray(s) || s.length > 2) throw new Error('--style-loras 需要最多两个风格的 JSON 数组。'); p.styleLoras = s }
  if (opts['mask-prompt'] !== undefined) p.maskPrompt = opts['mask-prompt']
  if (opts['tea-cache'] !== undefined) { p.teaCache = oneOf(opts['tea-cache'], ['on', 'off'], '--tea-cache') === 'on'; if (!p.teaCache && opts['tea-cache-thresh'] === undefined) p.teaCacheThresh = undefined }
  if (opts.steps !== undefined) p.steps = positiveInt(opts.steps, '--steps')
  if (opts.cfg !== undefined) p.cfg = finiteNumber(opts.cfg, '--cfg')
  if (!batch) {
    if (opts.kind !== undefined) p.kind = oneOf(opts.kind, ['scene', 'blueprint', 'outfit', 'prompt', 'manga'], '--kind')
    if (opts.outfit !== undefined) p.outfitId = opts.outfit
    for (const [f, k] of Object.entries(PROMPT_TEXT)) if (opts[f] !== undefined) p[k] = opts[f]
    if (opts['lora-strength'] !== undefined) p.loraStrength = finiteNumber(opts['lora-strength'], '--lora-strength', 0, 2)
  }
  return p
}

async function resolveControls(opts, input, over, batch, preview) {
  const family = inferFamily(opts, input), pending = [], assign = []
  const queue = (val, fam, fn) => { pending.push({ val, fam }); assign.push(fn) }
  if (opts['init-image'] !== undefined) queue(opts['init-image'], family, n => { over.initImage = n })
  if (opts.mask !== undefined) queue(opts.mask, family, n => { over.maskImage = n })
  if (opts.ref !== undefined) { over.referenceImages = new Array(opts.ref.length); opts.ref.forEach((v, i) => queue(v, family, n => { over.referenceImages[i] = n })) }
  if (!batch && opts['pen-lines'] !== undefined) queue(opts['pen-lines'], 'manga', n => { over.penLines = n })
  if (opts['sketch-file'] !== undefined) {
    const sketch = checkPlainObject(await readJsonInput(opts['sketch-file']), '--sketch-file')
    if (typeof sketch.image === 'string' && sketch.image.trim()) queue(sketch.image, family, n => { sketch.image = n })
    over.sketchControl = sketch
  }
  if (pending.length) {
    const toUpload = []
    pending.forEach(({ val, fam }, i) => {
      if (typeof val !== 'string' || !val.trim()) throw new Error('图片参数不能为空。')
      const t = val.trim()
      if (UPLOADED_HANDLE.test(t)) assign[i](t)
      else if (preview) throw new Error('预览请传已上传的图片文件名。')
      else toUpload.push({ i, filePath: t, family: fam })
    })
    if (toUpload.length) (await uploadImages(toUpload)).forEach((r, idx) => assign[toUpload[idx].i](r.name))
  }
  if (opts['regions-file'] !== undefined) { const r = await readJsonInput(opts['regions-file']); if (!Array.isArray(r)) throw new Error('--regions-file 须包含一个 JSON 数组。'); over.regions = r }
  if (opts['layout-file'] !== undefined) over.layout = extractLayout(checkPlainObject(await readJsonInput(opts['layout-file']), '--layout-file MOSS 布局'))
  if (opts.cast !== undefined && opts['cast-file'] !== undefined) throw new Error('--cast 和 --cast-file 请只选一个。')
  if (opts.cast !== undefined || opts['cast-file'] !== undefined) {
    const rawList = opts.cast ?? await readJsonInput(opts['cast-file'])
    if (!Array.isArray(rawList) || !rawList.length || rawList.length > 5) throw new Error('--cast/--cast-file 须包含 1–5 名角色。')
    over.cast = rawList.map(x => typeof x === 'string' ? parseCastSpec(x) : x)
  }
  if (opts.formation !== undefined) { const f = oneOf(opts.formation, ['row', 'close', 'intimate', 'staggered'], '--formation'); over.formation = f === 'intimate' ? 'close' : f }
  if (opts.interaction !== undefined) { const items = opts.interaction.map(t => t.trim()).filter(Boolean); if (!items.length) throw new Error('--interaction 不能为空。'); over.interaction = items.length === 1 ? items[0] : items }
}

export async function saveOneResult(receipt, output, options, itemNum = 1) {
  const item = receipt.items?.[itemNum - 1], res = { saved: [], pending: [], failed: [] }
  if (item?.resultAvailable === true) {
    try { res.saved.push(await saveOriginal(receipt, itemNum, output, options)) }
    catch (e) { res.failed.push({ item: itemNum, status: item.status, code: e.code ?? 'OUTPUT_FAILED', error: e.message }) }
  } else (item && isTerminalItem(item) ? res.failed : res.pending).push({ item: itemNum, status: item?.status, deliveryStatus: item?.deliveryStatus, code: item?.code, error: item?.error })
  return res
}

export async function previewDrawing(input, overrides) {
  const payload = { ...checkPlainObject(input, '预览参数'), ...overrides }
  delete payload.dryRun; delete payload.requestKey
  return previewApi('POST', '/api/muse/jobs/preview', payload)
}

export async function drawOrBatch(opts, args, session, batch) {
  const out = batch ? opts['out-dir'] : opts.out, shouldWait = Boolean(opts.wait) || out !== undefined, timeout = waitTimeout(opts.timeout)
  checkOutOpts(opts, out, shouldWait, !batch)
  const over = buildOverrides(opts, batch)
  let input
  if (batch) {
    if ((args.length > 0) === (opts.ids !== undefined)) throw new Error('请指定批量 JSON 文件、- 或 --ids。')
    input = args.length ? await readJsonInput(args[0], 256 * 1024) : { ids: opts.ids.flatMap(v => v.split(',').map(s => s.trim())) }
    if (input.ids?.some(s => !s)) throw new Error('--ids 中的每个目录 ID 都不能为空。')
  } else {
    const hasCast = Boolean(opts.cast?.length || opts['cast-file'] !== undefined)
    const sources = ['id', 'file'].filter(k => opts[k] !== undefined)
    if (opts.prompt !== undefined && opts['from-interrogate'] === undefined && !(hasCast && opts.id !== undefined)) sources.push('prompt')
    if (opts['from-interrogate'] !== undefined) sources.push('from-interrogate')
    const standalone = Boolean(opts.outfit || opts['layout-file'] || hasCast || ((opts.kind === 'manga' || opts.model === 'manga-screen') && opts['init-image'] !== undefined))
    if (sources.length > 1 || (!sources.length && !standalone)) throw new Error('请选 --id、--prompt、--file、--from-interrogate 中的一项，或传 --cast / --outfit / --layout-file / 漫画模式 --init-image。')
    const readPrompt = () => opts.prompt === '-' ? readStdin(64 * 1024, '提示词') : opts.prompt
    if (opts.file !== undefined) input = await readJsonInput(opts.file)
    else if (opts.id !== undefined) input = { id: opts.id, ...(hasCast && opts.prompt !== undefined ? { prompt: await readPrompt() } : {}) }
    else if (opts['from-interrogate'] !== undefined) {
      input = buildFromInterrogate(await readJsonInput(opts['from-interrogate']), opts.model, hasCast)
      if (opts.prompt !== undefined) input.prompt = await readPrompt()
    } else input = opts.prompt === undefined ? {} : { prompt: await readPrompt() }
  }
  if (input?.dryRun !== undefined && typeof input.dryRun !== 'boolean') throw new Error('dryRun 须为布尔值。')
  const preview = opts['dry-run'] === true || input?.dryRun === true
  if (preview && (batch || shouldWait || opts.key !== undefined)) throw new Error('单图预览请使用 draw --dry-run，省略 --wait、--out 和 --key。')
  await resolveControls(opts, input, over, batch, preview)
  if (preview) return previewDrawing(input, over)
  if (!batch && out !== undefined && (over.variants ?? input?.variants ?? 1) !== 1) throw new Error('--out 只能保存一张图。多张图请用 batch --out-dir。')
  const submitted = await submit(input, opts.key, batch, over)
  session.last = submitted.batchKey
  if (!shouldWait) return submitted
  emitProgress({ event: 'submitted', batchKey: submitted.batchKey })
  try {
    const r = await waitForBatch(submitted.batchKey, { timeout, initial: submitted })
    if (out === undefined) return r
    const saveOpts = { singleConnection: Boolean(opts['single-connection']) }
    return { ...r, ...(batch ? await saveAll(r, out, saveOpts, isTerminalItem) : await saveOneResult(r, out, saveOpts)) }
  } catch (e) { e.requestKey = submitted.batchKey; throw e }
}

export async function waitBatchCommand(key, opts) {
  if (opts.out !== undefined && opts['out-dir'] !== undefined) throw new Error('--out 和 --out-dir 请只选一个。')
  checkOutOpts(opts, opts.out ?? opts['out-dir'], true, opts.out !== undefined)
  const item = opts.item === undefined ? undefined : positiveInt(opts.item, '--item')
  const r = await waitForBatch(key, { item, timeout: waitTimeout(opts.timeout), interval: waitInterval(opts.interval) })
  if (r.timedOut) return r
  const saveOpts = { singleConnection: Boolean(opts['single-connection']) }
  if (opts['out-dir'] !== undefined) return { ...r, ...await saveAll(r, opts['out-dir'], saveOpts, isTerminalItem) }
  return opts.out !== undefined ? { ...r, ...await saveOneResult(r, opts.out, saveOpts, item ?? 1) } : r
}

export const interrogateStatus = () => api('GET', '/api/muse/interrogate/status')
export async function interrogateJson(payload) {
  checkPlainObject(payload, '反推请求')
  const key = requestKey(payload.requestKey ?? newRequestKey())
  try { return await api('POST', '/api/muse/interrogate', { ...payload, requestKey: key }, { timeoutMs: 180_000 }) } catch (e) { e.requestKey = key; throw e }
}

export async function runInterrogate(opts, args) {
  if (args[0] === 'status' && !Object.keys(opts).length) return interrogateStatus()
  const { mode, assist, layout, 'no-cache': noCache, 'subject-mode': subjectMode, 'out-json': outJson } = opts
  if (mode !== undefined) oneOf(mode, ['tag', 'caption'], '--mode')
  const threshold = opts.threshold === undefined ? undefined : finiteNumber(opts.threshold, '--threshold', 0.05, 0.95)
  if (subjectMode !== undefined) oneOf(subjectMode, ['free', 'bound'], '--subject-mode')
  if ((layout || subjectMode !== undefined) && !assist) throw new Error('--layout 和 --subject-mode 需要搭配 --assist 开启视觉协同。')
  if (outJson !== undefined && !outJson.trim()) throw new Error('--out-json 需要有效的输出 JSON 文件路径。')
  const transport = oneOf(opts.transport ?? 'auto', ['auto', 'raw', 'json'], '--transport')
  const useJson = transport === 'json' || (transport === 'auto' && connection().mode === 'relay')
  const data = await readFileBytes(args[0], useJson ? 8 * 1024 * 1024 : 20 * 1024 * 1024, '反推图片')
  const mimeType = sniffMime(data)
  if (data.length < 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) throw new Error('仅支持有效 PNG、JPEG 或 WebP 图片（≥1024 字节）。')
  const fields = { ...(mode && { mode }), ...(threshold !== undefined && { threshold }), ...(assist && { assist: true }), ...(subjectMode && { subjectMode }), ...(layout && { layout: true }), ...(noCache && { noCache: true }) }
  const result = useJson
    ? await interrogateJson({ requestKey: requestKey(opts.key ?? newRequestKey()), imageBase64: data.toString('base64'), mimeType, ...fields })
    : await apiRaw('POST', (() => { const q = new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)])); return q.size ? `/api/muse/interrogate?${q}` : '/api/muse/interrogate' })(), data, mimeType, { timeoutMs: 180_000 })
  return outJson !== undefined ? { ...result, savedJsonPath: await writeAtomic(outJson, JSON.stringify(result, null, 2) + '\n', 'json') } : result
}

export async function submitUpscale(payload, explicitKey) {
  checkPlainObject(payload, '放大请求')
  const key = requestKey(explicitKey ?? payload.requestKey ?? newRequestKey())
  try {
    const r = await api('POST', '/api/muse/upscale', { ...payload, requestKey: key }, { timeoutMs: 90_000 })
    if (r.batchKey && r.batchKey !== key) throw new Error('返回的批次编号与提交编号不符。')
    return r
  } catch (e) { e.requestKey = key; throw e }
}

export async function runUpscale(opts, args, session) {
  if ((args.length > 0) === (opts['image-id'] !== undefined)) throw new Error('请提供本地图片路径或 --image-id 已上传文件名，两者二选一。')
  const out = opts.out, shouldWait = Boolean(opts.wait) || out !== undefined, timeout = waitTimeout(opts.timeout)
  checkOutOpts(opts, out, shouldWait, true)
  const transport = oneOf(opts.transport ?? 'auto', ['auto', 'base64', 'upload'], '--transport')
  const payload = {}
  if (opts['image-id'] !== undefined) payload.initImage = opts['image-id']
  else if (transport === 'upload') payload.initImage = (await uploadImage(args[0], { family: 'anima' })).name
  else {
    let data
    try { data = await readFileBytes(args[0], 8 * 1024 * 1024, '放大图片') } catch (e) {
      if (transport === 'base64' || connection().mode === 'relay') throw e
      payload.initImage = (await uploadImage(args[0], { family: 'anima' })).name
    }
    if (data) {
      const mimeType = sniffMime(data)
      if (!data.length || !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) throw new Error('放大仅支持 PNG、JPEG 或 WebP 图片。')
      Object.assign(payload, { imageBase64: data.toString('base64'), mimeType })
    }
  }
  if (opts.upscaler !== undefined) payload.upscaler = oneOf(opts.upscaler, ['animesharp', '2x-AnimeSharpV2_MoSR_Sharp', 'ultrasharp', '4x-UltraSharp', 'nomos2', '4xNomos2_hq_mosr', 'kandinsky', 'kandinsky-2b-flash', 'seedvr2'], '--upscaler')
  for (const [f, k] of [['model', 'modelId'], ['source-task', 'sourceTaskId'], ['negative', 'negative']]) if (opts[f] !== undefined) payload[k] = opts[f]
  if (opts.prompt !== undefined) payload.prompt = opts.prompt === '-' ? await readStdin(64 * 1024, '放大提示词') : opts.prompt
  for (const [f, k, min, max] of [['scale', 'scale', 1.1, 3.0], ['hires-denoise', 'hiresDenoise', 0.05, 1.0], ['hires-cfg', 'hiresCfg', 0.1, 30]]) if (opts[f] !== undefined) payload[k] = finiteNumber(opts[f], `--${f}`, min, max)
  if (opts['hires-steps'] !== undefined) payload.hiresSteps = positiveInt(opts['hires-steps'], '--hires-steps')
  if (opts.seed !== undefined) payload.seed = nonNegativeInt(opts.seed, '--seed')
  const submitted = await submitUpscale(payload, opts.key)
  session.last = submitted.batchKey
  if (!shouldWait) return submitted
  emitProgress({ event: 'submitted', batchKey: submitted.batchKey })
  try {
    const r = await waitForBatch(submitted.batchKey, { timeout, initial: submitted })
    return out === undefined ? r : { ...r, ...await saveOneResult(r, out, { singleConnection: Boolean(opts['single-connection']) }) }
  } catch (e) { e.requestKey = submitted.batchKey; throw e }
}
