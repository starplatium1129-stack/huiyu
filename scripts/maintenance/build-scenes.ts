import { errorMessage as runtimeErrorMessage } from '../lib/runtime-errors.ts';
/** Build the browser-facing data/scenes.json from canonical scene shards. */
import fs from 'fs';
import { aggregatePath, browserShardPath, corePath, indexPath, aggregateIsCurrent, loadSceneShards, writeAggregate } from '../lib/scene-store.ts';
import { expectedDataVersion } from '../lib/data-version.ts';
import { refreshPrecompressed } from '../lib/ensure-data-build.ts';
import path from 'path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const check = process.argv.includes('--check');
const { scenes, sources } = loadSceneShards();
const counts = sources.map(({ file, scenes: items }: any) => file + '=' + items.length).join(', ');
const sceneProducts = [aggregatePath, browserShardPath.nene, browserShardPath.natsume, browserShardPath.shared, corePath, indexPath];

if (check) {
  if (!aggregateIsCurrent(scenes)) {
    // 任一产物缺失（fresh clone / 部分丢失；产物自 2026-08-28 起不入库）→ 自愈重建
    const anyMissing = sceneProducts.some((file: any) => !fs.existsSync(file));
    if (anyMissing) {
      writeAggregate(scenes);
      refreshPrecompressed(sceneProducts);
      console.log('Scene products missing: rebuilt ' + scenes.length + ' scenes (' + counts + ')');
    } else {
      // 产物齐全但与源不一致 = 改了源忘重建，保留报错守卫
      console.error('Scene build is stale: run npm run scenes:build');
      process.exit(1);
    }
  } else {
    console.log('Scene build current: ' + scenes.length + ' scenes (' + counts + ')');
  }
} else {
  writeAggregate(scenes);
  refreshPrecompressed(sceneProducts);
  console.log('Built ' + aggregatePath + ': ' + scenes.length + ' scenes (' + counts + ')');
  // 同步 DATA_VERSION（与 validate-content-contracts.js 共用哈希口径，避免手 bump 遗漏导致 immutable 缓存漂移）
  try {
    const version = expectedDataVersion(ROOT);
    console.log(`[DATA_VERSION] virtual:data-version 将解析为 ${version}`);
  } catch (e) {
    console.warn('[DATA_VERSION] 同步跳过:', runtimeErrorMessage(e));
  }
}
