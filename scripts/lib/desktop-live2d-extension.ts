import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import * as safe from './delivery-paths.ts';

interface Live2dFileMapping {
  source: string;
  archiveRel: string;
}

function writeDeflateZip(entries: Array<{ source: string; archivePath: string }>, output: string) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const item of entries) {
    const raw = fs.readFileSync(item.source);
    const crc = zlib.crc32(raw) >>> 0;
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const name = Buffer.from(item.archivePath, 'utf8');

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  const archiveBytes = Buffer.concat([...locals, ...centrals, eocd]);
  const tmp = `${output}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, archiveBytes);
  fs.renameSync(tmp, output);
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  return { bytes: archiveBytes.length, sha256 };
}

function walkLive2d(dir: string, destPrefix: string): Live2dFileMapping[] {
  const results: Live2dFileMapping[] = [];
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error(`Live2D extension refuses linked directories: ${dir}`);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw Error(`Live2D extension refuses linked files: ${full}`);
    const nextDest = `${destPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...walkLive2d(full, nextDest));
    } else if (entry.isFile()) {
      results.push({ source: full, archiveRel: nextDest });
    } else {
      throw Error(`Live2D extension input is not a regular file: ${full}`);
    }
  }
  return results;
}

function inventory(root: string) {
  const version: string = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid desktop Live2D extension version');
  const live2dRoot = safe.resolveSafe(root, 'assets/live2d');
  const scan = safe.pathScan(root);
  const mappings = walkLive2d(live2dRoot, 'assets/live2d');
  mappings.sort((a, b) => a.archiveRel.localeCompare(b.archiveRel, 'en'));
  const entries = mappings.map(item => {
    const rel = path.relative(root, item.source).replaceAll('\\', '/');
    const entry = safe.fileEntry(root, rel, scan);
    if (entry.status !== 'file' || !entry.bytes) throw Error('Missing Live2D extension input: ' + rel);
    return { path: item.archiveRel, bytes: entry.bytes, sha256: entry.sha256, source: item.source };
  });
  const manifestFiles = entries.map(({ path: filePath, bytes, sha256 }) => ({ path: filePath, bytes, sha256 }));
  const directory = 'live2d-' + safe.sha256(JSON.stringify(manifestFiles)).slice(0, 24);
  return { manifest: { schemaVersion: 1, version, directory, files: manifestFiles }, entries };
}

export function live2dExtensionManifest(root: string) {
  return JSON.stringify(inventory(root).manifest) + '\n';
}

export async function packLive2dExtension(root: string, output: string, stagedManifest?: string) {
  const { manifest, entries } = inventory(root);
  const snapshot = JSON.stringify(manifest) + '\n';
  if (stagedManifest && snapshot !== fs.readFileSync(stagedManifest, 'utf8')) {
    throw Error('Live2D extension sources differ from the desktop installer manifest');
  }
  fs.mkdirSync(output, { recursive: true });
  const archive = path.join(output, `HUIYU-Live2D-${manifest.version}.zip`);
  const written = writeDeflateZip(entries.map(file => ({
    source: file.source,
    archivePath: `${manifest.directory}/${file.path}`,
  })), archive);
  if (live2dExtensionManifest(root) !== snapshot) throw Error('Live2D extension inputs changed during packaging');
  const checksum = archive + '.sha256';
  fs.writeFileSync(checksum, `${written.sha256}  ${path.basename(archive)}\n`);
  console.log(`[live2d-extension] ${archive} · ${manifest.files.length} files · ${written.bytes} bytes`);
  return [archive, checksum];
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '../..');
  const output = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'runtime', 'desktop-updates');
  await packLive2dExtension(root, output);
}
