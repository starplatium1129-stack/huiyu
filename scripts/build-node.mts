import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type tsTypes from 'typescript';

/**
 * Runtime TypeScript builder (Node 24 native TS edition).
 *
 * Node scripts under scripts/ execute natively on Node 24+ via erasable TypeScript
 * (scripts/package.json sets "type": "module"), eliminating 189 shadow .js files.
 * Default build (`npm run build:runtime`) compiles only:
 *   1. The 6 classic browser-target scripts (`tsconfig.browser-tools.json`).
 *   2. The standalone QQ SDK worker (`scripts/maintenance/qq-sdk-worker.mjs`)
 *      copied into desktop staging and spawned by the Rust gateway.
 *   3. Thin 1-line ESM forwarders for `start.ps1` (`git-bundle-backup.js`, `run-rust-runtime.js`).
 *
 * `--check` strictly typechecks both `tsconfig.node.json` and `tsconfig.browser-tools.json`.
 */
const PROJECTS = {
  node: 'tsconfig.node.json',
  browser: 'tsconfig.browser-tools.json',
} as const;
type ProjectName = keyof typeof PROJECTS;
type Timings = Record<string, { calls: number; ms: number }>;
interface BuildOptions { check?: boolean; force?: boolean; projects?: ProjectName[]; quiet?: boolean; timings?: Timings }
const nodeEntryMs = performance.now();
function time<T>(samples: Timings | undefined, phase: string, run: () => T): T {
  if (!samples) return run();
  const start = performance.now();
  try { return run(); } finally {
    const sample = samples[phase] ??= { calls: 0, ms: 0 };
    sample.calls++;
    sample.ms += performance.now() - start;
  }
}
const filesystemMethods = ['readFile', 'fileExists', 'directoryExists', 'getDirectories', 'realpath'] as const;
type FilesystemMethod = typeof filesystemMethods[number];
interface FilesystemQuery { method: FilesystemMethod; args: unknown[]; value: string }
interface BuildRecord { version: 3; fingerprint: string; queries: FilesystemQuery[]; outputs: Record<string, string> }
interface BuildManifest { outputs: Record<string, string>; cache?: BuildRecord }
interface BuildResult { project: ProjectName | 'compat'; sources: number; outputs: number; cached: boolean }

const COMPAT_FORWARDERS: Readonly<Record<string, string>> = {
  'scripts/maintenance/git-bundle-backup.js': "import './git-bundle-backup.ts';\n",
  'scripts/maintenance/run-rust-runtime.js': "import './run-rust-runtime.ts';\n",
};
const STANDALONE_WORKERS: ReadonlyArray<{ source: string; output: string }> = [
  { source: 'scripts/maintenance/qq-sdk-worker.mts', output: 'scripts/maintenance/qq-sdk-worker.mjs' },
];
const RETAINED_SCRIPT_JS = new Set([
  ...Object.keys(COMPAT_FORWARDERS),
  ...STANDALONE_WORKERS.map(w => w.output),
]);

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shareBrowserLibraries = process.env.AICS_BUILD_SHARE_STANDARD_LIBS !== '0';
const digest = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const posix = (value: string) => value.replaceAll('\\', '/');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

let tsPromise: Promise<typeof tsTypes> | undefined;
async function loadTypeScript(): Promise<typeof tsTypes> {
  tsPromise ??= import('typescript').then(mod => mod.default);
  return tsPromise;
}

function formatDiagnostics(ts: typeof tsTypes, diagnostics: readonly tsTypes.Diagnostic[], root: string): string {
  return ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (file) => file,
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  });
}

function loadProject(ts: typeof tsTypes, root: string, project: ProjectName): tsTypes.ParsedCommandLine {
  const file = path.join(root, PROJECTS[project]);
  const loaded = ts.readConfigFile(file, ts.sys.readFile);
  if (loaded.error) throw new Error(formatDiagnostics(ts, [loaded.error], root));
  const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, root, undefined, file);
  if (parsed.errors.length) throw new Error(formatDiagnostics(ts, parsed.errors, root));
  if (!parsed.options.strict || parsed.options.noCheck || parsed.options.allowJs) {
    throw new Error(`${PROJECTS[project]} must strictly check TypeScript sources`);
  }
  if (!parsed.fileNames.length) throw new Error(`${PROJECTS[project]} contains no sources`);
  return parsed;
}

function relativeInside(root: string, file: string): string {
  const relative = posix(path.relative(root, file));
  if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error(`Build output escapes the project: ${file}`);
  }
  return relative;
}

