import fs from 'node:fs';
import path from 'node:path';
import { collectEngineDistribution, packNativeRunner } from './desktop-native-distribution.ts';

export const h3RuntimeManifest = 'h3-native-runtime.json';

function distribution(root: string) {
  const { version, variants, files } = collectEngineDistribution(root, 'huiyu-h3');
  return { manifest: JSON.stringify({ schemaVersion: 1, version, variants }) + '\n', files };
}

export function packDesktopH3Engine(root: string, exePath: string, architecture: string, dllPaths: string[] = []) {
  return packNativeRunner(root, 'huiyu-h3', exePath, architecture, dllPaths);
}

export function desktopH3RuntimeManifest(root: string) {
  return distribution(root).manifest;
}

export function releaseH3Engines(root: string, stagedManifest: string) {
  const { manifest, files } = distribution(root);
  if (manifest !== fs.readFileSync(stagedManifest, 'utf8')) {
    throw Error('H3 native artifacts differ from the desktop installer manifest');
  }
  return files;
}

if (import.meta.main) {
  const [exePath, architecture, ...dllPaths] = process.argv.slice(2);
  if (!exePath || !architecture) throw Error('Pass a built huiyu-h3.exe and an architecture such as sm89');
  packDesktopH3Engine(path.resolve(import.meta.dirname, '../..'), exePath, architecture, dllPaths);
}
