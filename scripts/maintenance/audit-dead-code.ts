#!/usr/bin/env node
/**
 * 零依赖死代码与孤儿文件扫描器（面向 AI 开发：防止智能体复制死代码、持续收紧模块边界）。
 * 1. 扫描 src/ 下的不可达文件（从根 *.html / vite.config.ts / scripts / tools 出发）
 * 2. 基于 TypeScript AST 扫描 src/ 下所有 .ts 中全仓零引用的死导出符号（100% 死代码）
 * 3. 统计仅单文件内部使用的冗余 export（供收紧深模块边界参考）
 *
 * 用法：
 *   node scripts/maintenance/audit-dead-code.ts [--json] [--check] [--fix-exports]
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type tsType from 'typescript';

const require = createRequire(import.meta.url);
let _ts: typeof tsType | undefined;
const loadTs = (): typeof tsType => (_ts ??= require('typescript') as typeof tsType);

const ROOT = path.resolve(import.meta.dirname, '../..');
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.vue', '.css', '.json'];
const CACHE_VERSION = 1;
const DEFAULT_CACHE_REL = '.cache/audit-dead-code.json';

interface CachedExport {
  name: string;
  line: number;
  kind: string;
  lines: number;
}

interface CachedFileSummary {
  size: string;
  mtimeNs: string;
  lines: number;
  specifiers?: string[];
  idCounts?: Record<string, number>;
  exports?: CachedExport[];
}

interface DeadCodeCache {
  version: number;
  scriptSha256: string;
  entries: Record<string, CachedFileSummary>;
}

let cachedScriptSha256: string | undefined;
function getScriptSha256(): string {
  if (!cachedScriptSha256) {
    cachedScriptSha256 = createHash('sha256').update(fs.readFileSync(import.meta.filename)).digest('hex');
  }
  return cachedScriptSha256;
}

function loadCache(cachePath: string, scriptSha256: string): { entries: Record<string, CachedFileSummary>; loaded: boolean } {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<DeadCodeCache>;
    if (
      raw
      && raw.version === CACHE_VERSION
      && raw.scriptSha256 === scriptSha256
      && raw.entries
      && typeof raw.entries === 'object'
      && !Array.isArray(raw.entries)
    ) {
      return { entries: raw.entries as Record<string, CachedFileSummary>, loaded: true };
    }
  } catch {
    // Missing, unreadable, or corrupt cache starts cold.
  }
  return { entries: Object.create(null) as Record<string, CachedFileSummary>, loaded: false };
}

function saveCache(cachePath: string, scriptSha256: string, entries: Record<string, CachedFileSummary>): void {
  const tmp = `${cachePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, scriptSha256, entries }), 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === 'archive') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function toPosix(root: string, p: string): string {
  return path.relative(root, p).replaceAll('\\', '/');
}

function extractSpecifiers(content: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /import\.meta\.glob\(\s*['"]([^'"]+)['"]/g,
    /@import\s+(?:url\()?['"]([^'"]+)['"]\)?/g,
    /(?:src|href)=['"]([^'"]+\.(?:ts|tsx|mts|js|mjs|vue|css))['"]/g,
    /new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
  }
  return [...specs];
}

function resolveImport(root: string, srcDir: string, fromFile: string, spec: string, knownFiles?: ReadonlySet<string>): string | null {
  const clean = spec.split('?')[0].split('#')[0];
  let base: string;
  if (clean.startsWith('@/')) {
    base = path.join(srcDir, clean.slice(2));
  } else if (clean.startsWith('/src/')) {
    base = path.join(root, clean.slice(1));
  } else if (clean.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), clean);
  } else {
    return null;
  }

  const resolvedBase = path.resolve(base);
  if (knownFiles) {
    if (knownFiles.has(resolvedBase)) return resolvedBase;
    for (const ext of EXTENSIONS) {
      const c = resolvedBase + ext;
      if (knownFiles.has(c)) return c;
    }
    for (const ext of EXTENSIONS) {
      const c = path.join(resolvedBase, 'index' + ext);
      if (knownFiles.has(c)) return c;
    }
    return null;
  }

  const candidates = [resolvedBase];
  for (const ext of EXTENSIONS) candidates.push(resolvedBase + ext);
  for (const ext of EXTENSIONS) candidates.push(path.join(resolvedBase, 'index' + ext));

  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function findEntrypoints(root: string, srcDir: string): string[] {
  const entries = new Set<string>();
  for (const name of fs.readdirSync(root)) {
    if (name.endsWith('.html')) entries.add(path.resolve(root, name));
  }
  for (const rel of ['vite.config.ts', 'src/main.ts', 'src/vite-env.d.ts']) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) entries.add(path.resolve(full));
  }
  for (const dir of ['scripts', 'tools']) {
    for (const f of walk(path.join(root, dir))) {
      if (/\.(?:[cm]?[jt]s|vue|html)$/.test(f)) entries.add(path.resolve(f));
    }
  }
  for (const f of walk(srcDir)) {
    if (/\.d\.ts$|\.test\.[cm]?[jt]s$/.test(f)) entries.add(path.resolve(f));
  }
  return [...entries];
}

interface DeadExport {
  file: string;
  line: number;
  kind: string;
  name: string;
  lines: number;
}

function tokenizeIdentifiers(text: string): Record<string, number> {
  const counts = Object.create(null) as Record<string, number>;
  const idRe = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(text)) !== null) {
    const id = m[0];
    counts[id] = (counts[id] || 0) + 1;
  }
  return counts;
}

function extractFileExports(filePath: string, text: string): CachedExport[] {
  if (!text.includes('export')) return [];
  const ts = loadTs();
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, false);
  const exports: CachedExport[] = [];
  const record = (name: string, node: tsType.Node, kind: string) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    exports.push({ name, line: start, kind, lines: end - start + 1 });
  };
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    if (!mods || !mods.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (
      (ts.isFunctionDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isEnumDeclaration(stmt))
      && stmt.name
    ) {
      record(stmt.name.text, stmt, ts.SyntaxKind[stmt.kind]);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) record(decl.name.text, stmt, 'Variable');
      }
    }
  }
  return exports;
}

export interface AnalyzeOptions {
  root?: string;
  cachePath?: string | null;
}

export function analyze(options: AnalyzeOptions = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const srcDir = path.join(root, 'src');
  const cachePath = options.cachePath === null
    ? null
    : path.resolve(options.cachePath ?? path.join(root, DEFAULT_CACHE_REL));
  const scriptSha256 = cachePath ? getScriptSha256() : '';
  const loadedCache = cachePath ? loadCache(cachePath, scriptSha256) : { entries: Object.create(null) as Record<string, CachedFileSummary>, loaded: false };
  const cacheEntries = loadedCache.entries;
  const nextEntries = Object.create(null) as Record<string, CachedFileSummary>;
  const statMemo = new Map<string, { size: string; mtimeNs: string } | null>();
  const textMemo = new Map<string, string | null>();
  let cacheDirty = !loadedCache.loaded;

  const getStat = (absFile: string) => {
    if (statMemo.has(absFile)) return statMemo.get(absFile)!;
    try {
      const st = fs.statSync(absFile, { bigint: true });
      const val = st.isFile() ? { size: String(st.size), mtimeNs: String(st.mtimeNs) } : null;
      statMemo.set(absFile, val);
      return val;
    } catch {
      statMemo.set(absFile, null);
      return null;
    }
  };

  const getText = (absFile: string): string | null => {
    if (textMemo.has(absFile)) return textMemo.get(absFile)!;
    try {
      const text = fs.readFileSync(absFile, 'utf8');
      textMemo.set(absFile, text);
      return text;
    } catch {
      textMemo.set(absFile, null);
      return null;
    }
  };

  const getSummary = (
    absFile: string,
    need: { specifiers?: boolean; idCounts?: boolean; exports?: boolean },
  ): CachedFileSummary | null => {
    const st = getStat(absFile);
    if (!st) return null;
    const rel = toPosix(root, absFile);
    let summary = nextEntries[rel];
    if (!summary) {
      const existing = Object.hasOwn(cacheEntries, rel) ? cacheEntries[rel] : undefined;
      if (existing && existing.size === st.size && existing.mtimeNs === st.mtimeNs) {
        summary = existing;
      } else {
        const text = getText(absFile);
        if (text === null) return null;
        summary = { size: st.size, mtimeNs: st.mtimeNs, lines: text.split(/\r?\n/).length };
        cacheDirty = true;
      }
      nextEntries[rel] = summary;
    }
    const needsText = (need.specifiers && summary.specifiers === undefined)
      || (need.idCounts && summary.idCounts === undefined)
      || (need.exports && summary.exports === undefined);
    if (needsText) {
      const text = getText(absFile);
      if (text === null) return null;
      if (need.specifiers && summary.specifiers === undefined) {
        summary.specifiers = extractSpecifiers(text);
        cacheDirty = true;
      }
      if (need.idCounts && summary.idCounts === undefined) {
        summary.idCounts = tokenizeIdentifiers(text);
        cacheDirty = true;
      }
      if (need.exports && summary.exports === undefined) {
        summary.exports = extractFileExports(absFile, text);
        cacheDirty = true;
      }
    }
    return summary;
  };

  const walkedSrc = walk(srcDir).map(f => path.resolve(f));
  const allSrcFiles = walkedSrc.filter(f => /\.(?:ts|tsx|mts|js|mjs|vue|css)$/.test(f));
  const knownFiles = new Set<string>(walkedSrc);
  for (const dir of ['scripts', 'tools', 'types', 'data']) {
    for (const f of walk(path.join(root, dir))) knownFiles.add(path.resolve(f));
  }
  for (const name of fs.readdirSync(root)) {
    const full = path.resolve(root, name);
    try { if (fs.statSync(full).isFile()) knownFiles.add(full); } catch { /* ignore */ }
  }

  const visited = new Set<string>();
  const queue = findEntrypoints(root, srcDir);
  const bareImports = new Set<string>();

  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const summary = getSummary(cur, { specifiers: true });
    if (!summary?.specifiers) continue;
    for (const spec of summary.specifiers) {
      if (spec.includes('*')) {
        const prefix = spec.split('*')[0];
        const baseDir = prefix.startsWith('@/')
          ? path.join(srcDir, prefix.slice(2))
          : path.resolve(path.dirname(cur), prefix);
        for (const f of walk(baseDir)) {
          if (!visited.has(path.resolve(f))) queue.push(path.resolve(f));
        }
        continue;
      }
      const resolved = resolveImport(root, srcDir, cur, spec, knownFiles);
      if (resolved) {
        if (!visited.has(resolved)) queue.push(resolved);
      } else if (!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('node:') && !spec.startsWith('http')) {
        const parts = spec.split('/');
        bareImports.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
      }
    }
  }

  const deadFiles = allSrcFiles
    .filter(f => !visited.has(f))
    .map(f => ({
      file: toPosix(root, f),
      lines: getSummary(f, {})?.lines ?? 0,
    }))
    .sort((a, b) => b.lines - a.lines);

  const corpusFiles = [
    ...walkedSrc,
    ...walk(path.join(root, 'scripts')),
    ...walk(path.join(root, 'tools')),
    ...walk(path.join(root, 'types')),
  ].filter(f => /\.(?:ts|tsx|mts|vue|js|mjs)$/.test(f));

  const idCount = new Map<string, number>();
  const idFiles = new Map<string, Set<string>>();
  for (const raw of corpusFiles) {
    const f = path.resolve(raw);
    const summary = getSummary(f, { idCounts: true });
    if (!summary?.idCounts) continue;
    for (const [id, count] of Object.entries(summary.idCounts)) {
      idCount.set(id, (idCount.get(id) || 0) + count);
      let set = idFiles.get(id);
      if (!set) {
        set = new Set();
        idFiles.set(id, set);
      }
      set.add(f);
    }
  }

  const srcTsFiles = allSrcFiles.filter(f => f.endsWith('.ts'));
  const deadExports: DeadExport[] = [];
  let internalOnlyExports = 0;

  for (const f of srcTsFiles) {
    if (f.endsWith('.d.ts') || f.endsWith('.test.ts')) continue;
    const summary = getSummary(f, { exports: true });
    if (!summary?.exports?.length) continue;
    for (const exp of summary.exports) {
      const count = idCount.get(exp.name) || 0;
      const files = idFiles.get(exp.name);
      if (count === 1) {
        deadExports.push({ file: toPosix(root, f), line: exp.line, kind: exp.kind, name: exp.name, lines: exp.lines });
      } else if (files && files.size === 1 && files.has(f)) {
        internalOnlyExports++;
      }
    }
  }
  deadExports.sort((a, b) => b.lines - a.lines);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    overrides?: Record<string, unknown>;
  };
  const overrideDeps = new Set(Object.keys(pkg.overrides || {}));
  const unusedDeps = Object.keys(pkg.dependencies || {}).filter(
    dep => !bareImports.has(dep) && !overrideDeps.has(dep),
  );

  if (cachePath) {
    if (!cacheDirty && Object.keys(nextEntries).length !== Object.keys(cacheEntries).length) {
      cacheDirty = true;
    }
    if (cacheDirty) saveCache(cachePath, scriptSha256, nextEntries);
  }

  return {
    totalSrcFiles: allSrcFiles.length,
    reachableSrcFiles: allSrcFiles.length - deadFiles.length,
    deadFiles,
    deadLines: deadFiles.reduce((s, d) => s + d.lines, 0),
    deadExports,
    internalOnlyExports,
    unusedDeps,
  };
}

