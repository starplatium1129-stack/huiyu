import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { precompress } from './precompress.ts';
import { stageUiOutput, syncSummary } from '../lib/desktop-ui-stage.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** Build web UI into a staged candidate and publish to dist/ with an updated
 * ownership ledger so standalone `npm run build` never desynchronizes
 * `runtime/desktop-build-cache/gateway-ui-owned.json` before desktop deploys. */
async function buildWeb() {
  const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
  const stats = await stageUiOutput(ROOT, 'dist', async directory => {
    execFileSync(process.execPath, [vite, 'build', '--outDir', directory], {
      cwd: ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/maintenance/check-bundle-budget.ts'), directory], {
      cwd: ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    const relative = path.relative(ROOT, directory);
    if (await precompress(ROOT, [], relative) !== 0) {
      throw Error('Web UI precompression failed');
    }
  });
  console.log(syncSummary('dist', stats.skipped, stats.written, stats.removed, stats.elapsedMs));
}

buildWeb().catch(error => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
