// Real gateway, disposable storage, no models. Distinguish a ready candidate,
// a verified health reply, a successful UI action, and first room input.
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, release, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { drainDevelopmentRuntime } from '../dev-server.mts'
import { prepareBrowser } from '../lib/benchmark-startup-browser.ts'
import { stop } from './verify-visual-smoke.ts'

const { values } = parseArgs({ options: {
  baseline: { type: 'string' }, candidate: { type: 'string' }, 'app-root': { type: 'string' },
  mode: { type: 'string', default: 'source' }, rounds: { type: 'string', default: '3' },
  chromium: { type: 'string' }, 'no-trace': { type: 'boolean' }, help: { type: 'boolean' },
} })
if (values.help) {
  console.log('node scripts/maintenance/benchmark-runtime-startup.ts --baseline EXE [--candidate EXE] [--app-root BUILT_APP] [--mode source|packaged] [--rounds 3] [--chromium BROWSER] [--no-trace]\nRaw JSON goes to stdout; no models or real profiles used. Use built data + dist; packaged mode requires complete aggregated products.')
  process.exit(0)
}
const rounds = Number(values.rounds)
if (!values.baseline || !Number.isInteger(rounds) || rounds < 1 || rounds > 100 ||
  !['source', 'packaged'].includes(values.mode)) throw Error('Invalid benchmark arguments; see --help')
const mode = values.mode
const input = await realpath(values['app-root'] ?? resolve(import.meta.dirname, '../..'))
const labels = [{ label: 'baseline', binary: await realpath(values.baseline) }]
if (values.candidate) labels.push({ label: 'candidate', binary: await realpath(values.candidate) })
const ms = (at: number) => +(performance.now() - at).toFixed(2)
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
async function fileSha(path: string) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
async function treeSha(root: string) {
  const hash = createHash('sha256')
  let files = 0, bytes = 0
  async function visit(rel: string) {
    for (const name of (await readdir(join(root, rel))).sort()) {
      const child = rel ? rel + '/' + name : name
      const path = join(root, child), stat = await lstat(path)
      if (stat.isDirectory()) { await visit(child); continue }
      if (!stat.isFile()) throw Error('Benchmark input must be a static tree of regular files')
      hash.update(JSON.stringify([child, stat.size, await fileSha(path)]) + '\n')
      files++; bytes += stat.size
    }
  }
  await visit('')
  return { files, bytes, sha256: hash.digest('hex') }
}

// Do not copy existing profiles, service credentials or model caches from
// the shell. Windows still needs SystemRoot/Path to create the child.
function environment(scratch: string, secret: string) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','LANG','LC_ALL']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return { ...env, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
    XDG_CONFIG_HOME: join(scratch,'config'), XDG_CACHE_HOME: join(scratch,'cache'), XDG_DATA_HOME: join(scratch,'data'),
    AICS_RUNTIME_ROOT: join(scratch,'runtime'), AI_WORKSPACE_ROOT: join(scratch,'models'),
    AICS_ASSETS_ROOT: join(input,'assets'), AICS_DESKTOP_PACKAGED: mode === 'packaged' ? '1' : '0',
    AICS_DESKTOP_GATEWAY_TOKEN: secret, AICS_DESKTOP_SOURCE_PROFILE_ID: 'perf-startup',
    DISABLE_TUNNEL: '1', ...(values['no-trace'] ? {} : { HUIYU_TRACE_STARTUP: '1' }),
  }
}

const phaseNames = new Set(['optionsAndGuards','contentSeed','aggregate','catalogOpen','bind','workspaceOpen',
  'hostAndImageBootstrap','modelServices','taskRuntimeAndRestoreScheduled','auxServices','router','backgroundLaunch','candidateWritten'])
type Timing = { mode: string; aggregateOk: boolean; totalUs: number; stages: { name: string; durationUs: number }[] }
function safeTrace(line: string): Timing | null {
  try {
    const value = JSON.parse(line)
    if (value.event !== 'startupTiming' || value.version !== 1 || value.mode !== mode ||
        typeof value.aggregateOk !== 'boolean' || !Number.isSafeInteger(value.totalUs) || value.totalUs < 0 ||
        !Array.isArray(value.stages) || value.stages.length > phaseNames.size) return null
    const stages = []
    for (const row of value.stages) {
      if (!phaseNames.has(row.name) || !Number.isSafeInteger(row.durationUs) || row.durationUs < 0) return null
      stages.push({ name: String(row.name), durationUs: Number(row.durationUs) })
    }
    return { mode, aggregateOk: value.aggregateOk, totalUs: value.totalUs, stages }
  } catch { return null }
}
async function gatewayPeak(pid: number | undefined) {
  if (process.platform !== 'linux' || !pid) return null
  const status = await readFile(`/proc/${pid}/status`,'utf8').catch(() => '')
  const match = /^VmHWM:\s+(\d+) kB$/m.exec(status)
  return match ? Number(match[1]) : null
}