function canonicalRelative(relative: string): boolean {
  return !!relative && !path.isAbsolute(relative) && !path.win32.isAbsolute(relative)
    && !/[\\:\x00-\x1f]/.test(relative)
    && !relative.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part));
}

/** Generated outputs and cache records must never write through filesystem aliases. */
function buildPath(root: string, relative: string): string {
  if (!canonicalRelative(relative)) throw new Error(`Build path escapes the project: ${relative}`);
  let current = root;
  const parts = relative.split('/');
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return path.join(root, relative);
    if (stat.isSymbolicLink()) throw new Error(`Build path uses a symbolic link or junction: ${relative}`);
    if (index < parts.length - 1 && !stat.isDirectory()) throw new Error(`Build parent is not a directory: ${relative}`);
    if (index === parts.length - 1 && (!stat.isFile() || stat.nlink > 1)) {
      throw new Error(`Build target must be a regular file without hard links: ${relative}`);
    }
  }
  return current;
}

function outputForSource(source: string): string {
  return source.replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs').replace(/\.ts$/, '.js');
}

function sourceForOutput(relative: string): string {
  return relative.replace(/\.d\.ts$/, '.ts').replace(/\.mjs$/, '.mts')
    .replace(/\.cjs$/, '.cts').replace(/\.js$/, '.ts');
}

function ownedOutput(project: ProjectName, relative: string): boolean {
  if (!canonicalRelative(relative) || !/\.(?:[cm]?js|d\.ts)$/.test(relative)) return false;
  if (project === 'browser') return /^(?:tools\/|assets\/theme-bootstrap\.|docs\/guides\/prompts\/)/.test(relative);
  return /^(?:scripts\/|eslint\.config\.)/.test(relative)
    && !relative.startsWith('scripts/archive/') && !relative.includes('/vendor/');
}

function readManifest(file: string): BuildManifest | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(value) || !isRecord(value.outputs)
      || !Object.values(value.outputs).every(item => typeof item === 'string')) return;
    const outputs = value.outputs as Record<string, string>;
    const queries = value.queries;
    const cache: BuildRecord | undefined = value.version === 3 && typeof value.fingerprint === 'string'
      && Array.isArray(queries) && queries.length > 0
      && queries.every((query: unknown): query is FilesystemQuery => isRecord(query) && filesystemMethods.some(method => method === query.method)
        && Array.isArray(query.args) && typeof query.args[0] === 'string' && typeof query.value === 'string')
      ? { version: 3, fingerprint: value.fingerprint, queries, outputs } : undefined;
    return { outputs, cache };
  } catch { return; }
}

function filesystemValue(method: FilesystemMethod, value: unknown): string {
  return method === 'readFile' && typeof value === 'string' ? digest(value) : JSON.stringify(value) ?? 'undefined';
}

function probeFilesystem(method: FilesystemMethod, rawArgs: unknown[]): unknown {
  const target = String(rawArgs[0]);
  if (method === 'readFile') {
    try { return fs.readFileSync(target, 'utf8'); } catch { return undefined; }
  }
  if (method === 'fileExists') {
    try { return fs.statSync(target).isFile(); } catch { return false; }
  }
  if (method === 'directoryExists') {
    try { return fs.statSync(target).isDirectory(); } catch { return false; }
  }
  if (method === 'realpath') {
    try { return fs.realpathSync(target); } catch { return target; }
  }
  if (method === 'getDirectories') {
    try {
      return fs.readdirSync(target, { withFileTypes: true })
        .filter(ent => ent.isDirectory())
        .map(ent => ent.name)
        .sort();
    } catch { return []; }
  }
  return undefined;
}

/** Replay the compiler's reads and probes using node:fs directly (no TypeScript import on warm hit). */
function inputsCurrent(queries: FilesystemQuery[], timings?: Timings): boolean {
  try {
    return queries.every(query => filesystemValue(query.method, time(timings, query.method, () => probeFilesystem(query.method, query.args))) === query.value);
  } catch { return false; }
}

function recordingHost(ts: typeof tsTypes, options: tsTypes.CompilerOptions, queries: Map<string, FilesystemQuery>, timings?: Timings): tsTypes.CompilerHost {
  const host = ts.createCompilerHost(options);
  const values = new Map<string, unknown>();
  for (const method of filesystemMethods) {
    const operation = host[method];
    if (!operation) continue;
    Object.assign(host, { [method]: (...args: unknown[]) => {
      const key = JSON.stringify([method, args]);
      if (values.has(key)) return values.get(key);
      const value: unknown = timings ? time(timings, method, () => Reflect.apply(operation, host, args)) : Reflect.apply(operation, host, args);
      values.set(key, value);
      queries.set(key, { method, args, value: filesystemValue(method, value) });
      return value;
    } });
  }
  return host;
}

