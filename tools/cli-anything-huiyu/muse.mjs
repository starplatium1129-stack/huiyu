import { request as httpRequest, Agent as HttpAgent } from 'node:http'
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https'
import { execFileSync } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { imageEngines } from './engines.mjs'

export const CLI_VERSION = '1.3.0'
export const SHA256_RE = /^[0-9a-f]{64}$/
export const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex')
export const TRANSIENT_HTTP = new Set([408, 429, 500, 502, 503, 504])
export const TRANSIENT_CODE = new Set(['ABORT_ERR', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE'])
export const FAMILY_ROUTES = imageEngines.map(e => e.route)
export const DRAWING_FAMILIES = imageEngines.map(e => e.id)
export const FAMILY_TO_ROUTE = new Map(imageEngines.flatMap(e => [e.id, ...e.aliases].map(id => [id, e.route])))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 8 })
const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 8 })
const proxyAgents = new Map()
let winProxyChecked = false
let winProxyUrl = null

class ProxyHttpsAgent extends HttpsAgent {
  constructor(proxyUrl, opts) { super(opts); this.proxyUrl = new URL(proxyUrl) }
  createConnection(options, cb) {
    const p = this.proxyUrl
    const host = options.servername || options.host
    const port = options.port || 443
    const headers = { Host: `${host}:${port}` }
    if (p.username || p.password) {
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')
    }
    const req = httpRequest({ host: p.hostname, port: Number(p.port) || 80, method: 'CONNECT', path: `${host}:${port}`, headers })
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); return cb(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`)) }
      if (head?.length) socket.unshift(head)
      cb(null, tlsConnect({ ...options, socket, servername: host }))
    })
    req.once('error', cb)
    req.end()
  }
}

function bypassesProxy(hostname) {
  const raw = process.env.NO_PROXY || process.env.no_proxy || ''
  if (!raw.trim()) return false
  const h = hostname.toLowerCase()
  for (const part of raw.split(',')) {
    const rule = part.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    const clean = rule.startsWith('.') ? rule.slice(1) : rule
    if (h === clean || h.endsWith('.' + clean)) return true
  }
  return false
}

function resolveWindowsProxy() {
  if (winProxyChecked) return winProxyUrl
  winProxyChecked = true
  if (process.platform !== 'win32') return null
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 1500, windowsHide: true })
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return null
    const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
    if (!m) return null
    let srv = m[1].trim()
    if (srv.includes('=')) {
      const seg = srv.split(';').map(s => s.trim()).find(s => /^https=/i.test(s)) || srv.split(';').map(s => s.trim()).find(s => /^http=/i.test(s))
      srv = seg ? seg.slice(seg.indexOf('=') + 1).trim() : ''
    }
    if (!srv) return null
    winProxyUrl = /^https?:\/\//i.test(srv) ? srv : `http://${srv}`
    return winProxyUrl
  } catch { return null }
}

function getHttpsAgent(endpoint) {
  const host = new URL(endpoint).hostname
  if (bypassesProxy(host)) return httpsAgent
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ''
  const raw = envProxy.trim() || resolveWindowsProxy() || ''
  if (!raw || !/^http:\/\//i.test(raw)) return httpsAgent
  let ag = proxyAgents.get(raw)
  if (!ag) { ag = new ProxyHttpsAgent(raw, { keepAlive: true, maxSockets: 8 }); proxyAgents.set(raw, ag) }
  return ag
}

export const digest = data => createHash('sha256').update(data).digest('hex')
export const problem = (code, message, fields) => Object.assign(new Error(message), { code }, fields)
export const isTransient = e => TRANSIENT_HTTP.has(e?.httpStatus) || TRANSIENT_CODE.has(e?.code)
export const closeAgents = () => { httpAgent.destroy(); httpsAgent.destroy(); for (const a of proxyAgents.values()) a.destroy(); proxyAgents.clear() }
export const sleepAbortable = (ms, signal) => (ms > 0 ? delay(Math.ceil(ms), undefined, { signal }) : undefined)
export function combineSignals(a, b) {
  if (!a) return b
  if (!b) return a
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b])
  const ctrl = new AbortController()
  const onAbort = src => () => { if (!ctrl.signal.aborted) ctrl.abort(src.reason) }
  for (const s of [a, b]) {
    if (s.aborted) { ctrl.abort(s.reason); return ctrl.signal }
    s.addEventListener('abort', onAbort(s), { once: true })
  }
  return ctrl.signal
}
export const emitProgress = event => { try { process.stderr.write(JSON.stringify(event) + '\n') } catch {} }

