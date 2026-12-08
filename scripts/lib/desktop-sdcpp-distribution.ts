import fs from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import * as safe from './delivery-paths.ts';

const architectures = ['sm80', 'sm86', 'sm89', 'sm120'] as const;
const stockRuntime = 'sdcpp-master-1199-6f3aac6-cuda12';
export const acceleratorManifest = 'sdcpp-accelerators.json';
const maximumLibraryBytes = 256 * 1024 * 1024;
const archiveName = (architecture: string, version: string) => `HUIYU-sdcpp-${architecture}-${version}.dll.br`;

function packageVersion(root: string) {
  const version: string = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid accelerator release version');
  return version;
}

function distribution(root: string) {
  const version = packageVersion(root);
  const dir = `runtime/sdcpp-distribution/${version}`;
  const variants = [];
  const files: string[] = [];
  for (const architecture of architectures) {
    const relative = `${dir}/${archiveName(architecture, version)}`;
    const entry = safe.fileEntry(root, relative);
    if (entry.status === 'missing') continue;
    if (entry.status !== 'file' || !entry.bytes || entry.bytes > maximumLibraryBytes) {
      throw Error('Invalid accelerator file ' + relative);
    }
    const archive = safe.resolveSafe(root, relative);
    const pin = JSON.parse(fs.readFileSync(safe.resolveSafe(root, relative + '.json'), 'utf8'));
    const raw = brotliDecompressSync(fs.readFileSync(archive), { maxOutputLength: maximumLibraryBytes });
    if (raw.toString('ascii', 0, 2) !== 'MZ' || pin.archiveSha256 !== entry.sha256 || pin.archiveBytes !== entry.bytes
      || pin.bytes !== raw.length || pin.sha256 !== safe.sha256(raw)) {
      throw Error('Accelerator bytes differ from their build pins: ' + relative);
    }
    variants.push({ architecture, bytes: raw.length, sha256: pin.sha256, archiveBytes: entry.bytes, archiveSha256: entry.sha256 });
    files.push(archive);
  }
  return { manifest: JSON.stringify({ schemaVersion: 1, version, stockRuntime, variants }) + '\n', files };
}

export function packDesktopAccelerator(root: string, dll: string, architecture: string) {
  if (!architectures.some(value => value === architecture)) throw Error('Unsupported accelerator architecture');
  const version = packageVersion(root);
  const bytes = fs.statSync(dll).size;
  if (!bytes || bytes > maximumLibraryBytes) throw Error('Invalid accelerator library length');
  const raw = fs.readFileSync(dll);
  if (raw.toString('ascii', 0, 2) !== 'MZ') throw Error('Expected a Windows DLL');
  const compressed = brotliCompressSync(raw, { params: {
    [constants.BROTLI_PARAM_QUALITY]: 9,
    [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
  } });
  const output = safe.resolveSafe(root, `runtime/sdcpp-distribution/${version}`, true);
  fs.mkdirSync(output, { recursive: true });
  const archive = path.join(output, archiveName(architecture, version));
  const pin = { bytes: raw.length, sha256: safe.sha256(raw), archiveBytes: compressed.length, archiveSha256: safe.sha256(compressed) };
  fs.writeFileSync(archive, compressed);
  fs.writeFileSync(archive + '.json', JSON.stringify(pin) + '\n');
  console.log(`[sdcpp-distribution] ${archive} · ${raw.length} -> ${compressed.length} bytes`);
  return archive;
}

if (import.meta.main) {
  const [dll, architecture] = process.argv.slice(2);
  if (!dll || !architecture) throw Error('Pass a built stable-diffusion.dll and an architecture such as sm89');
  packDesktopAccelerator(path.resolve(import.meta.dirname, '../..'), dll, architecture);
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
