import { request as httpRequest } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  checkSafeText, emitProgress, intRange, pollLoop, problem, waitInterval, waitTimeout,
} from './muse.mjs'

const DEFAULT_START_PORT = 3000
const DEFAULT_SCAN_COUNT = 16
const HEX64_RE = /^[a-fA-F0-9]{64}$/
const ACTIVE_OP_STATUSES = new Set(['running', 'pending', 'queued', 'starting', 'cancelling'])

function assertLocalAllowed() {
  if (process.env.HUIYU_CLI_SCOPE) {
    throw problem('DRAWING_SCOPE_DENIED', '本机安装向导与环境配置仅限机主本机终端使用，不对群聊或远程中转开放。')
  }
}

function localRequest(port, method, path, body, timeoutMs = 30_000, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(problem('LOCAL_ABORTED', '本机网关探测已取消。'))
      return
    }
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = { Accept: 'application/json', Host: `127.0.0.1:${port}` }
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8'
      headers['Content-Length'] = String(payload.length)
    }
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, timeout: timeoutMs, signal }, res => {
      const chunks = []
      let total = 0
      res.on('data', chunk => {
        total += chunk.length
        if (total > 8 * 1024 * 1024) {
          req.destroy(problem('LOCAL_RESPONSE_TOO_LARGE', '本机网关响应过大。'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = text ? JSON.parse(text) : {} } catch { json = null }
        const status = res.statusCode ?? 0
        if (status >= 200 && status < 300 && json && typeof json === 'object') {
          resolve(json)
          return
        }
        const code = json?.code || (status ? `HTTP_${status}` : 'LOCAL_GATEWAY_ERROR')
        const message = json?.error || json?.message || (status ? `本机控制接口返回 HTTP ${status}。` : '本机控制接口返回异常响应。')
        reject(problem(code, message, { httpStatus: status || undefined }))
      })
    })
    req.on('timeout', () => req.destroy(problem('LOCAL_TIMEOUT', `本机网关 ${port} 端口请求超时。`)))
    req.on('error', err => reject(err.code ? err : problem('LOCAL_CONNECTION_FAILED', `无法连接本机绘遇网关：${err.message}`)))
    if (payload) req.write(payload)
    req.end()
  })
}

async function probePort(port, signal) {
  try {
    const health = await localRequest(port, 'GET', '/api/health', undefined, 900, signal)
    if (health?.ok === true && health?.app === 'ai-cg-studio') {
      return { port, endpoint: `http://127.0.0.1:${port}`, health }
    }
  } catch {}
  return null
}

async function savedGatewayPorts() {
  const dirs = [
    process.env.AICS_DESKTOP_CONFIG_ROOT,
    process.env.APPDATA && join(process.env.APPDATA, 'com.aics.studio'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'com.aics.studio'),
    join(homedir(), '.config', 'com.aics.studio'),
  ].filter(Boolean)
  const rawPorts = await Promise.all(dirs.map(async dir => {
    try {
      const data = JSON.parse(await readFile(join(dir, 'desktop-gateway.json'), 'utf8'))
      const p = Number(data?.port)
      return Number.isSafeInteger(p) && p >= 1024 && p <= 65535 ? p : null
    } catch { return null }
  }))
  const ports = []
  const seen = new Set()
  for (const p of rawPorts) {
    if (p !== null && !seen.has(p)) {
      seen.add(p)
      ports.push(p)
    }
  }
  return ports
}

export async function discoverLocalGateway(portOpt) {
  assertLocalAllowed()
  const raw = portOpt ?? process.env.HUIYU_LOCAL_PORT
  if (raw !== undefined && String(raw).trim() !== '') {
    const port = intRange(raw, 1, 65535, '--port')
    const hit = await probePort(port)
    if (!hit) throw problem('LOCAL_GATEWAY_UNAVAILABLE', `127.0.0.1:${port} 未检测到运行中的绘遇桌面网关，请先启动绘遇桌面端。`)
    return hit
  }
  const saved = await savedGatewayPorts()
  for (const p of saved) {
    const hit = await probePort(p)
    if (hit) return hit
  }
  const ports = Array.from({ length: DEFAULT_SCAN_COUNT }, (_, i) => DEFAULT_START_PORT + i).filter(p => !saved.includes(p))
  const controller = new AbortController()
  let found = null
  try {
    found = await Promise.any(ports.map(async port => {
      const hit = await probePort(port, controller.signal)
      if (!hit) throw new Error('miss')
      return hit
    }))
    controller.abort()
  } catch {}
  if (!found) {
    throw problem('LOCAL_GATEWAY_UNAVAILABLE', '未在桌面配置端口或 127.0.0.1:3000–3015 检测到运行中的绘遇桌面端，请先启动绘遇桌面应用或用 --port 指定端口。')
  }
  return found
}