/** Keep each classic script in its own Program/global scope. Only the compiler's
 * bundled declarations are shared, via its own registry, for this invocation.
 * Files still pass through recordingHost so warm-hit input replay stays exact. */
function shareStandardLibraries(ts: typeof tsTypes, options: tsTypes.CompilerOptions, host: tsTypes.CompilerHost) {
  const directory = path.resolve(path.dirname(ts.getDefaultLibFilePath(options)));
  const registry = ts.createDocumentRegistry(host.useCaseSensitiveFileNames(), host.getCurrentDirectory());
  const snapshots = new Map<string, tsTypes.IScriptSnapshot>();
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (file, language, onError, fresh) => {
    if (fresh || !/^lib(?:\.[a-z0-9-]+)*\.d\.ts$/i.test(path.basename(file)) || path.resolve(path.dirname(file)) !== directory) {
      return original(file, language, onError, fresh);
    }
    let snapshot = snapshots.get(file);
    if (!snapshot) {
      let content: string | undefined;
      try { content = host.readFile(file); }
      catch (error) { onError?.(error instanceof Error ? error.message : String(error)); content = ''; }
      if (content === undefined) return undefined;
      snapshot = ts.ScriptSnapshot.fromString(content);
      snapshots.set(file, snapshot);
    }
    return registry.acquireDocument(file, options, snapshot, '1', ts.ScriptKind.TS, language);
  };
}

/** Fast browser-project fingerprint check that avoids importing TypeScript on a warm cache hit. */
function browserQuickFingerprint(root: string, builderHash: string, dependencyHash: string | null): string {
  const configText = fs.readFileSync(path.join(root, PROJECTS.browser), 'utf8');
  const roots: string[] = [];
  const walk = (dir: string, recursive: boolean) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (recursive && ent.name !== 'node_modules') walk(full, true); }
      else if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) roots.push(posix(full));
    }
  };
  walk(path.join(root, 'tools'), true);
  if (fs.existsSync(path.join(root, 'assets/theme-bootstrap.ts'))) roots.push(posix(path.join(root, 'assets/theme-bootstrap.ts')));
  walk(path.join(root, 'docs/guides/prompts'), false);
  roots.sort();
  return digest(JSON.stringify({ builder: builderHash, config: configText, dependencies: dependencyHash, roots, shareBrowserLibraries }));
}

function cleanupLegacyShadowFiles(root: string): void {
  const legacyRecord = path.join(root, '.cache/typescript-build/node.json');
  const legacyEslint = path.join(root, 'eslint.config.mjs');
  const legacyWorkflow = path.join(root, 'scripts/workflow.js');
  if (!fs.existsSync(legacyRecord) && !fs.existsSync(legacyEslint) && !fs.existsSync(legacyWorkflow)) return;
  if (fs.existsSync(legacyRecord)) fs.unlinkSync(legacyRecord);
  if (fs.existsSync(legacyEslint)) fs.unlinkSync(legacyEslint);
  const walk = (folder: string) => {
    const dir = path.join(root, folder);
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = `${folder}/${ent.name}`;
      if (ent.isDirectory()) {
        if (relative === 'scripts/archive' || relative === 'scripts/maintenance/ui-shots' || ent.name === 'vendor') continue;
        walk(relative);
      } else if (ent.isFile() && /\.(?:[cm]?js|d\.ts)$/.test(ent.name) && !RETAINED_SCRIPT_JS.has(relative)) {
        if (fs.existsSync(path.join(root, sourceForOutput(relative))) || relative === 'scripts/workflow.js') {
          const file = buildPath(root, relative);
          if (fs.existsSync(file)) fs.unlinkSync(file);
        }
      }
    }
  };
  walk('scripts');
}

