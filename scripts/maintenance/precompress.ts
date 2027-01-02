
/**
 * scripts/maintenance/precompress.js
 *
 * 构建后预压 dist/ 与 data/ 里的文本资源为 .br / .gz。
 *
 * 为什么不用 compression 中间件就够：那是每个请求现场压一次（CPU 反复做同样的功），
 * 而且只有 gzip。实测 scenes.json gzip 229.7KB → brotli 155.2KB（−32%）。
 * 预压之后服务端只需按 Accept-Encoding 挑一个已存在的文件发出去。
 *
 * 2026-09-05 审计 P2-06：预压中间件按文件名直发，源文件删除/缩小后残留的
 * .br/.gz 会把陈旧内容发给浏览器——常规预压只遍历仍存在的源文件，压不掉孤儿。
 * 现在正常模式成对清理孤儿/陈旧产物；--check 校验存在性 + 解压内容与源一致。
 *
 * 用法: node scripts/maintenance/precompress.js [--check | --fast] [--data-only]
 * 由 npm run build:web:run 在 Vite 构建和包体校验后执行。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import { COMPRESSIBLE, MIN_BYTES, compressAsync, distCompressionCache, verifiedSidecarCache } from '../lib/precompressed-artifacts.ts';

const brotliDecompress = promisify(zlib.brotliDecompress);
const gunzip = promisify(zlib.gunzip);

const ROOT = path.resolve(import.meta.dirname, '..', '..');

// Legacy data shards are read locally as raw JSON by maintenance/build scripts;
// no HTTP route or desktop client serves their precompressed sidecars.
const UNCONSUMED_DATA_SHARD_DIRS = ['blueprints', 'popular', 'scenes', 'references'] as const;

function unconsumedDataShardPrefixes(root: string): string[] {
  return UNCONSUMED_DATA_SHARD_DIRS.map(name => path.join(root, 'data', name) + path.sep);
}

function isUnconsumedDataShard(file: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => file.startsWith(prefix));
}

function walk(dir: string, skipDir?: string): string[] {
  if (dir === skipDir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === path.join(ROOT, 'data') && entry.name.startsWith('.catalog-export-')) return [];
      return walk(full, skipDir);
    }
    return entry.isFile() ? [full] : [];
  });
}

/**
 * 构建产物里剔除 .woff 字体（2026-08-29 产品运营审计 P1）：
 * @fontsource 的 CSS 同时登记 woff2 与 woff 两种格式且 woff2 在前，
 * WebView2/Chromium 与一切 2012 后的浏览器只取 woff2，woff 是纯冗余磁盘占用
 * （实测 304 个 / 8.9MB）。vite 对两种格式的内容哈希不同名，无法按名配对，
 * 所以先把产物 CSS 里的 woff url() 源剥掉，再删除所选前端产物下全部 .woff。
 */
export function purgeWoffFonts(root = ROOT, outputDirectory = 'dist') {
  let cssRewritten = 0;
  let removed = 0;
  let bytes = 0;
  const outputFiles = walk(path.join(root, outputDirectory));
  // 1) 产物 CSS 去掉 woff 源：`,url(x.woff) format("woff")`（woff2 恒在前）
  // 2) 删除前端产物下全部 .woff（woff2 保留）
  for (const file of outputFiles) {
    if (/\.css$/i.test(file)) {
      const src = fs.readFileSync(file, 'utf8');
      if (!/\.woff\)/.test(src)) continue;
      const next = src
        .replace(/,?url\([^)]*\.woff\)\s*format\("woff"\)/g, '')
        .replace(/,?url\([^)]*\.woff\)\s*format\('woff'\)/g, '');
      if (next !== src) {
        fs.writeFileSync(file, next);
        cssRewritten++;
      }
    } else if (/\.woff$/i.test(file)) {
      bytes += fs.statSync(file).size;
      fs.unlinkSync(file);
      removed++;
    }
  }
  if (removed || cssRewritten) {
    console.log(`Purged ${removed} redundant .woff files (${(bytes / 1024 / 1024).toFixed(1)} MB)，重写 ${cssRewritten} 个 CSS——浏览器只取 woff2`);
  }
}