function summarizePlan(gw, plan, pixai) {
  const models = Array.isArray(plan?.models)
    ? plan.models.map(m => ({
      id: m.id,
      label: m.label,
      installed: Boolean(m.installed),
      zeroPython: Boolean(m.zeroPython),
      recommended: Boolean(m.recommended),
      requiredBytes: m.requiredBytes ?? null,
      downloadBytes: m.downloadBytes ?? null,
      requiresAccess: Boolean(m.requiresAccess),
      requiresLocalCheckpoint: Boolean(m.requiresLocalCheckpoint),
      installationSource: m.installationSource ?? null,
    }))
    : []
  const resources = Array.isArray(plan?.resources)
    ? plan.resources.map(summarizeResource)
    : []
  return {
    ok: true,
    endpoint: gw.endpoint,
    workspacePath: plan.workspacePath,
    planId: plan.planId,
    supported: Boolean(plan.supported),
    reasons: plan.reasons ?? [],
    warnings: plan.warnings ?? [],
    freeBytes: plan.freeBytes ?? null,
    hardware: plan.hardware ?? null,
    runtime: plan.runtime ? {
      id: plan.runtime.id,
      label: plan.runtime.label,
      installed: Boolean(plan.runtime.installed),
      zeroPython: Boolean(plan.runtime.zeroPython),
      downloadBytes: plan.runtime.downloadBytes ?? null,
      requiredBytes: plan.runtime.requiredBytes ?? null,
      recoveryReady: Boolean(plan.runtime.recoveryReady),
    } : null,
    activeEngine: plan.activeEngine ?? null,
    configuredEngine: plan.configuredEngine ?? null,
    restartRequired: Boolean(plan.restartRequired),
    workspaceMatches: Boolean(plan.workspaceMatches),
    steps: plan.steps ?? null,
    models,
    resources,
    pixai: pixai ? {
      planId: pixai.planId ?? null,
      installed: Boolean(pixai.installed ?? pixai.ready),
      supported: pixai.supported ?? null,
      downloadBytes: pixai.downloadBytes ?? pixai.requiredBytes ?? null,
    } : null,
  }
}

function summarizeResource(resource) {
  return {
    id: resource.id,
    label: resource.label,
    family: resource.family ?? null,
    installed: Boolean(resource.present ?? resource.installed),
    downloadBytes: resource.downloadBytes ?? null,
    requiredBytes: resource.requiredBytes ?? null,
    root: resource.root ?? null,
    freeBytes: resource.freeBytes ?? null,
  }
}

async function fetchPlan(gw, modelId) {
  const q = modelId ? `?modelId=${encodeURIComponent(checkSafeText(modelId, 160, '--model'))}` : ''
  return localRequest(gw.port, 'GET', `/api/inference/setup/plan${q}`, undefined, 30_000)
}

async function waitSetupOperation(gw, { operationId, timeout = 3600, interval = 2 } = {}) {
  const q = operationId ? `?id=${encodeURIComponent(checkSafeText(operationId, 160, '--id'))}` : ''
  const signal = AbortSignal.timeout(Math.ceil(timeout * 1000))
  let lastSig = ''
  const out = await pollLoop({
    timeout, interval, signal,
    step: async () => ({ snap: await localRequest(gw.port, 'GET', `/api/local-setup/operation${q}`, undefined, 15_000) }),
    onSnap: snap => {
      const op = snap?.operation
      if (!op || typeof op !== 'object') return { done: true, value: { ok: true, endpoint: gw.endpoint, operation: null } }
      const sig = `${op.id ?? ''}:${op.status ?? ''}:${op.progress ?? ''}:${op.step ?? ''}:${op.message ?? ''}`
      if (sig !== lastSig) {
        lastSig = sig
        emitProgress({ event: 'setup_progress', id: op.id, status: op.status, step: op.step, progress: op.progress, message: op.message })
      }
      const st = String(op.status ?? '').toLowerCase()
      if (st && !ACTIVE_OP_STATUSES.has(st)) {
        return { done: true, value: { ok: st === 'succeeded' || st === 'completed', endpoint: gw.endpoint, operation: op } }
      }
      return undefined
    },
  })
  return out.timedOut ? { ok: false, timedOut: true, endpoint: gw.endpoint, ...(out.snap ?? {}) } : out
}

