import { log, table } from 'node:console'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { CLI_VERSION, DRAWING_FAMILIES, FAMILY_ROUTES, api, checkSafeText, connection, credentialStatus, problem } from './muse.mjs'

const OPTIONS_PATH = '/api/muse/options'
const STATUS_PATHS = FAMILY_ROUTES.map(f => `/api/${f}/status`)
const KNOWN_NET_CODES = new Set(['CLI_PORT_INVALID', 'CLI_URL_INVALID', 'CLI_PROTOCOL_MISMATCH', 'CLI_RESPONSE_INVALID', 'ECONNREFUSED', 'ECONNRESET', 'ABORT_ERR', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'])
const DELIVERY_ERR = { expired: '原图已过期，请在出图机检查是否仍有本地副本。', integrityError: '中转校验原图失败，请核对出图机的原图和回执。', storageFull: '中转存储已满，请检查容量。', invalidReceipt: '原图回执缺少有效的大小、地址或校验值。' }
const HINTS = {
  MUSE_BATCH_CONFLICT: '核对原编号的参数。提交不同任务时使用 key 生成新编号。',
  MUSE_BATCH_NOT_FOUND: '核对目标出图机和批次编号，用 recent 查询近期回执。',
  VIDEO_UNAVAILABLE: '请检查主力机视频生成引擎配置与运行状态，或运行 health / video status。',
  VIDEO_INPUT_TOO_LARGE: '中转 Base64 模式素材上限 3 MiB，直连上限 20 MiB，请压缩素材后重试。',
  GALLERY_ITEM_NOT_FOUND: '请先用 gallery list 核对作品 ID 与 idType。',
  TASK_INPUT_MISSING: '请确认参考图已由当前连接身份通过 upload 上传且未过期。',
  TASK_INPUT_FORBIDDEN: '请确认参考图已由当前连接身份通过 upload 上传且未过期。',
  CAST_CHARACTER_NOT_FOUND: '请先用 catalog --kind character 核对角色 ID（画室角色可用 nene / natsume）。',
  CAST_OUTFIT_NOT_FOUND: '请先用 catalog --kind outfit --character <角色ID> 核对同角色的服装 ID，或省略服装改用默认穿搭。',
  CAST_OUTFIT_MISMATCH: '请先用 catalog --kind outfit --character <角色ID> 核对同角色的服装 ID，或省略服装改用默认穿搭。',
  INTERROGATE_UNAVAILABLE: '请确认主力机图像反推模型已就绪，可运行 interrogate status 或 health 检查。',
  NATIVE_UPSCALER_UNAVAILABLE: '请确认主力机已安装 AnimeSharpV2 / UltraSharp / Kandinsky 2B 放大权重，可用 models 检查。',
  PYTHON_EXTENSION_REQUIRED: '当前桌面版默认免 Python；请改用 zeroPython=true 的原生模型并去掉 regions/sketchControl 参数，或在控制室安装对应版本的 Python 扩展后重试。',
}

export async function guide() {
  const v = await api('GET', '/api/muse/guide')
  if (v?.protocol !== 'huiyu-muse') throw problem('CLI_PROTOCOL_MISMATCH', '接口响应与绘遇协议不符，请核对目标地址。')
  return v
}

const probeError = e => Number.isInteger(e.httpStatus) && e.httpStatus >= 100 && e.httpStatus <= 599
  ? { code: `HTTP_${e.httpStatus}`, httpStatus: e.httpStatus }
  : { code: KNOWN_NET_CODES.has(e.code) ? e.code : 'CLI_CONNECTION_ERROR' }

const relayStorage = s => s && ['usedBytes', 'maxBytes', 'readyFiles', 'transferringFiles'].every(k => Number.isSafeInteger(s[k]) && s[k] >= 0) && s.maxBytes > 0
  && (s.oldestExpiresAt === null || (Number.isSafeInteger(s.oldestExpiresAt) && s.oldestExpiresAt >= 0))
  ? { usedBytes: s.usedBytes, maxBytes: s.maxBytes, readyFiles: s.readyFiles, transferringFiles: s.transferringFiles, oldestExpiresAt: s.oldestExpiresAt } : null

const relayCaps = r => r && typeof r === 'object' && !Array.isArray(r) && typeof r.voice === 'boolean' && typeof r.modelRead === 'boolean'
  ? Object.fromEntries(Object.entries(r).filter(([, v]) => typeof v === 'boolean')) : null

export async function status() {
  const target = connection()
  if (target.mode === 'relay') {
    const info = await api('GET', '/api/muse/connection')
    if (typeof info?.laptopOnline === 'boolean') {
      return { ...target, reachable: true, connected: info.laptopOnline, lastSeenAt: info.lastSeenAt ?? null, storage: relayStorage(info.storage), relayCapabilities: relayCaps(info.capabilities) }
    }
  } else {
    const info = await guide()
    return { ...target, reachable: true, connected: true, protocol: info.protocol, version: info.version }
  }
  throw problem('CLI_PROTOCOL_MISMATCH', '接口响应与绘遇协议不符，请核对目标地址。')
}

function uniqueRows(sources, field) {
  const m = new Map()
  for (const s of sources) for (const r of Array.isArray(s[field]) ? s[field] : []) if (typeof r?.id === 'string' && (!m.has(r.id) || r.available === true)) m.set(r.id, r)
  return [...m.values()]
}

async function legacyModels(modelId, character) {
  const out = await Promise.allSettled([guide(), ...STATUS_PATHS.map(p => api('GET', p))])
  const [desc, ...sts] = out.map(r => r.status === 'fulfilled' ? r.value : null)
  const sources = sts.filter(v => Array.isArray(v?.models)), sceneModels = Array.isArray(desc?.sceneModels) ? desc.sceneModels : []
  const rows = uniqueRows(sources, 'models').filter(m => DRAWING_FAMILIES.includes(m.family))
  const selected = rows.filter(m => modelId ? m.id === modelId : m.available === true)
  const list = selected.map(m => ({ id: m.id, label: m.label, family: m.family, available: m.available ?? null, zeroPython: m.engine === 'sd-cpp' || m.zeroPython === true, catalogRecipes: desc ? sceneModels.includes(m.id) : null, sizes: m.sizes, sizeLimits: m.capabilities?.customSize ?? null, defaultSize: m.family === 'qwen-image' ? '1024x1024' : m.sizes?.[0] ?? null, defaults: m.defaults, negative: m.capabilities?.negative, teaCache: m.capabilities?.teaCache, hiresUpscalers: m.capabilities?.hiresUpscalers, mossErSde: m.mossErSde, mossAcceleration: m.mossAcceleration, mossAdaptiveSpectrum: m.mossAdaptiveSpectrum, mossSpectrumFlexWindow: m.mossSpectrumFlexWindow }))
  for (const id of sceneModels) if (typeof id === 'string' && (!modelId || modelId === id) && !rows.some(m => m.id === id)) list.push({ id, available: null, catalogRecipes: true })
  const alias = { 宁宁: 'nene', 夏目: 'natsume' }[character] ?? character
  const binding = alias && uniqueRows(sources, 'characters').find(e => e.id === alias || e.label === alias), charId = binding?.id ?? alias
  const loras = uniqueRows(sources, 'loras').filter(l => l.available === true && (!modelId || l.compatibleModels?.includes(modelId)) && (!charId || l.character === charId || l.characters?.includes(charId)))
  const defLora = binding && loras.find(l => l.id === binding.loraId)
  const ups = sources.map(s => s.capabilities?.hiresUpscalers).find(Array.isArray) ?? rows.map(m => m.capabilities?.hiresUpscalers).find(c => Array.isArray(c) && c.length)
  return { source: 'legacy', available: sources.length ? sources.some(s => s.online === true) : null, defaultModelId: sceneModels[0] ?? null, models: list, missingSources: ['/api/muse/guide', ...STATUS_PATHS].flatMap((path, i) => out[i].status === 'rejected' ? [{ path, ...probeError(out[i].reason) }] : i > 0 && !Array.isArray(out[i].value?.models) ? [{ path, code: 'CLI_RESPONSE_INVALID' }] : []), characterDefaultLora: defLora ? { character: binding.id, loraId: defLora.id, compatibleModels: defLora.compatibleModels } : null, loras, styleLoras: !modelId || selected.some(m => m.family === 'krea2') ? uniqueRows(sources, 'styleLoras').filter(l => l.available === true) : [], installedUpscalers: { ultrasharp: ups?.includes('4x-UltraSharp') ?? null, remacri: ups?.includes('Remacri') ?? null }, upscale: desc?.upscale ?? null, teaCache: desc?.teaCache ?? null, moss: desc?.moss ?? null }
}

export async function models({ modelId, character } = {}) {
  const q = new URLSearchParams()
  if (modelId !== undefined) q.set('modelId', checkSafeText(modelId, 160, 'modelId'))
  if (character !== undefined) q.set('character', checkSafeText(character, 160, 'character'))
  try {
    const v = await api('GET', q.size ? `${OPTIONS_PATH}?${q}` : OPTIONS_PATH)
    if (!Array.isArray(v?.models)) throw problem('CLI_RESPONSE_INVALID', '模型接口缺少模型列表。')
    return v
  } catch (e) { if (e.httpStatus !== 404) throw e; return legacyModels(q.get('modelId'), q.get('character')) }
}

const applyDesc = (r, d) => {
  r.protocol = d.protocol; r.version = Number.isSafeInteger(d.version) ? d.version : null
  if (r.version === null) return
  for (const c of ['teaCache', 'upscale', 'moss']) r.capabilities[c] = Boolean(d[c])
  r.capabilities.options = Boolean(d.operations?.options); r.capabilities.drawPreview = Boolean(d.operations?.drawPreview)
  if (d.operations?.multiCast) r.capabilities.multiCast = true
}

export async function doctor() {
  const capKeys = ['teaCache', 'upscale', 'standaloneUpscale', 'moss', 'multiCast', 'drawPreview', 'options', 'health', 'video', 'videoH3Dwd', 'videoBatch', 'interrogate', 'voice', 'gallery', 'partDownload', 'rangeDownload']
  const res = { mode: null, endpoint: null, credentials: null, reachable: null, connected: null, protocol: null, version: null, capabilities: Object.fromEntries(capKeys.map(k => [k, null])) }
  let target
  try { target = connection() } catch (e) { return { ...res, credentials: [credentialStatus({ mode: 'local' }), credentialStatus({ mode: 'relay' })], error: probeError(e) } }
  Object.assign(res, target, { credentials: credentialStatus(target), ...(target.mode === 'relay' && { storage: null, relayCapabilities: null }) })
  if (!res.credentials.valid) {
    res.error = { code: 'CLI_TOKEN_INVALID' }
    try {
      const d = await api('GET', '/', undefined, { publicGuide: true, signal: AbortSignal.timeout(8_000) })
      res.reachable = true
      if (d?.protocol === 'huiyu-muse') { applyDesc(res, d); if (target.mode !== 'relay') res.connected = true }
    } catch (e) { res.reachable = Boolean(e.httpStatus); res.connectionError = probeError(e) }
    return res
  }
  try {
    if (target.mode === 'relay') {
      const info = await status()
      Object.assign(res, { reachable: info.reachable, connected: info.connected, lastSeenAt: Number.isSafeInteger(info.lastSeenAt) ? info.lastSeenAt : null, storage: info.storage, relayCapabilities: info.relayCapabilities })
      if (!res.connected) return res
    }
    const [gRes, oRes, hRes] = await Promise.allSettled([
      guide(),
      api('GET', OPTIONS_PATH, undefined, { signal: AbortSignal.timeout(10_000) }),
      api('GET', '/api/muse/health', undefined, { signal: AbortSignal.timeout(10_000) }),
    ])
    if (gRes.status === 'rejected') throw gRes.reason
    res.reachable = true; res.connected = true; applyDesc(res, gRes.value)
    if (oRes.status === 'fulfilled') {
      res.capabilities.options = Array.isArray(oRes.value?.models)
      if (oRes.value?.standaloneUpscale !== undefined) res.capabilities.standaloneUpscale = Boolean(oRes.value.standaloneUpscale)
      res.options = {
        defaultModelId: oRes.value?.defaultModelId ?? oRes.value?.defaultModel ?? null,
        defaultMossModelId: oRes.value?.defaultMossModelId ?? null,
        modelCount: Array.isArray(oRes.value?.models) ? oRes.value.models.length : 0,
      }
    } else if (res.capabilities.options) {
      res.capabilities.options = oRes.reason.httpStatus === 404 ? false : null
      res.optionsError = probeError(oRes.reason)
    }
    if (hRes.status === 'fulfilled') {
      const h = hRes.value
      res.capabilities.health = Boolean(h?.ok === true && h.capabilities && typeof h.capabilities === 'object')
      if (res.capabilities.health) {
        for (const k of capKeys.slice(4)) if (typeof h.capabilities[k] === 'boolean') res.capabilities[k] = h.capabilities[k]
        res.health = { inference: h.inference ?? null, counts: h.counts ?? null }
      }
    } else {
      res.capabilities.health = [404, 405].includes(hRes.reason.httpStatus) ? false : null
      if (![404, 405].includes(hRes.reason.httpStatus)) res.healthError = probeError(hRes.reason)
    }
  } catch (e) {
    res.reachable ??= Boolean(e.httpStatus) || ['CLI_PROTOCOL_MISMATCH', 'CLI_RESPONSE_INVALID'].includes(e.code)
    res.error = probeError(e)
  }
  return res
}

export function errorsFrom(receipt, { batchKey, agent } = {}) {
  if (!Array.isArray(receipt?.items)) throw problem('CLI_RESPONSE_INVALID', '回执缺少任务列表。')
  const items = []
  receipt.items.forEach((row, i) => {
    const key = batchKey ?? row.batchKey
    if (agent && !key?.startsWith(`${agent}_`)) return
    const ctx = { batchKey: key, requestKey: row.requestKey, jobId: row.jobId ?? (row.entryType === 'image' ? row.id : undefined), item: batchKey ? i + 1 : undefined, modelId: row.modelId, createdAt: row.createdAt ?? receipt.createdAt, statusPath: row.statusPath }
    if ((row.error && row.status !== 'cancelled') || row.failedCount > 0 || ['failed', 'interrupted'].includes(row.status)) {
      items.push({ ...ctx, stage: 'generation', status: row.status, code: row.code ?? null, failedCount: row.failedCount, message: row.error || (row.failedCount ? '此批次含失败项，请按批次编号查询明细。' : '任务已停止，回执没有详细错误信息。') })
    }
    if (Object.hasOwn(DELIVERY_ERR, row.deliveryStatus)) items.push({ ...ctx, stage: 'delivery', status: row.deliveryStatus, code: row.deliveryStatus, message: DELIVERY_ERR[row.deliveryStatus] })
    else if (row.status === 'succeeded' && row.resultAvailable === false && !row.deliveryStatus) items.push({ ...ctx, stage: 'delivery', status: row.status, code: 'RESULT_UNAVAILABLE', message: '生成已完成，回执显示原图不可用。请核对保留期和出图机上的文件。' })
  })
  return { scope: batchKey ? 'batch' : 'historyPage', batchKey, agent, scanned: receipt.items.length, nextBefore: receipt.nextBefore ?? null, items, ...(receipt.relayUpdatedAt && { relayUpdatedAt: receipt.relayUpdatedAt, laptopOnline: receipt.laptopOnline }) }
}

export function failure(error, command) {
  const code = error.code ?? 'CLI_ERROR'
  let target
  try { target = connection() } catch {}
  const retryable = [408, 429, 500, 502, 503, 504].includes(error.httpStatus) || ['ABORT_ERR', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code)
  let hint = HINTS[code]
  if (!hint) {
    if (error.httpStatus === 401 || error.httpStatus === 403 || code === 'CLI_TOKEN_INVALID') hint = '核对当前连接方式和对应密钥后运行 status。'
    else if (retryable) hint = ['draw', 'batch'].includes(command) ? '先用 job 和原请求编号查询。仍需重发时沿用同一编号和请求体。' : '按 retryAfterSeconds 退避，再查询同一任务。'
    else if (error.httpStatus === 400 && /unknown field [`'"](?:cast|formation|castFormation|interaction|outfitPrompt|bbox)[`'"]/i.test(error.message ?? '')) hint = '当前出图机桌面端版本过旧，请先更新并重启绘遇桌面端。'
    else if (command === 'save' && code === 'RESULT_UNAVAILABLE') hint = '用 job 查看是否仍在生成，用 errors 和批次编号检查生成或交付错误。'
  }
  return { ok: false, command, target, code, message: error.message, httpStatus: error.httpStatus, requestKey: error.requestKey, deliveryStatus: error.deliveryStatus, retryable, retryAfterSeconds: error.retryAfterSeconds ?? (retryable ? 2 : undefined), relayRequestId: error.relayRequestId, hint }
}

export async function help(commands, topics, json) {
  const [name, sub] = Array.isArray(topics) ? topics : topics ? [topics] : []
  if (name && !Object.hasOwn(commands, name)) throw new Error(`未知命令：${name}`)
  const skillPath = fileURLToPath(new URL('./SKILL.md', import.meta.url))
  const skill = existsSync(skillPath) ? skillPath : null
  const selected = sub !== undefined
    ? (commands[name]?.subcommands && Object.hasOwn(commands[name].subcommands, sub) ? [[`${name} ${sub}`, commands[name].subcommands[sub]]] : (() => { throw new Error(`未知子命令：${name} ${sub}`) })())
    : (name ? [[name, commands[name]]] : Object.entries(commands))
  const { imageParameterHelp, videoParameterHelp } = await import('./engines.mjs')
  const descriptions = new Map([
    ['draw', imageParameterHelp], ['batch', imageParameterHelp],
    ['video', videoParameterHelp], ['video create', videoParameterHelp], ['video preview', videoParameterHelp],
  ])
  for (const entry of selected) {
    const helpText = descriptions.get(entry[0])
    if (helpText) entry[1] = { ...entry[1], about: `${entry[1].about} ${helpText}` }
  }
  if (json) {
    const out = Object.fromEntries(selected)
    if (out.invoke) out.invoke = { ...out.invoke, tool: JSON.parse(readFileSync(new URL('./tool.json', import.meta.url), 'utf8')) }
    return { name: 'cli-anything-huiyu', version: CLI_VERSION, skill, commands: out }
  }
  const lines = selected.flatMap(([cmd, s]) => [
    `${cmd} ${s.usage ?? ''}`.trimEnd() + `\n    ${s.about}`,
    ...Object.entries(s.subcommands ?? {}).map(([k, ss]) => `  ${cmd} ${k} ${ss.usage ?? ''}`.trimEnd() + `\n      ${ss.about}`),
  ])
  if (skill) lines.push(`助手说明：${skill}`)
  return [`cli-anything-huiyu v${CLI_VERSION} [--json] [--compact] <命令> [参数]`, ...lines, '本机默认端口 3211；HUIYU_CLI_URL 可指定 Tailscale HTTP 或 Muse 中转 HTTPS 地址。直连用 HUIYU_CLI_TOKEN，中转用 MUSE_TOKEN。'].join('\n')
}

export function chatReceipt(receipt) {
  if (JSON.stringify(receipt).length <= 13_000) return receipt
  const summary = { ...receipt }
  if (Array.isArray(summary.items)) {
    delete summary.job; delete summary.batches
    const rows = summary.items; summary.items = []
    let len = JSON.stringify(summary).length
    if (len < 11_000) {
      for (const row of rows) { if ((len += JSON.stringify(row).length + 1) > 12_500) break; summary.items.push(row) }
      if (summary.items.length !== rows.length) Object.assign(summary, { totalItemsInResponse: rows.length, truncated: true, hint: '需要完整明细时，用较小的 pageSize 或 limit 重查本页。' })
      return summary
    }
  }
  return { ok: receipt.ok ?? true, batchKey: receipt.batchKey, truncated: true, message: '回执超过聊天可显示的长度，请用相同的只读命令读取完整回执。' }
}

export function compactReceipt(r, cmd) {
  if (!r || typeof r !== 'object') return r
  if (cmd === 'models' && Array.isArray(r.models)) {
    return {
      defaultModelId: r.defaultModelId,
      defaultMossModelId: r.defaultMossModelId ?? null,
      standaloneUpscale: r.standaloneUpscale,
      models: r.models.map(m => ({
        id: m.id,
        family: m.family,
        available: m.available,
        zeroPython: m.zeroPython ?? false,
        defaultSize: m.defaultSize,
        multiCast: m.multiCast,
        mossLayout: m.mossLayout,
        ...(m.teaCache !== undefined && { teaCache: m.teaCache }),
        ...(m.mossAcceleration !== undefined && { mossAcceleration: m.mossAcceleration }),
      })),
      loraCount: r.loras?.length ?? 0,
      styleLoraCount: r.styleLoras?.length ?? 0,
    }
  }
  if (!Array.isArray(r.items)) return r
  const out = { ...r }
  if (out.items.length === 1 && out.batchKey) delete out.job
  if (Array.isArray(out.batches)) delete out.batches
  if (cmd === 'catalog') out.items = out.items.map(x => ({ id: x.id, kind: x.kind, title: x.displayTitle ?? x.title, character: x.character, rating: x.rating }))
  else if (cmd === 'gallery list') out.items = out.items.map(x => ({ id: x.id, kind: x.mediaType ?? x.kind, character: x.character, model: x.modelId ?? x.model, createdAt: x.createdAt }))
  return out
}

export function display(result, json) {
  if (json) return log(JSON.stringify(result))
  if (typeof result === 'string') return log(result)
  if (result.mode === 'relay' && result.storage && Number.isSafeInteger(result.storage.usedBytes) && Number.isSafeInteger(result.storage.maxBytes) && result.storage.maxBytes > 0) {
    const f = n => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(n / 1048576)
    log(`中转暂存已用 ${f(result.storage.usedBytes)} MiB / ${f(result.storage.maxBytes)} MiB`)
  }
  if (result.scope === 'batch' || result.scope === 'historyPage') {
    const { items, ...s } = result; log(inspect(s, { colors: process.stdout.isTTY }))
    return items.length ? table(items) : log('这些回执当前没有记录错误。')
  }
  if (Array.isArray(result.items)) {
    const { items, job: _j, batches: _b, ...s } = result; log(inspect(s, { depth: 3, colors: process.stdout.isTTY }))
    return items.length ? table(items.map((it, i) => ({ '#': i + 1, ID: it.id || it.jobId || it.requestKey || it.eventId, 名称: it.displayTitle || it.title || it.modelId || it.senderNickname || it.character || it.conversationId, 状态: it.error || it.status || it.kind || (typeof it.text === 'string' ? it.text.slice(0, 60) : undefined), 进度: it.progressText ?? it.progress }))) : log('暂无条目。')
  }
  log(inspect(result, { depth: null, colors: process.stdout.isTTY }))
}

export function words(line) {
  const args = []; let val = '', q = '', on = false
  for (const ch of line) {
    if (q) { if (ch === q) q = ''; else val += ch }
    else if (ch === '"' || ch === "'") { q = ch; on = true }
    else if (/\s/.test(ch)) { if (on) args.push(val); val = ''; on = false }
    else { val += ch; on = true }
  }
  if (q) throw new Error('请补全引号。')
  if (on) args.push(val)
  return args
}

export function report(commands, error, args, session, json) {
  const [name, sub] = args.filter(a => !['--json', '--compact'].includes(a))
  const cmd = name && Object.hasOwn(commands, name) ? (sub && commands[name].subcommands && Object.hasOwn(commands[name].subcommands, sub) ? `${name} ${sub}` : name) : undefined
  const issue = failure(error, error.command ?? cmd)
  if (issue.requestKey && ['draw', 'batch', 'upscale'].includes(cmd)) session.last = issue.requestKey
  console.error(json || args.includes('--json') ? JSON.stringify(issue) : [`[${issue.code}] ${issue.message}`, issue.requestKey && `请求编号：${issue.requestKey}`, issue.hint].filter(Boolean).join('\n'))
}