function fixInternalExports(srcTsFiles: string[]) {
  const ts = loadTs();
  const corpusFiles = [
    ...walk(path.join(ROOT, 'src')),
    ...walk(path.join(ROOT, 'scripts')),
    ...walk(path.join(ROOT, 'tools')),
    ...walk(path.join(ROOT, 'types')),
  ].filter(f => /\.(?:ts|tsx|mts|vue|js|mjs)$/.test(f));

  const corpus = new Map<string, string>();
  const idFiles = new Map<string, Set<string>>();
  const starTargetBasenames = new Set<string>();
  const idRe = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
  const starRe = /(?:export|import)\s+\*\s+(?:as\s+\w+\s+)?from\s+['"]([^'"]+)['"]/g;

  for (const raw of corpusFiles) {
    const f = path.resolve(raw);
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    corpus.set(f, text);
    let sm: RegExpExecArray | null;
    while ((sm = starRe.exec(text)) !== null) {
      starTargetBasenames.add(path.basename(sm[1]).replace(/\.[cm]?[jt]s$/, ''));
    }
    const seen = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = idRe.exec(text)) !== null) seen.add(m[0]);
    for (const id of seen) {
      let set = idFiles.get(id);
      if (!set) {
        set = new Set();
        idFiles.set(id, set);
      }
      set.add(f);
    }
  }

  let filesEdited = 0;
  let exportsRemoved = 0;
  let skippedStar = 0;

  for (const f of srcTsFiles) {
    if (f.endsWith('.d.ts') || f.endsWith('.test.ts')) continue;
    const base = path.basename(f, '.ts');
    if (starTargetBasenames.has(base)) {
      skippedStar++;
      continue;
    }
    const text = corpus.get(f);
    if (!text) continue;
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, true);
    const edits: Array<{ start: number; end: number }> = [];

    for (const stmt of sf.statements) {
      const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
      if (!mods) continue;
      const exportMod = mods.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exportMod) continue;
      if (mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword || m.kind === ts.SyntaxKind.DeclareKeyword)) continue;

      let names: string[] = [];
      if (
        (ts.isFunctionDeclaration(stmt)
          || ts.isClassDeclaration(stmt)
          || ts.isInterfaceDeclaration(stmt)
          || ts.isTypeAliasDeclaration(stmt)
          || ts.isEnumDeclaration(stmt))
        && stmt.name
      ) {
        names = [stmt.name.text];
      } else if (ts.isVariableStatement(stmt)) {
        const decls = stmt.declarationList.declarations;
        if (decls.every(d => ts.isIdentifier(d.name))) {
          names = decls.map(d => (d.name as tsType.Identifier).text);
        }
      }
      if (!names.length) continue;

      const allInternal = names.every(n => {
        const files = idFiles.get(n);
        return Boolean(files && files.size === 1 && files.has(f));
      });
      if (!allInternal) continue;

      const start = exportMod.getStart(sf);
      let end = exportMod.getEnd();
      while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end++;
      edits.push({ start, end });
    }

    if (edits.length > 0) {
      edits.sort((a, b) => b.start - a.start);
      let next = text;
      for (const e of edits) {
        next = next.slice(0, e.start) + next.slice(e.end);
      }
      fs.writeFileSync(f, next, 'utf8');
      filesEdited++;
      exportsRemoved += edits.length;
    }
  }

  return { filesEdited, exportsRemoved, skippedStar };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const check = args.includes('--check');
  const fixExports = args.includes('--fix-exports');

  if (fixExports) {
    fs.rmSync(path.join(ROOT, DEFAULT_CACHE_REL), { force: true });
    const srcTsFiles = walk(path.join(ROOT, 'src')).filter(f => f.endsWith('.ts')).map(f => path.resolve(f));
    const result = fixInternalExports(srcTsFiles);
    fs.rmSync(path.join(ROOT, DEFAULT_CACHE_REL), { force: true });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else {
      console.log(`[audit:dead-code] AST 收紧完成：修改 ${result.filesEdited} 个文件，移除 ${result.exportsRemoved} 个单文件冗余 export（安全跳过星号重导出目标 ${result.skippedStar} 个）`);
    }
    return;
  }
  const report = analyze();
  const ok = report.deadFiles.length === 0 && report.deadExports.length === 0;

  if (asJson) {
    console.log(JSON.stringify({ ok, ...report }, null, 2));
  } else {
    console.log(
      `[audit:dead-code] src/ ${report.totalSrcFiles} 文件：死文件 ${report.deadFiles.length} 个，死导出 ${report.deadExports.length} 个，单文件冗余导出 ${report.internalOnlyExports} 个`,
    );
    for (const d of report.deadFiles.slice(0, 20)) {
      console.log(`  [dead-file] ${d.file} (${d.lines} 行)`);
    }
    for (const s of report.deadExports.slice(0, 20)) {
      console.log(`  [dead-export] ${s.file}:${s.line} ${s.kind} ${s.name} (${s.lines} 行)`);
    }
    if (report.unusedDeps.length) {
      console.log(`[audit:dead-code] 疑似未直接 import 的 dependencies（${report.unusedDeps.length} 个）：${report.unusedDeps.join(', ')}`);
    }
  }
  if (check && !ok) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main();
}