export function requestKey(v, label = '任务编号') {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(v)) throw new Error(`${label}须为 1–160 个字母、数字、下划线或连字符。`)
  return v
}
export function uuidKey(v, label = '请求编号') {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new Error(`${label}须为标准 UUID。`)
  return v
}
export function agentName(v) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,31}$/.test(v ?? '')) throw new Error('助手名须为 1–32 个字母、数字或连字符。')
  return v
}
export function newRequestKey() {
  const agent = process.env.HUIYU_CLI_SCOPE || process.env.HUIYU_CLI_AGENT
  return agent ? `${agentName(agent)}_${randomUUID()}` : randomUUID()
}

export function intRange(raw, min, max, label) {
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(max < Number.MAX_SAFE_INTEGER ? `${label} 须为 ${min}–${max} 的整数。` : `${label} 需要${min > 0 ? '正' : '非负'}整数。`)
  }
  return value
}
export const positiveInt = (raw, label) => intRange(raw, 1, Number.MAX_SAFE_INTEGER, label)
export const nonNegativeInt = (raw, label) => intRange(raw, 0, Number.MAX_SAFE_INTEGER, label)
export const waitTimeout = (raw, fallback) => raw === undefined ? fallback : intRange(raw, 1, 2_147_483, '--timeout')
export const waitInterval = (raw, fallback) => raw === undefined ? fallback : intRange(raw, 2, Number.MAX_SAFE_INTEGER, '--interval')

export function finiteNumber(raw, label, min = -Infinity, max = Infinity) {
  const value = Number(raw)
  if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(Number.isFinite(min) || Number.isFinite(max) ? `${label} 需要 ${min}–${max} 的数值。` : `${label} 需要有限数值。`)
  }
  return value
}
export function checkPlainObject(v, label) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${label}须为 JSON 对象。`)
  return v
}
export function checkSafeText(raw, max, label) {
  if (typeof raw !== 'string' || !raw.trim() || [...raw].length > max || /\p{Cc}/u.test(raw)) {
    throw new Error(`${label} 须为 1–${max} 字且不含控制字符。`)
  }
  return raw.trim()
}

export function sniffMime(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_HEADER)) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF') {
    const t = b.subarray(8, 12).toString('ascii')
    if (t === 'WEBP') return 'image/webp'
    if (t === 'WAVE') return 'audio/wav'
  }
  if (b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4'
  return null
}

export function connection() {
  const address = process.env.HUIYU_CLI_URL
  const port = process.env.HUIYU_CLI_PORT ?? '3211'
  if (!address && (!/^\d+$/.test(port) || +port < 1 || +port > 65535)) throw problem('CLI_PORT_INVALID', 'HUIYU_CLI_PORT 须为 1–65535。')
  let url
  try { url = new URL(address || `http://127.0.0.1:${port}`) } catch { throw problem('CLI_URL_INVALID', 'HUIYU_CLI_URL 需要完整的绘遇根地址。') }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.port === '0') {
    throw problem('CLI_URL_INVALID', '请填写绘遇根地址，凭据单独放入对应的环境变量。')
  }
  if (url.protocol === 'https:') return { mode: 'relay', endpoint: url.origin }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const o = url.hostname.split('.').map(Number)
  const tailnet = isIPv4(url.hostname) && o[0] === 100 && o[1] >= 64 && o[1] < 128
  if (url.protocol !== 'http:' || !(loopback || tailnet)) throw problem('CLI_URL_INVALID', 'HTTP 直连请使用回环地址或 Tailscale IPv4，Muse 中转请使用 HTTPS。')
  return { mode: loopback ? 'local' : 'tailnet', endpoint: url.origin }
}

