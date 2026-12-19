/** CPU-only route/theme smoke against the compiled fixture runtime and headless Chromium. */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const root = resolve(import.meta.dirname, '../..')
const width = 1600, height = 900
const containers = {
  '/': '.home-page',
  '/prompt-builder': '.drawing-workspace .journal-workspace',
  '/video-studio': '.video-studio',
  '/character': '.character-editorial',
  '/popular-scenes': '.popular-scene-library',
  '/showcase': '.showcase-page',
  '/chat': '.chat-page.room-surface',
  '/control': '#control-main',
} as const
type Route = keyof typeof containers
const routes = Object.keys(containers) as Route[]
const themes = [
  { id: 'atelier-liquid', style: 'atelier', theme: 'light', glass: 'liquid' },
  { id: 'manga-light', style: 'manga', theme: 'light', glass: 'light' },
  { id: 'manga-dark', style: 'manga', theme: 'dark', glass: 'light' },
  { id: 'terraria-light', style: 'terraria', theme: 'light', glass: 'light' },
  { id: 'terraria-dark', style: 'terraria', theme: 'dark', glass: 'light' },
] as const

type Json = Record<string, unknown>
type PageTiming = {
  firstContentfulPaintMs: number | null
  loadMs: number
  longFrames: number | null
  longestFrameMs: number | null
  blockingMs: number | null
}
type Snapshot = { name: string; image: Buffer; timing?: PageTiming }
const json = (item: unknown): Json => item !== null && typeof item === 'object' ? item as Json : {}

