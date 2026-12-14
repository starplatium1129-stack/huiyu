// Stage the Rust gateway and the tools that it launches on demand.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { withWorkspaceLock } from '../lib/workspace-lock.ts';
import { copyRustPayload, runtimeBuild } from './desktop-rust-inputs.ts';
import * as catalog from '../lib/catalog-snapshot.ts';
import { desktopBuildEnvironment, timeDesktopBuild, type DesktopBuildProfile } from '../lib/desktop-build-environment.ts';
import type { Snapshot } from '../lib/delivery-core.ts';
import { LocalResourceStage, stageRemoteSceneRecipes } from '../lib/desktop-local-resource-stage.ts';
import { applyResourceProfile, includeAsset, profileTransformsAsset } from './desktop-resource-profile.ts';
import * as safe from '../lib/delivery-paths.ts';
import { pythonExtensionManifest, assertNativeDesktopFiles, bundledVoiceFiles, voiceInstallPath } from '../lib/desktop-python-extension.ts';
import { qqExtensionManifest } from '../lib/desktop-qq-extension.ts';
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
const DATA_SHARDS=new Set(['catalog','blueprints','popular','references','scenes','tags']);
// These HTTP responses come from Catalog::projection, before static files.
// Keep raw products for native maintenance and remote publication readers.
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
  if(parts[0]==='voice') return parts.length===1 ? fs.statSync(file).isDirectory() : parts.length===2&&parts[1]==='managed-voice-packs.json';
  return parts.length===1&&TOOLS.has(parts[0].replace(/\.(?:br|gz)$/i,''));
}
function includeData(parts: string[], file: string, catalogSnapshot = false, entry?: fs.Dirent): boolean {
  if(parts.some(part=>part.startsWith('.')))return false;
  if(catalogSnapshot&&parts.length===1&&/\.(?:br|gz)$/i.test(parts[0])&&CATALOG_PROJECTED_DATA.has(parts[0].replace(/\.(?:br|gz)$/i,'')))return false;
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
const launcherFlags = ['--edition=2024', '-C', 'opt-level=s', '-C', 'strip=symbols'];

function compileLauncher(root: string, launcher: string, executable: string, env: NodeJS.ProcessEnv) {
  execFileSync('rustc', [...launcherFlags, launcher, '-o', executable],
    { cwd: root, env, windowsHide: true, stdio: 'inherit' });
  fs.rmSync(executable.replace(/\.exe$/, '.pdb'), { force: true });
}

function cachedLauncher(root: string, launcher: string, env: NodeJS.ProcessEnv) {
  const compiler = execFileSync('rustc', ['-vV'], { cwd: root, env, windowsHide: true, encoding: 'utf8' });
  const source = safe.fileEntry(root, 'tools/cli-anything-huiyu/launcher.rs');
  if (source.status !== 'file') throw Error('Cannot bind CLI launcher source: ' + source.message);
  const key = safe.sha256(JSON.stringify({ source: source.sha256, compiler, launcherFlags }));
  const cache = 'runtime/desktop-build-cache/cli-anything-huiyu';
  const executable = cache + '/' + key + '.exe', receipt = cache + '/' + key + '.json';
  try {
    const expected = safe.readJson(root, receipt).value, binary = safe.fileEntry(root, executable);
    if (expected.key === key && binary.status === 'file' && binary.sha256 === expected.sha256 && binary.bytes === expected.bytes) {
      return safe.resolveSafe(root, executable);
    }
  } catch (error) {
    // A partial or stale cache is rebuildable. Unsafe paths still fail the
    // path checks before any new file is created or replaced below.
    void error;
  }
  const directory = safe.resolveSafe(root, cache, true);
  fs.mkdirSync(directory, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(directory, 'build-'));
  const binaryPath = path.join(scratch, 'cli-anything-huiyu.exe');
  const receiptPath = path.join(scratch, 'receipt.json');
  try {
    compileLauncher(root, launcher, binaryPath, env);
    const result = safe.fileEntry(scratch, 'cli-anything-huiyu.exe');
    const after = safe.fileEntry(root, source.path);
    if (result.status !== 'file' || after.status !== 'file' || after.sha256 !== source.sha256) throw Error('CLI launcher changed during compilation');
    fs.writeFileSync(receiptPath, JSON.stringify({ key, sha256: result.sha256, bytes: result.bytes }), { flag: 'wx' });
    fs.renameSync(binaryPath, safe.resolveSafe(root, executable, true));
    fs.renameSync(receiptPath, safe.resolveSafe(root, receipt, true));
    return safe.resolveSafe(root, executable);
  } finally {
    fs.rmSync(safe.resolveSafe(root, path.relative(root, scratch)), { recursive: true, force: true });
  }
}

function stageDesktopCli(root: string, destination: string, io = directIO) {
  const source = safe.resolveSafe(root, 'tools/cli-anything-huiyu');
  const target = path.join(destination, 'Tools/CLI');
  io.directory(target);
  const pkg = safe.readJson(root, 'tools/cli-anything-huiyu/package.json').value as { files?: unknown };
  const pkgFiles = Array.isArray(pkg?.files) ? pkg.files.filter((f): f is string => typeof f === 'string') : [];
  for (const name of [...new Set([...pkgFiles, 'package.json', 'LICENSE'])]) {
    io.copy(safe.resolveSafe(source, name), path.join(target, name));
  }
  const launcher = safe.resolveSafe(source, 'launcher.rs');
  const env = desktopBuildEnvironment(root);
  const binary = cachedLauncher(root, launcher, env);
  const bin = path.join(destination, 'Bin'), node = path.join(destination, 'Engine/Node');
  io.directory(bin);
  io.directory(node);
  for (const name of ['huiyu-cli.exe', 'huiyu-mcp.exe', 'cli-anything-huiyu.exe']) io.copy(binary, path.join(bin, name));
  io.copy(safe.resolveSafe(root, 'node_modules/node-win-x64/bin/node.exe'), path.join(node, 'node.exe'));
  io.copy(safe.resolveSafe(root, 'tools/qq/Node-LICENSE.txt'), path.join(node, 'Node-LICENSE.txt'));
}
// Exercise Node and the actual stdio entry point. --version is handled
// entirely by the Rust launcher, so it cannot detect a missing runtime.
function verifyDesktopCli(stage: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:HUIYU_CLI_|NODE_|MUSE_TOKEN)/i.test(key)) delete env[key];
  const run = (name: string, args: string[], input = '') => execFileSync(path.join(stage, 'Bin', name), args,
    { input, env, windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: 'pipe' });
  const help = JSON.parse(run('huiyu-cli.exe', ['--json', 'help', 'mcp']));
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