export function credentialStatus({ mode }) {
  const relay = mode === 'relay'
  const variable = relay ? 'MUSE_TOKEN' : 'HUIYU_CLI_TOKEN'
  const value = process.env[variable]
  return { variable, set: value !== undefined, valid: (relay ? /^[\x21-\x7e]{32,256}$/ : /^[a-fA-F0-9]{64}$/).test(value ?? '') }
}

function sendRequest(method, path, body, { headers: extra, signal, publicGuide = false, timeoutMs = 45_000 } = {}) {
  const target = connection()
  const relay = target.mode === 'relay'
  const cred = credentialStatus(target)
  if (!publicGuide && !cred.valid) {
    throw problem('CLI_TOKEN_INVALID', relay ? '请把中转的 X-Token 设为 MUSE_TOKEN。' : '请把桌面原生绘图的 64 位连接密钥设为 HUIYU_CLI_TOKEN。')
  }
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) {
    throw problem('CLI_PATH_INVALID', '接口地址须是当前出图机的相对路径。')
  }
  if (publicGuide && (method !== 'GET' || path !== '/' || body || extra)) throw problem('CLI_PATH_INVALID', '公开连接说明只支持读取根地址。')
  const headers = { ...extra, 'User-Agent': `cli-anything-huiyu/${CLI_VERSION}` }
  if (!publicGuide) headers['X-Token'] = process.env[cred.variable]
  if (body !== undefined) {
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = Buffer.byteLength(body)
  }
  return new Promise((accept, reject) => {
    const deadline = AbortSignal.timeout(timeoutMs)
    const req = (relay ? httpsRequest : httpRequest)(target.endpoint, {
      path, method, headers, agent: relay ? getHttpsAgent(target.endpoint) : httpAgent,
      signal: combineSignals(signal, deadline),
    }, accept)
    req.on('error', reject)
    req.end(body)
  })
}

