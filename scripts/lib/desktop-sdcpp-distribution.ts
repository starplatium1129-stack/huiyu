import fs from 'node:fs';
import path from 'node:path';
import {
  collectEngineDistribution, packNativeRunner, sdCppStockRuntime,
} from './desktop-native-distribution.ts';

export const acceleratorManifest = 'sdcpp-accelerators.json';

function distribution(root: string) {
  const { version, variants, files } = collectEngineDistribution(root, 'sd-cpp');
  return {
    manifest: JSON.stringify({ schemaVersion: 1, version, stockRuntime: sdCppStockRuntime, variants }) + '\n',
    files,
  };
}

export function packDesktopAccelerator(root: string, dll: string, architecture: string, dllPaths: string[] = []) {
  return packNativeRunner(root, 'sd-cpp', dll, architecture, dllPaths);
}

if (import.meta.main) {
  const [dll, architecture, ...dllPaths] = process.argv.slice(2);
  if (!dll || !architecture) throw Error('Pass a built stable-diffusion.dll and an architecture such as sm89');
  packDesktopAccelerator(path.resolve(import.meta.dirname, '../..'), dll, architecture, dllPaths);
}

export function desktopAcceleratorManifest(root: string) {
  return distribution(root).manifest;
}

export function releaseAccelerators(root: string, stagedManifest: string) {
  const { manifest, files } = distribution(root);
  if (manifest !== fs.readFileSync(stagedManifest, 'utf8')) {
    throw Error('Accelerator artifacts differ from the desktop installer manifest');
  }
  return files;
}