function options(args: string[]) {
  const seen = new Set<string>()
  let update = false, output = resolve(root, 'runtime/visual-smoke'), baseline: string | undefined
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if (seen.has(key)) throw new Error(`Duplicate option: ${key}`)
    seen.add(key)
    if (key === '--performance') continue
    if (key === '--update-baseline') { update = true; continue }
    if (key !== '--output' && key !== '--baseline') throw new Error(`Unknown option: ${key}`)
    const value = args[++i]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${key}`)
    if (key === '--output') output = resolve(value)
    else baseline = resolve(value)
  }
  if (update && !baseline) throw new Error('--update-baseline requires --baseline')
  return { output, baseline, update, performance: seen.has('--performance') }
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return !rel || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
}

async function atomicFile(target: string, body: Buffer) {
  // Replacing an entry with rename never follows an existing file symlink.
  const work = await mkdtemp(join(dirname(target), '.visual-'))
  try {
    const temporary = join(work, 'png')
    await writeFile(temporary, body)
    await rename(temporary, target)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export class Cdp {
  readonly socket: WebSocket
  readonly errors: string[] = []
  readonly network = new Set<string>()
  lastNetworkChange = 0
  private id = 0
  private inflight = new Map<number, { resolve: (v: Json) => void; reject: (error: Error) => void }>()

  constructor(url: string) {
    this.socket = new WebSocket(url)
    this.socket.addEventListener('message', event => {
      const message = json(JSON.parse(String(event.data)))
      const params = json(message.params)
      if (typeof message.id === 'number') {
        const request = this.inflight.get(message.id)
        if (message.error) request?.reject(new Error(JSON.stringify(message.error)))
        else request?.resolve(json(message.result))
        return
      }
      if (message.method === 'Network.requestWillBeSent' && typeof params.requestId === 'string'
        && /^https?:/.test(String(json(params.request).url)) && !['WebSocket', 'EventSource'].includes(String(params.type))) {
        this.network.add(params.requestId)
        this.lastNetworkChange = Date.now()
      }
      if ((message.method === 'Network.loadingFinished' || message.method === 'Network.loadingFailed')
        && typeof params.requestId === 'string' && this.network.delete(params.requestId)) {
        this.lastNetworkChange = Date.now()
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const detail = json(params.exceptionDetails)
        this.errors.push(String(json(detail.exception).description ?? detail.text ?? 'Uncaught exception'))
      }
      if (message.method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        const args = Array.isArray(params.args) ? params.args.map(json) : []
        this.errors.push(args.map(arg => String(arg.value ?? arg.description ?? '')).join(' '))
      }
      if (message.method === 'Log.entryAdded' && json(params.entry).level === 'error') {
        const entry = json(params.entry)
        this.errors.push([entry.text ?? 'Chromium log error', entry.url].filter(Boolean).join(' '))
      }
    })
    this.socket.addEventListener('close', () => {
      for (const request of this.inflight.values()) request.reject(new Error('Chromium page disconnected'))
    })
  }

  async connect() {
    if (this.socket.readyState === WebSocket.OPEN) return
    await new Promise<void>((accept, reject) => {
      const deadline = setTimeout(() => reject(new Error('Chromium page did not connect')), 5000)
      this.socket.addEventListener('open', () => { clearTimeout(deadline); accept() }, { once: true })
      this.socket.addEventListener('error', () => { clearTimeout(deadline); reject(new Error('Chromium page failed to connect')) }, { once: true })
    })
  }

  async call(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.id
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<Json>((accept, reject) => {
        timer = setTimeout(() => reject(new Error(`Chromium timed out: ${method}`)), 15000)
        this.inflight.set(id, { resolve: accept, reject })
        this.socket.send(JSON.stringify({ id, method, params }))
      })
    } finally {
      clearTimeout(timer)
      this.inflight.delete(id)
    }
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return json(result.result).value as T
  }
}

function launch(exe: string, args: string[], logs: string[]): ChildProcess {
  const child = spawn(exe, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  child.on('error', error => logs.push(error.message))
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => {
    logs.push(String(chunk))
    if (logs.length > 200) logs.splice(0, logs.length - 200)
  })
  return child
}

export async function stop(child: ChildProcess | undefined, signal: NodeJS.Signals = 'SIGTERM') {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  child.kill(signal)
  await Promise.race([exited, sleep(2000, undefined, { ref: false })])
  if (child.exitCode === null && !child.signalCode) {
    child.kill('SIGKILL')
    await Promise.race([exited, sleep(2000, undefined, { ref: false })])
  }
}

export async function poll<T>(title: string, action: () => Promise<T | undefined>, timeout = 15000): Promise<T> {
  const end = Date.now() + timeout
  do {
    const value = await action()
    if (value !== undefined) return value
    await sleep(80)
  } while (Date.now() < end)
  throw new Error(`Timed out: ${title}`)
}

const readReady = (logs: string[]) => logs.join('').split(/\r?\n/).flatMap(line => {
  try {
    const message = json(JSON.parse(line))
    if (message.event === 'ready' && message.fixture === true && typeof message.origin === 'string') return [new URL(message.origin)]
  } catch { /* Runtime diagnostics need not be JSON. */ }
  return []
}).find(url => url.hostname === '127.0.0.1' && url.protocol === 'http:')

async function fixturePort(logs: string[], child: ChildProcess) {
  return poll('fixture runtime boot', async () => {
    if (child.exitCode !== null || !child.pid) throw new Error(`Fixture runtime exited: ${logs.join('').slice(-3000)}`)
    return readReady(logs)
  }, 20000)
}

async function screenshot(devtools: string, origin: URL, route: Route, theme: typeof themes[number], measure: boolean): Promise<Snapshot> {
  const remote = await fetch(devtools + '/json/new?about:blank', { method: 'PUT', signal: AbortSignal.timeout(5000) })
  if (!remote.ok) throw new Error('Cannot open a headless Chromium page')
  const target = json(await remote.json())
  if (typeof target.webSocketDebuggerUrl !== 'string' || typeof target.id !== 'string') throw new Error('Invalid Chromium target')
  const page = new Cdp(target.webSocketDebuggerUrl)
  const name = `${theme.id}--${route.slice(1) || 'home'}.png`
  try {
    await page.connect()
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await page.call(`${domain}.enable`)
    await page.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await page.call('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-color-scheme', value: theme.theme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ] })
    await page.call('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('aics_guest_guide_dismissed', '1')
      localStorage.setItem('atelier-desktop-appearance-v1', ${JSON.stringify(JSON.stringify({
        style: theme.style, theme: theme.theme, glass: theme.glass, motion: 'reduce',
      }))})
    ` })
    const nav = await page.call('Page.navigate', { url: new URL(route, origin).href })
    if (nav.errorText) throw new Error(String(nav.errorText))
    await poll('page layout and theme', async () => {
      const ready = await page.evaluate<boolean>(`(() => {
        const main = document.querySelector(${JSON.stringify(containers[route])})
        const box = main?.getBoundingClientRect()
        return location.pathname === ${JSON.stringify(route)} && document.readyState === 'complete'
          && document.documentElement.dataset.themeStyle === ${JSON.stringify(theme.style)}
          && document.documentElement.dataset.theme === ${JSON.stringify(theme.theme)}
          && box?.width > 0 && box?.height > 0 && main.childElementCount > 0
          && (location.pathname !== '/showcase' || !!main.querySelector('img[src*="/scene-showcase/thumbs/fixture-"]'))
      })()`).catch(() => false)
      return ready || undefined
    })
    // Snapshot settled creative surfaces, not first-run modal overlays or lazy paint.
    await poll('page network settled', async () => !page.network.size && Date.now() - page.lastNetworkChange >= 600 || undefined)
    const broken = await page.evaluate<string[]>(`(async () => {
      await document.fonts.ready
      const images = [...document.querySelectorAll('img')].filter(img => img.getAttribute('src') || img.getAttribute('srcset'))
      await Promise.allSettled(images.map(img => { img.loading = 'eager'; return img.decode() }))
      await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)))
      return images.filter(img => !img.complete || img.naturalWidth === 0).map(img => img.currentSrc || img.src)
    })()`)
    if (broken.length) throw new Error(`Broken images: ${broken.slice(0, 8).join(', ')}`)
    // Read buffered entries before screenshot polling. Unsupported metrics
    // stay null so an older engine cannot report a false zero.
    const timing = measure ? await page.evaluate<PageTiming>(`(() => {
      const frames = PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')
        ? performance.getEntriesByType('long-animation-frame') : null
      const fcp = performance.getEntriesByName('first-contentful-paint', 'paint')[0]
      return {
        firstContentfulPaintMs: fcp ? Math.round(fcp.startTime) : null,
        loadMs: Math.round(performance.getEntriesByType('navigation')[0].loadEventEnd),
        longFrames: frames?.length ?? null,
        longestFrameMs: frames?.length ? Math.round(Math.max(...frames.map(f => f.duration))) : null,
        blockingMs: frames ? Math.round(frames.reduce((sum, f) => sum + f.blockingDuration, 0)) : null
      }
    })()`) : undefined
    let previous: string | undefined
    const stable = await poll('stable screenshot pixels', async () => {
      if (page.network.size || Date.now() - page.lastNetworkChange < 200) return undefined
      const shot = await page.call('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false })
      if (typeof shot.data !== 'string') throw new Error('Chromium returned no screenshot')
      if (previous === shot.data) return shot.data
      previous = shot.data
      return undefined
    }, 5000)
    if (page.errors.length) throw new Error([...new Set(page.errors)].slice(0, 10).join('\n'))
    return { name, image: Buffer.from(stable, 'base64'), timing }
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    page.socket.close()
    await fetch(devtools + '/json/close/' + encodeURIComponent(target.id), { signal: AbortSignal.timeout(3000) }).catch(() => {})
  }
}

