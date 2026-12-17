import { LIVE_ANIMA_MODEL } from './src/config/animaPreview'
import { build, defineConfig, type Plugin, type ResolvedConfig, type UserConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { compile as compileWithNode, Polyfills, toSourceMap } from '@tailwindcss/node'
import { compile as compileTailwind } from 'tailwindcss'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, URL } from 'node:url'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { heavyPackagesInModules, type ChunkHeavyPackages } from './scripts/maintenance/first-screen-deps'

import { studioBrowserCatalogs } from './scripts/lib/studio-browser-catalogs.mts'

const runtimeRequire = createRequire(import.meta.url)
const startupAssets = ['favicon.svg', 'logo.svg', 'logo-light.svg', 'theme-bootstrap.js']
const startupAssetPaths = new Set(startupAssets.map(name => `/assets/${name}`))

interface CachedTailwindEntry {
  sourceSha: string
  depShas: Record<string, string>
  code: string
  map?: string
}

interface TailwindCacheStore {
  version: number
  tailwindVersion: string
  entries: Record<string, CachedTailwindEntry>
}

function createTailwindComponentCache(projectRoot: string) {
  const isWin = process.platform === 'win32'
  const norm = (value: string) => isWin ? value.toLowerCase() : value
  const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
  const twPkgPath = runtimeRequire.resolve('tailwindcss/package.json')
  const twPkgDir = dirname(twPkgPath)
  const twVersion = String((JSON.parse(readFileSync(twPkgPath, 'utf8')) as { version?: string }).version ?? 'unknown')
  const cacheFile = resolve(projectRoot, '.cache/tailwind-component-css.json')

  const sheetCache = new Map<string, string>()
  const resolveCache = new Map<string, string>()
  const digestCache = new Map<string, string | null>()
  const entries = new Map<string, CachedTailwindEntry>()
  let dirty = false

  try {
    if (existsSync(cacheFile)) {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as Partial<TailwindCacheStore>
      if (parsed.version === 1 && parsed.tailwindVersion === twVersion && parsed.entries && typeof parsed.entries === 'object') {
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (entry && typeof entry.sourceSha === 'string' && typeof entry.code === 'string' && entry.depShas && typeof entry.depShas === 'object') {
            entries.set(key, entry)
          }
        }
      }
    }
  } catch { /* corrupt cache is rebuilt cleanly */ }

  function fileDigest(filePath: string): string | null {
    const key = norm(filePath)
    if (digestCache.has(key)) return digestCache.get(key)!
    let content = sheetCache.get(key)
    if (content === undefined) {
      if (!existsSync(filePath)) {
        digestCache.set(key, null)
        return null
      }
      content = readFileSync(filePath, 'utf8')
      sheetCache.set(key, content)
    }
    const hash = sha(content)
    digestCache.set(key, hash)
    return hash
  }

  function resolveStylesheet(id: string, base: string): string | null {
    const key = `${norm(base)}\0${id}`
    const cached = resolveCache.get(key)
    if (cached !== undefined) return cached
    let target: string | null = null
    if (id === 'tailwindcss') target = join(twPkgDir, 'index.css')
    else if (id.startsWith('tailwindcss/')) target = join(twPkgDir, id.slice('tailwindcss/'.length))
    else if (id.startsWith('.')) {
      const candidate = resolve(base, id)
      target = existsSync(candidate) ? candidate : existsSync(`${candidate}.css`) ? `${candidate}.css` : null
    }
    if (target) resolveCache.set(key, target)
    return target
  }

  function invalidate(changedFile: string) {
    const target = norm(resolve(changedFile))
    sheetCache.delete(target)
    digestCache.delete(target)
    for (const [k, v] of resolveCache) {
      if (norm(v) === target) resolveCache.delete(k)
    }
    for (const [key, entry] of entries) {
      if (key.startsWith(`${target}\0`) || Object.keys(entry.depShas).some(dep => norm(dep) === target)) {
        entries.delete(key)
        dirty = true
      }
    }
  }

  async function transformCss(
    source: string,
    file: string,
    needsSourceMap: boolean,
    addWatchFile: (dep: string) => void,
  ): Promise<{ code: string; map: string | { mappings: '' } }> {
    const cacheKey = `${norm(file)}\0${needsSourceMap ? 'map' : 'nomap'}`
    const sourceSha = sha(source)
    const cached = entries.get(cacheKey)
    if (cached && cached.sourceSha === sourceSha) {
      let valid = true
      for (const [dep, depSha] of Object.entries(cached.depShas)) {
        if (fileDigest(dep) !== depSha) { valid = false; break }
      }
      if (valid) {
        for (const dep of Object.keys(cached.depShas)) addWatchFile(dep)
        return { code: cached.code, map: needsSourceMap && cached.map ? cached.map : { mappings: '' } }
      }
    }

    const deps = new Set<string>()
    const recordDep = (dep: string) => { deps.add(dep); addWatchFile(dep) }
    let code: string
    let map: string | undefined

    try {
      const compiler = await compileTailwind(source, {
        base: dirname(file),
        from: needsSourceMap ? file : undefined,
        polyfills: Polyfills.AtProperty,
        async loadStylesheet(id, base) {
          const resolved = resolveStylesheet(id, base)
          if (!resolved) throw new Error(`FALLBACK_RESOLVE:${id}`)
          recordDep(resolved)
          const key = norm(resolved)
          let content = sheetCache.get(key)
          if (content === undefined) {
            content = readFileSync(resolved, 'utf8')
            sheetCache.set(key, content)
          }
          return { path: resolved, base: dirname(resolved), content }
        },
      })
      code = compiler.build([])
      if (needsSourceMap) map = toSourceMap(compiler.buildSourceMap()).raw
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('FALLBACK_RESOLVE:')) throw error
      deps.clear()
      const compiler = await compileWithNode(source, {
        base: dirname(file),
        from: file,
        polyfills: Polyfills.AtProperty,
        onDependency: recordDep,
      })
      code = compiler.build([])
      if (needsSourceMap) map = toSourceMap(compiler.buildSourceMap()).raw
    }

    const depShas: Record<string, string> = {}
    for (const dep of deps) {
      const hash = fileDigest(dep)
      if (hash) depShas[dep] = hash
    }
    entries.set(cacheKey, { sourceSha, depShas, code, ...(map !== undefined ? { map } : {}) })
    dirty = true
    return { code, map: map ?? { mappings: '' } }
  }

  function flush() {
    if (!dirty) return
    dirty = false
    try {
      mkdirSync(dirname(cacheFile), { recursive: true })
      const payload: TailwindCacheStore = {
        version: 1,
        tailwindVersion: twVersion,
        entries: Object.fromEntries(entries),
      }
      writeFileSync(cacheFile, JSON.stringify(payload), 'utf8')
    } catch { /* non-fatal cache write */ }
  }

  return { norm, transformCss, invalidate, flush }
}

