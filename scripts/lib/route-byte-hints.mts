import { createHash } from 'node:crypto'
import type { Plugin, IndexHtmlTransformContext } from 'vite'

const routes = {
  '/': 'Home', '/prompt-builder': 'PromptBuilder', '/character': 'Character', '/gallery': 'Gallery',
  '/scene-explorer': 'SceneExplorer', '/showcase': 'Showcase', '/control': 'Control', '/video-studio': 'VideoStudio',
  '/studio-projects': 'StudioProjects', '/popular-scenes': 'PopularSceneExplorer', '/lora': 'Lora',
  '/scene-manager': 'SceneManager', '/guide': 'Guide',
}

/** Only the first-party static JS/CSS closure, never dynamic children or data.
 * Use actual output files after chunk coalescing; hashing the index couples an
 * old, still-open document to its own build, including relative desktop bases. */
function collect(bundle: NonNullable<IndexHtmlTransformContext['bundle']>) {
  const chunks = Object.values(bundle).filter(entry => entry.type === 'chunk')
  function owning(file: string) {
    const matches = (id: string | null | undefined) => id?.replaceAll('\\', '/').endsWith(`/${file}`)
    return chunks.find(c => matches(c.facadeModuleId)) ?? chunks.find(c => c.moduleIds.some(matches))
  }
  function closure(entry: (typeof chunks)[number], skip: Set<string>) {
    const files = new Set<string>()
    function visit(file: string) {
      if (skip.has(file) || files.has(file)) return
      const chunk = bundle[file]
      if (chunk?.type !== 'chunk') return
      files.add(file)
      for (const css of chunk.viteMetadata?.importedCss ?? []) if (!skip.has(css)) files.add(css)
      for (const dependency of chunk.imports) visit(dependency)
    }
    visit(entry.fileName)
    return files
  }
  const startup = new Set<string>()
  for (const file of ['index.html', 'src/App.vue']) {
    const entry = owning(file)
    if (entry) for (const url of closure(entry, startup)) startup.add(url)
  }
  return Object.fromEntries(Object.entries(routes).map(([path, view]) => {
    const entry = owning(`src/views/${view}View.vue`)
    if (!entry) throw new Error(`Route byte hint no longer resolves: ${path} (${view})`)
    // Index lives inside _app, all entries are relative to the build base.
    return [path, [...closure(entry, startup)]]
  }))
}

export function routeByteHints(): Plugin {
  let base = '/', payload: string, fileName: string
  return {
    name: 'huiyu-route-byte-hints',
    apply: 'build',
    enforce: 'post',
    configResolved(config) { base = config.base },
    transformIndexHtml: {
      order: 'post',
      handler(_html, context) {
        if (context.path !== '/index.html' || !context.bundle) return
        payload = JSON.stringify(collect(context.bundle))
        fileName = `_app/route-bytes-${createHash('sha256').update(payload).digest('hex').slice(0, 12)}.json`
        return [{ tag: 'meta', attrs: { name: 'huiyu-route-bytes', content: `${base}${fileName}` } }]
      },
    },
    generateBundle: {
      order: 'post',
      handler() {
        if (fileName) this.emitFile({ type: 'asset', fileName, source: payload })
      },
    },
  }
}
