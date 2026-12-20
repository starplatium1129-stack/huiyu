import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import * as safe from './delivery-paths.ts';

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
    local.writeUInt16LE(0x0800, 6); // UTF-8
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

interface QqFileMapping {
  source: string;
  archiveRel: string;
}

function walkFiles(root: string, dir: string, destPrefix: string, filter?: (file: string) => boolean): QqFileMapping[] {
  const results: QqFileMapping[] = [];
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error(`QQ extension refuses linked directories: ${dir}`);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw Error(`QQ extension refuses linked files: ${full}`);
    const nextDest = `${destPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...walkFiles(root, full, nextDest, filter));
    } else if (entry.isFile()) {
      if (!filter || filter(full)) {
        results.push({ source: full, archiveRel: nextDest });
      }
    } else {
      throw Error(`QQ extension input is not a regular file: ${full}`);
    }
  }
  return results;
}

function collectMappings(root: string): QqFileMapping[] {
  const sdkModule = safe.resolveSafe(root, 'node_modules/@tencent-connect/qqbot-nodejs');
  const resolveSdkDep = createRequire(path.join(sdkModule, 'package.json'));
  const wsModule = path.dirname(resolveSdkDep.resolve('ws/package.json'));

  const list: QqFileMapping[] = [
    { source: safe.resolveSafe(root, 'node_modules/node-win-x64/bin/node.exe'), archiveRel: 'qq-sdk/node.exe' },
    { source: safe.resolveSafe(root, 'tools/qq/Node-LICENSE.txt'), archiveRel: 'qq-sdk/Node-LICENSE.txt' },
    { source: safe.resolveSafe(root, 'scripts/maintenance/qq-sdk-worker.mjs'), archiveRel: 'qq-sdk/sdk-worker.mjs' },
    ...walkFiles(root, path.join(sdkModule, 'dist'), 'qq-sdk/node_modules/@tencent-connect/qqbot-nodejs/dist', file => file.endsWith('.js')),
    ...walkFiles(root, path.join(wsModule, 'lib'), 'qq-sdk/node_modules/ws/lib'),
  ];
  for (const name of ['package.json', 'LICENSE']) {
    list.push({ source: path.join(sdkModule, name), archiveRel: `qq-sdk/node_modules/@tencent-connect/qqbot-nodejs/${name}` });
    list.push({ source: path.join(wsModule, name), archiveRel: `qq-sdk/node_modules/ws/${name}` });
  }
  for (const name of ['index.js', 'wrapper.mjs', 'browser.js']) {
    list.push({ source: path.join(wsModule, name), archiveRel: `qq-sdk/node_modules/ws/${name}` });
  }
  list.sort((a, b) => a.archiveRel.localeCompare(b.archiveRel, 'en'));
  return list;
}

// Offline opt-in and the downloadable ZIP must carry precisely the same SDK.
// Keep the legacy upgrade checks separate; they refer to previous installations.
export function stageQqExtension(root: string, extensions: string,
  io: { directory: (target: string) => void; copy: (source: string, target: string) => void }) {
  for (const { source, archiveRel } of collectMappings(root)) {
    const target = path.join(extensions, archiveRel);
    io.directory(path.dirname(target));
    io.copy(source, target);
  }
}

function inventory(root: string) {
  const version: string = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid desktop QQ extension version');
  const scan = safe.pathScan(root);
  const mappings = collectMappings(root);
  const entries = mappings.map(item => {
    const rel = path.relative(root, item.source).replaceAll('\\', '/');
    const entry = safe.fileEntry(root, rel, scan);
    if (entry.status !== 'file' || !entry.bytes) throw Error('Missing QQ extension input: ' + rel);
    return { path: item.archiveRel, bytes: entry.bytes, sha256: entry.sha256, source: item.source };
  });
  const manifestFiles = entries.map(({ path: filePath, bytes, sha256 }) => ({ path: filePath, bytes, sha256 }));
  const directory = 'qq-' + safe.sha256(JSON.stringify(manifestFiles)).slice(0, 24);
  return { manifest: { schemaVersion: 1, version, directory, files: manifestFiles }, entries };
}

export function qqExtensionManifest(root: string) {
  return JSON.stringify(inventory(root).manifest) + '\n';
}

export async function packQqExtension(root: string, output: string, stagedManifest?: string) {
  const { manifest, entries } = inventory(root);
  const snapshot = JSON.stringify(manifest) + '\n';
  if (stagedManifest && snapshot !== fs.readFileSync(stagedManifest, 'utf8')) {
    throw Error('QQ extension sources differ from the desktop installer manifest');
  }
  fs.mkdirSync(output, { recursive: true });
  const archive = path.join(output, `HUIYU-QQ-${manifest.version}.zip`);
  const written = writeDeflateZip(entries.map(file => ({
    source: file.source,
    archivePath: `${manifest.directory}/${file.path}`,
  })), archive);
  if (qqExtensionManifest(root) !== snapshot) throw Error('QQ extension inputs changed during packaging');
  const checksum = archive + '.sha256';
  fs.writeFileSync(checksum, `${written.sha256}  ${path.basename(archive)}\n`);
  console.log(`[qq-extension] ${archive} · ${manifest.files.length} files · ${written.bytes} bytes`);
  return [archive, checksum];
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '../..');
  const output = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'runtime', 'desktop-updates');
  await packQqExtension(root, output);
}