type TailwindComponentCache = ReturnType<typeof createTailwindComponentCache>

/** Shared scrollbar geometry also applies to compact component utilities. */
function studioScrollbarStyles() {
  return {
    postcssPlugin: 'huiyu-scrollbar-styles',
    Declaration(declaration: { prop: string; value: string }) {
      if (declaration.prop === 'scrollbar-width' && declaration.value === 'thin')
        declaration.value = 'var(--scrollbar-width, thin)'
    },
  }
}

/** All supported browsers implement color-mix (Chrome 111 / Safari 16.4 /
 * Firefox 128). Tailwind's Vite plugin currently cannot configure its polyfills:
 * https://github.com/tailwindlabs/tailwindcss/discussions/20037
 * Compile component @apply through the same official compiler with only the
 * @property fallback, avoiding duplicated color rules in every route. Keep the
 * official plugin for utility discovery/HMR. Remove this hook when its public
 * polyfill option is available; never drop these browser target requirements.
 */
function componentTailwindPlugin(cache: TailwindComponentCache): Plugin {
  const sourceRoot = cache.norm(fileURLToPath(new URL('./src/', import.meta.url)))
  const entry = cache.norm(fileURLToPath(new URL('./src/assets/css/tailwind.css', import.meta.url)))
  let needsSourceMap = false
  return {
    name: 'studio-tailwind-component-styles',
    enforce: 'pre',
    configResolved(config) {
      needsSourceMap = config.command === 'serve' || Boolean(config.build.sourcemap)
    },
    watchChange(id) {
      cache.invalidate(id)
    },
    buildEnd() {
      cache.flush()
    },
    transform: {
      filter: {
        id: /\.css(?:\?|$)|[?&]type=style/,
        code: /@(?:apply|reference|import)\b/,
      },
      async handler(source, id) {
        const file = resolve(id.split('?')[0])
        const normalized = cache.norm(file)
        if (!normalized.startsWith(sourceRoot) || normalized === entry) return
        return cache.transformCss(source, file, needsSourceMap, dep => this.addWatchFile(dep))
      },
    },
  }
}

