import fs from 'node:fs';
import path from 'node:path';
import {
  aggregatePath,
  dictionaryPath,
  manifestPath,
  aggregateIsCurrent,
  loadTagShards,
  writeTagAggregate,
} from '../lib/tag-store.ts';
import { errorMessage } from '../lib/runtime-errors.ts';

import { expectedDataVersion } from '../lib/data-version.ts';
import { refreshPrecompressed } from '../lib/ensure-data-build.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const check = process.argv.includes('--check');

const { tags, sources } = loadTagShards();
const counts = sources.map(({ entry, tags: items }) => `${entry.file}=${items.length}`).join(', ');

if (check) {
  const missing = [aggregatePath, dictionaryPath].filter(file => !fs.existsSync(file));
  if (missing.length) {
    console.error(`Tags products missing: ${missing.map(file => path.relative(ROOT, file)).join(', ')}. Run npm run tags:build.`);
    process.exitCode = 1;
  } else if (!aggregateIsCurrent()) {
    console.error('Tags build is stale: run npm run tags:build');
    process.exitCode = 1;
  } else {
    console.log(`Tags build current: ${tags.length} tags (${counts})`);
  }
} else {
  writeTagAggregate();
  refreshPrecompressed([aggregatePath, dictionaryPath, manifestPath]);
  console.log(`Built ${aggregatePath}: ${tags.length} tags (${counts})`);
  try {
    const version = expectedDataVersion(ROOT);
    console.log(`[DATA_VERSION] virtual:data-version 将解析为 ${version}`);
  } catch (e) {
    console.warn('[DATA_VERSION] 同步跳过:', errorMessage(e));
  }
}