/** 单次读取源文件并并行解压校验 .br/.gz，存在但内容陈旧同样算失效。 */
async function checkFileArtifacts(root: string, file: string): Promise<string[]> {
  const issues: string[] = [];
  const hasBr = fs.existsSync(file + '.br');
  const hasGz = fs.existsSync(file + '.gz');
  if (!hasBr) issues.push(path.relative(root, file));
  if (!hasBr && !hasGz) return issues;
  let raw: Buffer;
  try {
    raw = await fs.promises.readFile(file);
  } catch {
    if (hasBr) issues.push(path.relative(root, file + '.br') + ' (内容与源不一致)');
    if (hasGz) issues.push(path.relative(root, file + '.gz') + ' (内容与源不一致)');
    return issues;
  }
  const options = { maxOutputLength: raw.length };
  const checks = await Promise.all((['.br', '.gz'] as const).map(async ext => {
    const exists = ext === '.br' ? hasBr : hasGz;
    if (!exists) return null;
    const artifact = file + ext;
    try {
      const compressed = await fs.promises.readFile(artifact);
      const data = ext === '.gz'
        ? await gunzip(compressed, options)
        : await brotliDecompress(compressed, options);
      return raw.equals(data) ? null : path.relative(root, artifact) + ' (内容与源不一致)';
    } catch {
      return path.relative(root, artifact) + ' (内容与源不一致)';
    }
  }));
  for (const issue of checks) if (issue) issues.push(issue);
  return issues;
}

/**
 * 孤儿/陈旧预压产物清单：源已删除、低于压缩阈值或不再属于可压类型的 .br/.gz。
 * 只扫 TARGET_DIRS，不越界（审计 2026-09-05 P2-06）。
 */
function listStaleArtifacts(root: string, targetDirs: string[]) {
  const stale: string[] = [];
  const catalogDir = path.join(root, 'data', 'catalog');
  const unconsumedPrefixes = unconsumedDataShardPrefixes(root);
  for (const dir of targetDirs) {
    for (const file of walk(path.join(root, dir), catalogDir)) {
      if (!/\.(?:br|gz)$/i.test(file)) continue;
      if (isUnconsumedDataShard(file, unconsumedPrefixes)) { stale.push(file); continue; }
      const source = file.replace(/\.(?:br|gz)$/i, '');
      if (!fs.existsSync(source)) { stale.push(file); continue; }
      if (!COMPRESSIBLE.test(source) || fs.statSync(source).size < MIN_BYTES) stale.push(file);
    }
  }
  return stale;
}