/** Static manuals use the same compiled tokens and utilities as the app.
 * Emit their existing URLs inside dist so desktop staging includes every style. */
function manualStylesPlugin(cache: TailwindComponentCache): Plugin {
  return {
    name: 'studio-manual-styles',
    apply: 'build',
    async generateBundle() {
      for (const fileName of ['src/assets/css/design-system.css', 'src/assets/css/light-theme.css', 'css/docs.css']) {
        const file = fileURLToPath(new URL(`./${fileName}`, import.meta.url))
        this.addWatchFile(file)
        const { code } = await cache.transformCss(await readFile(file, 'utf8'), file, false, dep => this.addWatchFile(dep))
        this.emitFile({ type: 'asset', fileName, source: code })
      }
      cache.flush()
    },
  }
}

/** Keep the public guest page outside the private application's chunk graph. */
function guestShareBuild(cache: TailwindComponentCache): Plugin {
  let config: ResolvedConfig
  return {
    name: 'huiyu-guest-share',
    apply: 'build',
    configResolved(value) { config = value },
    async writeBundle() {
      await build({
        configFile: false,
        root: config.root,
        publicDir: false,
        logLevel: 'warn',
        plugins: [vue(), componentTailwindPlugin(cache), tailwindcss()],
        resolve: { alias: { '@': resolve(config.root, 'src') } },
        build: {
          outDir: resolve(config.root, config.build.outDir, '_guest'),
          emptyOutDir: true,
          manifest: true,
          assetsDir: '_app',
          target: config.build.target,
          rolldownOptions: { input: resolve(config.root, 'try.html') },
        },
      })
    },
  }
}

/** Resolve the cache-busting version at build time without editing a source store. */
function dataVersionPlugin(): Plugin {
  const virtualId = 'virtual:data-version'
  const resolvedId = '\0' + virtualId
  return {
    name: 'virtual-data-version',
    resolveId: {
      filter: { id: /^virtual:data-version$/ },
      handler(id) { return id === virtualId ? resolvedId : undefined },
    },
    load: {
      filter: { id: /^\0virtual:data-version$/ },
      handler(id) {
        if (id !== resolvedId) return undefined
        const root = process.cwd()
        // Fresh checkouts do not carry ignored aggregate products. Rebuild only
        // missing products here; stale products remain the responsibility of the
        // content gate and are never silently corrected by a read-only check.
        runtimeRequire('./scripts/lib/ensure-data-build.ts').ensureAll({ onlyIfMissing: true })
        const version = runtimeRequire('./scripts/lib/data-version.ts').expectedDataVersion(root)
        return `export const DATA_VERSION = ${version}\n`
      },
    },
  }
}

