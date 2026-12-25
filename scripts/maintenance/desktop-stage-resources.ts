// Stage the Rust gateway and the tools that it launches on demand.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { withWorkspaceLock } from '../lib/workspace-lock.ts';
import { copyRustPayload, runtimeBuild } from './desktop-rust-inputs.ts';
import * as catalog from '../lib/catalog-snapshot.ts';
import { desktopBuildEnvironment, timeDesktopBuild, type DesktopBuildProfile } from '../lib/desktop-build-environment.ts';
import type { Snapshot } from '../lib/delivery-core.ts';
import { resourceOwnership } from '../lib/desktop-output-ownership.ts';
import { syncSummary } from '../lib/desktop-ui-stage.ts';
import { DesktopStageTrace } from '../lib/desktop-stage-trace.ts';
import { LocalResourceStage, stageRemoteSceneRecipes } from '../lib/desktop-local-resource-stage.ts';
import { applyResourceProfile, includeAsset, profileTransformsAsset } from './desktop-resource-profile.ts';
import * as safe from '../lib/delivery-paths.ts';
import { pythonExtensionManifest, assertNativeDesktopFiles, bundledVoiceFiles, voiceInstallPath } from '../lib/desktop-python-extension.ts';
import { qqExtensionManifest, stageQqExtension } from '../lib/desktop-qq-extension.ts';
import { live2dExtensionManifest } from '../lib/desktop-live2d-extension.ts';
import { acceleratorManifest, desktopAcceleratorManifest } from '../lib/desktop-sdcpp-distribution.ts';
import { h3RuntimeManifest, desktopH3RuntimeManifest } from '../lib/desktop-h3-distribution.ts';
import { nativeRunnersManifest, desktopRunnerPayload } from '../lib/desktop-native-distribution.ts';
type Logger = (message: string) => void;
interface StageOptions { root?: string; stage?: string; resourceProfile?: string; buildProfile?: DesktopBuildProfile; logger?: Logger; source?: Snapshot }
type StagingIO = { directory: (file: string) => void; copy: (source: string, destination: string) => void };
const directIO: StagingIO = { directory: file => { fs.mkdirSync(file, { recursive: true }); }, copy: fs.copyFileSync };
const ROOT = path.resolve(import.meta.dirname, '../..');
const ENTRIES = ['docs', 'data', 'dist', 'assets', 'tools'];
const DATA_ROOTS=new Set(['character-reference-standards.json','character-reference-view.json','characters.json','curation.json','loras.json','popular-characters.json','popular-onboarding.json','presets.json','prompt-pinned-scenes.json','retired-scenes.json','scene-blueprints.json','scenes-core.json','scenes-index.json','scenes-natsume.json','scenes-nene.json','scenes-shared.json','scenes.json','tags-dictionary.json','tags.json']);
const DATA_SHARDS=new Set(['catalog','blueprints','l10n','popular','references','scenes','tags']);
// Served from SQLite via Catalog::projection when catalogSnapshot is enabled.
// Skip both raw and precompressed copies in snapshot-backed desktop bundles.
const CATALOG_PROJECTED_DATA=new Set(['characters.json','popular-characters.json','scene-blueprints.json','curation.json','tags.json','tags-dictionary.json','loras.json','scenes.json','scenes-nene.json','scenes-natsume.json','scenes-shared.json','scenes-core.json','scenes-index.json']);
const OFFLINE_TOOLS = ['Install-OfflineResources.cmd', 'offline-resource-assistant.ps1', 'install-offline-resources.ps1', 'offline-resource-job.ps1'];
const TOOLS = new Set(['nav.js', 'theme.js', 'local-status.js', ...OFFLINE_TOOLS]);
const INTERROGATE_TOOLS = new Set(['pixai-manifest.json']);
const INFERENCE_TOOLS = new Set([
  'ANIMA_CONVERSION_LICENSE.txt', 'MANGALINE_LICENSE.txt', 'MANGASCREEN_LICENSE.txt', 'MASK_PROCESSING_LICENSE.txt',
  'MOSS-LICENSE', 'RCAS_LICENSE.txt', 'REMACRI_LICENSE.txt', 'SPECTRUM-LICENSE',
  'TEACACHE_LICENSE.txt', 'adapter-models.json', 'managed-adapter-models.json', 'managed-adapter-runtime.windows-x64.json',
  'managed-auxiliary-models.json', 'managed-cuda-runtime.windows-x64.json', 'managed-image-resources.json', 'managed-models.json', 'managed-ort-runtime.windows-x64.json',
  'managed-runtime.windows-x64.json', 'managed-sdcpp-runtime.windows-x64.json', 'manga-screen.json', 'runtime-manifest.json',
  'wan22-import.json',
]);
function includeTools(parts:string[],file:string):boolean {
  if(parts[0]==='inference') return parts.length===1 ? fs.statSync(file).isDirectory() : parts.length===2&&INFERENCE_TOOLS.has(parts[1]);
  if(parts[0]==='interrogate') return parts.length===1 ? fs.statSync(file).isDirectory() : parts.length===2&&INTERROGATE_TOOLS.has(parts[1]);
  if (parts[0] === 'voice') {
    if (parts.length === 1) return fs.statSync(file).isDirectory();
    if (parts.length === 2) return ['managed-voice-packs.json', 'managed-irodori.json', 'irodori-licenses'].includes(parts[1]);
    return parts.length === 3 && parts[1] === 'irodori-licenses' && ['NOTICE.txt', 'speech-cpp-MIT.txt',
      'ggml-MIT.txt', 'irodori-model-MIT.txt', 'dacvae-APACHE-2.0.txt'].includes(parts[2]);
  }
  return parts.length===1&&TOOLS.has(parts[0].replace(/\.(?:br|gz)$/i,''));
}
function includeData(parts: string[], file: string, catalogSnapshot = false, entry?: fs.Dirent): boolean {
  if(parts.some(part=>part.startsWith('.')))return false;
  if(catalogSnapshot&&parts.length===1&&CATALOG_PROJECTED_DATA.has(parts[0].replace(/\.(?:br|gz)$/i,'')))return false;
  // Current installs seed SQLite from the validated snapshot. Legacy shards
  // remain available to old source workspaces, never as a second bundled seed.
  if(catalogSnapshot&&['catalog','blueprints','popular','scenes'].includes(parts[0]))return false;
  // Nested shards are read locally; HTTP only exposes the named root products.
  // Their precompressed copies have no desktop consumer.
  if (DATA_SHARDS.has(parts[0])) {
    const directory = !entry?.isFile() && fs.statSync(file).isDirectory();
    return directory || (parts.length > 1 && /\.json$/i.test(parts.at(-1)!));
  }
  return parts.length===1&&DATA_ROOTS.has(parts[0].replace(/\.(?:br|gz)$/i,''));
}
function copyDir(src: string, dest: string, include: (file: string, entry: fs.Dirent) => boolean = () => true, io = directIO) {
  if (fs.lstatSync(src).isSymbolicLink()) throw Error(`Staging refuses linked directories: ${src}`);
  io.directory(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name), to = path.join(dest, entry.name);
    if (!include(from, entry)) continue;
    if (entry.isSymbolicLink()) throw Error(`Staging refuses linked inputs: ${from}`);
    if (entry.isDirectory()) copyDir(from, to, include, io);
    else if (entry.isFile()) io.copy(from, to);
    else throw Error(`Staging input is not a regular file: ${from}`);
  }
}
function stageDesktopCli(root: string, destination: string, io = directIO, trace?: DesktopStageTrace,
  buildProfile: DesktopBuildProfile = 'release', runtimeSourceSha?: string) {
  const cwd = path.join(root, 'runtime-rs');
  const env = desktopBuildEnvironment(root);
  env.CARGO_TARGET_DIR = path.join(cwd, 'target');
  // Use the gateway's incremental profile only for local deployments. Cargo
  // still checks the package graph, and every staged alias is self-tested.
  const profile = buildProfile === 'desktop-local' && env.AICS_DESKTOP_CLI_RELEASE !== '1' ? 'desktop-local' : 'release';
  const shimRel = `runtime-rs/target/${profile}/huiyu-cli-shim.exe`;
  const receiptPath = path.join(root, 'runtime/rust-evidence/cli-desktop-local.json');
  let reusedCli = false;
  if (profile === 'desktop-local' && runtimeSourceSha && process.env.AICS_DESKTOP_FORCE_BUILD !== '1'
    && fs.existsSync(receiptPath) && fs.existsSync(path.join(root, shimRel))) {
    try {
      const previous = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      if (previous?.formatVersion === 1 && previous?.buildProfile === profile && previous?.sourceSha === runtimeSourceSha) {
        const entry = safe.fileEntry(root, shimRel);
        if (entry.status === 'file' && entry.bytes === previous.binary?.bytes && entry.sha256 === previous.binary?.sha256) {
          reusedCli = true;
        }
      }
    } catch {
      // Stale or corrupt receipt: fall through to a fresh Cargo build.
    }
  }
  if (!reusedCli) {
    const build = () => execFileSync('cargo', ['build', '--locked', '--profile', profile, '-p', 'huiyu-cli', '--bin', 'huiyu-cli-shim'],
      { cwd, env, windowsHide: true, stdio: 'inherit' });
    if (trace) trace.time('cliCargoBuild', build); else build();
    if (profile === 'desktop-local' && runtimeSourceSha) {
      const entry = safe.fileEntry(root, shimRel);
      if (entry.status === 'file') {
        fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
        fs.writeFileSync(receiptPath, JSON.stringify({
          formatVersion: 1,
          buildProfile: profile,
          sourceSha: runtimeSourceSha,
          binary: { path: shimRel, bytes: entry.bytes, sha256: entry.sha256 },
        }, null, 2) + '\n');
      }
    }
  }
  const shim = safe.resolveSafe(root, shimRel);
  const bin = path.join(destination, 'Bin');
  io.directory(bin);
  for (const name of ['huiyu-cli.exe', 'huiyu-mcp.exe', 'cli-anything-huiyu.exe']) io.copy(shim, path.join(bin, name));
  const target = path.join(destination, 'Tools/CLI');
  io.directory(target);
  for (const name of ['LICENSE', 'tool.json', 'mcp-tools.json', 'engine-manifest.json']) {
    io.copy(safe.resolveSafe(root, 'tools/cli-anything-huiyu/' + name), path.join(target, name));
  }
}
export function verifyDesktopCli(stage: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:HUIYU_CLI_|NODE_|MUSE_TOKEN)/i.test(key)) delete env[key];
  const run = (name: string, args: string[], input = '') => execFileSync(path.join(stage, 'Bin', name), args,
    { input, env, windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: 'pipe' });
  if (fs.existsSync(path.join(stage, 'Engine/Node/node.exe')) ||
    fs.readdirSync(path.join(stage, 'Tools/CLI')).some(name => /\.mjs$/i.test(name))) throw Error('Legacy CLI runtime staged');
  if (!JSON.parse(run('cli-anything-huiyu.exe', ['key'])).requestKey) throw Error('CLI alias failed');
  const help = JSON.parse(run('huiyu-cli.exe', ['--json', 'help', 'mcp']));
  const draw = JSON.parse(run('huiyu-cli.exe', ['help', 'draw'])).commands.draw;
  const video = JSON.parse(run('huiyu-cli.exe', ['help', 'video'])).commands.video;
  const config = JSON.parse(run('huiyu-cli.exe', ['--json', 'mcp-config']));
  if (!help.commands?.mcp || config.mcpServers?.huiyu?.command !== path.join(stage, 'Bin/huiyu-mcp.exe')) throw Error('CLI staging check failed');
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stage', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'huiyu_query', arguments: { action: 'key' } } },
  ];
  const input = messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join('');
  const replies = run('huiyu-mcp.exe', [], input).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const result = (id: number) => replies.find(reply => reply.id === id)?.result;
  const properties = (name: string) => result(2)?.tools?.find((tool: { name: string }) => tool.name === name)?.inputSchema.properties;
  const bounds = properties('huiyu_draw')?.steps?.description;
  if (!/1–60.+1–100.+固定采样/.test(bounds) || !draw.about.includes(bounds) ||
    !video.about.includes(properties('huiyu_media')?.duration?.description) ||
    !properties('huiyu_query')?.action.enum.includes('wait') || !properties('huiyu_vision')?.action.enum.includes('upload')) {
    throw Error('CLI/MCP parameter mismatch');
  }
  if (!result(1)?.serverInfo || !result(2)?.tools?.some((tool: { name: string }) => tool.name === 'huiyu_query')
    || !result(3)?.structuredContent?.requestKey || result(3).isError) throw Error('MCP staging check failed');
}
function stageBundledVoiceFiles(root: string, gateway: string, io = directIO) {
  for (const name of bundledVoiceFiles) {
    const source = safe.resolveSafe(root, name);
    const entry = fs.statSync(source);
    if (!entry.isFile() || !entry.size) throw Error('Missing or empty bundled voice file: ' + name);
    const target = path.join(gateway, voiceInstallPath(name));
    io.directory(path.dirname(target));
    io.copy(source, target);
  }
}
function stageSdCppAdaLibrary(root: string, gateway: string, io: StagingIO, logger: Logger) {
  const pinFile = safe.resolveSafe(root, 'tools/inference/sdcpp-ada/stable-diffusion.sha256');
  if (!fs.existsSync(pinFile)) return;
  const expectedSha = fs.readFileSync(pinFile, 'utf8').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) throw Error('Invalid sdcpp-ada stable-diffusion.sha256');
  const candidates = [
    'tools/inference/sdcpp-ada/stable-diffusion.dll',
    'runtime/cache/sd-cpp-sm89-v1/stable-diffusion.dll',
  ];
  let matched: string | undefined;
  for (const relPath of candidates) {
    const entry = safe.fileEntry(root, relPath);
    if (entry.status === 'file' && entry.sha256 === expectedSha) {
      matched = safe.resolveSafe(root, relPath);
      break;
    }
  }
  if (!matched) {
    if (process.env.AICS_REQUIRE_SDCPP_ADA === '1') {
      throw Error(`Missing pinned sdcpp-ada stable-diffusion.dll (${expectedSha.slice(0, 12)})`);
    }
    logger(`[stage] sdcpp-ada skipped (no local stable-diffusion.dll matching ${expectedSha.slice(0, 12)})`);
    return;
  }
  const targetDir = path.join(gateway, 'Tools/inference/sdcpp-ada');
  io.directory(targetDir);
  io.copy(matched, path.join(targetDir, 'stable-diffusion.dll'));
  logger(`[stage] sdcpp-ada -> Tools/inference/sdcpp-ada/stable-diffusion.dll (${expectedSha.slice(0, 12)})`);
}
function stageSdCppPngServer(root: string, gateway: string, io: StagingIO) {
  const dir = 'tools/inference/sdcpp-ada';
  const pin = fs.readFileSync(safe.resolveSafe(root, `${dir}/sd-server-png.sha256`), 'utf8').trim();
  const rel = `${dir}/sd-server-png.exe`;
  const entry = safe.fileEntry(root, rel);
  if (!/^[a-f0-9]{64}$/.test(pin) || entry.status !== 'file' || entry.sha256 !== pin) {
    throw Error('Missing or mismatched pinned sd.cpp PNG server');
  }
  const installed = path.join(gateway, 'Tools/inference/sdcpp-ada');
  io.directory(installed);
  io.copy(safe.resolveSafe(root, rel), path.join(installed, 'sd-server-png.exe'));
  // Both the PNG server and the optional Ada DLL share the sd.cpp license.
  io.copy(safe.resolveSafe(root, `${dir}/SDCPP-LICENSE.txt`), path.join(installed, 'SDCPP-LICENSE.txt'));
  io.copy(safe.resolveSafe(root, `${dir}/png-server/THIRD_PARTY_LICENSES.txt`), path.join(installed, 'PNG-LICENSE.txt'));
}