export async function precompress(root = ROOT, argv = process.argv.slice(2), outputDirectory = 'dist') {
  const checkOnly = argv.includes('--check');
  const fast = !checkOnly && (argv.includes('--fast') || process.env.AICS_PRECOMPRESS_FAST === '1');
  const maxJobs = Math.min(16, Math.max(8, os.availableParallelism()));
  const defaultJobs = Math.min(maxJobs, Math.max(2, os.availableParallelism()));
  const configured = process.env.PRECOMPRESS_JOBS ?? String(defaultJobs);
  const jobs = Number(configured);
  if (!checkOnly && (!/^\d+$/.test(configured) || jobs < 1 || jobs > maxJobs)) {
    throw Error('PRECOMPRESS_JOBS must be an integer from 1 to ' + maxJobs);
  }
  const dataOnly = argv.includes('--data-only');
  const targetDirs = dataOnly ? ['data'] : [outputDirectory, 'data'];
  if (!checkOnly && !dataOnly) purgeWoffFonts(root, outputDirectory);
  let files = 0;
  let reused = 0;
  let rawTotal = 0;
  let brTotal = 0;
  let gzTotal = 0;
  const missing: string[] = [];
  const pending: string[] = [];

  const catalogDir = path.join(root, 'data', 'catalog');
  const unconsumedPrefixes = unconsumedDataShardPrefixes(root);
  const allFiles: string[] = [];
  for (const dir of targetDirs) {
    for (const file of walk(path.join(root, dir), catalogDir)) allFiles.push(file);
  }
  const existingFiles = new Set(allFiles);
  const sourceStats = new Map<string, fs.BigIntStats>();
  const getSourceStat = (file: string) => {
    let stat = sourceStats.get(file);
    if (!stat) {
      stat = fs.statSync(file, { bigint: true });
      sourceStats.set(file, stat);
    }
    return stat;
  };

  if (!checkOnly) {
    const stale: string[] = [];
    for (const file of allFiles) {
      if (!/\.(?:br|gz)$/i.test(file)) continue;
      if (isUnconsumedDataShard(file, unconsumedPrefixes)) { stale.push(file); continue; }
      const source = file.replace(/\.(?:br|gz)$/i, '');
      if (fast && /\.gz$/i.test(file) && COMPRESSIBLE.test(source)) { stale.push(file); continue; }
      if (!existingFiles.has(source)) { stale.push(file); continue; }
      if (!COMPRESSIBLE.test(source) || getSourceStat(source).size < BigInt(MIN_BYTES)) stale.push(file);
    }
    for (const file of stale) {
      fs.unlinkSync(file);
      existingFiles.delete(file);
    }
    if (stale.length) {
      console.log(`Pruned ${stale.length} unused precompress artifacts`);
    }
  }

  for (const file of allFiles) {
    if (isUnconsumedDataShard(file, unconsumedPrefixes)) continue;
    if (!COMPRESSIBLE.test(file)) continue;
    if (/\.(?:br|gz)$/i.test(file)) continue;
    if (getSourceStat(file).size < BigInt(MIN_BYTES)) continue;
    pending.push(file);
  }

  if (checkOnly) {
    // check 模式三类失效全部拦截：源缺 .br、产物内容陈旧、孤儿产物（源已删除/低于阈值）
    const checkJobs = Math.min(16, Math.max(2, os.availableParallelism()), pending.length || 1);
    const perFile: string[][] = new Array(pending.length);
    let checkCursor = 0;
    await Promise.all(Array.from({ length: checkJobs }, async () => {
      while (checkCursor < pending.length) {
        const index = checkCursor++;
        perFile[index] = await checkFileArtifacts(root, pending[index]);
      }
    }));
    for (const issues of perFile) if (issues) missing.push(...issues);
    const stale = listStaleArtifacts(root, targetDirs);
    if (missing.length || stale.length) {
      if (missing.length) {
        console.error('预压产物缺失或内容陈旧（跑 npm run precompress 重建并清理孤儿）:');
        missing.slice(0, 10).forEach(f => console.error('  - ' + f));
      }
      if (stale.length) {
        console.error('孤儿/陈旧预压产物（源已删除或低于阈值，跑 npm run precompress 清理）:');
        stale.slice(0, 10).forEach(f => console.error('  - ' + path.relative(root, f)));
      }
      return 1;
    }
    console.log('预压产物完整。');
    return 0;
  }

  const dist = path.join(root, outputDirectory) + path.sep;
  const isTransientStageDir = /(?:^|[/\\])ui-stage-[^/\\]+(?:[/\\]|$)/.test(outputDirectory);
  const cache = fast || dataOnly ? undefined : distCompressionCache(root);
  const verified = fast ? undefined : verifiedSidecarCache(root);
  const encodeQueue: string[] = [];
  if (verified) {
    // Concurrently verify stat stamps before invoking CPU-bound encoders.
    const statJobs = Math.min(16, pending.length || 1);
    let statCursor = 0;
    await Promise.all(Array.from({ length: statJobs }, async () => {
      while (statCursor < pending.length) {
        const file = pending[statCursor++];
        const fastReused = !(isTransientStageDir && file.startsWith(dist))
          && existingFiles.has(file + '.br') && existingFiles.has(file + '.gz')
          ? await verified.tryReuseAsync(file, sourceStats.get(file))
          : null;
        if (fastReused) {
          reused++;
          files++;
          rawTotal += fastReused.raw;
          brTotal += fastReused.brotli;
          gzTotal += fastReused.gzip;
        } else {
          encodeQueue.push(file);
        }
      }
    }));
  } else {
    encodeQueue.push(...pending);
  }
  let cursor = 0, failed = false;
  async function worker() {
    while (cursor < encodeQueue.length && !failed) {
      try {
        const file = encodeQueue[cursor++];
        const inDist = file.startsWith(dist);
        const fileVerified = (isTransientStageDir && inDist) ? undefined : verified;
        const result = await compressAsync(file, fast, inDist ? cache : undefined, fileVerified, true);
        if (!result) continue;
        if (result.reused) reused++;
        files++; rawTotal += result.raw; brTotal += result.brotli; gzTotal += result.gzip;
      } catch (error) { failed = true; throw error; }
    }
  }
  // Await active writes even on failure; no background mutation after the CLI returns.
  const completed = await Promise.allSettled(Array.from({ length: Math.min(jobs, encodeQueue.length) }, worker));
  for (const result of completed) if (result.status === 'rejected') throw result.reason;

  cache?.commit();
  verified?.commit();
  const kb = (n: number) => (n / 1024).toFixed(1) + ' KB';
  const encoding = fast ? kb(brTotal) + ' brotli (desktop-local)' :
    kb(gzTotal) + ' gzip → ' + kb(brTotal) + ' brotli';
  console.log('Precompressed ' + files + ' files: ' + kb(rawTotal) + ' raw → ' + encoding);
  console.log(`Precompression reused ${reused} verified artifacts; encoded ${files - reused} files.`);
  return 0;
}

if (import.meta.main) {
  precompress().then(code => { process.exitCode = code; }).catch(error => { console.error(error); process.exitCode = 1; });
}