/** Keep the full prompts server-side and expose only the character's greeting to the UI. */
function chatCardPresentation(): Plugin {
  return {
    name: 'chat-card-presentation',
    enforce: 'pre',
    transform: {
      filter: { id: /\.json\?chat-presentation$/ },
      handler(source, id) {
        if (!id.endsWith('.json?chat-presentation')) return
        const { name, first_mes } = JSON.parse(source).data
        if (!name || !first_mes || typeof name !== 'string' || typeof first_mes !== 'string')
          this.error(`Missing chat card presentation in ${id}`)
        return { code: `export default ${JSON.stringify({ data: { name, first_mes } })}`, moduleType: 'js', map: null }
      },
    },
  }
}

/** Vite's manifest lacks original module IDs after chunk coalescing. */
function firstScreenModuleInventory(): Plugin {
  return {
    name: 'huiyu-first-screen-module-inventory',
    apply: 'build',
    generateBundle(_output, bundle) {
      const chunks: ChunkHeavyPackages = {}
      for (const [file, entry] of Object.entries(bundle)) {
        if (entry.type === 'chunk') chunks[file] = heavyPackagesInModules(entry.moduleIds)
      }
      this.emitFile({ type: 'asset', fileName: '.vite/first-screen-deps.json', source: JSON.stringify(chunks) })
    },
  }
}

function featureChunk(id: string) {
  // 框架单独成块：应用代码改动不该让 Vue/Router/Pinia 的缓存一起失效
  if (id.includes('node_modules/vue/') ||
      id.includes('node_modules/@vue/') ||
      id.includes('node_modules/vue-router/') ||
      id.includes('node_modules/pinia/')) {
    return 'vendor'
  }
  if (id.includes('node_modules/motion/') || id.includes('node_modules/framer-motion/')) {
    return 'motion'
  }
  // Shared helpers belong outside the Live2D group. entriesAware also
  // separates consumers within each group to retain lazy boundaries.
  if (id.includes('node_modules/@vueuse/') ||
      id.includes('src/api/client') ||
      id.includes('src/api/mediaStatusApi') ||
      // Shared by the entry and Live2D: never pull the heavy chunk into first paint.
      id.includes('src/utils/motionPreference') ||
      id.includes('src/utils/storageKeys') ||
      id.includes('src/utils/localDiagnostics') ||
      id.includes('src/utils/sdStatus') ||
      id.includes('src/config/characters') ||
      id.includes('companionAffection') ||
      id.includes('useCompanionAffection') ||
      id.includes('vite/preload-helper')) {
    return 'shared'
  }
  // Prompt rendering, draft persistence and shared variation helpers are cached
  // by their actual consumers; full static closures remain budgeted.
  if (id.includes('src/composables/prompt/usePromptDraft') ||
      id.includes('src/composables/prompt/usePromptHistoryReuse') ||
      id.includes('src/utils/promptBuilderPersistence') ||
      id.includes('src/utils/randomVariation') ||
      id.includes('src/utils/promptPolicy') ||
      id.includes('src/utils/promptCompiler') ||
      id.includes('src/utils/studioDualSubject') ||
      id.includes('src/utils/popularContent') ||
      id.includes('src/config/artistStyleCatalog') ||
      id.includes('src/config/artistStyles')) {
    return 'prompt'
  }
  if (id.includes('src/composables/live2d/') ||
      id.includes('src/utils/emotionRuntime') ||
      id.includes('src/utils/blinkScheduler')) {
    return 'live2d'
  }
  return undefined
}