async function runSetupAction(gw, action, opts) {
  const modelId = opts.model !== undefined ? checkSafeText(opts.model, 160, '--model') : undefined
  if (action === 'download' && !modelId) throw new Error('setup download 需要用 --model 指定模型 ID。')
  const plan = await fetchPlan(gw, modelId)
  const targetModel = modelId
    ? plan.models?.find(m => m.id === modelId)
    : (plan.models?.find(m => m.recommended) ?? plan.models?.[0])
  if (modelId && !targetModel) throw new Error(`未在受管清单中找到模型 ${modelId}，请先运行 setup plan 查看可用 ID。`)
  const confirmed = Boolean(opts.yes)
  if (!confirmed) {
    return {
      ok: true,
      dryRun: true,
      action,
      endpoint: gw.endpoint,
      workspacePath: plan.workspacePath,
      planId: plan.planId,
      supported: Boolean(plan.supported),
      reasons: plan.reasons ?? [],
      runtimeInstalled: Boolean(plan.runtime?.installed),
      runtimeDownloadBytes: plan.runtime?.installed ? 0 : (plan.runtime?.downloadBytes ?? null),
      model: targetModel ? {
        id: targetModel.id,
        label: targetModel.label,
        installed: Boolean(targetModel.installed),
        requiredBytes: targetModel.requiredBytes ?? null,
      } : null,
      freeBytes: plan.freeBytes ?? null,
      hint: '当前仅预览安装/下载计划，未产生写入或网络下载。向用户确认磁盘空间与流量后，加上 --yes 执行。',
    }
  }
  const body = { workspacePath: plan.workspacePath, planId: plan.planId, reviewed: true }
  if (modelId) body.modelId = modelId
  const routeMap = {
    prepare: '/api/inference/setup/prepare',
    runtime: '/api/inference/runtime/install',
    download: '/api/inference/models/download',
    activate: '/api/inference/setup/activate',
  }
  const timeoutMs = action === 'activate' ? 190_000 : 45_000
  const started = await localRequest(gw.port, 'POST', routeMap[action], body, timeoutMs)
  if (action === 'activate' || !opts.wait) return { ok: true, endpoint: gw.endpoint, ...started }
  const opId = started?.operation?.id ?? started?.operationId
  const settled = await waitSetupOperation(gw, {
    operationId: opId,
    timeout: waitTimeout(opts.timeout, 3600),
    interval: waitInterval(opts.interval, 2),
  })
  return { ...settled, started }
}

async function runPixaiSetup(gw, opts) {
  const plan = await localRequest(gw.port, 'GET', '/api/interrogate/setup/plan', undefined, 20_000)
  if (!opts.yes) {
    return {
      ok: true,
      dryRun: true,
      action: 'pixai',
      endpoint: gw.endpoint,
      workspacePath: plan.workspacePath,
      planId: plan.planId,
      installed: Boolean(plan.installed ?? plan.ready),
      downloadBytes: plan.downloadBytes ?? plan.requiredBytes ?? null,
      hint: '当前仅预览 PixAI 本地反推安装计划。确认后加 --yes 执行。',
    }
  }
  const started = await localRequest(gw.port, 'POST', '/api/interrogate/setup/prepare', {
    workspacePath: plan.workspacePath,
    planId: plan.planId,
    reviewed: true,
  }, 45_000)
  if (!opts.wait) return { ok: true, endpoint: gw.endpoint, ...started }
  const opId = started?.operation?.id ?? started?.operationId
  const settled = await waitSetupOperation(gw, {
    operationId: opId,
    timeout: waitTimeout(opts.timeout, 1800),
    interval: waitInterval(opts.interval, 2),
  })
  return { ...settled, started }
}

