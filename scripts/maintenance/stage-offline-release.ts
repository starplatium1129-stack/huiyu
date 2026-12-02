#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { child, noLinks, readBytes, digest, within, mkdir, writeAtomic, relativePath } from '../lib/resource-install-fs.ts';
import { manifest, packageIdentity } from '../lib/resource-install.ts';
import { manifestContentIdentity } from '../lib/resource-pack-delta.ts';
import * as catalogSnapshot from '../lib/catalog-snapshot.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

// Build inputs are explicit. Export only files used by the current viewer; never
// discover private references, local model candidates, user art or review attempts.

// Serving allowlist (inlined from resource-install-resolver): SVG/CSS/HTML/scripts, fonts,
// arbitrary JSON, source data, and package metadata are intentionally excluded.
function serviceable(rel: string) {
  if (!rel.startsWith('assets/') || rel.split('/').some(part => part.startsWith('.'))
    || /^assets\/(?:character-references|live2d-candidates)(?:\/|$)/i.test(rel)) return false;
  if (/\.(?:png|jpe?g|webp|avif|gif|ico|mp3|ogg|wav|flac|m4a|mp4|webm)$/i.test(rel)) return true;
  return rel.startsWith('assets/live2d/') && (/\.(?:moc3?|mtn)$/i.test(rel)
    || /\.(?:model3?|physics3?|pose3?|motion3|exp3?|cdi3)\.json$/i.test(rel));
}