export async function bytes(res, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of res) {
    if ((size += chunk.length) > limit) throw new Error('绘遇返回的数据超过了预期大小。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function retryAfterSeconds(v) {
  if (typeof v !== 'string') return undefined
  if (/^\d{1,8}$/.test(v)) return Number(v)
  const d = Date.parse(v)
  return Number.isFinite(d) ? Math.max(0, Math.ceil((d - Date.now()) / 1000)) : undefined
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD'])
const RETRYABLE_HTTP = new Set([502, 503, 504])
const RETRYABLE_NET = new Set(['ECONNRESET', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE'])

export async function exchange(method, path, body, options) {
  const canRetry = IDEMPOTENT_METHODS.has(String(method).toUpperCase()) && body === undefined && !options?.noRetry
  const maxAttempts = canRetry ? 3 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res
    try { res = await sendRequest(method, path, body, options) } catch (e) {
      if (attempt < maxAttempts && RETRYABLE_NET.has(e?.code) && !options?.signal?.aborted) {
        await sleepAbortable(attempt * 350, options?.signal)
        continue
      }
      if (e.code === 'ECONNREFUSED') throw problem(e.code, '无法连接绘遇。请核对目标地址、监听端口及桌面端运行状态。')
      throw e
    }
    if (res.statusCode >= 200 && res.statusCode < 300) return res
    let info
    try { info = JSON.parse(await bytes(res, 64 * 1024)) } catch {}
    if (attempt < maxAttempts && RETRYABLE_HTTP.has(res.statusCode) && info?.code !== 'MUSE_LAPTOP_UNAVAILABLE' && !options?.signal?.aborted) {
      await sleepAbortable(attempt * 450, options?.signal)
      continue
    }
    const msg = info?.error || info?.message || (res.statusCode === 401 ? '请核对桌面端的连接密钥。' : res.statusMessage)
    const delaySec = retryAfterSeconds(res.headers['retry-after'])
    const adv = info?.retryAfterSeconds
    throw Object.assign(new Error(`HTTP ${res.statusCode} · ${msg}`), {
      code: info?.code || `HTTP_${res.statusCode}`, httpStatus: res.statusCode,
      retryAfterSeconds: delaySec ?? (Number.isSafeInteger(adv) && adv >= 0 ? adv : undefined),
      relayRequestId: res.headers['cf-ray'],
    })
  }
}

async function parseJson(res) {
  try { return JSON.parse((await bytes(res, 16 * 1024 * 1024)).toString('utf8')) }
  catch { throw problem('CLI_RESPONSE_INVALID', '服务未返回完整的 JSON 回执，请核对地址并重查原请求。') }
}
export const api = async (method, path, payload, options) => parseJson(await exchange(method, path, payload === undefined ? undefined : JSON.stringify(payload), options))
export const apiRaw = async (method, path, body, contentType, options = {}) => parseJson(await exchange(method, path, body, { ...options, headers: { ...options.headers, 'Content-Type': contentType } }))

export async function previewApi(method, path, payload) {
  try { return await api(method, path, payload) } catch (error) {
    if (error.httpStatus !== 404) throw error
    const relay = connection().mode === 'relay'
    const desktopMissing = () => problem('MUSE_PREVIEW_ENDPOINT_NOT_FOUND', '出图机未返回预览回执。请核对绘遇版本和批次或作品编号。', { httpStatus: 404 })
    // Older Workers wrap a plain desktop 404 with one of these generic codes.
    // A typed item/result error is not a missing endpoint and must pass through.
    if (relay && ['MUSE_PREVIEW_ENDPOINT_NOT_FOUND', 'MUSE_REQUEST_REJECTED', 'MUSE_GALLERY_REQUEST_REJECTED'].includes(error.code)) {
      throw desktopMissing()
    }
    if (!['HTTP_404', 'MUSE_ROUTE_NOT_FOUND'].includes(error.code)) throw error
    if (relay) {
      const guide = await api('GET', '/', undefined, { publicGuide: true, signal: AbortSignal.timeout(5_000) }).catch(() => null)
      const advertised = method === 'POST'
        ? guide?.drawPreviewPath === '/api/muse/jobs/preview'
        : path.startsWith('/api/muse/gallery/')
          ? guide?.visualPreview?.gallery === '/api/muse/gallery/{id}/preview'
          : guide?.visualPreview?.batch === '/api/muse/preview/batch/{batchKey}'
      // Only the Worker emits MUSE_ROUTE_NOT_FOUND for its own route table.
      // A plain upstream 404 may instead be an old desktop or a missing item.
      if (error.code === 'MUSE_ROUTE_NOT_FOUND' && guide?.protocol === 'huiyu-muse' && !advertised) {
        throw problem('MUSE_PREVIEW_RELAY_OUTDATED', '当前中转未部署这个预览接口。请更新原 Worker，保留原名称和连接密钥。', { httpStatus: 404 })
      }
      if (!advertised) throw error
    }
    if (error.code === 'HTTP_404') throw desktopMissing()
    throw error
  }
}

export async function submit(input, explicitKey, batch, overrides) {
  checkPlainObject(input, '请求文件')
  const { dryRun, ...payload } = input
  if (dryRun !== undefined && dryRun !== false) throw new Error('单图预览请使用 draw --dry-run 或 draw_preview。')
  if (explicitKey !== undefined && payload.requestKey !== undefined && explicitKey !== payload.requestKey) throw new Error('--key 须与请求文件里的 requestKey 一致。')
  const key = requestKey(explicitKey ?? payload.requestKey ?? newRequestKey())
  try {
    const res = await api('POST', batch ? '/api/muse/batches' : '/api/muse/jobs', { ...payload, ...overrides, requestKey: key }, batch ? { timeoutMs: 60_000 } : undefined)
    if (res.batchKey !== key) throw new Error('返回的批次编号与提交编号不符。')
    return res
  } catch (e) { e.requestKey = key; throw e }
}

const decodeUtf8 = (data, label = '请求内容') => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { throw new Error(`${label}需要使用 UTF-8 编码。`) }
}
export async function readStdin(limit, label) {
  if (process.stdin.isTTY) throw new Error(`${label}需要通过管道传入。`)
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > limit) throw new Error(`${label}须不超过 ${limit / 1024} KiB。`)
    chunks.push(chunk)
  }
  return decodeUtf8(Buffer.concat(chunks, size), label)
}