async function runResourceSetup(gw, opts) {
  const id = checkSafeText(opts.id, 160, '--id')
  const plan = await fetchPlan(gw)
  const resource = plan.resources?.find(resource => resource.id === id)
  if (!resource) throw problem('RESOURCE_NOT_FOUND', `受管资源清单中没有 ${id}。可用 setup plan 查看资源。`)
  const preview = {
    ok: true,
    endpoint: gw.endpoint,
    workspacePath: plan.workspacePath,
    planId: plan.planId,
    resource: summarizeResource(resource),
  }
  if (opts.yes !== true) return { ...preview, dryRun: true }
  const wait = opts.wait === true && {
    timeout: waitTimeout(opts.timeout, 1800),
    interval: waitInterval(opts.interval, 2),
  }
  const started = await localRequest(gw.port, 'POST', '/api/inference/resources/download', {
    workspacePath: plan.workspacePath,
    planId: plan.planId,
    modelId: id,
    resourceRoot: resource.root,
    reviewed: true,
  }, 45_000)
  const operationId = started.operation?.id ?? started.operationId
  if (!wait) return { ...preview, ...started }
  if (!operationId) throw problem('SETUP_OPERATION_MISSING', '资源下载未返回任务 ID。')
  return { ...preview, ...await waitSetupOperation(gw, { operationId, ...wait }), started }
}

async function runLocalPythonSetup(gw, opts) {
  const path = opts.path === undefined ? null : checkSafeText(opts.path, 4096, '--path')
  const query = path ? `?pythonPath=${encodeURIComponent(path)}` : ''
  const [current, status] = await Promise.all([
    localRequest(gw.port, 'GET', '/api/inference/settings', undefined, 15_000),
    localRequest(gw.port, 'GET', `/api/inference/status${query}`),
  ])
  const configured = current.configured ?? current.active ?? {}
  const overrides = new Set(current.environmentOverrides ?? [])
  const candidates = (status.discovery?.pythonCandidates ?? []).map(candidate => ({
    path: candidate.python,
    version: candidate.version ?? null,
    cuda: Boolean(candidate.cuda ?? true),
    anima: Boolean(candidate.anima),
    adapters: Boolean(candidate.adapters),
  }))
  const pathKey = value => value.replaceAll('/', '\\').toLowerCase()
  const fields = candidate => [
    ...(candidate.anima && !overrides.has('python') ? ['python'] : []),
    ...(candidate.adapters && !overrides.has('adapterPython') ? ['adapterPython'] : []),
  ]
  const selected = path
    ? candidates.find(candidate => pathKey(candidate.path) === pathKey(path))
    : candidates.find(candidate => candidate.cuda && fields(candidate).length)
  const preview = {
    ok: true,
    endpoint: gw.endpoint,
    candidates,
    selected: selected ?? null,
    configured: { python: configured.python ?? null, adapterPython: configured.adapterPython ?? null },
    restartRequired: Boolean(current.restartRequired),
  }
  if (opts.yes !== true) return { ...preview, dryRun: true }
  if (!selected?.cuda || !fields(selected).length) {
    throw problem('LOCAL_PYTHON_UNAVAILABLE', '没有可采用的 CUDA Python。请检查依赖和启动环境覆盖项。')
  }
  const updates = Object.fromEntries(fields(selected).map(field => [field, selected.path]))
  const saved = await localRequest(gw.port, 'POST', '/api/inference/settings', { ...configured, ...updates }, 15_000)
  return {
    ...preview,
    configured: { python: saved.configured?.python ?? null, adapterPython: saved.configured?.adapterPython ?? null },
    restartRequired: Boolean(saved.restartRequired),
  }
}

