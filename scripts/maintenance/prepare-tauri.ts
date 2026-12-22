import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { timeDesktopBuild, type DesktopBuildProfile } from '../lib/desktop-build-environment.ts';
import { precompress, purgeWoffFonts } from './precompress.ts';
import { stageUiOutput, syncSummary } from '../lib/desktop-ui-stage.ts';
import { errorStack } from '../lib/runtime-errors.ts';
import type { Snapshot } from '../lib/delivery-core.ts';
import { withWorkspaceLock } from '../lib/workspace-lock.ts';
import { stageResources, resolveNpmInvocation } from './desktop-stage-resources.ts';
const ROOT = path.resolve(import.meta.dirname, '../..');

type PrepareOptions = {
  root?: string;
  buildProfile?: DesktopBuildProfile;
  source?: Snapshot;
  buildWeb?: boolean;
  direct?: boolean;
  reuseUi?: Snapshot;
  uiVerificationMs?: number;
  refreshDataSidecars?: boolean;
  /** Optional hook run once web UI outputs are built, overlapping with Rust runtime compilation. */
  onUiReady?: () => Promise<void> | void;
};

/** Parallel children report one phase at a time to keep the deploy log readable. */
function runBuildTool(executable: string, args: string[], cwd: string, buffered: boolean, env = process.env) {
  if (!buffered) {
    execFileSync(executable, args, { cwd, env, stdio: 'inherit', windowsHide: true });
    return;
  }
  return new Promise<void>((resolve, reject) => {
    execFile(executable, args, { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      if (error) reject(error);
      else resolve();
    });
  });
}

async function prepareTauri(options: PrepareOptions = {}) {
  const root = options.root || ROOT, webDir = path.join(root, 'desktop-tauri/web');
  const buildProfile = options.buildProfile || 'release';
  const local = buildProfile === 'desktop-local';
  const webEnvironment: NodeJS.ProcessEnv = { ...process.env, AICS_PRECOMPRESS_FAST: local ? '1' : '0' };
  webEnvironment.UV_THREADPOOL_SIZE ??= '8';
  const assets = () => timeDesktopBuild(options.direct ? 'resource cleanup tool' : 'installer assets', () =>
    runBuildTool(process.execPath, [path.join(root, 'scripts/maintenance/build-game-installer.ts'),
      ...(options.direct ? ['--resources-only'] : [])], root, true));
  const runtime = () => timeDesktopBuild(`Rust runtime (${buildProfile})`, () =>
    runBuildTool(process.execPath, [path.join(root, 'scripts/maintenance/run-rust-runtime.ts'), 'build', '--profile', buildProfile], root, true));
  const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
  const renderUi = async (output: 'dist' | 'desktop-tauri/web') => {
    const desktop = output === 'desktop-tauri/web';
    const phase = desktop ? 'desktop UI' : 'web build and precompression';
    // Release retains the existing production build and budget/compression gates.
    if (!local && !desktop) {
      const npm = resolveNpmInvocation();
      return timeDesktopBuild(phase, () => runBuildTool(npm.command, [...npm.args, 'run', 'build:web:run'], root, true, webEnvironment));
    }
    const build = async (directory: string) => {
      await runBuildTool(process.execPath, [vite, 'build', ...(desktop ? ['--mode', 'desktop'] : []), '--outDir', directory], root, true, webEnvironment);
      const requiredEntry = desktop && process.env.AICS_BUNDLED_UI_VERIFIED !== '1' ? 'resource-assistant.html' : 'index.html';
      if (!fs.existsSync(path.join(directory, requiredEntry))) throw Error('Desktop bundled UI was not built');
      const relative = path.relative(root, directory);
      if (desktop) purgeWoffFonts(root, relative);
      else {
        await runBuildTool(process.execPath, [path.join(root, 'scripts/maintenance/check-bundle-budget.ts'), directory], root, true, webEnvironment);
        if (await precompress(root, ['--fast'], relative) !== 0) throw Error('Desktop UI precompression failed');
      }
    };
    await timeDesktopBuild(phase, async () => {
      if (!local) return build(webDir);
      const stats = await stageUiOutput(root, output, build);
      console.log(syncSummary(output, stats.skipped, stats.written, stats.removed, stats.elapsedMs));
    });
  };
  const prepareWeb = async () => {
    if (options.reuseUi) {
      const count = options.reuseUi.entries.filter(item => item.status === 'file').length;
      console.log(syncSummary('dist + desktop-tauri/web（整体验证复用）', count, 0, 0, options.uiVerificationMs ?? 0));
      if (options.refreshDataSidecars) await timeDesktopBuild('data precompression', () =>
        runBuildTool(process.execPath, [path.join(root, 'scripts/maintenance/precompress.ts'), '--data-only'], root, true, webEnvironment));
    } else {
      if (options.buildWeb) await Promise.all([renderUi('dist'), renderUi('desktop-tauri/web')]);
      else await renderUi('desktop-tauri/web');
    }
    if (options.onUiReady) await options.onUiReady();
  };
  const completed = await Promise.allSettled([runtime(), prepareWeb(), assets()]);
  for (const result of completed) if (result.status === 'rejected') throw result.reason;
  const staged = await timeDesktopBuild('resource staging', () => stageResources({ root, buildProfile, source: options.source }));
  console.log(`[tauri] Rust candidate prepared; releaseReady=${staged.releaseReady}`);
  return { webDir, ...staged };
}
if (import.meta.main) withWorkspaceLock({ workspaceRoot: ROOT }, () => prepareTauri()).catch((error: unknown) => { console.error(`[tauri] prepare failed: ${errorStack(error)}`); process.exitCode = 1; });
export { prepareTauri };