type StartupObserved = { candidateMs: number; authenticatedMs: number; challengeMs: number; trace: Timing | null }
async function sample(binary: string, app: string, privateRoot: string, fresh: boolean,
  observed: (startup: StartupObserved) => void) {
  const secret = randomBytes(32).toString('hex')
  const browser = values.chromium ? await prepareBrowser(values.chromium, join(privateRoot, 'chrome-' + Number(fresh))) : undefined
  const at = performance.now()
  const child = spawn(binary, ['--app-root',app,'--bind','127.0.0.1:0','--workspace-root',join(privateRoot,'workspace'),
    '--workspace-id','perf-startup', ...(fresh ? ['--create-workspace'] : [])], {
    cwd: privateRoot, env: environment(privateRoot, secret), stdio: ['ignore','pipe','pipe'], windowsHide: true,
  })
  const stdout = createInterface({ input: child.stdout })
  const stderr = createInterface({ input: child.stderr })
  let trace: Timing | null = null, aggregateFailed = false, invalidTrace = false
  stderr.on('line', line => {
    if (line.startsWith('Data preparation incomplete')) aggregateFailed = true
    if (!line.includes('startupTiming')) return
    trace = safeTrace(line)
    if (!trace || values['no-trace']) invalidTrace = true
    if (trace && !trace.aggregateOk) aggregateFailed = true
  })
  try {
    const origin = await new Promise<string>((done, fail) => {
      const timer = setTimeout(() => fail(Error('No ready candidate within 120 seconds')),120000)
      child.once('error', () => { clearTimeout(timer); fail(Error('Gateway executable failed to start')) })
      child.once('close', code => { clearTimeout(timer); fail(Error(`Gateway exited before ready (code ${code})`)) })
      stdout.on('line', line => {
        try {
          const event = JSON.parse(line)
          if (event.event === 'ready' && event.candidate === true && /^http:\/\/127\.0\.0\.1:\d+$/.test(event.origin)) {
            clearTimeout(timer); done(event.origin)
          }
        } catch { /* Never report child log contents. */ }
      })
    })
    const candidateMs = ms(at), checkAt = performance.now(), challenge = randomBytes(32).toString('hex')
    const request = (path: string, init: RequestInit = {}) => fetch(origin + path, {
      redirect: 'error', signal: AbortSignal.timeout(20000), ...init,
    })
    const health = await request('/api/health', { headers: { 'X-AICS-Desktop-Challenge': challenge } })
    const details = await health.json()
    if (!health.ok || !details.ok || details.app !== 'ai-cg-studio' ||
        details.desktopProof !== createHmac('sha256',secret).update(challenge).digest('hex')) throw Error('Gateway identity not confirmed')
    const authenticatedMs = ms(at), challengeMs = ms(checkAt)
    observed({ candidateMs, authenticatedMs, challengeMs, trace })
    const ui = browser ? await browser.measure(origin, at) : null
    // Serial, client-observed reads of the same public product. This includes
    // HTTP, projection and kernel time; it does not isolate the fence's cost.
    const dataPath = '/data/characters.json', choice = { 'Accept-Encoding': 'identity' }
    const getAt = performance.now(), first = await request(dataPath, { headers: choice })
    const bytes = new Uint8Array(await first.arrayBuffer()), getMs = ms(getAt), etag = first.headers.get('etag')
    if (first.status !== 200 || !etag || !bytes.length || !first.headers.get('content-type')?.includes('json')) throw Error('GET product unavailable')
    const headAt = performance.now(), head = await request(dataPath, { method: 'HEAD', headers: choice })
    if (head.status !== 200 || (await head.arrayBuffer()).byteLength || head.headers.get('etag') !== etag) throw Error('HEAD product mismatch')
    const headMs = ms(headAt), unchangedAt = performance.now()
    const unchanged = await request(dataPath, { headers: { ...choice, 'If-None-Match': etag } })
    if (unchanged.status !== 304 || (await unchanged.arrayBuffer()).byteLength) throw Error('Conditional product mismatch')
    const notModifiedMs = ms(unchangedAt), gatewayPeakKiB = await gatewayPeak(child.pid)
    await browser?.close()
    await drainDevelopmentRuntime(child, { secret, profile: 'perf-startup', origin })
    if (aggregateFailed) throw Error('Gateway degraded: data preparation was incomplete')
    if (invalidTrace) throw Error('Unexpected or invalid startup diagnostic')
    return { candidateMs, authenticatedMs, challengeMs, ui, browser: browser?.version,
      getMs, headMs, notModifiedMs, productBytes: bytes.length, productSha256: sha(bytes), gatewayPeakKiB, trace }
  } finally {
    await browser?.close()
    await stop(child)
    stdout.close(); stderr.close()
  }
}