function stageQqSdk(root: string, gateway: string, io = directIO) {
  const qq = path.join(gateway, 'Extensions/qq-sdk');
  const modules = path.join(qq, 'node_modules');
  const sdkModule = safe.resolveSafe(root, 'node_modules/@tencent-connect/qqbot-nodejs');
  const sdkTarget = path.join(modules, '@tencent-connect/qqbot-nodejs');
  const resolveSdkDep = createRequire(path.join(sdkModule, 'package.json'));
  const wsModule = path.dirname(resolveSdkDep.resolve('ws/package.json'));
  const wsTarget = path.join(modules, 'ws');
  io.directory(qq);
  io.copy(safe.resolveSafe(root, 'scripts/maintenance/qq-sdk-worker.mjs'), path.join(qq, 'sdk-worker.mjs'));
  copyDir(path.join(sdkModule, 'dist'), path.join(sdkTarget, 'dist'), file => fs.statSync(file).isDirectory() || file.endsWith('.js'), io);
  copyDir(path.join(wsModule, 'lib'), path.join(wsTarget, 'lib'), undefined, io);
  for (const name of ['package.json', 'LICENSE']) {
    io.copy(path.join(sdkModule, name), path.join(sdkTarget, name));
    io.copy(path.join(wsModule, name), path.join(wsTarget, name));
  }
  for (const name of ['index.js', 'wrapper.mjs', 'browser.js']) {
    io.copy(path.join(wsModule, name), path.join(wsTarget, name));
  }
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
async function writeResourceInventory(stage: string) {
  const names: string[] = [];
  function visit(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) names.push(path.relative(stage, file).replaceAll('\\', '/'));
      else throw Error(`Bundled resource is not a regular file: ${file}`);
    }
  }
  visit(stage);
  names.sort((a, b) => a.localeCompare(b, 'en'));
  const entries = await safe.fileEntriesParallel(stage, names);
  const files = entries.map(identity => {
    if (identity.status !== 'file') throw Error(`Cannot inventory bundled resource: ${identity.path}`);
    return { path: identity.path, bytes: identity.bytes, sha256: identity.sha256 };
  });
  fs.writeFileSync(path.join(stage, 'System/Manifests/bundled-resource-inventory.json'), resourceInventory(files));
}
function resourceInventory(files: { path: string; bytes: number; sha256: string }[]) {
  assertNativeDesktopFiles(files.map(file => file.path));
  return Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'huiyu-bundled-resources', files }));
}
async function stageResources(options: StageOptions = {}) {
  const root = fs.realpathSync(options.root || ROOT);
  const buildProfile = options.buildProfile || 'release';
  return safe.withLocalFileHashes(() => stageResourcesBound(root, buildProfile, options),
    buildProfile === 'desktop-local'
      ? { buildProfile, cacheFile: path.join(root, 'runtime/desktop-build-cache/local-file-hashes.json') }
      : { buildProfile });
}
async function stageResourcesBound(root: string, buildProfile: DesktopBuildProfile, options: StageOptions) {
  const stage = path.resolve(options.stage || path.join(root, 'desktop-tauri/src-tauri/resources'));
  const rel = path.relative(root, stage).replaceAll('\\', '/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel) || ['data', 'assets', 'dist', 'tools', 'docs', 'runtime-rs'].some(dir => rel === dir || rel.startsWith(dir + '/'))) throw Error('Staging destination must be an isolated child of workspace');
  safe.resolveSafe(root, rel, true);
  const logger = options.logger || console.log, profile = options.resourceProfile || process.env.AICS_DESKTOP_RESOURCE_PROFILE || 'full';
  if (!['full', 'base', 'slim'].includes(profile)) throw Error('Resource profile must be full, base or slim');
  const runtime = runtimeBuild(root, buildProfile); // Fail before replacing or copying anything if source/executable binding is stale.
  const catalogRows = catalog.read(root);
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
    if (local && fs.existsSync(stage)) incremental = new LocalResourceStage(root, stage, temporary, options.source);
    const destination = incremental ? stage : temporary;
    const gateway = path.join(destination, 'Resources');
    const io: StagingIO = incremental
      ? { copy: incremental.copy.bind(incremental), directory: incremental.directory.bind(incremental) } : directIO;
    const assets: Array<{ rel: string; sourceBytes: number }> = [];
    const report = copyRustPayload(root, engine, buildProfile, runtime);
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
    if (process.env.AICS_BUNDLE_QQ_SDK === '1') stageQqSdk(root, destination, io);
    stageDesktopCli(root, destination, io);
    if (process.env.AICS_REQUIRE_SDCPP_ADA === '1') stageSdCppAdaLibrary(root, destination, io, logger);
    stageSdCppPngServer(root, destination, io);
    io.directory(path.join(destination, 'System/Installer'));
    io.copy(safe.resolveSafe(root, 'desktop-tauri/src-tauri/installer/generated/HuiyuResourceCleanup.exe'), path.join(destination, 'System/Installer/ResourceCleanup.exe'));
    for (const source of ENTRIES) {
      const from = safe.resolveSafe(root, source);
      const assetStage = source === 'assets' ? incremental : undefined;
      const to = source === 'tools' ? path.join(destination, 'Tools') : path.join(gateway, source);
      copyDir(from, to, (file, entry) => {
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
      } : io);
      logger(`[stage] ${source} -> ${path.relative(destination, to)}`);
    }
    const scripts = path.join(gateway, 'scripts/lib'); io.directory(scripts);
    for (const name of ['managed-comfyui.ps1', 'prepare-ai-environment.ps1']) io.copy(safe.resolveSafe(root, `scripts/lib/${name}`), path.join(scripts, name));
    stageBundledVoiceFiles(root, destination, io);
    if (incremental) {
      const staged = incremental;
      assets.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
      await applyResourceProfile({ root, gatewayRoot: gateway, profile, local: {
        assets,
        readOriginal: name => staged.readSource(path.join(root, 'assets', name)),
        readThumbnail: name => staged.stagedBytes('Resources/assets/' + name),
        stageAsset: (name, bytes) => staged.write(path.join(gateway, 'assets', name), bytes),
        stageReport: bytes => staged.write(path.join(gateway, 'resource-layers.json'), bytes),
      } });
    } else {
      execFileSync(process.execPath, [path.join(import.meta.dirname, 'desktop-resource-profile.ts'), root, gateway, profile], { windowsHide: true, stdio: 'pipe' });
    }
    if (catalogRows) {
      await timeDesktopBuild('compact catalog seed', () => catalog.writeCatalogPack(root, path.join(generated, catalog.CATALOG_PACK), catalogRows));
      const count = await timeDesktopBuild('remote scene recipes', () =>
        stageRemoteSceneRecipes(root, generated, catalogRows, local, logger));
      logger(`[stage] 远程场景配方 ${count} 条`);
    }
    if (incremental) {
      for (const dir of ['Engine', 'Resources', 'Extensions', 'System']) copyDir(path.join(temporary, dir), path.join(stage, dir), undefined, io);
      incremental.write(path.join(stage, 'System/Manifests/bundled-resource-inventory.json'), resourceInventory(incremental.inventory()));
    } else await writeResourceInventory(temporary);
    const after = runtimeBuild(root, buildProfile);
    if (after.receipt.source.sha256 !== report.source || after.receipt.binary.sha256 !== report.runtime.sha256) throw Error('Rust build changed during staging');
    if (incremental) {
      const result = incremental.publish();
      logger(`[stage] 增量暂存替换 ${result.written} 个文件，清理 ${result.removed} 个旧文件`);
    } else publishStage(temporary, stage, logger);
    verifyDesktopCli(stage);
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