async function ensureCompatOutputs(root: string, force: boolean, buildKey: string): Promise<BuildResult> {
  let built = 0;
  const total = Object.keys(COMPAT_FORWARDERS).length + STANDALONE_WORKERS.length;
  for (const [relative, content] of Object.entries(COMPAT_FORWARDERS)) {
    const target = buildPath(root, relative);
    if (!force && fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    built++;
  }
  const cacheFile = buildPath(root, '.cache/typescript-build/compat.json');
  let cache: Record<string, { inputSha: string; outputSha: string }> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (isRecord(raw)) cache = raw as typeof cache;
  } catch { /* fresh cache */ }
  let cacheDirty = false;
  for (const worker of STANDALONE_WORKERS) {
    const srcFile = path.join(root, worker.source);
    const outFile = buildPath(root, worker.output);
    const srcText = fs.readFileSync(srcFile, 'utf8');
    const inputSha = digest(JSON.stringify([buildKey, digest(srcText)]));
    const entry = cache[worker.output];
    if (!force && entry?.inputSha === inputSha && fs.existsSync(outFile)
      && digest(fs.readFileSync(outFile)) === entry.outputSha) {
      continue;
    }
    const ts = await loadTypeScript();
    const result = ts.transpileModule(srcText, {
      fileName: srcFile,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        isolatedModules: true,
        sourceMap: false,
      },
    });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    if (!fs.existsSync(outFile) || fs.readFileSync(outFile, 'utf8') !== result.outputText) {
      fs.writeFileSync(outFile, result.outputText, 'utf8');
    }
    cache[worker.output] = { inputSha, outputSha: digest(result.outputText) };
    cacheDirty = true;
    built++;
  }
  if (cacheDirty) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, `${JSON.stringify(cache, null, 2)}\n`);
  }
  return { project: 'compat', sources: total, outputs: total, cached: built === 0 };
}

