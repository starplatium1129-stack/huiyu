import ts from 'typescript';
import path from 'node:path';
import type { Manifest } from 'vite';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { commonBootSources, firstScreenDependencyViolations, type ChunkHeavyPackages } from './first-screen-deps.ts';

interface PageMapping { route: string; sources: string[]; unknown: string[] }

/** Read actual router nesting without importing browser code or guessing layout names. */
function readPageMappings(source: string): PageMapping[] {
  const file = ts.createSourceFile('router.ts', source, ts.ScriptTarget.Latest, true);
  const pages: PageMapping[] = [];
  function property(node: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
    const value = node.properties.find(item => ts.isPropertyAssignment(item) && item.name.getText(file).replace(/['"]/g, '') === key);
    return value && ts.isPropertyAssignment(value) ? value.initializer : undefined;
  }
  function componentSource(value: ts.Expression | undefined): string | null {
    if (!value || !ts.isArrowFunction(value) || !ts.isCallExpression(value.body)
      || value.body.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
    const target = value.body.arguments[0];
    if (!target || !ts.isStringLiteral(target)) return null;
    if (target.text.startsWith('@/')) return 'src/' + target.text.slice(2);
    if (target.text.startsWith('.')) return path.posix.normalize('src/router/' + target.text);
    return null;
  }
  function walk(routes: ts.ArrayLiteralExpression, parentPath = '', ancestors: string[] = [], inheritedUnknown: string[] = []) {
    for (const item of routes.elements) {
      if (!ts.isObjectLiteralExpression(item)) {
        pages.push({ route: '(unresolved route)', sources: ancestors, unknown: [...inheritedUnknown, 'non-literal route record'] });
        continue;
      }
      const routePath = property(item, 'path');
      const route = routePath && ts.isStringLiteral(routePath)
        ? (routePath.text.startsWith('/') ? routePath.text : `${parentPath}/${routePath.text}`).replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/'
        : '(unresolved path)';
      const component = property(item, 'component');
      const resolved = componentSource(component);
      const sources = resolved ? [...ancestors, resolved] : [...ancestors];
      const unknown = [...inheritedUnknown];
      if (route === '(unresolved path)') unknown.push('non-literal route path');
      if (component && !resolved) unknown.push('unresolved component import');
      if (property(item, 'components')) unknown.push('named views require explicit resolution');
      const children = property(item, 'children');
      if (children && ts.isArrayLiteralExpression(children)) walk(children, route, sources, unknown);
      else if (!property(item, 'redirect')) {
        if (children) unknown.push('non-literal child routes');
        if (!sources.length) unknown.push('no resolved route component');
        pages.push({ route, sources, unknown });
      }
    }
  }
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createRouter') {
      const config = node.arguments[0];
      const routes = config && ts.isObjectLiteralExpression(config) ? property(config, 'routes') : undefined;
      if (routes && ts.isArrayLiteralExpression(routes)) walk(routes);
      else pages.push({ route: '(unresolved router)', sources: [], unknown: ['non-literal router configuration'] });
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return pages.length ? pages : [{ route: '(unresolved router)', sources: [], unknown: ['createRouter routes not found'] }];
}

function pageBundleReport(manifest: Manifest, mappings: PageMapping[], sizeOf: (file: string) => number) {
  // The offline assistant is a separate bundled document, not an ancestor of
  // router pages. Trace only their actual index.html entry.
  const entries: string[] = [];
  const bySource = new Map<string, string[]>();
  const byFacadeFreeName = new Map<string, string[]>();
  for (const [key, item] of Object.entries(manifest)) {
    if (item.isEntry && (key === 'index.html' || item.src === 'index.html')) entries.push(key);
    const push = (map: Map<string, string[]>, k: string) => {
      let list = map.get(k);
      if (!list) { list = []; map.set(k, list); }
      if (!list.includes(key)) list.push(key);
    };
    push(bySource, key);
    if (item.src && item.src !== key) push(bySource, item.src);
    if (!item.src && item.name) push(byFacadeFreeName, item.name);
  }
  return mappings.map(mapping => {
    const unknown = [...mapping.unknown];
    const roots = [...entries];
    if (entries.length !== 1) unknown.push(`expected one index.html application entry, found ${entries.length}`);
    for (const source of mapping.sources) {
      const exact = bySource.get(source) ?? [];
      // Rollup can omit src for facade-free named chunks. Accept only a unique
      // explicit name match, never a fuzzy key substring or an arbitrary fallback.
      const candidates = exact.length ? exact : (byFacadeFreeName.get(path.posix.basename(source, '.vue')) ?? []);
      if (candidates.length === 1) roots.push(candidates[0]);
      else unknown.push(`${source}: ${candidates.length ? 'ambiguous' : 'missing'} manifest mapping`);
    }
    const files = new Set<string>();
    for (const key of staticClosureKeys(manifest, roots)) {
      const entry = manifest[key];
      if (!entry) unknown.push(`missing static dependency: ${key}`);
      else if (!entry.file) unknown.push(`missing output file: ${key}`);
      else if (entry.file.endsWith('.js')) files.add(entry.file);
    }
    const javascriptFiles = [...files].sort();
    const knownJavaScript = javascriptFiles.reduce((total, file) => total + sizeOf(file), 0);
    return { route: mapping.route, sources: mapping.sources, roots: [...new Set(roots)],
      status: unknown.length ? 'unknown' : 'measured', pageJavaScript: unknown.length ? null : knownJavaScript,
      knownJavaScript, javascriptFiles, unknown };
  });
}

const DEFAULT_BUDGETS = Object.freeze({
  // PromptBuilder carries the three server-backed engines and their history
  // controls. Heavy expert controls (including artist tags) stay async. Its route
  // chunk is about 136 KiB; the unified /api/generation client module
  // (src/api/generationApi.ts, roadmap "统一前端 API 层") rides in this chunk
  // through useSDGenerate. 2026-08-15「出视频」跨页联动只在此保留薄调用壳
  // （桥接逻辑已拆独立 chunk useVideoBridge，动态 import）；2026-08-16
  // 「加入分镜/去分镜短片」多图批量桥接再 +1 KiB（145 → 146）。
  // 2026-08-16 瘦身：tagMeaning 释义字典（~21 KiB 纯数据，仅 tooltip 用，
  // 改为首次调用动态 import）与 videoPromptProse（出视频/分镜点击时才拉）
  // 移出主块，路由块 148.9 → 124.8 KiB，预算随之 146 → 132 锁住收益；
  // 2026-08-20 新增 Anima 局部换装 (AI Inpaint) 扩展交互，预算调整至 140 KiB。
  routeJavaScript: 140 * 1024,
  routeCss: 115 * 1024,
  // 入口 CSS 预算（2026-08-28 审计 P1-7）：此前入口 CSS 从未被预算约束，
  // 字体声明一路涨到 453KB（315 条 @font-face）才被发现——"门禁管到哪、
  // 债就长到哪"的实例。字体声明已移入异步 fonts chunk（入口 76.9KB），
  // 此预算防 @font-face / 大样式块经 main.ts 重新混入入口。
  entryCss: 100 * 1024,
  // wl-live2d 懒加载块：pixi.js + pixi-live2d-display + cubism4 core 全内联，
  // 大小由依赖决定，这里监控防止未来升级/引入新依赖把它撑得更大。
  lazyChunk: 1000 * 1024,
  // 入口静态依赖闭包（2026-09-06 审计 P2-03）：路由预算只看路由自身 chunk，
  // 而 main.ts 同步 import 的公共模块（prompt/live2d 命名块、vendor 等）才是
  // 每个页面的真实首屏负担。以 2026-09-06 manifest 实测 342.6 KiB 为基线，
  // 预算 390 KiB（告警线 351 KiB ≈ 当前 +8 KiB）。
  entryClosureJavaScript: 390 * 1024,
  // 最大路由静态闭包（2026-09-06 审计 P2-03）：防「路由自身变小、代码搬进
  // 同步共享块」的造假 —— 仅路由自身及其静态依赖，不含独立入口或懒布局。
  // 以实测最大的 PromptBuilderView 515.3 KiB 为基线，预算 580 KiB。
  //
  // 2026-09-22 去原生化：全站原生控件换成 Reka 原语（StudioSelect 取代全部
  // <select>，StudioMediaPlayer 取代带 controls 的 <audio>/<video>）。
  // Reka 的 Select 依赖 Popper 定位，于是 PopperContent 等块被拉进
  // ChatView / PromptBuilderView / CompanionView 的静态闭包。
  // 抬预算前用独立 worktree 在提交前状态实测过：当时最大闭包
  // CompanionView 579.8 KiB / 580.0 KiB —— 只剩 0.2 KiB 余量，等于任何新增
  // 都会撞线，这条预算实际已失效；而它只由 npm run build 校验
  // （test-bundle-budget.js 只跑合成夹具、不读真实 dist），所以长期无人发现。
  // 现以实测最大的 ChatView 649.0 KiB 为基线，预算 580 → 680 KiB（余量约 4.7%）。
  // 若后续要收回字节：StudioSelect 目前依赖 Reka Popper，改为项目自有的轻量
  // listbox（参照 CompanionCharacterPicker 的写法）可回收大部分增量。
  // 2026-10-18 共享弹层加入可逆退场及原生 dialog 的非交互画面交接；
  // 实测最大 ChatView 684.4 KiB，定向增加 8 KiB，不改变入口或单路由预算。
  // 2026-12-06 共享流体玻璃渲染器与弹簧控件合入基础 UI 块，实测 ChatView 静态闭包 718.9 KiB，
  // 同步调整闭包预算至 736 KiB（保持入口和单路由预算不变）。
  routeClosureJavaScript: 736 * 1024,
});

function routeEntries(manifest: Manifest) {
  return Object.entries(manifest)
    .map(([key, entry]) => ({ key, ...entry }))
    .filter(entry => entry.isDynamicEntry === true && (
      /^src\/views\/.+\.vue$/.test(entry.src || entry.key)
      || (!entry.src && /View$/.test(entry.name || ''))
    ));
}

function lazyChunks(manifest: Manifest) {
  const entries = Object.entries(manifest);
  const initial = new Set(staticClosureKeys(manifest, entries.filter(([, entry]) => entry.isEntry).map(([key]) => key)));
  const routes = new Set(routeEntries(manifest).map(entry => entry.key));
  // A named vendor chunk can sit behind a small dynamic facade. Budget the
  // emitted JS, not just the facade (whose isDynamicEntry flag Vite retains).
  return entries.map(([key, entry]) => ({ key, ...entry }))
    .filter(entry => /\.js$/.test(entry.file) && !routes.has(entry.key)
      && (entry.isDynamicEntry || !initial.has(entry.key)));
}

function entryEntry(manifest: Manifest) {
  return Object.entries(manifest)
    .map(([key, entry]) => ({ key, ...entry }))
    .find(entry => entry.isEntry === true && (entry.key === 'index.html' || entry.src === 'index.html')) || null;
}

// 静态 import 闭包（不含 dynamicImports）：从起点沿 imports BFS 收集全部
// manifest key。闭包大小只统计 .js 产物（CSS 已有独立预算），去重后求和。
function staticClosureKeys(manifest: Manifest, roots: readonly string[]) {
  const seen = new Set(roots);
  for (const key of seen) {
    for (const dependency of manifest[key]?.imports ?? []) seen.add(dependency);
  }
  return [...seen];
}

/** Count actual output files once, not the number of manifest edges. Keep the
 * four-source cold-home audit comparable to the initial baseline and ALSO check
 * the router/navigation imports started by main.ts (they are not Vue route records). */
function traffic(manifest: Manifest, roots: string[], sizeOf: (file: string) => number, warm = new Set<string>()) {
  const files = new Set<string>();
  for (const key of staticClosureKeys(manifest, roots)) {
    const entry = manifest[key];
    if (!entry) throw new Error(`Missing startup manifest entry: ${key}`);
    for (const file of [entry.file, ...(entry.css ?? [])]) {
      if (/\.(?:js|css)$/.test(file) && !warm.has(file)) files.add(file);
    }
  }
  const js = [...files].filter(file => file.endsWith('.js'));
  const css = [...files].filter(file => file.endsWith('.css'));
  return { javascript: js.length, stylesheets: css.length, requests: files.size,
    jsBytes: js.reduce((n, file) => n + sizeOf(file), 0), cssBytes: css.reduce((n, file) => n + sizeOf(file), 0),
    jsUnder5KiB: js.filter(file => sizeOf(file) < 5 * 1024).length, files: [...files].sort() };
}

function staticClosureSize(manifest: Manifest, startKey: string, sizeOf: (file: string) => number) {
  return staticClosureKeys(manifest, [startKey]).reduce((total, key) => {
    const file = manifest[key] && manifest[key].file;
    return file && /\.js$/.test(file) ? total + sizeOf(file) : total;
  }, 0);
}

function evaluateManifest(manifest: Manifest, entryKey: string, sizeOf: (file: string) => number) {
  const routes = routeEntries(manifest).map(entry => {
    const cssFiles = [...new Set(entry.css || [])];
    return {
      route: entry.name || path.basename(entry.src || entry.key, '.vue'),
      file: entry.file,
      javascript: sizeOf(entry.file),
      css: cssFiles.reduce((total, file) => total + sizeOf(file), 0),
      // 2026-09-06 审计 P2-03：路由自身 chunk + 全部静态共享依赖（去重）。
      // 路由 javascript 变小而闭包变大 = 代码被搬进同步共享块，同样算回涨。
      closureJavaScript: staticClosureSize(manifest, entry.key, sizeOf),
    };
  });

  const warnings: string[] = [];
  const violations: string[] = [];
  for (const route of routes) {
    if (route.javascript > DEFAULT_BUDGETS.routeJavaScript) {
      violations.push(`${route.route} JavaScript ${route.javascript} > ${DEFAULT_BUDGETS.routeJavaScript}`);
    } else if (route.javascript > DEFAULT_BUDGETS.routeJavaScript * 0.9) {
      warnings.push(`${route.route} JavaScript ${kib(route.javascript)} > 90% of ${kib(DEFAULT_BUDGETS.routeJavaScript)}`);
    }
    if (route.css > DEFAULT_BUDGETS.routeCss) {
      violations.push(`${route.route} CSS ${route.css} > ${DEFAULT_BUDGETS.routeCss}`);
    } else if (route.css > DEFAULT_BUDGETS.routeCss * 0.9) {
      warnings.push(`${route.route} CSS ${kib(route.css)} > 90% of ${kib(DEFAULT_BUDGETS.routeCss)}`);
    }
    if (route.closureJavaScript > DEFAULT_BUDGETS.routeClosureJavaScript) {
      violations.push(`${route.route} static closure JavaScript ${route.closureJavaScript} > ${DEFAULT_BUDGETS.routeClosureJavaScript}`);
    } else if (route.closureJavaScript > DEFAULT_BUDGETS.routeClosureJavaScript * 0.9) {
      warnings.push(`${route.route} static closure JavaScript ${kib(route.closureJavaScript)} > 90% of ${kib(DEFAULT_BUDGETS.routeClosureJavaScript)}`);
    }
  }
  // Initial styles can belong to a shared bootstrap chunk. Count their actual
  // static closure once, without including asynchronously loaded font styles.
  const entryCssFiles = [...new Set(staticClosureKeys(manifest, [entryKey])
    .flatMap(key => manifest[key]?.css || []))];
  const entryCss = entryCssFiles.reduce((total, file) => total + sizeOf(file), 0);
  if (entryCss > DEFAULT_BUDGETS.entryCss) {
    violations.push(`Entry CSS ${entryCssFiles.join(', ')} = ${entryCss} > ${DEFAULT_BUDGETS.entryCss}`);
  }
  return { routes, violations, warnings, entryCss };
}

function kib(bytes: number) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function largestBy<T>(entries: readonly T[], bytes: (entry: T) => number): T {
  return entries.reduce((largest, entry) => bytes(entry) > bytes(largest) ? entry : largest);
}

function run(distDir = path.resolve(import.meta.dirname, '../../dist'), options: { json?: boolean } = {}) {
  const manifestPath = path.join(distDir, '.vite', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Vite manifest missing: ${manifestPath}`);
  }
  const manifest: Manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entry = entryEntry(manifest);
  if (!entry) throw new Error(`Application entry (index.html) missing from Vite manifest: ${manifestPath}`);
  const sizeOf = (file: string) => fs.statSync(path.join(distDir, file)).size;
  const result: ReturnType<typeof evaluateManifest> & {
    pages?: ReturnType<typeof pageBundleReport>;
    pageMeasurement?: { mode: string; unit: string; scope: string; manifestSha256: string; routerSha256: string };
    entryClosureJavaScript?: number;
    traffic?: {
      manifestEntries: number; appJsCssFiles: number; coldHome: ReturnType<typeof traffic>; boot: ReturnType<typeof traffic>;
      addedFromHome: Record<string, ReturnType<typeof traffic>>;
    };
    firstScreen?: { javascript: number; files: string[]; excludedHeavyPackages: true };
  } = evaluateManifest(manifest, entry.key, sizeOf);
  const routerSource = fs.readFileSync(path.resolve(import.meta.dirname, '../../src/router/index.ts'), 'utf8');
  result.pages = pageBundleReport(manifest, readPageMappings(routerSource), sizeOf);
  result.pageMeasurement = {
    mode: 'report-only', unit: 'uncompressed JavaScript bytes',
    scope: 'application entry plus matched route component chain and static imports, deduplicated by output file; excludes runtime dynamic imports',
    manifestSha256: createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex'),
    routerSha256: createHash('sha256').update(routerSource).digest('hex'),
  };
  const homepage = result.pages.find(page => page.route === '/');
  if (homepage?.pageJavaScript == null || homepage.status !== 'measured') {
    throw new Error(`Homepage static closure could not be verified: ${homepage?.unknown.join(', ') ?? 'missing home route'}`);
  }
  const moduleInventoryPath = path.join(distDir, '.vite', 'first-screen-deps.json');
  if (!fs.existsSync(moduleInventoryPath)) throw new Error(`Vite bundled-module inventory missing: ${moduleInventoryPath}`);
  const inventory: ChunkHeavyPackages = JSON.parse(fs.readFileSync(moduleInventoryPath, 'utf8'));
  const bootSources: Record<string, string> = JSON.parse(fs.readFileSync(path.join(distDir, '.vite/boot-sources.json'), 'utf8'));
  const [appRoot, ...routerRoots] = commonBootSources.map(source => {
    const file = bootSources[source];
    const actual = Object.keys(manifest).find(key => manifest[key].file === file);
    if (!actual) throw new Error(`Missing verified cold boot output for ${source}`);
    return actual;
  }) as [string, ...string[]];
  const cold = traffic(manifest, [...homepage.roots, appRoot], sizeOf);
  const boot = traffic(manifest, [...homepage.roots, appRoot, ...routerRoots], sizeOf);
  const initialJavaScript = boot.files.filter(file => file.endsWith('.js'));
  const dependencyViolations = firstScreenDependencyViolations(initialJavaScript, inventory);
  if (dependencyViolations.length) throw new Error(`Homepage lazy dependency boundary violated:\n${dependencyViolations.join('\n')}`);
  result.firstScreen = { javascript: boot.jsBytes, files: initialJavaScript, excludedHeavyPackages: true };
  const warm = new Set(boot.files);
  result.traffic = {
    manifestEntries: Object.keys(manifest).length,
    appJsCssFiles: fs.readdirSync(path.join(distDir, '_app')).filter(file => /\.(?:js|css)$/.test(file)).length,
    coldHome: cold, boot,
    addedFromHome: Object.fromEntries(result.pages.filter(page => page.status === 'measured').map(page =>
      [page.route, traffic(manifest, [...page.roots, appRoot, ...routerRoots], sizeOf, warm)])),
  };

  if (result.routes.length < 12) {
    throw new Error(`Expected at least 12 lazy route chunks, found ${result.routes.length}`);
  }
  if (result.violations.length) {
    throw new Error(`Route bundle budget exceeded:\n${result.violations.join('\n')}`);
  }

  // 非路由动态块（wl-live2d 等）只监控大小上限，不设路由级预算
  const lazy = lazyChunks(manifest).map(entry => ({
    key: entry.key,
    file: entry.file,
    javascript: fs.statSync(path.join(distDir, entry.file)).size,
  }));
  // 2026-08-27 审计：懒块此前只有硬上限，90% 告警只覆盖路由预算，
  // wl-live2d 实测 92.3% 时静默逼近悬崖 —— 口径对齐路由块的告警线。
  const lazyWarnings = lazy
    .filter(entry => entry.javascript > DEFAULT_BUDGETS.lazyChunk * 0.9)
    .map(entry => `${path.basename(entry.key)} lazy JavaScript ${kib(entry.javascript)} > 90% of ${kib(DEFAULT_BUDGETS.lazyChunk)}`);
  const lazyViolations = lazy
    .filter(entry => entry.javascript > DEFAULT_BUDGETS.lazyChunk)
    .map(entry => `${entry.key} JavaScript ${entry.javascript} > ${DEFAULT_BUDGETS.lazyChunk}`);
  if (lazyViolations.length) {
    throw new Error(`Lazy chunk budget exceeded:\n${lazyViolations.join('\n')}`);
  }

  const entryCssBytes = result.entryCss;

  // 2026-09-06 审计 P2-03：入口静态闭包 = 每个页面的真实首屏 JS 负担。
  const entryClosure = staticClosureSize(manifest, entry.key, sizeOf);
  if (entryClosure > DEFAULT_BUDGETS.entryClosureJavaScript) {
    throw new Error(`Entry static closure budget exceeded: ${entryClosure} > ${DEFAULT_BUDGETS.entryClosureJavaScript}`
      + '\nmain.ts 链上新挂的同步 import 会进入每个页面：重模块改为首次调用动态 import（参照 tagMeaning / videoPromptProse）。');
  }
  result.entryClosureJavaScript = entryClosure;

  if (options.json) console.log(JSON.stringify(result, null, 2));
  else {
    const largestJs = largestBy(result.routes, route => route.javascript);
    const largestCss = largestBy(result.routes, route => route.css);
    const largestClosure = largestBy(result.routes, route => route.closureJavaScript);
    const largestLazy = lazy.length ? largestBy(lazy, entry => entry.javascript) : undefined;
    console.log(
      `Route bundle budget passed: ${result.routes.length} routes; `
      + `largest JS ${largestJs.route} ${kib(largestJs.javascript)} / ${kib(DEFAULT_BUDGETS.routeJavaScript)}; `
      + `largest CSS ${largestCss.route} ${kib(largestCss.css)} / ${kib(DEFAULT_BUDGETS.routeCss)}; `
      + (largestLazy ? `largest lazy ${path.basename(largestLazy.key)} ${kib(largestLazy.javascript)} / ${kib(DEFAULT_BUDGETS.lazyChunk)}; ` : '')
      + `entry closure JS ${kib(entryClosure)} / ${kib(DEFAULT_BUDGETS.entryClosureJavaScript)}; `
      + `largest route closure ${largestClosure.route} ${kib(largestClosure.closureJavaScript)} / ${kib(DEFAULT_BUDGETS.routeClosureJavaScript)}; `
      + `entry CSS ${kib(entryCssBytes)} / ${kib(DEFAULT_BUDGETS.entryCss)}`,
    );
    const measured = result.pages.filter((page): page is typeof page & { pageJavaScript: number } => page.status === 'measured').sort((a, b) => b.pageJavaScript - a.pageJavaScript);
    console.log(`Homepage static JS: ${kib(homepage.pageJavaScript)} across ${homepage.javascriptFiles.length} chunks; heavy packages verified lazy`);
    console.log(`Homepage shell + route: ${cold.javascript} JS + ${cold.stylesheets} CSS, ${cold.jsBytes + cold.cssBytes} bytes; including router startup: ${boot.requests} files. `
      + `Added from warm home: ${['/popular-scenes', '/lora', '/character', '/scene-explorer'].map(path => path + ' ' + result.traffic!.addedFromHome[path]!.requests).join('; ')}`);
    console.log(`Page JS union (report only): ${measured.length}/${result.pages.length} resolved; `
      + measured.slice(0, 3).map(page => `${page.route} ${kib(page.pageJavaScript)}`).join('; '));
    for (const page of result.pages.filter(page => page.status === 'unknown')) {
      console.warn(`[unknown] page JS ${page.route}: ${page.unknown.join('; ')}`);
    }
  }
  if (result.warnings && result.warnings.length) {
    console.warn(`[warn] bundle budget >90% warning:\n${[...result.warnings, ...lazyWarnings].join('\n')}`);
  } else if (lazyWarnings.length) {
    console.warn(`[warn] bundle budget >90% warning:\n${lazyWarnings.join('\n')}`);
  }
  return result;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const dist = args.find(argument => !argument.startsWith('--'));
    run(dist ? path.resolve(dist) : undefined, { json: args.includes('--json') });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

export { run as checkBundleBudget };
