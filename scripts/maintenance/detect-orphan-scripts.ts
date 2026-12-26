#!/usr/bin/env node

/**
 * 孤儿维护脚本探测器（2026-08-31 七维审计 P2「16 孤儿脚本归档」前置检测）。
 *
 * 判定：scripts/maintenance/ 下某脚本若其 basename 在全库（排除 archive /
 * node_modules / 自身 / 各类构建产物与运行时目录）零引用，则视为孤儿候选。
 *
 * 用法：
 *   node scripts/maintenance/detect-orphan-scripts.js            # 列孤儿候选
 *   node scripts/maintenance/detect-orphan-scripts.js --json     # 机器可读
 *   node scripts/maintenance/detect-orphan-scripts.js --check    # 有候选则失败
 *
 * 注意：本脚本只读，不移动/不删除任何文件。归档须人工复核后单独执行
 * （git mv 到 scripts/archive/，该目录已 .gitignore）。
 *
 * 局限：basename 子串匹配可能误判——同名前缀（如 build-scenes.js 与
 * build-scenes-extra.js）会互相命中。本探测额外做「整名」精确比对兜底：
 * 仅当 basename 作为独立 token（被 / " ' = 空格 等分隔）出现才算引用。
 */

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const MAINT = path.join(ROOT, 'scripts', 'maintenance');

// 扫描语料时跳过这些目录（构建产物 / 运行时 / 依赖 / 归档区本身）
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'runtime', 'test-results', 'coverage',
  'archive', '.workbuddy', '.npm-cache', '.review-shots', '__pycache__',
  'target', 'gen', 'resources', 'binaries', 'web', // desktop-tauri 子产物
]);

// 只扫这些根级子树 + 根级配置文件（覆盖所有可能引用维护脚本的地方）
const SCAN_ROOTS = ['scripts', 'src', 'docs', 'tests', '.github', 'desktop-tauri', 'poc', 'tools', 'css', 'plans'];
const SCAN_ROOT_FILES = new Set(['package.json', 'package-lock.json', 'eslint.config.mts', 'start.ps1', 'deploy-desktop.bat', 'control.bat', 'README.md', 'README_zh.md', 'README_ja.md', 'AGENTS.md', 'DESIGN.md', 'STARTUP.md']);

function isGenerated(file: string): boolean {
  const source = file.replace(/\.d\.ts$/, '.ts').replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts').replace(/\.js$/, '.ts');
  return source !== file && fs.existsSync(source);
}

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.avif',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp4', '.webm', '.mp3', '.wav', '.ogg', '.flac',
  '.zip', '.7z', '.gz', '.br', '.tar', '.xz',
  '.exe', '.dll', '.pdb', '.lib', '.node', '.wasm', '.moc3', '.sqlite', '.sqlite3', '.db', '.bin', '.onnx', '.safetensors',
]);

function walk(dir: string, out: string[]) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const names = new Set<string>();
  for (const ent of entries) if (ent.isFile()) names.add(ent.name);
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walk(path.join(dir, ent.name), out);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) continue;
      const sourceName = ent.name.replace(/\.d\.ts$/, '.ts').replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts').replace(/\.js$/, '.ts');
      if (sourceName !== ent.name && names.has(sourceName)) continue;
      out.push(path.join(dir, ent.name));
    }
  }
}

function collectCorpus() {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) {
    walk(path.join(ROOT, root), files);
  }
  // 根级单文件
  for (const f of SCAN_ROOT_FILES) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) files.push(p);
  }
  return files;
}

function readText(file: string) {
  // 跳过大文件（lock 文件等），避免无意义开销
  try {
    const st = fs.statSync(file);
    if (st.size > 2 * 1024 * 1024) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

const TOKEN_SPLIT_RE = /[/"'` \t\n\r=,;()|]+/;

function main() {
  const asJson = process.argv.includes('--json');
  const scripts = fs.readdirSync(MAINT, { withFileTypes: true })
    .filter(ent => ent.isFile() && /\.(?:[cm]?[jt]s|ps1|py)$/.test(ent.name) && !isGenerated(path.join(MAINT, ent.name)))
    .map(ent => ent.name)
    .sort();

  // Build inverted map: target token (basename / runtimeName / stem) -> list of scripts.
  // Single pass over each corpus file turns O(S * C * L) into O(C * L) with identical token-boundary semantics.
  const tokenToScripts = new Map<string, string[]>();
  const selfPaths = new Map<string, string>();
  const addToken = (token: string, script: string) => {
    let list = tokenToScripts.get(token);
    if (!list) { list = []; tokenToScripts.set(token, list); }
    if (!list.includes(script)) list.push(script);
  };
  for (const name of scripts) {
    selfPaths.set(name, path.join(MAINT, name));
    const stem = name.replace(/\.(?:[cm]?[jt]s|ps1|py)$/i, '');
    const runtimeName = name.replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs').replace(/\.ts$/, '.js');
    addToken(name, name);
    addToken(runtimeName, name);
    addToken(stem, name);
  }

  const corpusFiles = collectCorpus();
  const referenced = new Set<string>();
  let corpusCount = 0;
  for (const f of corpusFiles) {
    const content = readText(f);
    if (content == null) continue;
    corpusCount++;
    if (referenced.size === scripts.length) continue;
    const tokens = content.split(TOKEN_SPLIT_RE);
    for (let i = 0; i < tokens.length; i++) {
      const matched = tokenToScripts.get(tokens[i]!);
      if (!matched) continue;
      for (let j = 0; j < matched.length; j++) {
        const script = matched[j]!;
        if (!referenced.has(script) && f !== selfPaths.get(script)) {
          referenced.add(script);
        }
      }
    }
  }

  const orphans: Array<{ name: string }> = [];
  for (const name of scripts) {
    if (!referenced.has(name)) orphans.push({ name });
  }
  const referencedCount = referenced.size;

  if (asJson) {
    console.log(JSON.stringify({ orphanCount: orphans.length, orphans, referencedCount, total: scripts.length }, null, 2));
    if (process.argv.includes('--check') && orphans.length) process.exitCode = 1;
    return;
  }

  console.log(`[detect-orphan-scripts] 扫描 ${scripts.length} 个 maintenance 脚本，语料 ${corpusCount} 文件`);
  console.log(`孤儿候选（零引用）：${orphans.length} 个`);
  if (orphans.length) {
    for (const o of orphans) console.log(`  - ${o.name}`);
  }
  console.log(`\n被引用：${referencedCount} 个`);
  // 仅打印孤儿详情 + 已引用计数；已引用清单太长默认不展开
  console.log(`\n孤儿归档前请人工复核：确认无手动用途后 git mv <file> scripts/archive/（已 .gitignore）`);
  if (process.argv.includes('--check') && orphans.length) process.exitCode = 1;
}

main();