/** No output is published until every selected project passes type checking. */
async function buildProjects(root: string, options: BuildOptions = {}): Promise<BuildResult[]> {
  root = fs.realpathSync(root);
  const selected: ProjectName[] = options.projects ?? (options.check ? ['node', 'browser'] : ['browser']);
  const pending: Array<{ project: ProjectName; recordFile: string; previous?: BuildManifest;
    record: BuildRecord; contents: Map<string, string> }> = [];
  const results: BuildResult[] = [];
  const lock = path.join(root, 'package-lock.json');
  const compilerPackage = createRequire(import.meta.url).resolve('typescript/package.json');
  const builderHash = digest(JSON.stringify([process.versions.node, digest(fs.readFileSync(compilerPackage)),
    digest(fs.readFileSync(fileURLToPath(import.meta.url)))]));
  const dependencyHash = fs.existsSync(lock) ? digest(fs.readFileSync(lock)) : null;

  for (const project of selected) {
    const recordFile = buildPath(root, `.cache/typescript-build/${project}.json`);
    const previous = readManifest(recordFile);
    const cachedRecord = previous?.cache;
    // Fast warm-hit path for browser project without loading the 9MB TypeScript compiler.
    // A verified manifest guarantees every input and emitted output already passed full typechecking.
    if (project === 'browser' && !options.force && cachedRecord) {
      const quickFingerprint = time(options.timings, 'rootFingerprint', () => browserQuickFingerprint(root, builderHash, dependencyHash));
      if (cachedRecord.fingerprint === quickFingerprint
        && inputsCurrent(cachedRecord.queries, options.timings)
        && Object.entries(cachedRecord.outputs).every(([relative, hash]) => {
          if (!ownedOutput(project, relative)) return false;
          const file = buildPath(root, relative);
          return fs.existsSync(file) && digest(fs.readFileSync(file)) === hash;
        })) {
        const count = Object.keys(cachedRecord.outputs).length;
        results.push({ project, sources: count, outputs: count, cached: true });
        continue;
      }
    }

    const ts = await loadTypeScript();
    const parsed = loadProject(ts, root, project);
    const fingerprint = project === 'browser'
      ? browserQuickFingerprint(root, builderHash, dependencyHash)
      : digest(JSON.stringify({ compiler: ts.version, options: parsed.options, builder: builderHash,
          roots: parsed.fileNames, config: fs.readFileSync(path.join(root, PROJECTS[project]), 'utf8'),
          dependencies: dependencyHash }));
    const expected = new Set(parsed.fileNames.filter(file => !file.endsWith('.d.ts'))
      .flatMap(file => {
        const relative = relativeInside(root, outputForSource(file));
        return parsed.options.declaration ? [relative, relative.replace(/\.js$/, '.d.ts')] : [relative];
      }));

    const groups = project === 'browser' ? parsed.fileNames.map(file => [file]) : [parsed.fileNames];
    const queries = new Map<string, FilesystemQuery>();
    const compilerOptions = { ...parsed.options, noEmit: options.check || project === 'node',
      noEmitOnError: true, sourceMap: false, declarationMap: false, incremental: false };
    const host = recordingHost(ts, compilerOptions, queries, options.timings);
    if (shareBrowserLibraries && project === 'browser' && groups.length > 1) shareStandardLibraries(ts, compilerOptions, host);
    const programs = groups.map(files => time(options.timings, 'createProgram', () => ts.createProgram(files, compilerOptions, host)));
    const contents = new Map<string, string>();
    const ownedSources = new Set(parsed.fileNames.map(file => path.resolve(file)));
    for (const program of programs) {
      const diagnostics = time(options.timings, 'checkProgram', () => ts.getPreEmitDiagnostics(program));
      if (diagnostics.length) throw new Error(formatDiagnostics(ts, diagnostics, root));
      if (options.check || project === 'node') continue;
      const emitted = time(options.timings, 'emitProgram', () => program.emit(undefined, (file, text, _bom, _error, sourceFiles) => {
        if (!sourceFiles?.some(source => ownedSources.has(path.resolve(source.fileName)))) return;
        const relative = relativeInside(root, file);
        if (!ownedOutput(project, relative)) throw new Error(`Unexpected ${project} output: ${relative}`);
        contents.set(relative, text);
      }));
      if (emitted.emitSkipped || emitted.diagnostics.length) {
        throw new Error(formatDiagnostics(ts, emitted.diagnostics, root) || `Emit failed: ${project}`);
      }
    }
    if (!options.check && project === 'browser') {
      if (expected.size !== contents.size || [...expected].some(relative => !contents.has(relative))) {
        throw new Error(`${project}: source/output inventory is incomplete`);
      }
      pending.push({ project, recordFile, previous, contents, record: { version: 3, fingerprint, queries: [...queries.values()],
        outputs: Object.fromEntries([...contents].map(([file, text]) => [file, digest(text)])) } });
    }
    results.push({ project, sources: parsed.fileNames.length, outputs: options.check || project === 'node' ? 0 : contents.size, cached: false });
  }

  for (const item of pending) {
    for (const relative of new Set([...item.contents.keys(), ...Object.keys(item.previous?.outputs || {})])) {
      if (ownedOutput(item.project, relative)) buildPath(root, relative);
    }
  }
  for (const item of pending) {
    for (const [relative, text] of item.contents) {
      const file = buildPath(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      buildPath(root, relative);
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text, 'utf8');
    }
    for (const [relative, hash] of Object.entries(item.previous?.outputs || {})) {
      if (item.contents.has(relative) || !ownedOutput(item.project, relative)
        || fs.existsSync(path.join(root, sourceForOutput(relative)))) continue;
      const file = buildPath(root, relative);
      if (fs.existsSync(file) && digest(fs.readFileSync(file)) === hash) fs.unlinkSync(file);
    }
    fs.mkdirSync(path.dirname(item.recordFile), { recursive: true });
    buildPath(root, relativeInside(root, item.recordFile));
    fs.writeFileSync(item.recordFile, `${JSON.stringify(item.record, null, 2)}\n`);
  }

  if (!options.check && !options.projects) {
    cleanupLegacyShadowFiles(root);
    results.push(await ensureCompatOutputs(root, Boolean(options.force), digest(JSON.stringify([builderHash, dependencyHash]))));
  }

  if (!options.quiet) for (const result of results) {
    console.log(`[typescript] ${result.project}: ${result.sources} sources; ${options.check ? 'checked' : result.cached ? 'current' : `${result.outputs} outputs built`}`);
  }
  return results;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  (async () => {
    const options: BuildOptions = {};
    for (let index = 2; index < process.argv.length; index++) {
      const argument = process.argv[index];
      if (argument === '--timings') options.timings = {};
      else if (argument === '--check') options.check = true;
      else if (argument === '--force') options.force = true;
      else if (argument === '--project') {
        const project = process.argv[++index];
        if (!project || !(project in PROJECTS)) throw new Error('Project must be node or browser');
        (options.projects ||= []).push(project as ProjectName);
      } else if (argument === '--help' || argument === '--plan') {
        console.log('build-node.mts [--check] [--force] [--timings] [--project node|browser]\nCompiles browser-target scripts and runtime compat shims; Node scripts run natively on Node 24+. --check strictly checks both projects without writing.\nProjects: ' + Object.values(PROJECTS).join(', '));
        process.exit(0);
      } else throw new Error(`Unknown argument: ${argument}`);
    }
    try { await buildProjects(defaultRoot, options); }
    finally {
      if (options.timings) console.log('[typescript:timings] ' + JSON.stringify({ version: 1,
        nodeEntryMs: +nodeEntryMs.toFixed(2), nodeElapsedMs: +performance.now().toFixed(2),
        inclusiveTimings: Object.fromEntries(Object.entries(options.timings).map(([key, t]) => [key, { calls: t.calls, ms: +t.ms.toFixed(2) }])) }));
    }
  })().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