interface Entry { path: string; bytes: number; sha256: string }
interface Input { path: string; source?: string; contents?: Buffer; entry: Entry }
interface Options { root: string; showcaseRoot: string; releaseId: string; destination: string; baseRelease?: string }
const SAMPLE = /^(?:images|thumbs)\/(?:sc\d{3,}|artist_[a-zA-Z0-9_-]+|pc_[a-zA-Z0-9_-]+|lora_[a-zA-Z0-9_-]+)\.(?:jpg|png|webp)$/;
function json(value: unknown) { return Buffer.from(JSON.stringify(value, null, 2) + '\n'); }
function fileEntry(source: string, rel: string): Input {
  relativePath(rel);
  const stat = noLinks(fs, source);
  if (!stat?.isFile()) throw new Error('Expected an ordinary file: ' + rel);
  const bytes = readBytes(fs, source, stat.size);
  return { path: rel, source, entry: { path: rel, bytes: bytes.length, sha256: digest(bytes) } };
}
function generated(rel: string, contents: Buffer): Input {
  return { path: rel, contents, entry: { path: rel, bytes: contents.length, sha256: digest(contents) } };
}
function entries(inputs: Input[], prefix: string): Entry[] {
  return inputs.map(input => ({ ...input.entry, path: input.path.slice(prefix.length) }));
}
function assertDirectory(directory: string) {
  if (!path.isAbsolute(directory) || !noLinks(fs, directory)?.isDirectory()) throw new Error('Existing absolute directory required: ' + directory);
}
function planRelease(options: Options) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.releaseId)) throw new Error('Release ID must be 1–64 safe ASCII characters');
  const root = path.resolve(options.root), showcaseRoot = path.resolve(options.showcaseRoot);
  assertDirectory(root); assertDirectory(showcaseRoot);
  const destination = path.resolve(options.destination);
  if ([root, showcaseRoot].some(source => within(source, destination) || within(destination, source))) {
    throw new Error('Release output must be separate from source project and showcase');
  }
  if (noLinks(fs, destination, { missing: true })) throw new Error('Release output already exists');
  let inputs: Input[] = [];
  const walk = (dir: string, prefix: string) => {
    noLinks(fs, dir);
    for (const name of fs.readdirSync(dir).sort()) {
      const rel = prefix + name;
      if (/^assets\/(?:character-references|live2d-candidates)(?:\/|$)/i.test(rel) || name.startsWith('.')) continue;
      const source = child(root, rel), stat = noLinks(fs, source);
      if (stat?.isDirectory()) walk(source, rel + '/');
      else if (serviceable(rel)) inputs.push(fileEntry(source, 'pack/' + rel));
    }
  };
  walk(child(root, 'assets'), 'assets/');
  if (!inputs.length) throw new Error('At least one serviceable public resource is required');
  const resourceManifest = manifest({ schemaVersion: 1, kind: 'resource-manifest', entries: entries(inputs, 'pack/'), unverified: [] });
  const raw = json(resourceManifest);
  inputs.push(generated('pack/manifest.json', raw));
  const sourceManifest = fileEntry(child(showcaseRoot, 'manifest.json'), 'showcase/manifest.json');
  const showcase = JSON.parse(readBytes(fs, sourceManifest.source!, sourceManifest.entry.bytes).toString('utf8'));
  if (!Array.isArray(showcase.entries) || !showcase.entries.length) throw new Error('A nonempty published showcase entries array is required');
  const names = new Set<string>(), ids = new Set<string>();
  const counts: Record<string, number> = {};
  const ratings: Record<string, number> = {};
  const showcaseInputs = [sourceManifest];
  for (const item of showcase.entries) {
    if (!item || typeof item.id !== 'string' || ids.has(item.id.toLowerCase()) || !['All', 'R15', 'R18'].includes(item.rating)) throw new Error('Invalid or duplicate showcase entry');
    ids.add(item.id.toLowerCase());
    counts[item.type || 'scene'] = (counts[item.type || 'scene'] || 0) + 1;
    ratings[item.rating] = (ratings[item.rating] || 0) + 1;
    for (const [kind, folder] of [['image', 'images'], ['thumb', 'thumbs']] as const) {
      const rel = item[kind] ?? `${folder}/${item.id}.jpg`;
      if (typeof rel !== 'string' || !SAMPLE.test(rel) || !rel.startsWith(folder + '/')) throw new Error('Unsafe or unsupported showcase path');
      relativePath(rel);
      if (names.has(rel.toLowerCase())) throw new Error('Duplicate showcase file path');
      names.add(rel.toLowerCase());
      showcaseInputs.push(fileEntry(child(showcaseRoot, rel), 'showcase/' + rel));
    }
  }
  inputs.push(...showcaseInputs);
  const records = catalogSnapshot.read(root);
  if (!records?.length) throw new Error('Offline release requires the exported data/catalog snapshot');
  const catalogManifest = JSON.parse(readBytes(fs, child(root, 'data/catalog/manifest.json')).toString('utf8'));
  const catalog = generated('catalog.json', Buffer.from(JSON.stringify({ version: 1, records, retired: catalogManifest.retired || [] })));
  if (catalog.entry.bytes > 16 * 1024 * 1024) throw new Error('Offline catalog exceeds the native 16 MiB metadata limit');
  inputs.push(catalog);
  inputs.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const metadata: Record<string, any> = {
    schemaVersion: 1, kind: 'huiyu-offline-release', releaseId: options.releaseId,
    catalog: catalog.entry,
    appVersion: JSON.parse(readBytes(fs, child(root, 'package.json')).toString('utf8')).version,
    resourcePack: { path: 'pack', packageIdentity: packageIdentity(raw), targetIdentity: manifestContentIdentity(resourceManifest) },
    showcase: { path: 'showcase', entries: entries(showcaseInputs, 'showcase/'), contentIdentity: manifestContentIdentity({ entries: entries(showcaseInputs, 'showcase/') }) },
    files: inputs.map(input => input.entry),
  };
  const fullBytes = inputs.reduce((total, item) => total + item.entry.bytes, 0);
  if (options.baseRelease) {
    const baseRaw = readBytes(fs, path.resolve(options.baseRelease));
    const base = JSON.parse(baseRaw.toString('utf8'));
    if (base.schemaVersion !== 1 || base.kind !== 'huiyu-offline-release' || !Array.isArray(base.files) ||
      !Array.isArray(base.showcase?.entries) || !/^[a-zA-Z0-9_-]{1,64}$/.test(base.releaseId)) throw new Error('Invalid baseline release metadata');
    const baseAssets = manifest({ schemaVersion: 1, entries: base.resourcePack?.entries ?? base.files.filter((file: Entry) => file.path.startsWith('pack/assets/')).map((file: Entry) => ({ ...file, path: file.path.slice(5) })), unverified: [] });
    const baseShowcase = { entries: showcaseInventory(base.showcase.entries) };
    if (manifestContentIdentity(baseAssets) !== base.resourcePack?.targetIdentity || manifestContentIdentity(baseShowcase) !== base.showcase.contentIdentity) throw new Error('Baseline inventory identity mismatch');
    const assetDelta = difference(baseAssets.entries, resourceManifest.entries);
    const sampleDelta = difference(baseShowcase.entries, metadata.showcase.entries);
    const candidateManifest = manifest({ schemaVersion: 1, kind: 'resource-manifest', entries: assetDelta.candidates, unverified: [] });
    const candidateRaw = json(candidateManifest), deltaRaw = json(assetDelta.metadata);
    const assetPaths = new Set(assetDelta.candidates.map(item => 'pack/' + item.path));
    const samplePaths = new Set(sampleDelta.candidates.map(item => 'showcase/' + item.path));
    inputs = inputs.filter(input => assetPaths.has(input.path) || samplePaths.has(input.path) || input.path === 'showcase/manifest.json' || input.path === 'catalog.json');
    inputs.push(generated('pack/manifest.json', candidateRaw), generated('pack/delta.json', deltaRaw));
    metadata.mode = 'delta';
    metadata.baseRelease = { releaseId: base.releaseId, releaseSha256: digest(baseRaw), resourceIdentity: base.resourcePack.targetIdentity, showcaseIdentity: base.showcase.contentIdentity };
    metadata.resourcePack = { ...metadata.resourcePack, kind: 'delta', entries: resourceManifest.entries, packageIdentity: packageIdentity(candidateRaw, deltaRaw) };
    metadata.showcase.payloadEntries = entries(inputs.filter(input => input.path.startsWith('showcase/')), 'showcase/');
    metadata.files = inputs.map(input => input.entry);
  }
  const releaseBytes = json(metadata);
  return { options: { ...options, root, showcaseRoot, destination }, inputs, releaseBytes,
    summary: { releaseId: options.releaseId, destination, mode: metadata.mode || 'full', baseRelease: metadata.baseRelease,
      resourceFiles: inputs.filter(input => input.path.startsWith('pack/assets/')).length, resourceTargetFiles: resourceManifest.entries.length,
      showcaseEntries: showcase.entries.length, showcaseTypes: counts, showcaseRatings: ratings,
      catalogRecords: records.length,
      files: inputs.length + 1, bytes: inputs.reduce((total, item) => total + item.entry.bytes, releaseBytes.length),
      expectedReleaseSha256: digest(releaseBytes),
      reusedFiles: metadata.mode === 'delta' ? resourceManifest.entries.length + showcaseInputs.length - inputs.filter(input => input.path !== 'pack/manifest.json' && input.path !== 'pack/delta.json' && input.path !== 'catalog.json').length : 0,
      fullPayloadBytes: fullBytes,
      note: 'Current assets, showcase and exported character content. Model weights, upstream environments and private references are separate. Existing review/provenance are preserved; no new visual approval is asserted.' } };
}
function showcaseInventory(value: Entry[]): Entry[] {
  const names = new Set<string>();
  if (value.length > 100_000) throw new Error('Baseline showcase inventory too large');
  for (const entry of value) {
    if (!entry || (entry.path !== 'manifest.json' && !SAMPLE.test(entry.path)) || names.has(entry.path.toLowerCase()) ||
      !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Invalid baseline showcase file');
    names.add(entry.path.toLowerCase());
  }
  return value;
}
/** Reuse the installed delta contract: candidates carry only added/changed bytes. */
function difference(base: Entry[], target: Entry[]) {
  const old = new Map(base.map(entry => [entry.path, entry]));
  const next = new Map(target.map(entry => [entry.path, entry]));
  const candidates = target.filter(entry => old.get(entry.path)?.sha256 !== entry.sha256 || old.get(entry.path)?.bytes !== entry.bytes);
  const removed = base.filter(entry => !next.has(entry.path));
  const added = candidates.filter(entry => !old.has(entry.path)).length;
  const record = (items: Entry[]) => ({ path: 'manifest.json', contentIdentity: manifestContentIdentity({ entries: items }), entryCount: items.length, totalBytes: items.reduce((sum, item) => sum + item.bytes, 0) });
  return { candidates, metadata: { schemaVersion: 1, kind: 'resource-pack-delta', baseManifest: record(base), newManifest: record(target),
    totals: { added, changed: candidates.length - added, removed: removed.length, unchanged: target.length - candidates.length }, removed,
    candidate: { files: candidates.length, bytes: candidates.reduce((sum, item) => sum + item.bytes, 0), zeroAssets: !candidates.length } } };
}
async function applyRelease(plan: ReturnType<typeof planRelease>, signal?: AbortSignal) {
  const destination = plan.options.destination;
  if (noLinks(fs, destination, { missing: true })) throw new Error('Release output already exists');
  mkdir(fs, path.dirname(destination));
  const staging = fs.mkdtempSync(destination + '.staging-');
  const check = () => { if (signal?.aborted) throw new Error('CANCELLED'); };
  try {
    for (const input of [...plan.inputs, generated('release.json', plan.releaseBytes)]) {
      await new Promise<void>(resolve => setImmediate(resolve));
      check();
      const target = child(staging, input.path);
      const bytes = input.contents ?? readBytes(fs, input.source!, input.entry.bytes);
      if (bytes.length !== input.entry.bytes || digest(bytes) !== input.entry.sha256) throw new Error('Source changed after planning: ' + input.path);
      mkdir(fs, path.dirname(target)); writeAtomic(fs, target, bytes);
      const copied = readBytes(fs, target, input.entry.bytes);
      if (digest(copied) !== input.entry.sha256) throw new Error('Copied resource differs: ' + input.path);
    }
    check();
    if (noLinks(fs, destination, { missing: true })) throw new Error('Release output appeared during staging');
    if (process.platform !== 'win32') throw new Error('Atomic no-overwrite publication is currently Windows only');
    fs.renameSync(staging, destination);
    return { ...plan.summary, applied: true };
  } catch (error) {
    throw new Error(`Offline release incomplete; retained staging: ${staging}`, { cause: error });
  }
}

const HELP = `offline:pack --showcase-root <published-directory> --release <safe-id> --out <new-output-parent> [--root <project>] [--base-release <previous release.json>] [--apply]
Default: read-only plan and source hashing. --help/--plan do not read target files.
--apply: Windows-only verified export, ZIP and companion installer. Never overwrites releases.
Exports serviceable assets, referenced showcase originals/thumbnails and the exported data/catalog snapshot.
--base-release: incremental ZIP; unchanged bytes are reused from that installed release. No previous asset reads.
No model calls, downloads, content rewrites, public upload, private references or local model candidates.
New-machine installer uses Windows PowerShell/.NET and the installed Rust executable, not Node.
The graphical helper pins independently published release.json approvals; unknown editions fail closed.
`;
function parse(argv: string[]) {
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!['--root', '--showcase-root', '--release', '--out', '--base-release', '--apply'].includes(flag) || Object.hasOwn(flags, flag)) throw new Error('Unknown or duplicate option: ' + flag);
    if (flag === '--apply') flags[flag] = true;
    else { const value = argv[++i]; if (!value || value.startsWith('--')) throw new Error('Missing value: ' + flag); flags[flag] = value; }
  }
  for (const flag of ['--showcase-root', '--release', '--out']) if (!flags[flag]) throw new Error('Required: ' + flag);
  return flags;
}
async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('--plan')) { console.log(HELP); return; }
  const flags = parse(argv);
  const root = path.resolve(String(flags['--root'] || path.resolve(import.meta.dirname, '../..')));
  const destination = path.join(path.resolve(String(flags['--out'])), String(flags['--release']));
  const plan = planRelease({ root, showcaseRoot: path.resolve(String(flags['--showcase-root'])), releaseId: String(flags['--release']), destination,
    ...(flags['--base-release'] ? { baseRelease: path.resolve(String(flags['--base-release'])) } : {}) });
  if (!flags['--apply']) { console.log(JSON.stringify({ ...plan.summary, applied: false, archive: destination + '.zip' }, null, 2)); return; }
  if (process.platform !== 'win32') throw new Error('Offline ZIP publication is currently Windows only');
  const output = path.dirname(destination);
  if (noLinks(fs, output, { missing: true })) throw new Error('Output parent must be new: ' + output);
  mkdir(fs, path.dirname(output));
  const staging = fs.mkdtempSync(output + '.staging-');
  const candidate = path.join(staging, String(flags['--release']));
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try {
    const result = await applyRelease({ ...plan, options: { ...plan.options, destination: candidate } }, abort.signal);
    const archive = candidate + '.zip';
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(import.meta.dirname, 'archive-offline-release.ps1'), '-Source', candidate, '-Archive', archive],
    { windowsHide: true, timeout: 900_000, signal: abort.signal });
    const stat = noLinks(fs, archive)!;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive, { signal: abort.signal })) hash.update(chunk);
    if (noLinks(fs, archive)!.size !== stat.size) throw new Error('ZIP changed during verification');
    const archiveHash = hash.digest('hex');
    writeAtomic(fs, archive + '.sha256', Buffer.from(archiveHash + '  ' + path.basename(archive) + '\n'));
    writeAtomic(fs, candidate + '.release.sha256', Buffer.from(result.expectedReleaseSha256 + '  release.json\n'));
    const installer = readBytes(fs, path.join(root, 'tools/install-offline-resources.ps1'));
    writeAtomic(fs, path.join(staging, 'Install-OfflineResources.ps1'), installer);
    for (const name of ['offline-resource-assistant.ps1', 'Install-OfflineResources.cmd']) {
      writeAtomic(fs, path.join(staging, name), readBytes(fs, path.join(root, 'tools', name)));
    }
    abort.signal.throwIfAborted();
    if (noLinks(fs, output, { missing: true })) throw new Error('Output appeared during staging');
    // Publish the ZIP, checksums, installer and unpacked edition together. A
    // failed compression leaves only staging and can be retried at the same --out.
    fs.renameSync(staging, output);
    console.log(JSON.stringify({ ...result, destination, archive: destination + '.zip', archiveBytes: stat.size, archiveSha256: archiveHash,
      installer: path.join(output, 'Install-OfflineResources.ps1'),
      assistant: path.join(output, 'Install-OfflineResources.cmd'),
      note: 'Candidate ZIP created and byte-verified. Public source approval, installed version and visual/device acceptance are separate.' }, null, 2));
  } catch (error) {
    throw new Error('Incomplete distribution retained in staging: ' + staging, { cause: error });
  } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}
if (import.meta.main) main().catch(error => { console.error(error); process.exitCode = 1; });