async function run() {
  const corpus = await treeSha(join(input,'data'))
  const distribution = values.chromium ? await treeSha(join(input,'dist')) : null
  const binaries = await Promise.all(labels.map(async x => ({ label: x.label, sha256: await fileSha(x.binary) })))
  const rows = []
  let product: string | undefined
  type SampleMarker = { round: number; label: string; profile: string; startup: StartupObserved | null }
  let progress: SampleMarker | null = null
  let failed: SampleMarker | null = null
  try {
    for (let round = 1; round <= rounds; round++) {
      const order = round % 2 ? labels : [...labels].reverse()
      for (const { label, binary } of order) {
        progress = { round, label, profile: 'preparing', startup: null }
        // One seed copy per pair: first launch sees a new DB; the second reopens
        // exactly that profile only after the first child confirms its clean drain.
        const scratch = await mkdtemp(join(await realpath(tmpdir()), 'huiyu-startup-'))
        try {
          const app = join(scratch,'app'), privateRoot = join(scratch,'private')
          await mkdir(app); await mkdir(privateRoot); await mkdir(join(privateRoot,'runtime'))
          await writeFile(join(privateRoot,'runtime','config.json'), '{"autoStartVoice":false,"ttsEngine":"off"}')
          for (const dir of ['data', ...(values.chromium ? ['dist'] : [])]) {
            await cp(join(input,dir),join(app,dir), { recursive: true, preserveTimestamps: true,
              filter: async path => {
                const stat = await lstat(path)
                if (!stat.isDirectory() && !stat.isFile()) throw Error('Benchmark inputs cannot contain links or special files')
                return true
              },
            })
          }
          // Anchor every A/B workload to the recorded bytes, even if another
          // build changes the checkout while this long benchmark is running.
          if ((await treeSha(join(app,'data'))).sha256 !== corpus.sha256 ||
              (distribution && (await treeSha(join(app,'dist'))).sha256 !== distribution.sha256)) {
            throw Error('Built inputs changed during the benchmark; no comparison is valid')
          }
          for (const fresh of [true,false]) {
            const profile = fresh ? 'fresh' : 'reopened'
            const current = { round, label, profile, startup: null as StartupObserved | null }
            progress = current
            const result = await sample(binary,app,privateRoot,fresh, startup => { current.startup = startup })
            if (product && product !== result.productSha256) throw Error('Different protected response bytes across samples')
            product = result.productSha256
            rows.push({ round,label,profile, ...result })
            console.error(`${mode} #${round} ${label} ${profile}: verified gateway at ${result.authenticatedMs} ms`)
          }
        } finally { await rm(scratch,{ recursive: true, force: true, maxRetries: 3 }) }
      }
    }
  } catch (error) {
    // Never turn a blocked UI into a success, or throw away verified rows.
    // Keep machine/output paths and arbitrary child diagnostics out of JSON.
    failed = progress
    console.error(error instanceof Error ? error.message : 'Benchmark failed')
    process.exitCode = 1
  }
  console.log(JSON.stringify({ version: 1, complete: !process.exitCode, failed, platform: process.platform, release: release(), arch: process.arch,
    cpu: cpus()[0]?.model, availableCpus: availableParallelism(), node: process.version, mode, rounds, binaries,
    corpus, distribution, osCache: 'not flushed', chromiumProfile: values.chromium ? 'fresh, guide dismissed, prestarted' : null,
    startupTraceRequested: !values['no-trace'], noModels: true, rows }, null, 2))
}
run().catch(error => { console.error(error instanceof Error ? error.message : 'Benchmark failed'); process.exitCode = 1 })