async function runRemoteSetup(gw, opts) {
  if (opts.enable && opts.disable) throw new Error('--enable 和 --disable 不能同时传入。')
  const revealKey = Boolean(opts['reveal-key'])
  const current = await localRequest(gw.port, 'GET', '/api/inference/settings', undefined, 15_000)
  let view = current
  if (opts.enable || opts.disable) {
    const next = structuredClone(current.configured ?? current.active ?? {})
    next.remoteServe = Boolean(opts.enable)
    if (opts['remote-port'] !== undefined) {
      next.remotePort = intRange(opts['remote-port'], 1024, 65535, '--remote-port')
    }
    if (next.remoteServe && !HEX64_RE.test(String(next.remoteKey ?? ''))) {
      next.remoteKey = randomBytes(32).toString('hex')
    }
    view = await localRequest(gw.port, 'POST', '/api/inference/settings', next, 15_000)
  }
  const cfg = view.configured ?? view.active ?? {}
  const key = typeof cfg.remoteKey === 'string' ? cfg.remoteKey : ''
  const out = {
    ok: true,
    endpoint: gw.endpoint,
    remoteServe: Boolean(cfg.remoteServe),
    remotePort: cfg.remotePort ?? 3211,
    remoteListening: Boolean(view.remoteListening),
    restartRequired: Boolean(view.restartRequired),
    hasRemoteKey: HEX64_RE.test(key),
    nextStep: view.restartRequired
      ? '配置已保存，请在桌面端重启绘遇一次以启用或更新本机 Muse 端口。'
      : (cfg.remoteServe && view.remoteListening ? '本机 Muse 端口已在线，可直接配置 MCP 并运行 doctor 验证。' : null),
  }
  if (revealKey && out.hasRemoteKey) out.remoteKey = key
  return out
}

export async function runSetup(sub, opts = {}) {
  const gw = await discoverLocalGateway(opts.port)
  if (sub === 'status' || sub === 'discover') {
    const [ctrl, op, inf] = await Promise.all([
      localRequest(gw.port, 'GET', '/api/control/status', undefined, 10_000).catch(() => null),
      localRequest(gw.port, 'GET', '/api/local-setup/operation', undefined, 10_000).catch(() => null),
      localRequest(gw.port, 'GET', '/api/inference/settings', undefined, 10_000).catch(() => null),
    ])
    const cfg = inf?.configured ?? inf?.active ?? {}
    return {
      ok: true,
      endpoint: gw.endpoint,
      port: gw.port,
      health: gw.health,
      operation: op?.operation ?? null,
      inference: inf ? {
        activeEngine: inf.active?.engine ?? null,
        configuredEngine: cfg.engine ?? null,
        videoEngine: cfg.videoEngine ?? null,
        restartRequired: Boolean(inf.restartRequired),
        remoteServe: Boolean(cfg.remoteServe),
        remotePort: cfg.remotePort ?? 3211,
        remoteListening: Boolean(inf.remoteListening),
        hasRemoteKey: HEX64_RE.test(String(cfg.remoteKey ?? '')),
      } : null,
      controlReady: Boolean(ctrl),
    }
  }
  if (sub === 'plan') {
    const [plan, pixai] = await Promise.all([
      fetchPlan(gw, opts.model),
      localRequest(gw.port, 'GET', '/api/interrogate/setup/plan', undefined, 15_000).catch(() => null),
    ])
    return summarizePlan(gw, plan, pixai)
  }
  if (['prepare', 'runtime', 'download', 'activate'].includes(sub)) return runSetupAction(gw, sub, opts)
  if (sub === 'pixai') return runPixaiSetup(gw, opts)
  if (sub === 'resource') return runResourceSetup(gw, opts)
  if (sub === 'local-python') return runLocalPythonSetup(gw, opts)
  if (sub === 'operation') {
    const q = opts.id ? `?id=${encodeURIComponent(checkSafeText(opts.id, 160, '--id'))}` : ''
    return { endpoint: gw.endpoint, ...await localRequest(gw.port, 'GET', `/api/local-setup/operation${q}`, undefined, 15_000) }
  }
  if (sub === 'cancel') {
    const body = opts.id ? { operationId: checkSafeText(opts.id, 160, '--id') } : {}
    return { endpoint: gw.endpoint, ...await localRequest(gw.port, 'POST', '/api/local-setup/environment-cancel', body, 15_000) }
  }
  if (sub === 'remote') return runRemoteSetup(gw, opts)
  throw new Error(`未知 setup 子命令：${sub}`)
}
