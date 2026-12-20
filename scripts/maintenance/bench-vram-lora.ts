/**
 * Local 16 GiB GPU benchmark for:
 * 1. Unified VRAM scheduler (/api/control/vram-scheduler)
 * 2. Multi-LoRA CPU RAM LRU hot-swap (9 images across 4 Anima LoRAs)
 * 3. Conditioning cache prewarm (/api/anima/prewarm with recipeWarm: true)
 *
 * Usage: node scripts/maintenance/bench-vram-lora.ts
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const root = resolve(import.meta.dirname, '../..')
const workspaceRoot = resolve(root, '..', 'AI')

async function pickRuntimeBinary(): Promise<string> {
  const candidates = [
    join(root, 'runtime-rs', 'target', 'development', 'default', 'debug', 'huiyu-runtime.exe'),
    join(root, 'runtime-rs', 'target', 'development', 'lld', 'debug', 'huiyu-runtime.exe'),
    join(root, 'runtime-rs', 'target', 'debug', 'huiyu-runtime.exe'),
    join(root, 'runtime-rs', 'target', 'desktop-local', 'huiyu-runtime.exe'),
    join(root, 'runtime-rs', 'target', 'release', 'huiyu-runtime.exe'),
  ]
  let best: { path: string; mtimeMs: number } | null = null
  for (const p of candidates) {
    try {
      const s = await stat(p)
      if (!best || s.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: s.mtimeMs }
    } catch {}
  }
  if (!best) throw new Error('No huiyu-runtime.exe found under runtime-rs/target')
  return best.path
}

async function apiJson(origin: string, path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(origin + path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  let data: any
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${JSON.stringify(data).slice(0, 300)}`)
  return data
}

async function runAnimaJob(origin: string, body: Record<string, unknown>) {
  const t0 = performance.now()
  const created = await apiJson(origin, '/api/anima/jobs', {
    method: 'POST',
    body: JSON.stringify(body),
  })
  const id = created?.job?.id
  if (!id) throw new Error(`No job id returned: ${JSON.stringify(created)}`)
  while (true) {
    await new Promise(r => setTimeout(r, 150))
    const polled = await apiJson(origin, `/api/anima/jobs/${encodeURIComponent(id)}`)
    const job = polled?.job
    if (!job) throw new Error(`Missing job in poll: ${JSON.stringify(polled)}`)
    if (job.status === 'succeeded') {
      const elapsedMs = Math.round(performance.now() - t0)
      const nr = job.metadata?.nativeRuntime ?? {}
      return {
        elapsedMs,
        memoryPolicy: nr.memoryPolicy ?? nr.placement ?? 'unknown',
        loads: nr.loads ?? null,
        reused: nr.reused ?? null,
        workerPid: nr.workerPid ?? job.metadata?.workerPid ?? null,
        conditioningHit: nr.recipeWarmHit ?? nr.conditioningCache?.exactHit ?? null,
        sampleMs: nr.samplingMs ?? nr.sampleMs ?? null,
      }
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new Error(`Job ${id} ${job.status}: ${job.error ?? JSON.stringify(job)}`)
    }
  }
}

async function main() {
  const binary = await pickRuntimeBinary()
  const benchParent = join(root, 'runtime')
  await mkdir(benchParent, { recursive: true })
  const scratch = await realpath(await mkdtemp(join(benchParent, '.bench-vram-')))
  for (const sub of ['appdata', 'localappdata', 'tmp', 'runtime']) {
    await mkdir(join(scratch, sub), { recursive: true })
  }
  console.log(`[bench] binary: ${binary}`)
  console.log(`[bench] workspace: ${workspaceRoot}`)

  const child = spawn(binary, [], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      DISABLE_TUNNEL: '1',
      AICS_DESKTOP_PACKAGED: '0',
      HOME: scratch,
      USERPROFILE: scratch,
      APPDATA: join(scratch, 'appdata'),
      LOCALAPPDATA: join(scratch, 'localappdata'),
      TMP: join(scratch, 'tmp'),
      TEMP: join(scratch, 'tmp'),
      AICS_RUNTIME_ROOT: join(scratch, 'runtime'),
      AI_WORKSPACE_ROOT: workspaceRoot,
      AICS_ASSETS_ROOT: join(root, 'assets'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderrTail = ''
  child.stderr.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000)
  })

  try {
    const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
      const timer = setTimeout(() => rejectOrigin(new Error(`Startup timeout. stderr:\n${stderrTail}`)), 30_000)
      const rl = createInterface({ input: child.stdout })
      rl.on('line', line => {
        try {
          const msg = JSON.parse(line)
          if (msg.event === 'ready' && typeof msg.origin === 'string') {
            clearTimeout(timer)
            rl.close()
            resolveOrigin(msg.origin)
          }
        } catch {}
      })
      child.once('exit', code => {
        clearTimeout(timer)
        rejectOrigin(new Error(`Runtime exited early (${code}). stderr:\n${stderrTail}`))
      })
    })
    console.log(`[bench] ready at ${origin}`)

    const vramInit = await apiJson(origin, '/api/control/vram-scheduler')
    console.log('[bench] initial vram-scheduler:', JSON.stringify({
      totalGiB: vramInit.totalVramBytes ? +(vramInit.totalVramBytes / (1 << 30)).toFixed(2) : null,
      freeGiB: vramInit.freeVramBytes ? +(vramInit.freeVramBytes / (1 << 30)).toFixed(2) : null,
      residents: vramInit.residents,
    }))

    const animaStatus = await apiJson(origin, '/api/anima/status')
    const loras: string[] = (animaStatus.loras ?? [])
      .filter((l: any) => l?.id && String(l.id).toLowerCase().includes('anima'))
      .map((l: any) => String(l.id))
      .slice(0, 4)
    console.log(`[bench] detected Anima LoRAs (${loras.length}):`, loras)

    const testLoras = loras.length >= 3
      ? loras
      : ['ayachi_nene_v21_anima', 'shiki_natsume_v21_anima', 'arcane_anima_v2', 'si_arknights_anima_base_r32_v1']

    // 9-image multi-LoRA hot-swap run (cycling 4 LoRAs!)
    const modelId = 'anima-miaomiao-8step-v1.0-sdcpp'
    const results: any[] = []
    const tBatch = performance.now()
    for (let i = 0; i < 9; i++) {
      const loraId = testLoras[i % testLoras.length]
      const r = await runAnimaJob(origin, {
        modelId,
        prompt: `1girl, anime illustration, soft lighting, variation ${i}`,
        negative: 'lowres, bad anatomy',
        width: 832,
        height: 1216,
        steps: 8,
        cfg: 2.5,
        seed: 1000 + i,
        loraId,
        loraStrength: 0.8,
      })
      const vram = await apiJson(origin, '/api/control/vram-scheduler')
      const freeGiB = vram.freeVramBytes ? +(vram.freeVramBytes / (1 << 30)).toFixed(2) : null
      const row = { idx: i + 1, loraId, ...r, freeGiB }
      results.push(row)
      console.log(`[img ${i + 1}/9] lora=${loraId} ${r.elapsedMs}ms policy=${r.memoryPolicy} loads=${r.loads} free=${freeGiB}GiB`)
    }
    const batchSec = +((performance.now() - tBatch) / 1000).toFixed(2)
    const warmImgs = results.slice(1)
    const warmTotalSec = +(warmImgs.reduce((s, r) => s + r.elapsedMs, 0) / 1000).toFixed(2)
    console.log(`\n[bench] 9-image total: ${batchSec}s (images 2..9 warm total: ${warmTotalSec}s, avg: ${Math.round(warmTotalSec * 1000 / warmImgs.length)}ms/img)`)

    // Test 2: Conditioning prewarm + immediate cached hit
    const prewarmPrompt = '1girl, silver hair, sunset rooftop, cinematic lighting, masterpiece'
    const prewarmNeg = 'lowres, blurry, worst quality'
    const tPre = performance.now()
    const pre = await apiJson(origin, '/api/anima/prewarm', {
      method: 'POST',
      body: JSON.stringify({
        modelId,
        width: 832,
        height: 1216,
        prompt: prewarmPrompt,
        negativePrompt: prewarmNeg,
        cfg: 2.5,
        loraId: testLoras[0],
        loraStrength: 0.8,
        recipeWarm: true,
      }),
    })
    console.log(`[bench] prewarm (${Math.round(performance.now() - tPre)}ms):`, JSON.stringify(pre))
    const afterPrewarm = await runAnimaJob(origin, {
      modelId,
      prompt: prewarmPrompt,
      negative: prewarmNeg,
      width: 832,
      height: 1216,
      steps: 8,
      cfg: 2.5,
      seed: 9999,
      loraId: testLoras[0],
      loraStrength: 0.8,
    })
    console.log('[bench] post-prewarm image:', JSON.stringify(afterPrewarm))
  } finally {
    child.kill()
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch(err => {
  console.error('[bench] FAILED:', err)
  process.exit(1)
})