function resolveNpmInvocation() {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs/node_modules/npm/bin/npm-cli.js')];
  const cli = candidates.find(file => file && fs.existsSync(file));
  if (cli) return { command: process.execPath, args: [cli] };
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: [] as string[] };
}
function publishStage(tempStage: string, stage: string, logger: Logger) {
  const backup = `${stage}.previous-${process.pid}-${crypto.randomUUID()}`;
  let moved = false;
  try { if (fs.existsSync(stage)) { fs.renameSync(stage, backup); moved = true; } fs.renameSync(tempStage, stage); }
  catch (error) { if (moved && !fs.existsSync(stage)) fs.renameSync(backup, stage); throw error; }
  if (moved) { try { fs.rmSync(backup, { recursive: true, force: true }); } catch { logger('[stage] Previous stage retained for cleanup'); } }
}
// This inventory describes the actual packaged bytes, not the source tree.
// It lets a later installer distinguish retired application files from extras.
async function writeResourceInventory(stage: string, trace: DesktopStageTrace) {
  const names: string[] = [];
  function visit(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) names.push(path.relative(stage, file).replaceAll('\\', '/'));
      else throw Error(`Bundled resource is not a regular file: ${file}`);
    }
  }
  trace.time('inventoryScan', () => {
    visit(stage);
    names.sort((a, b) => a.localeCompare(b, 'en'));
  });
  const entries = await trace.timeAsync('inventoryIdentity', () => safe.fileEntriesParallel(stage, names));
  const files = entries.map(identity => {
    if (identity.status !== 'file') throw Error(`Cannot inventory bundled resource: ${identity.path}`);
    return { path: identity.path, bytes: identity.bytes, sha256: identity.sha256 };
  });
  const bytes = resourceInventory(files);
  fs.writeFileSync(path.join(stage, 'System/Manifests/bundled-resource-inventory.json'), bytes);
  const resourceBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  trace.volume('inventoryIdentities', files.length, resourceBytes);
  return { files: files.length + 1, bytes: resourceBytes + bytes.length };
}
function resourceInventory(files: { path: string; bytes: number; sha256: string }[]) {
  assertNativeDesktopFiles(files.map(file => file.path));
  return Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'huiyu-bundled-resources', files }));
}
async function stageResources(options: StageOptions = {}) {
  const root = fs.realpathSync(options.root || ROOT);
  const buildProfile = options.buildProfile || 'release';
  const trace = new DesktopStageTrace();
  let status: 'ok' | 'failed' = 'failed';
  try {
    const result = await safe.withLocalFileHashes(() => stageResourcesBound(root, buildProfile, options, trace),
      buildProfile === 'desktop-local'
        ? { buildProfile, cacheFile: path.join(root, 'runtime/desktop-build-cache/local-file-hashes.json') }
        : { buildProfile });
    status = 'ok';
    return result;
  } finally {
    (options.logger || console.log)(`[stage:metrics] ${JSON.stringify(trace.report(status, buildProfile))}`);
  }
}
async function stageResourcesBound(root: string, buildProfile: DesktopBuildProfile, options: StageOptions, trace: DesktopStageTrace) {
  const started = performance.now();
  const stage = path.resolve(options.stage || path.join(root, 'desktop-tauri/src-tauri/resources'));
  const rel = path.relative(root, stage).replaceAll('\\', '/');
  if (rel !== 'desktop-tauri/src-tauri/resources') throw Error('Resource staging is restricted to desktop-tauri/src-tauri/resources');
  safe.resolveSafe(root, rel, true);
  const logger = options.logger || console.log, profile = options.resourceProfile || process.env.AICS_DESKTOP_RESOURCE_PROFILE || 'full';
  if (!['full', 'base', 'slim'].includes(profile)) throw Error('Resource profile must be full, base or slim');
  const runtime = trace.time('initialRuntimeBinding', () => runtimeBuild(root, buildProfile)); // Fail before replacing or copying anything if source/executable binding is stale.
  const catalogRows = trace.time('catalogValidatedRead', () => catalog.read(root));
  const catalogSnapshot = catalogRows !== null;
  for (const name of OFFLINE_TOOLS) {
    const file = safe.resolveSafe(root, `tools/${name}`);
    if (!fs.statSync(file).isFile() || fs.statSync(file).size === 0) throw Error(`Missing offline resource assistant: ${name}`);
  }
  fs.mkdirSync(path.dirname(stage), { recursive: true });
  const temporary = fs.mkdtempSync(`${stage}.tmp-${process.pid}-`);
  const generated = path.join(temporary, 'Resources');
  const system = path.join(temporary, 'System');
  const extensions = path.join(temporary, 'Extensions');
  const engine = path.join(temporary, 'Engine');
  for (const dir of [generated, extensions, engine, path.join(system, 'Manifests')]) fs.mkdirSync(dir, { recursive: true });
  const local = buildProfile === 'desktop-local';
  let incremental: LocalResourceStage | undefined;
  try {
    if (local && fs.existsSync(stage)) incremental = trace.time('previousStageSnapshot', () => new LocalResourceStage(root, stage, temporary, options.source, trace, resourceOwnership(root, stage)));
    const destination = incremental ? stage : temporary;
    const gateway = path.join(destination, 'Resources');
    const io: StagingIO = incremental
      ? { copy: incremental.copy.bind(incremental), directory: incremental.directory.bind(incremental) }
      : { ...directIO, copy: (from, to) => trace.time('freshCopy', () => directIO.copy(from, to)) };
    const assets: Array<{ rel: string; sourceBytes: number }> = [];
    const report = trace.time('runtimePayload', () => copyRustPayload(root, engine, buildProfile, runtime));
    fs.writeFileSync(path.join(extensions, 'python-extension.json'), pythonExtensionManifest(root));
    fs.writeFileSync(path.join(extensions, 'qq-extension.json'), qqExtensionManifest(root));
    fs.writeFileSync(path.join(extensions, 'live2d-extension.json'), live2dExtensionManifest(root));
    fs.writeFileSync(path.join(extensions, acceleratorManifest), desktopAcceleratorManifest(root));
    fs.writeFileSync(path.join(extensions, h3RuntimeManifest), desktopH3RuntimeManifest(root));
    const runners = desktopRunnerPayload(root, local);
    fs.writeFileSync(path.join(extensions, nativeRunnersManifest), runners.manifest);
    for (const item of [...runners.voiceFiles, ...runners.h3Files]) {
      const target = path.join(destination, item.path);
      io.directory(path.dirname(target));
      io.copy(item.source, target);
    }
    if (!runners.voiceFiles.length) logger('[stage] 未提供 VoxCPM2 执行器或分发包；此构建仅可使用工作区已有的兼容执行器。');
    if (process.env.AICS_BUNDLE_QQ_SDK === '1') stageQqExtension(root, path.join(destination, 'Extensions'), io);
    trace.time('cliStaging', () => stageDesktopCli(root, destination, io, trace, buildProfile, report.source));
    if (process.env.AICS_REQUIRE_SDCPP_ADA === '1') stageSdCppAdaLibrary(root, destination, io, logger);
    stageSdCppPngServer(root, destination, io);
    io.directory(path.join(destination, 'System/Installer'));
    io.copy(safe.resolveSafe(root, 'desktop-tauri/src-tauri/installer/generated/HuiyuResourceCleanup.exe'), path.join(destination, 'System/Installer/ResourceCleanup.exe'));
    for (const source of ENTRIES) {
      const from = safe.resolveSafe(root, source);
      const assetStage = source === 'assets' ? incremental : undefined;
      const to = source === 'tools' ? path.join(destination, 'Tools') : path.join(gateway, source);
      trace.time('resourceTree/' + source, () => copyDir(from, to, (file, entry) => {
        const rel = path.relative(from, file).split(path.sep);
        if (source === 'data' && !includeData(rel, file, catalogSnapshot, incremental ? entry : undefined)) return false;
        if(source==='tools'&&!includeTools(rel,file))return false;
        // Desktop dist/ is served locally over loopback; skip precompressed copies when the
        // original file exists to avoid duplicating bytes inside the NSIS archive.
        if (source === 'dist' && /\.(?:br|gz)$/i.test(file) && fs.existsSync(file.replace(/\.(?:br|gz)$/i, ''))) return false;
        // For data/, modern clients use Brotli and others fall back to the raw file.
        if (source === 'data' && file.endsWith('.gz') && fs.existsSync(file.replace(/\.gz$/, '.br'))) return false;
        if (source === 'assets' && !includeAsset(rel.join('/'), profile)) return false;
        // Promotional screenshots are referenced only by repository READMEs.
        if (source === 'docs' && rel[0] === 'images' && rel[1] === 'software-preview') return false;
        return !/\.(?:[cm]?ts|map|py[cdow]?|whl)$/i.test(file) && !['node_modules', '.git', '__pycache__'].includes(path.basename(file));
      }, assetStage ? {
        directory: io.directory,
        copy(file, destination) {
          assetStage.copy(file, destination, sourceBytes => {
            const entry = { rel: path.relative(from, file).replaceAll('\\', '/'), sourceBytes };
            assets.push(entry);
            return !profileTransformsAsset(entry, profile);
          });
        },
      } : io));
      logger(`[stage] ${source} -> ${path.relative(destination, to)}`);
    }
    const scripts = path.join(gateway, 'scripts/lib'); io.directory(scripts);
    for (const name of ['managed-comfyui.ps1', 'prepare-ai-environment.ps1']) io.copy(safe.resolveSafe(root, `scripts/lib/${name}`), path.join(scripts, name));
    stageBundledVoiceFiles(root, destination, io);
    if (incremental) {
      const staged = incremental;
      assets.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
      await trace.timeAsync('assetProfile', () => applyResourceProfile({ root, gatewayRoot: gateway, profile, local: {
        assets,
        readOriginal: name => staged.readSource(path.join(root, 'assets', name)),
        readThumbnail: name => staged.stagedBytes('Resources/assets/' + name),
        stageAsset: (name, bytes) => staged.write(path.join(gateway, 'assets', name), bytes),
        stageReport: bytes => staged.write(path.join(gateway, 'resource-layers.json'), bytes),
      } }));
    } else {
      trace.time('assetProfile', () => execFileSync(process.execPath, [path.join(import.meta.dirname, 'desktop-resource-profile.ts'), root, gateway, profile], { windowsHide: true, stdio: 'pipe' }));
    }
    if (catalogRows) {
      await timeDesktopBuild('compact catalog seed', () => trace.time('compactCatalogSeed', () => catalog.writeCatalogPack(root, path.join(generated, catalog.CATALOG_PACK), catalogRows)));
      const count = await timeDesktopBuild('remote scene recipes', () =>
        trace.timeAsync('sceneRecipes', () => stageRemoteSceneRecipes(root, generated, catalogRows, local, logger)));
      logger(`[stage] 远程场景配方 ${count} 条`);
    }
    let fresh: { files: number; bytes: number } | undefined;
    if (incremental) {
      for (const dir of ['Engine', 'Resources', 'Extensions', 'System']) copyDir(path.join(temporary, dir), path.join(stage, dir), undefined, io);
      const staged = incremental;
      trace.time('inventory', () => staged.write(path.join(stage, 'System/Manifests/bundled-resource-inventory.json'), resourceInventory(staged.inventory())));
    } else fresh = await trace.timeAsync('inventory', () => writeResourceInventory(temporary, trace));
    const after = trace.time('finalRuntimeBinding', () => runtimeBuild(root, buildProfile));
    if (after.receipt.source.sha256 !== report.source || after.receipt.binary.sha256 !== report.runtime.sha256) throw Error('Rust build changed during staging');
    if (incremental) {
      const staged = incremental;
      const result = trace.time('publish', () => staged.publish());
      logger(syncSummary('静态资源暂存', result.skipped, result.written, result.removed, Math.round(performance.now() - started)));
    } else {
      trace.time('publish', () => publishStage(temporary, stage, logger));
      if (fresh) {
        trace.volume('publishedWrites', fresh.files, fresh.bytes);
        if (local) logger(syncSummary('静态资源首次暂存', 0, fresh.files, 0, Math.round(performance.now() - started)));
      }
    }
    trace.time('cliSelfCheck', () => verifyDesktopCli(stage));
    logger('[stage] CLI help, MCP configuration, handshake and local tool call verified');
    logger(`[stage] Rust payload staged; releaseReady=${report.releaseReady}`);
    return { stage, runtimeExecutable: path.join(stage, 'Engine/huiyu-runtime.exe'), releaseReady: report.releaseReady, pending: report.pending };
  } finally {
    if (!incremental?.requiresRecovery && fs.existsSync(temporary)) {
      fs.rmSync(safe.resolveSafe(root, path.relative(root, temporary)), { recursive: true, force: true });
    }
  }
}
if (import.meta.main) withWorkspaceLock({ workspaceRoot: ROOT }, () => stageResources()).catch((error: any) => { console.error(`[stage] FAIL ${error.message}`); process.exitCode = 1; });
export { includeData, resolveNpmInvocation, stageBundledVoiceFiles, stageDesktopCli, stageResources };
