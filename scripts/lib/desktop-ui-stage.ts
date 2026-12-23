import fs from 'node:fs';
import path from 'node:path';
import { LocalResourceStage } from './desktop-local-resource-stage.ts';
import { uiOwnership, saveUiOwnership, type UiOutput } from './desktop-output-ownership.ts';
import * as safe from './delivery-paths.ts';

/** Vite may empty only the fresh candidate, never the live web tree. Select
 * complete output bytes (including .vite, public assets and compression pairs)
 * after post-processing. The build receipt/ownership data stays outside both UIs. */
export async function stageUiOutput(root: string, output: UiOutput, build: (directory: string) => Promise<void>) {
  if (output !== 'dist' && output !== 'desktop-tauri/web') throw Error('未知的桌面前端产物');
  root = safe.rootPath(root);
  const outputDir = safe.resolveSafe(root, output, true);
  const cache = safe.resolveSafe(root, 'runtime/desktop-build-cache', true);
  fs.mkdirSync(cache, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(cache, 'ui-stage-'));
  const candidate = path.join(scratch, 'output');
  let publishing: LocalResourceStage | undefined;
  try {
    fs.mkdirSync(candidate);
    await build(candidate);
    const entryCandidates = output === 'desktop-tauri/web' && process.env.AICS_BUNDLED_UI_VERIFIED !== '1'
      ? ['resource-assistant.html', 'index.html']
      : ['index.html'];
    const hasEntry = entryCandidates.some(name => {
      const entry = safe.fileEntry(candidate, name);
      return entry.status === 'file' && entry.bytes > 0;
    });
    if (!hasEntry) throw Error('Desktop bundled UI was not built: ' + output);
    const start = performance.now();
    const hashCacheFile = path.join(cache, `ui-stage-hashes-${output.replaceAll('/', '-')}.json`);
    const result = await safe.withLocalFileHashes(async () => {
      const previous = uiOwnership(root, output);
      fs.mkdirSync(outputDir, { recursive: true });
      const sync = publishing = new LocalResourceStage(root, outputDir, scratch, undefined, undefined, previous.files, previous.fallback);
      const stagedDirs: string[] = [];
      const stagedFiles: Array<{ rel: string; file: string; target: string }> = [];
      function collect(directory: string, into: string, prefix = '') {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name), target = path.join(into, entry.name);
          const relName = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) { stagedDirs.push(target); collect(file, target, relName); }
          else if (entry.isFile()) stagedFiles.push({ rel: relName, file, target });
          else throw Error('非普通文件不能进入桌面 UI：' + file);
        }
      }
      collect(candidate, outputDir);
      const identities = await safe.fileEntriesParallel(candidate, stagedFiles.map(item => item.rel));
      for (const dir of stagedDirs) sync.directory(dir);
      for (let i = 0; i < stagedFiles.length; i++) {
        const identity = identities[i];
        if (!identity || identity.status !== 'file') {
          throw Error('Cannot stage resource ' + stagedFiles[i].rel + ': ' + (identity?.message ?? 'unknown'));
        }
        sync.takeGenerated(stagedFiles[i].file, stagedFiles[i].target, identity);
      }
      const inventory = sync.inventory();
      return sync.publish(() => saveUiOwnership(root, output, inventory));
    }, { buildProfile: 'desktop-local', cacheFile: hashCacheFile });
    return { ...result, elapsedMs: Math.round(performance.now() - start) };
  } finally {
    if (!publishing?.requiresRecovery) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function syncSummary(label: string, skipped: number, written: number, removed: number, elapsedMs: number) {
  return `[desktop:sync] ${label}：跳过 ${skipped} / 更新 ${written} / 删除 ${removed} 个文件，耗时 ${elapsedMs} ms`;
}