export async function readFileBytes(file, limit, label = '文件') {
  if (typeof file !== 'string' || !file.trim()) throw new Error(`${label}路径不能为空。`)
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    const invalid = () => new Error(`${label}须为不超过 ${limit >= 1048576 ? `${limit / 1048576} MiB` : `${limit / 1024} KiB`} 的普通文件。`)
    if (!stat.isFile() || stat.size > limit) throw invalid()
    const data = Buffer.allocUnsafe(stat.size)
    let off = 0
    while (off < stat.size) {
      const { bytesRead } = await handle.read(data, off, stat.size - off, off)
      if (!bytesRead) break
      off += bytesRead
    }
    if (off > limit) throw invalid()
    return off === data.length ? data : data.subarray(0, off)
  } finally { await handle.close() }
}

export const readJsonInput = async (file, limit = 64 * 1024, label = 'JSON 请求') =>
  JSON.parse(file === '-' ? await readStdin(limit, label) : decodeUtf8(await readFileBytes(file, limit, label), label))

export async function writeAtomic(outputPath, data, prefix = 'file') {
  const target = resolve(outputPath)
  await mkdir(dirname(target), { recursive: true })
  const tmp = join(dirname(target), `.huiyu-${prefix}-${randomUUID()}.tmp`)
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try { await handle.writeFile(data) } finally { await handle.close() }
    await rename(tmp, target)
  } catch (e) { await unlink(tmp).catch(() => {}); throw e }
  return target
}

export const oneOf = (val, set, label) => {
  if (!set.includes(val)) throw new Error(`${label} 须为 ${set.join('、')}。`)
  return val
}
export function checkOutOpts(opts, out, shouldWait, requirePng = false) {
  if (opts.timeout !== undefined && !shouldWait) throw new Error('--timeout 需要搭配 --wait 或输出路径。')
  if (opts['single-connection'] && out === undefined) throw new Error('--single-connection 需要输出路径。')
  if (out !== undefined && (!out.trim() || (requirePng && !/\.png$/i.test(out)))) {
    throw new Error(requirePng ? '--out 需要 .png 文件路径。' : '需要有效的输出路径。')
  }
}

export async function pollLoop({ timeout, interval, signal, initial, step, onSnap }) {
  const due = performance.now() + timeout * 1000
  let snap = initial, nextAt = performance.now() + (snap ? interval * 1000 : 0)
  for (;;) {
    if (snap) {
      const done = await onSnap(snap, nextAt)
      if (done?.done) return done.value
      if (done?.nextAt !== undefined) nextAt = done.nextAt
    }
    if (signal.aborted || performance.now() >= due) break
    try {
      await sleepAbortable(Math.min(due - performance.now(), nextAt - performance.now()), signal)
      if (performance.now() >= due) break
      const res = await step()
      snap = res.snap
      nextAt = performance.now() + Math.max(interval, res.retrySeconds ?? 0) * 1000
    } catch (e) {
      if (signal.aborted) break
      if (!isTransient(e)) throw e
      nextAt = performance.now() + Math.max(interval, e.retryAfterSeconds ?? 0) * 1000
    }
  }
  return { timedOut: true, snap }
}

export async function runPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) { const i = cursor++; results[i] = await worker(items[i], i) }
  }))
  return results
}