// Rust gateway 默认运行在 3000 端口；Vite dev server 在 5173
// 生产时 Rust gateway 直接 serve dist/
export default defineConfig(async ({ mode }): Promise<UserConfig> => {
  const projectRoot = realpathSync.native(fileURLToPath(new URL('.', import.meta.url)))
  const tailwindCache = createTailwindComponentCache(projectRoot)
  // Studio controls read the same catalog as the Rust and Python
  // adapters. Keep runner inventories, hashes and other families out of JS.
  const directModelCatalog: Plugin = {
    name: 'studio-model-catalog',
    enforce: 'pre',
    load(id) {
      if (!id.endsWith('/tools/inference/adapter-models.json')) return
      const catalog = JSON.parse(readFileSync(id, 'utf8'))
      const imageFields = ['family', 'runner', 'label', 'licenseUrl', 'alignment', 'maxSize', 'steps', 'cfg',
        'distilled', 'negative', 'edit', 'mossPreview']
      const models: Record<string, unknown> = {}
      for (const [key, spec] of Object.entries<Record<string, unknown>>(catalog.models)) {
        const fields = key === LIVE_ANIMA_MODEL ? ['cfg', 'sampler', 'scheduler']
          : spec.media === 'video' ? ['media', 'negative', 'audio', 'drivingInput', 'steps']
          : spec.family === 'moss-image' || spec.family === 'qwen-image' ? imageFields : null
        if (fields) models[key] = Object.fromEntries(fields.map(field => [field, spec[field]]))
      }
      return JSON.stringify({ models })
    },
  }
  const plugins = [
    studioBrowserCatalogs(),
    directModelCatalog,
    componentTailwindPlugin(tailwindCache),
    tailwindcss(),
    vue(),
    dataVersionPlugin(),
    firstScreenModuleInventory(),
    chatCardPresentation(),
    manualStylesPlugin(tailwindCache),
    ...(mode === 'desktop' ? [] : [guestShareBuild(tailwindCache)]),
  ]
  if (mode === 'desktop') plugins.push({
    name: 'desktop-startup-assets',
    generateBundle() {
      const fs = runtimeRequire('node:fs') as typeof import('node:fs')
      for (const name of startupAssets) {
        this.emitFile({ type: 'asset', fileName: `assets/${name}`, source: fs.readFileSync(fileURLToPath(new URL(`./assets/${name}`, import.meta.url))) })
      }
    },
  })
  if (mode === 'analyze') {
    const { visualizer } = await import('rollup-plugin-visualizer')
    plugins.push(visualizer({
      filename: 'dist/bundle-report.html',
      gzipSize: true,
      brotliSize: true,
      open: false,
    }))
  }

  return {
  root: projectRoot,
  base: mode === 'desktop' ? './' : '/',
  plugins,
  css: { postcss: { plugins: [studioScrollbarStyles()] } },
  resolve: {
    alias: {
      '@': resolve(projectRoot, 'src')
    }
  },
  // Only application entries participate; runtime/ may contain external research sites.
  optimizeDeps: { entries: ['index.html', 'companion.html'] },
  server: {
    port: 5173,
    watch: {
      // Rust 构建产物会被锁（EBUSY 导致 dev server 崩溃）；
      // runtime/ 由网关随时写入 pid/日志；catalog 是整目录原子切换的
      // 构建输入，页面内容从网关读取，不能由 watcher 持有目录句柄。
      ignored: ['**/desktop-tauri/**', '**/runtime-rs/target/**', '**/native-live2d/target/**', '**/src-tauri/**', '**/runtime/**', '**/data/catalog', '**/data/catalog/**', '**/.catalog-export*', '**/.catalog-export*/**']
    },
    proxy: {
      // 模块导入和前端启动资源由 Vite 提供；其余运行时资源交给
      // Rust gateway，保留其访问控制和静态服务语义。
      '^/(assets|data)/': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        bypass(req: IncomingMessage) {
          const url = new URL(req.url ?? '', 'http://localhost')
          if (url.searchParams.has('import') || startupAssetPaths.has(url.pathname)) return req.url
        }
      },
      '/api':         { target: 'http://127.0.0.1:3000', changeOrigin: true },
      '/sdapi':       { target: 'http://127.0.0.1:3000', changeOrigin: true },
      '/scene-showcase': { target: 'http://127.0.0.1:3000', changeOrigin: true },
      '/character-references': { target: 'http://127.0.0.1:3000', changeOrigin: true },
      '/docs':        { target: 'http://127.0.0.1:3000', changeOrigin: true },
      // dev 模式下 tools/ 由 Rust gateway 提供，Vite 需转发
      '/tools': {
        target: 'http://127.0.0.1:3000', changeOrigin: true,
        bypass(req: IncomingMessage) {
          // Shared public parameter contract is a JS module in the UI; other tools stay behind the gateway.
          const url = new URL(req.url ?? '', 'http://localhost')
          if (url.pathname === '/tools/inference/manga-screen.json' && url.searchParams.has('import')) return req.url
        }
      }
    }
  },
  build: {
    outDir: mode === 'desktop' ? 'desktop-tauri/web' : 'dist',
    emptyOutDir: true,
    manifest: true,
    // 避免与 Rust gateway 已有的 /assets/ 路由（角色图等）冲突
    assetsDir: '_app',
    // 固定构建目标，别随 Vite 默认值漂移；与 package.json 的 browserslist 对齐
    target: ['chrome111', 'edge111', 'firefox128', 'safari16.4'],
    rolldownOptions: {
      input: {
        main: resolve(projectRoot, 'index.html'),
        companion: resolve(projectRoot, 'companion.html'),
        'resource-assistant': resolve(projectRoot, 'resource-assistant.html'),
      },
      preserveEntrySignatures: false,
      output: {
        strictExecutionOrder: true,
        // entriesAware names concatenate consumers; keep preload URL tables compact
        // while retaining the content hash and original manifest chunk names.
        chunkFileNames: (chunk: { name: string }) => `_app/${chunk.name.split('~')[0]}-[hash].js`,
        codeSplitting: {
          // Inline small automatic shared chunks without copying extracted styles.
          experimentalInlineCommonChunks: {
            maxSize: 4 * 1024,
            exclude: /\.(css|scss|sass|less|styl|stylus|pcss|postcss|sss)(\?|$)/,
          },
          // Split feature groups by their actual consumers, retaining lazy
          // boundaries when shared helpers also appear in another route.
          // Keep the HTML wrapper and main's startup effects out of shared helpers.
          // Initial dependencies stay together; visual primitives retain their
          // consumer boundaries so a static icon cannot pull in async popovers.
          groups: [
            { name: 'startup', test: /[\\/](?:src[\\/]main\.ts|index\.html)$/,
              priority: 110, includeDependenciesRecursively: false },
            { name: 'motion-timing', test: /[\\/]src[\\/]utils[\\/]motionTiming\.ts$/,
              priority: 105 },
            { name: 'bootstrap', tags: ['$initial'], priority: 100, entriesAware: true, entriesAwareMergeThreshold: 10 * 1024 },
            { name: 'ui-base', priority: 95, entriesAware: true, entriesAwareMergeThreshold: 14 * 1024,
              test: /[\\/]src[\\/]components[\\/](visual[\\/](ArchiveIcon|FluidTransition|AnimatedSelection|ToggleSwitch|ArchiveStatePanel)|ui[\\/](StudioTooltip|StudioPopover|StudioDisclosureSummary|StudioSearch))\.vue/ },
            // Vite 8 / Rolldown's native equivalent of manualChunks. Group packages
            // by actual consumer sets; never move Vue or entry helpers into a lazy group.
            ...([
              ['live2d-runtime', /(?:node_modules|vendor)\/(?:wl-live2d|pixi-live2d-display)\//],
              ['relation-flow', /node_modules\/@vue-flow\/core\//],
              ['psd-reader', /node_modules\/ag-psd\//],
              ['photo-viewer', /node_modules\/photoswipe\//],
            ] as const).map(([name, pattern]) => ({
              name, test: (id: string) => pattern.test(id.replaceAll('\\', '/')) && !id.includes('.css'),
              priority: 90, entriesAware: true, includeDependenciesRecursively: false,
            })),
            ...['vendor', 'shared', 'motion', 'prompt', 'live2d'].map((name, index) => ({
              name, test: (id: string) => featureChunk(id) === name,
              priority: 80 - index * 10, entriesAware: true, entriesAwareMergeThreshold: 10 * 1024,
            })),
          ],
        },
      }
    }
  }
  }
})