async function assertFixtureContracts(origin: URL) {
  const fixtureFetch = (path: string, init?: RequestInit) =>
    fetch(new URL(path, origin), { ...init, signal: AbortSignal.timeout(3000) })
  const contract = await fixtureFetch('/api/fixture')
  const flags = json(await contract.json())
  if (!contract.ok || flags.characters !== 5 || flags.portraits !== 3 || flags.sceneGroups !== 1) {
    throw new Error('Fixture seed contract did not match')
  }
  for (const kind of ['character', 'scene']) {
    const response = await fixtureFetch('/api/catalog?kind=' + kind)
    const body = json(await response.json())
    if (!response.ok || !Array.isArray(body.items) || body.items.length !== (kind === 'character' ? 5 : 1)) {
      throw new Error(`Fixture did not load ${kind} records from SQLite`)
    }
  }
  let firstPortrait: ArrayBuffer | undefined
  for (let i = 0; i < 3; i++) {
    const portrait = await fixtureFetch(`/assets/fixture/${i}.png`)
    const bytes = await portrait.arrayBuffer()
    if (!portrait.ok || !portrait.headers.get('content-type')?.startsWith('image/png')
      || Buffer.from(bytes).subarray(1, 4).toString('ascii') !== 'PNG') {
      throw new Error(`Invalid fixture portrait ${i}`)
    }
    firstPortrait ??= bytes
  }
  for (const [kind, mime, signature] of [['anima', 'image/png', 'PNG'], ['video', 'video/mp4', 'ftyp']]) {
    const post = () => fixtureFetch(`/api/${kind}/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"prompt":"fixture"}',
    })
    const first = await post(), second = await post()
    const job = json(json(await first.json()).job), duplicate = json(json(await second.json()).job)
    if (first.status !== 202 || second.status !== 202 || job.status !== 'succeeded'
      || job.id !== duplicate.id || typeof job.id !== 'string'
      || job.resultUrl !== `/api/${kind}/jobs/${job.id}/result`) throw new Error(`Unexpected ${kind} fixture job`)
    const status = await fixtureFetch(`/api/${kind}/jobs/${job.id}`)
    if (!status.ok || json(json(await status.json()).job).status !== 'succeeded') throw new Error(`Invalid ${kind} job status`)
    const result = await fixtureFetch(String(job.resultUrl))
    const bytes = Buffer.from(await result.arrayBuffer())
    const marker = kind === 'video' ? bytes.subarray(4, 8) : bytes.subarray(1, 4)
    if (!result.ok || result.headers.get('content-type') !== mime || marker.toString('ascii') !== signature) {
      throw new Error(`Invalid ${kind} fixture media`)
    }
  }
  const reverse = await fixtureFetch('/api/interrogate/raw?mode=tags', {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: firstPortrait,
  })
  const answer = json(await reverse.json())
  if (!reverse.ok || answer.engine !== 'pixai' || !Array.isArray(answer.tags) || answer.tags[0] !== 'window') {
    throw new Error('Invalid fixture reverse-prompt result')
  }
}

async function main() {
  const args = options(process.argv.slice(2))
  await mkdir(args.output, { recursive: true })
  const output = await realpath(args.output)
  if (args.baseline && args.update) await mkdir(args.baseline, { recursive: true })
  const baseline = args.baseline ? await realpath(args.baseline) : undefined
  if (baseline && (contains(output, baseline) || contains(baseline, output))) {
    throw new Error('Screenshot output and baseline must be separate directories')
  }
  // Windows 8.3 aliases fail the catalog's canonical path check.
  const temporary = await realpath(tmpdir())
  if (process.platform === 'win32') process.env.TMP = process.env.TEMP = temporary
  const browserRoot = await mkdtemp(join(temporary, 'huiyu-visual-'))
  const runtimePath = process.env.HUIYU_FIXTURE_RUNTIME || join(root, 'runtime-rs', 'target', 'debug', process.platform === 'win32' ? 'huiyu-runtime.exe' : 'huiyu-runtime')
  const chromium = process.env.HUIYU_CHROMIUM || (process.platform === 'win32' ? 'chrome.exe' : 'chromium')
  const runtimeLog: string[] = [], browsers: ChildProcess[] = []
  let runtime: ChildProcess | undefined
  try {
    runtime = launch(runtimePath, ['--fixture-mode', '--app-root', root, '--bind', '127.0.0.1:0'], runtimeLog)
    const origin = await fixturePort(runtimeLog, runtime)
    const health = await fetch(new URL('/api/health', origin), { signal: AbortSignal.timeout(3000) })
    if (!health.ok || json(await health.json()).fixture !== true) throw new Error('Server is not a fixture')
    await assertFixtureContracts(origin)
    // Pixel baselines and performance reports depend on the original navigation
    // order and shared cache. Only standalone smoke can overlap independent pages.
    const jobs = baseline || args.performance ? 1 : Math.max(1, Math.min(
      4, Math.floor(availableParallelism() / 2), Math.floor(process.availableMemory() / (1024 ** 3)),
    ))
    // One foreground target per profile: no hidden-tab throttling or shared writes.
    const profiles = jobs === 1 ? [browserRoot]
      : await Promise.all(Array.from({ length: jobs }, () => mkdtemp(join(browserRoot, 'profile-'))))
    const devtools = await Promise.all(profiles.map(async browserProfile => {
      const browserLog: string[] = []
      const browser = launch(chromium, [
        '--headless=new', '--disable-gpu', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-extensions', '--mute-audio',
        '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        `--user-data-dir=${browserProfile}`, `--window-size=${width},${height}`,
        ...(process.env.HUIYU_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
      ], browserLog)
      browsers.push(browser)
      const port = await poll('headless Chromium', async () => {
        if (!browser.pid || browser.exitCode !== null || browser.signalCode) throw new Error(browserLog.join('').slice(-3000))
        const body = await readFile(join(browserProfile, 'DevToolsActivePort'), 'utf-8').catch(() => '')
        return /^\d{1,5}\n/.test(body) ? Number.parseInt(body, 10) : undefined
      })
      return `http://127.0.0.1:${port}`
    }))
    const snapshots: Snapshot[] = []
    const differences: string[] = [], failures: string[] = []
    for (const theme of themes) for (let start = 0; start < routes.length; start += jobs) {
      const batch = routes.slice(start, start + jobs)
      const results = await Promise.allSettled(batch.map((route, index) =>
        screenshot(devtools[index]!, origin, route, theme, args.performance)))
      for (const [index, result] of results.entries()) {
        const route = batch[index]!
        if (result.status === 'rejected') {
          const error: unknown = result.reason
          const message = error instanceof Error ? error.message : String(error)
          failures.push(message)
          console.error(`FAIL ${theme.id} ${route}: ${message}`)
          continue
        }
        const snapshot = result.value
        await atomicFile(join(output, snapshot.name), snapshot.image)
        snapshots.push(snapshot)
        if (baseline && !args.update) {
          const expected = await readFile(join(baseline, snapshot.name)).catch(() => null)
          if (!expected?.equals(snapshot.image)) differences.push(snapshot.name)
        }
        console.log(`PASS ${theme.id} ${route}`)
      }
    }
    if (args.performance) {
      const report = {
        browser: json(await (await fetch(devtools[0]! + '/json/version')).json()).Browser,
        width, height, gpu: false, reducedMotion: true,
        pages: snapshots.map(({ name, timing }) => ({ name, ...timing })),
        failures,
      }
      await atomicFile(join(output, 'performance.json'), Buffer.from(JSON.stringify(report, null, 2) + '\n'))
    }
    if (failures.length) throw new Error(`Fixture visual smoke failed: ${failures.length}/${themes.length * routes.length} pages`)
    if (differences.length) throw new Error(`Baseline missing or different: ${differences.join(', ')}`)
    if (baseline && args.update) for (const item of snapshots) await atomicFile(join(baseline, item.name), item.image)
    console.log(`Fixture visual smoke passed: ${snapshots.length} screenshots at ${width}x${height}`)
  } finally {
    await Promise.all(browsers.map(browser => stop(browser)))
    await stop(runtime, 'SIGINT')
    await rm(browserRoot, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
}
