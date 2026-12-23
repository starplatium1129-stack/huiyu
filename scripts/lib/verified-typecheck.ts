#!/usr/bin/env node
/**
 * Verified-input cryptographic pass cache for `vue-tsc` (app) and `tsc` (node).
 *
 * `vue-tsc --noEmit --incremental` re-runs Volar template codegen and TS module
 * resolution on all 2,200+ files (~12–16s) even when zero input files changed.
 * This wrapper fingerprints the exact complete input file set (sorted relative
 * paths + stat-cached SHA-256 content hashes + compiler/lockfile versions) and
 * skips spawning `vue-tsc`/`tsc` ONLY when every single input byte matches the
 * last exit-0 verified run. Any added, removed, renamed, or modified byte
 * triggers the real compiler; `AICS_TYPECHECK_NO_CACHE=1` or `--force` always
 * bypasses the cache.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CACHE_VERSION = 1;

type ProjectKey = 'app' | 'node';

interface CachedFileHash {
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  sha256: string;
}

interface VerifiedCacheFile {
  version: number;
  project: ProjectKey;
  manifestSha256: string;
  fileCount: number;
  files: Record<string, CachedFileHash>;
}

function walkFiltered(
  dir: string,
  match: (rel: string) => boolean,
  skipDir: (rel: string, name: string) => boolean,
  out: string[],
  prefix = '',
): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDir(rel, entry.name)) continue;
      walkFiltered(full, match, skipDir, out, rel);
    } else if (entry.isFile() && match(rel)) {
      out.push(rel);
    }
  }
}

function packageImportsTargets(): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      imports?: Record<string, unknown>;
    };
    const targets: string[] = [];
    for (const value of Object.values(pkg.imports ?? {})) {
      if (typeof value === 'string' && value.startsWith('./')) {
        targets.push(value.slice(2).replaceAll('\\', '/'));
      }
    }
    return targets;
  } catch {
    return [];
  }
}

function collectInputFiles(project: ProjectKey): string[] {
  const files = new Set<string>([
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    project === 'app' ? 'tsconfig.app.json' : 'tsconfig.node.json',
    ...packageImportsTargets(),
  ]);

  const skipCommon = (_rel: string, name: string) =>
    name === 'node_modules' || name === '.git' || name === 'dist' || name === '.cache';

  if (project === 'app') {
    files.add('vite.config.ts');
    files.add('tools/inference/adapter-models.json');
    const srcOut: string[] = [];
    walkFiltered(
      path.join(ROOT, 'src'),
      rel => /\.(?:ts|tsx|mts|d\.ts|vue|json)$/i.test(rel),
      skipCommon,
      srcOut,
      'src',
    );
    for (const f of srcOut) files.add(f);
    const typesOut: string[] = [];
    walkFiltered(
      path.join(ROOT, 'types'),
      rel => /\.(?:ts|d\.ts|json)$/i.test(rel),
      skipCommon,
      typesOut,
      'types',
    );
    for (const f of typesOut) files.add(f);
    // vite.config.ts imports scripts/maintenance/first-screen-deps & scripts/lib/*.mts
    const viteDeps = [
      'scripts/maintenance/first-screen-deps.ts',
      'scripts/lib/route-byte-hints.mts',
      'scripts/lib/studio-browser-catalogs.mts',
    ];
    for (const f of viteDeps) files.add(f);
  } else {
    files.add('eslint.config.mts');
    const scriptsOut: string[] = [];
    walkFiltered(
      path.join(ROOT, 'scripts'),
      rel => /\.(?:ts|mts|json)$/i.test(rel) && !rel.endsWith('.d.ts'),
      (rel, name) => skipCommon(rel, name) || rel === 'scripts/archive' || rel === 'scripts/maintenance/ui-shots',
      scriptsOut,
      'scripts',
    );
    for (const f of scriptsOut) files.add(f);
    const typesOut: string[] = [];
    walkFiltered(
      path.join(ROOT, 'types'),
      rel => /\.(?:ts|d\.ts|json)$/i.test(rel),
      skipCommon,
      typesOut,
      'types',
    );
    for (const f of typesOut) files.add(f);
    // tsconfig.node.json maps @/* -> ./src/*; include src TS/d.ts so cross-imported types invalidate properly.
    const srcOut: string[] = [];
    walkFiltered(
      path.join(ROOT, 'src'),
      rel => /\.(?:ts|tsx|mts|d\.ts|json)$/i.test(rel),
      skipCommon,
      srcOut,
      'src',
    );
    for (const f of srcOut) files.add(f);
  }

  return [...files].filter(rel => fs.existsSync(path.join(ROOT, rel))).sort();
}

function readPackageVersion(pkg: string): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', pkg, 'package.json'), 'utf8')) as {
      version?: string;
    };
    return String(parsed.version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

function loadCache(cachePath: string, project: ProjectKey): VerifiedCacheFile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<VerifiedCacheFile>;
    if (
      raw
      && raw.version === CACHE_VERSION
      && raw.project === project
      && typeof raw.manifestSha256 === 'string'
      && raw.files
      && typeof raw.files === 'object'
    ) {
      return raw as VerifiedCacheFile;
    }
  } catch {
    // Missing or unreadable cache starts cold.
  }
  return null;
}

function saveCacheAtomic(cachePath: string, payload: VerifiedCacheFile): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch {
    // Non-fatal cache write error.
  }
}

function computeManifest(project: ProjectKey, priorFiles: Record<string, CachedFileHash>) {
  const relPaths = collectInputFiles(project);
  const nextFiles: Record<string, CachedFileHash> = Object.create(null);
  const manifest = crypto.createHash('sha256');
  manifest.update(`v=${CACHE_VERSION}\0project=${project}\0node=${process.version}\0ts=${readPackageVersion('typescript')}`);
  if (project === 'app') {
    manifest.update(`\0vue-tsc=${readPackageVersion('vue-tsc')}\0vue-core=${readPackageVersion('@vue/language-core')}`);
  }
  manifest.update('\n');

  for (const rel of relPaths) {
    const abs = path.join(ROOT, rel);
    const stat = fs.statSync(abs, { bigint: true });
    const size = stat.size.toString();
    const mtimeNs = stat.mtimeNs.toString();
    const ctimeNs = stat.ctimeNs.toString();
    const cached = priorFiles[rel];
    let sha256: string;
    if (cached && cached.size === size && cached.mtimeNs === mtimeNs && cached.ctimeNs === ctimeNs) {
      sha256 = cached.sha256;
    } else {
      sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
    nextFiles[rel] = { size, mtimeNs, ctimeNs, sha256 };
    manifest.update(`${rel}\0${size}\0${sha256}\n`);
  }

  return {
    manifestSha256: manifest.digest('hex'),
    fileCount: relPaths.length,
    files: nextFiles,
  };
}

export function runVerifiedTypecheck(project: ProjectKey, options: { force?: boolean; quiet?: boolean } = {}): number {
  const bypass = options.force || process.env.AICS_TYPECHECK_NO_CACHE === '1';
  const cachePath = path.join(ROOT, '.cache', 'typecheck', `${project}-verified-v${CACHE_VERSION}.json`);
  const prior = bypass ? null : loadCache(cachePath, project);
  const before = computeManifest(project, prior?.files ?? {});

  if (!bypass && prior && prior.manifestSha256 === before.manifestSha256) {
    if (!options.quiet) {
      console.log(`[typecheck:${project}] verified cache hit (${before.fileCount} files unchanged)`);
    }
    return 0;
  }

  const bin = project === 'app'
    ? path.join(ROOT, 'node_modules/vue-tsc/bin/vue-tsc.js')
    : path.join(ROOT, 'node_modules/typescript/bin/tsc');
  const tsconfig = project === 'app' ? 'tsconfig.app.json' : 'tsconfig.node.json';

  const result = spawnSync(process.execPath, [bin, '-p', tsconfig, '--noEmit'], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  const status = result.status ?? 1;
  if (status === 0 && !bypass) {
    // Re-check manifest after compiler finishes so concurrent edits during compilation are never stamped as verified.
    const after = computeManifest(project, before.files);
    if (after.manifestSha256 === before.manifestSha256) {
      saveCacheAtomic(cachePath, {
        version: CACHE_VERSION,
        project,
        manifestSha256: after.manifestSha256,
        fileCount: after.fileCount,
        files: after.files,
      });
    }
  }
  return status;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const projectIdx = args.indexOf('--project');
  const project = (projectIdx >= 0 ? args[projectIdx + 1] : args.find(a => a === 'app' || a === 'node')) as ProjectKey | undefined;
  if (project !== 'app' && project !== 'node') {
    console.error('Usage: node scripts/lib/verified-typecheck.ts --project <app|node> [--force] [--quiet]');
    process.exit(2);
  }
  const code = runVerifiedTypecheck(project, {
    force: args.includes('--force'),
    quiet: args.includes('--quiet'),
  });
  process.exit(code);
}
