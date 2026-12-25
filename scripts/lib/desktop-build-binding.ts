import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import * as identity from './delivery-core.ts';
import type { Selection, Snapshot } from './delivery-core.ts';
import * as deliveryPaths from './delivery-paths.ts';
import * as dataVersion from './data-version.ts';
import {
  desktopHostExecutable, desktopBuildProfile, desktopRuntimeExecutable, resolveSdkRoot, sdkInputSnapshot,
  type DesktopBuildProfile,
} from './desktop-build-environment.ts';
import { COMPRESSIBLE } from './precompressed-artifacts.ts';
import { createHash, randomUUID } from 'node:crypto';
import { hasPendingStaticRetirements } from './desktop-output-ownership.ts';
import * as installerBinding from './desktop-installer-binding.ts';
import { voiceBuildInputs, h3BuildInputs } from './desktop-native-distribution.ts';

const webUiOutputs: Selection[] = [{ kind: 'tree', path: 'dist' }];
const shellUiOutputs: Selection[] = [{ kind: 'tree', path: 'desktop-tauri/web' }];
const uiOutputs: Selection[] = [...webUiOutputs, ...shellUiOutputs];
const hostOutputs: Selection[] = [{ kind: 'file', path: desktopHostExecutable('desktop-local') }];
const uiSections = ['src/', 'public/', 'css/', 'assets/chibi/', 'types/'];
const trayOnlyFiles = new Set(['tray-menu.html', 'src/tray-menu.ts', 'src/assets/css/tray-menu.css']);
const shellOnlySections = ['public/', 'types/', 'src/assets/css/', 'src/platform/', 'src/api/'];
const shellOnlyFiles = new Set([
  'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json', 'tsconfig.app.json',
  'resource-assistant.html', 'tray-menu.html',
  'src/tray-menu.ts', 'src/resource-assistant.ts', 'src/views/ResourceAssistantView.vue',
  'src/composables/usePressRipple.ts', 'src/utils/scrollbarVisibility.ts',
  'src/i18n/runtime.ts', 'src/i18n/locales.ts', 'src/i18n/shell.ts',
  'src/i18n/resourceAssistant.ts', 'src/i18n/en/resourceAssistant.ts', 'src/i18n/ja/resourceAssistant.ts',
  'scripts/maintenance/precompress.ts', 'scripts/maintenance/prepare-tauri.ts',
  'scripts/lib/desktop-ui-stage.ts', 'scripts/lib/desktop-output-ownership.ts', 'scripts/lib/desktop-local-resource-stage.ts',
]);
const uiFiles = new Set([
  'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json', 'tsconfig.app.json',
  'index.html', 'companion.html', 'resource-assistant.html', 'tray-menu.html', 'try.html',
  'assets/favicon.svg', 'assets/logo.svg', 'assets/logo-light.svg', 'assets/theme-bootstrap.ts', 'assets/theme-bootstrap.js',
  'data/popular-onboarding.json', 'data/presets.json', 'data/tags-dictionary.json',
  'scripts/lib/data-version.ts', 'scripts/lib/precompressed-artifacts.ts', 'scripts/lib/route-byte-hints.mts',
  'scripts/lib/studio-browser-catalogs.mts', 'scripts/maintenance/first-screen-deps.ts',
  'scripts/maintenance/check-bundle-budget.ts', 'scripts/maintenance/precompress.ts', 'scripts/maintenance/prepare-tauri.ts',
  'scripts/lib/desktop-ui-stage.ts', 'scripts/lib/desktop-output-ownership.ts', 'scripts/lib/desktop-local-resource-stage.ts',
]);
const viteEnvFiles = ['.env', '.env.local', '.env.production', '.env.production.local', '.env.desktop', '.env.desktop.local'];
const viteEnvPattern = /^(?:VITE_|BROWSERSLIST|NODE_ENV$|NODE_OPTIONS$)/i;
const nativeEnvPattern = /^(?:TAURI_|AICS_BUNDLED_UI_VERIFIED$|CARGO_(?:HOME$|BUILD_|TARGET_|PROFILE_)|RUST(?:FLAGS|C|UP_TOOLCHAIN$)|(?:CC|CXX|AR|CFLAGS|CXXFLAGS|LDFLAGS)(?:_|$)|LIB(?:PATH)?$|INCLUDE$|LINK$)/i;

type LocalBuildInputs = { frontend: string; webFrontend?: string; shellFrontend?: string; host: string; data?: string };
type LocalReuse = { build: Snapshot; inputs: LocalBuildInputs };

function digest(value: unknown) {
  return deliveryPaths.sha256(deliveryPaths.canonical(value));
}

function relevantEnv(env: NodeJS.ProcessEnv, pattern: RegExp) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => pattern.test(key)));
}

function fileInputs(root: string, names: string[]) {
  const scan = deliveryPaths.pathScan(root);
  return names.sort().map(name => {
    const entry = deliveryPaths.fileEntry(root, name, scan);
    if (entry.status !== 'file' && entry.status !== 'missing') throw Error(`Unsafe desktop build input: ${name}`);
    return entry.status === 'file' ? [entry.path, entry.bytes, entry.sha256] : [entry.path, null];
  });
}

function frontendEnvAndData(root: string) {
  return fileInputs(root, [...viteEnvFiles, ...dataVersion.VERSIONED_FILES.map(file => `data/${file}`)]);
}

function frontendInput(root: string, source: Snapshot, env: NodeJS.ProcessEnv) {
  const entries = source.entries.filter(({ path }) => uiFiles.has(path) || uiSections.some(prefix => path.startsWith(prefix))
    // Static JSON modules are imported from these runtime source trees.
    || (/^(runtime-rs\/src\/|tools\/inference\/).*\.json$/i.test(path)));
  // Vite copies public/ itself, including any local files ignored by Git.
  const publicFiles = identity.snapshot(root, [{ kind: 'tree', path: 'public' }]);
  if (publicFiles.status !== 'complete') throw Error('Unsafe or missing frontend public inputs');
  return digest({ entries, publicFiles: publicFiles.sha256, external: frontendEnvAndData(root),
    versions: process.versions, env: relevantEnv(env, viteEnvPattern) });
}

function webFrontendInput(root: string, source: Snapshot, env: NodeJS.ProcessEnv) {
  const entries = source.entries.filter(({ path }) => !trayOnlyFiles.has(path)
    && (uiFiles.has(path) || uiSections.some(prefix => path.startsWith(prefix))
      || (/^(runtime-rs\/src\/|tools\/inference\/).*\.json$/i.test(path))));
  const publicFiles = identity.snapshot(root, [{ kind: 'tree', path: 'public' }]);
  if (publicFiles.status !== 'complete') throw Error('Unsafe or missing frontend public inputs');
  return digest({ entries, publicFiles: publicFiles.sha256, external: frontendEnvAndData(root),
    versions: process.versions, env: relevantEnv(env, viteEnvPattern) });
}

function shellFrontendInput(root: string, source: Snapshot, env: NodeJS.ProcessEnv) {
  if (env.AICS_BUNDLED_UI_VERIFIED === '1') return frontendInput(root, source, env);
  const entries = source.entries.filter(({ path }) => shellOnlyFiles.has(path)
    || shellOnlySections.some(prefix => path.startsWith(prefix)));
  const publicFiles = identity.snapshot(root, [{ kind: 'tree', path: 'public' }]);
  if (publicFiles.status !== 'complete') throw Error('Unsafe or missing frontend public inputs');
  return digest({ entries, publicFiles: publicFiles.sha256, external: fileInputs(root, viteEnvFiles),
    versions: process.versions, env: relevantEnv(env, viteEnvPattern), shellOnly: true });
}

function dataCompressionState(root: string) {
  const directory = deliveryPaths.resolveSafe(root, 'data');
  const names = fs.readdirSync(directory).filter(name => COMPRESSIBLE.test(name.replace(/\.(?:br|gz)$/i, '')));
  // Only root-level data sidecars are eligible for the desktop resource map.
  return digest(fileInputs(root, names.map(name => `data/${name}`)));
}

function cargoConfigInputs(root: string, env: NodeJS.ProcessEnv) {
  const directories = new Set<string>([path.join(root, 'desktop-tauri/src-tauri'), path.join(root, 'desktop-tauri'), root]);
  for (let parent = path.dirname(root); !directories.has(parent); parent = path.dirname(parent)) {
    directories.add(parent);
    if (parent === path.dirname(parent)) break;
  }
  const configs = [...directories].map(directory => path.join(directory, '.cargo'));
  configs.push(env.CARGO_HOME || path.join(os.homedir(), '.cargo'));
  return [...new Set(configs)].map(directory => {
    if (!fs.existsSync(directory)) return [directory, null];
    // Cargo may load either spelling. Record both; any unsafe config disables reuse.
    if (fs.lstatSync(directory).isSymbolicLink()) throw Error('Unsafe Cargo configuration directory');
    return [directory, fileInputs(deliveryPaths.rootPath(directory), ['config', 'config.toml'])];
  });
}

function hostToolchain(root: string, env: NodeJS.ProcessEnv) {
  const options = { cwd: path.join(root, 'desktop-tauri'), env, encoding: 'utf8', windowsHide: true } as const;
  const rustc = spawnSync(env.RUSTC || env.CARGO_BUILD_RUSTC || 'rustc', ['-vV'], options);
  const cargo = spawnSync('cargo', ['-V'], options);
  if (rustc.status !== 0 || cargo.status !== 0) return;
  return [rustc.stdout.trim(), cargo.stdout.trim(), cargoConfigInputs(root, env)];
}

function hostInput(root: string, source: Snapshot, sdk: string, ui: Snapshot, args: string[], env: NodeJS.ProcessEnv) {
  try {
    const toolchain = hostToolchain(root, env);
    if (!toolchain) return;
    // Gateway resources are copied beside the EXE. Tauri only embeds frontendDist.
    const noBundle = args.includes('--no-bundle');
    const sources = source.entries.filter(({ path }) =>
      (path.startsWith('desktop-tauri/src-tauri/') && !(noBundle && path.startsWith('desktop-tauri/src-tauri/installer/')))
      || path.startsWith('desktop-tauri/native-live2d/') || path === 'package-lock.json'
      // The shell consumes this runtime workspace member as a Cargo path dependency.
      // Its source and inherited manifest fields can change without touching either desktop lockfile.
      || path.startsWith('runtime-rs/crates/huiyu-desktop-protocol/') || path === 'runtime-rs/Cargo.toml'
      // The updater also compiles this file directly via #[path] rather than a Cargo dependency.
      || path === 'runtime-rs/crates/huiyu-core/src/http_client/system_proxy.rs');
    return digest({
      sources, sdk, toolchain, args, env: relevantEnv(env, nativeEnvPattern),
      web: projection(ui, [{ kind: 'tree', path: 'desktop-tauri/web' }]),
    });
  } catch { return; }
}

function readLocalReuse(root: string): LocalReuse | undefined {
  try {
    const { value } = deliveryPaths.readJson(root, receiptPath, true);
    if (value.schemaVersion !== 1 || value.kind !== 'desktop-build-binding' || value.buildProfile !== 'desktop-local') return;
    const inputs = value.localInputs;
    if (!deliveryPaths.object(inputs) || typeof inputs.frontend !== 'string' || !identity.HASH.test(inputs.frontend)
      || typeof inputs.host !== 'string' || !identity.HASH.test(inputs.host)) return;
    const build = identity.validateSnapshot(value.build);
    if (build.status !== 'complete') return;
    return {
      build,
      inputs: {
        frontend: inputs.frontend,
        webFrontend: typeof inputs.webFrontend === 'string' && identity.HASH.test(inputs.webFrontend) ? inputs.webFrontend : undefined,
        shellFrontend: typeof inputs.shellFrontend === 'string' && identity.HASH.test(inputs.shellFrontend) ? inputs.shellFrontend : undefined,
        host: inputs.host,
        data: typeof inputs.data === 'string' ? inputs.data : undefined,
      },
    };
  } catch { return; }
}

function projection(build: Snapshot, outputs: Selection[]) {
  return build.entries.filter(entry => outputs.some(({ kind, path }) => entry.path === path || (kind === 'tree' && entry.path.startsWith(`${path}/`))));
}

function matchOutputs(current: Snapshot, previous: Snapshot, outputs: Selection[]) {
  return current.status === 'complete' && digest(projection(current, outputs)) === digest(projection(previous, outputs));
}

function assertBoundOutputs(final: Snapshot, ui: Snapshot, reusedHost?: Snapshot) {
  if (!matchOutputs(final, ui, uiOutputs) || (reusedHost && !matchOutputs(final, reusedHost, hostOutputs))) {
    throw Error('桌面前端或复用宿主在构建期间发生变化，请重新构建');
  }
}

const receiptPath = 'runtime/delivery-evidence/desktop-build-binding.json';
type BuildReceipt = {
  schemaVersion: 1;
  kind: 'desktop-build-binding';
  buildProfile?: DesktopBuildProfile;
  includeBundle: boolean;
  source: Snapshot;
  sdk: ReturnType<typeof sdkIdentity>;
  build: Snapshot;
  buildCommit: string | null;
  localInputs?: LocalBuildInputs;
  derivedPayloads?: Snapshot;
  distribution?: Snapshot;
  releaseCommit?: string | null;
};
const localCheckpoints = new WeakMap<BuildReceipt, string>();
function checkpointRoot(root: string) {
  const canonical = deliveryPaths.rootPath(root);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}
function problemDetails(snapshot: ReturnType<typeof identity.snapshot>) {
  const problems = snapshot.entries.filter(entry => entry.status !== 'file' && entry.status !== 'directory');
  return problems.slice(0, 5).map(entry =>
    `${entry.path} (${('message' in entry && entry.message) || entry.status})`).join('; ') + (problems.length > 5 ? `; 另有 ${problems.length - 5} 项` : '');
}
function completeSnapshot(root: string, selected: Selection[], failure: string) {
  let snapshot;
  try { snapshot = identity.snapshot(root, selected); }
  catch (error) { throw Error(`${failure}: ${error instanceof Error ? error.message : String(error)}`, { cause:error }); }
  if (snapshot.status !== 'complete') throw Error(`${failure}: ${problemDetails(snapshot)}`);
  return snapshot;
}
async function completeSnapshotParallel(root: string, selected: Selection[], failure: string) {
  let snapshot;
  try { snapshot = await identity.snapshotParallel(root, selected); }
  catch (error) { throw Error(`${failure}: ${error instanceof Error ? error.message : String(error)}`, { cause:error }); }
  if (snapshot.status !== 'complete') throw Error(`${failure}: ${problemDetails(snapshot)}`);
  return snapshot;
}

/** Cargo links this published executable to target/<profile>/deps. Materialize only
 * this known output after the CLI exits, retaining the verifier's blanket link
 * rejection for source/resources/bundles. Remove when Cargo emits an independent
 * release image; a single-link output already takes the no-write path. */
function materializeNativeExecutable(root: string, exe: string) {
  const target = deliveryPaths.resolveSafe(root, exe);
  const before = fs.lstatSync(target, { bigint:true });
  if (!before.isFile()) throw Error(`原生 EXE 不是普通文件: ${exe}`);
  if (before.nlink === 1n) return;
  const temporary = `${target}.detach-${randomUUID()}.tmp`;
  try {
    // This known Cargo output may be hardlinked, so the general fileEntry
    // verifier remains unavailable until the independent copy exists.
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
    const descriptor = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let bytes = 0;
    try {
      let size;
      while ((size = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, size)); bytes += size;
      }
    } finally { fs.closeSync(descriptor); }
    const sha256 = hash.digest('hex');
    fs.copyFileSync(target, temporary, fs.constants.COPYFILE_EXCL);
    const copy = deliveryPaths.fileEntry(root, path.relative(root, temporary).replace(/\\/g, '/'));
    if (copy.status !== 'file' || copy.bytes !== bytes || copy.sha256 !== sha256) {
      throw Error('独立副本字节校验失败，保留原 EXE');
    }
    const current = fs.lstatSync(deliveryPaths.resolveSafe(root, exe), { bigint:true });
    if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size
      || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs || BigInt(bytes) !== before.size) {
      throw Error('复制期间原 EXE 发生变化，拒绝替换');
    }
    // Same-directory rename replaces only the release name, never writes through
    // Cargo's shared inode or unlinks the old image before the copy is verified.
    fs.renameSync(temporary, target);
    const published = deliveryPaths.fileEntry(root, exe);
    if (published.status !== 'file' || published.bytes !== bytes || published.sha256 !== sha256) {
      throw Error('原子替换后的 EXE 字节校验失败，拒绝生成回执');
    }
  } catch (error) {
    throw Error(`原生 EXE 独立化失败 (${exe}): ${error instanceof Error ? error.message : String(error)}`, { cause:error });
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
function writeReceipt(root: string, receipt: unknown, stage: string) {
  const target = deliveryPaths.resolveSafe(root, receiptPath, true);
  fs.mkdirSync(path.dirname(target), { recursive:true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(receipt, null, 2), { flag:'wx' });
    fs.renameSync(temporary, deliveryPaths.resolveSafe(root, receiptPath, true));
  } catch (error) {
    throw Error(`${stage}回执写入失败，原回执保留: ${error instanceof Error ? error.message : String(error)}`, { cause:error });
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
function sourceSelection(root: string): Selection[] {
  const names = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd:root, encoding:'utf8', windowsHide:true, maxBuffer: 16 * 1024 * 1024 }).split('\0')
    .filter(name => name && !/^(docs|plans)\//.test(name) && (!/\.md$/i.test(name) || name.startsWith('runtime-rs/native-licenses/') || name === 'tools/cli-anything-huiyu/SKILL.md'));
  // Native CUDA outputs are Git-ignored. A new or changed runner must still
  // invalidate the existing deployment receipt, even without a source change.
  if (names.includes('package.json')) names.push(...voiceBuildInputs(root), ...h3BuildInputs(root));
  const deleted = new Set(execFileSync('git', ['ls-files', '-z', '--deleted'], { cwd:root, encoding:'utf8', windowsHide:true, maxBuffer: 16 * 1024 * 1024 }).split('\0').filter(Boolean));
  return [...new Set(names)].filter(name => {
    if (!deleted.has(name)) return true;
    // Staging a deletion must not change the identity of the same source bytes.
    // Recheck it now: a restored file, unsafe ancestor or IO error cannot vanish.
    try { deliveryPaths.resolveSafe(root, name); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }).map(name => ({ kind:'file', path:name }));
}
function sourceIdentity(root: string) {
  return completeSnapshot(root, sourceSelection(root), '发行源码身份不完整，请检查源码文件后完整构建');
}
function sourceIdentityParallel(root: string) {
  return completeSnapshotParallel(root, sourceSelection(root), '发行源码身份不完整，请检查源码文件后完整构建');
}
function sdkIdentity(root: string, env: NodeJS.ProcessEnv = process.env) {
  const sdkRoot = resolveSdkRoot(root, env);
  if (!sdkRoot) throw Error('缺少实际 Cubism SDK 输入，不能绑定桌面构建');
  return { root:sdkRoot, inputs:sdkInputSnapshot(sdkRoot) };
}
function buildSelection(root: string, includeBundle = true, profile: DesktopBuildProfile = 'release'): Selection[] {
  const selected: Selection[] = [
    { kind:'tree', path:'dist' },
    { kind:'tree', path:'desktop-tauri/src-tauri/resources' },
    { kind:'tree', path:'desktop-tauri/web' },
    { kind:'file', path:desktopHostExecutable(profile) },
  ];
  if (includeBundle) {
    const bundle = `desktop-tauri/src-tauri/target/${profile}/bundle/nsis`;
    const config = JSON.parse(fs.readFileSync(path.join(root, 'desktop-tauri/src-tauri/tauri.conf.json'), 'utf8'));
    const installer = deliveryPaths.relative(`${bundle}/${config.productName}_${config.version}_x64-setup.exe`);
    // Historical packages may remain in the output directory, but are not
    // inputs to this candidate. Keep the exact current package and signature.
    selected.push({ kind:'file', path:installer });
    if (fs.existsSync(path.join(root, `${installer}.sig`))) selected.push({ kind:'file', path:`${installer}.sig` });
    selected.push({ kind:'tree', path:`desktop-tauri/src-tauri/target/${profile}/nsis/x64` });
  }
  return selected;
}
function verifyRecordedInputs(root: string, sdkBefore: ReturnType<typeof sdkIdentity>, profile: DesktopBuildProfile) {
  const sdk = {root:sdkBefore.root,inputs:sdkInputSnapshot(sdkBefore.root)};
  if (sdk.inputs.sha256 !== sdkBefore.inputs.sha256) throw Error('构建期间 Cubism SDK 输入发生变化，请重新完整构建');
  const runtime = JSON.parse(fs.readFileSync(path.join(root, 'desktop-tauri/src-tauri/resources/Engine/rust-runtime-build.json'), 'utf8'));
  if (desktopBuildProfile(runtime.buildProfile) !== profile || runtime.runtime?.path !== desktopRuntimeExecutable(profile)) throw Error('宿主与暂存后端的构建档位不一致，请完整重建');
  materializeNativeExecutable(root, desktopHostExecutable(profile));
  return sdk;
}
function recordBuild(root: string, before: Snapshot, includeBundle = true, sdkBefore = sdkIdentity(root), profile: DesktopBuildProfile = 'release') {
  if (sourceIdentity(root).sha256 !== before.sha256) throw Error('构建期间源码发生变化，请重新完整构建');
  const sdk = verifyRecordedInputs(root, sdkBefore, profile);
  const build = completeSnapshot(root, buildSelection(root, includeBundle, profile), '桌面产物不完整，不能生成发行绑定回执');
  writeReceipt(root, { schemaVersion:1, kind:'desktop-build-binding', buildProfile:profile, includeBundle, source:before, sdk, build, buildCommit:identity.repository(root).commit }, '构建绑定');
}
async function recordBuildParallel(root: string, before: Snapshot, includeBundle: boolean, sdkBefore: ReturnType<typeof sdkIdentity>,
  profile: DesktopBuildProfile, localInputs?: LocalBuildInputs, verifyOutputs?: (build: Snapshot) => void) {
  if ((await sourceIdentityParallel(root)).sha256 !== before.sha256) throw Error('构建期间源码发生变化，请重新完整构建');
  const sdk = verifyRecordedInputs(root, sdkBefore, profile);
  const build = await completeSnapshotParallel(root, buildSelection(root, includeBundle, profile), '桌面产物不完整，不能生成发行绑定回执');
  verifyOutputs?.(build);
  writeReceipt(root, { schemaVersion:1, kind:'desktop-build-binding', buildProfile:profile, includeBundle, source:before, sdk, build,
    buildCommit:identity.repository(root).commit, ...(localInputs ? { localInputs } : {}) }, '构建绑定');
}
function readBuildReceipt(root: string, expectedProfile?: DesktopBuildProfile): { receipt: BuildReceipt; profile: DesktopBuildProfile } {
  let receipt;
  try { receipt = deliveryPaths.readJson(root, receiptPath, true).value as BuildReceipt; }
  catch { throw Error('缺少桌面构建绑定回执；请从当前源码完整构建，不可复用同版本旧包'); }
  if (receipt.schemaVersion !== 1 || receipt.kind !== 'desktop-build-binding') throw Error('发行回执格式无效');
  const profile = desktopBuildProfile(receipt.buildProfile);
  if (expectedProfile && profile !== expectedProfile) throw Error(`需要 ${expectedProfile} 构建，当前回执为 ${profile}；正式发行不可复用本机快速构建`);
  try { identity.validateSnapshot(receipt.source); identity.validateSnapshot(receipt.build); }
  catch (error) { throw Error(`发行源码/产物回执格式无效: ${error instanceof Error ? error.message : String(error)}`, { cause:error }); }
  try { identity.validateSnapshot(receipt.sdk?.inputs); }
  catch (error) { throw Error('缺少或无效的 Cubism SDK 构建绑定，请完整重建', {cause:error}); }
  if (typeof receipt.includeBundle !== 'boolean') throw Error('发行回执缺少产物模式');
  return { receipt, profile };
}
function verifyBoundInputs(root: string, receipt: BuildReceipt, source: Snapshot) {
  if (source.sha256 !== receipt.source.sha256) throw Error('发行源码与构建不匹配，请完整重建；版本号相同不能复用旧包');
  if (sdkIdentity(root).inputs.sha256 !== receipt.sdk.inputs.sha256) throw Error('Cubism SDK 与构建绑定不匹配，请完整重建');
}
function verifyBuild(root: string, payload?: string | readonly string[], expectedProfile?: DesktopBuildProfile) {
  const { receipt, profile } = readBuildReceipt(root, expectedProfile);
  return verifySynchronousBuild(root, receipt, profile, payload);
}
function verifySynchronousBuild(root: string, receipt: BuildReceipt, profile: DesktopBuildProfile, payload?: string | readonly string[]) {
  verifyBoundInputs(root, receipt, sourceIdentity(root));
  const build = completeSnapshot(root, buildSelection(root, receipt.includeBundle, profile), '桌面产物缺失或已改写，请从匹配源码完整重建');
  if (build.sha256 !== receipt.build.sha256) throw Error('桌面产物缺失或已改写，请从匹配源码完整重建');
  verifyPayloads(root, receipt, payload);
  return receipt;
}
async function verifyBuildParallel(root: string, payload?: string | readonly string[], expectedProfile?: DesktopBuildProfile) {
  const { receipt, profile } = readBuildReceipt(root, expectedProfile);
  verifyBoundInputs(root, receipt, await sourceIdentityParallel(root));
  const build = await completeSnapshotParallel(root, buildSelection(root, receipt.includeBundle, profile), '桌面产物缺失或已改写，请从匹配源码完整重建');
  if (build.sha256 !== receipt.build.sha256) throw Error('桌面产物缺失或已改写，请从匹配源码完整重建');
  verifyPayloads(root, receipt, payload);
  localCheckpoints.set(receipt, checkpointRoot(root));
  return receipt;
}
function verifyPayloads(root: string, receipt: BuildReceipt, payload?: string | readonly string[], recheck = false) {
  // Payload and its upgrade verifier share this checkpoint's complete source,
  // SDK and build scan. Each selected file still proves its own binding.
  for (const selected of typeof payload === 'string' ? [payload] : payload || []) {
    const relative = path.relative(root, selected).replace(/\\/g, '/');
    if (!receipt.build.entries.some(entry => entry.path === relative && entry.status === 'file')) {
      verifyBoundFile(root, receipt.derivedPayloads, selected, '安装 payload 未绑定本次构建');
    } else if (recheck) verifyBoundFile(root, receipt.build, selected, '安装 payload 已变化');
  }
}
function verifiedLocalReceipt(root: string, receipt: BuildReceipt) {
  if (localCheckpoints.get(receipt) !== checkpointRoot(root)) throw Error('本机构建回执必须在当前流程核验');
  return receipt;
}
function verifyBuildPayloads(root: string, payload: string | readonly string[], checkpoint?: BuildReceipt) {
  if (!checkpoint) return verifyBuild(root, payload);
  const receipt = verifiedLocalReceipt(root, checkpoint);
  verifyPayloads(root, receipt, payload, true);
  return receipt;
}
/** Bundle-only starts from a verified native/staged build and extends its receipt. */
function extendBuild(root: string, receipt: ReturnType<typeof verifyBuild>) {
  const original = completeSnapshot(root, receipt.build.selectors, '打包原构建产物不完整，拒绝绑定');
  if (original.sha256 !== receipt.build.sha256) throw Error('打包修改了原构建产物，拒绝绑定');
  recordBuild(root, receipt.source, true, { ...sdkIdentity(root), inputs:receipt.sdk.inputs }, desktopBuildProfile(receipt.buildProfile));
}
function addBoundFiles(root: string, previous: unknown, outputs: string[]) {
  const names = outputs.map(output => path.relative(root, output).replaceAll('\\', '/'));
  if (!names.length || new Set(names).size !== names.length) throw Error('绑定产物集合为空或重复');
  names.forEach(name => deliveryPaths.relative(name));
  const validated = previous ? identity.validateSnapshot(previous) : undefined;
  const others = validated?.selectors.filter(item => !names.includes(item.path)) || [];
  if (validated) {
    for (const item of others) verifyBoundFile(root, validated, path.join(root, item.path), '已绑定的另一份产物已变化');
  }
  return completeSnapshot(root, [...others, ...names.map(name => ({ kind:'file' as const, path:name }))], '发行封装产物身份不完整');
}
function verifyBoundFile(root: string, input: unknown, output: string, message: string) {
  let snapshot;
  try { snapshot = identity.validateSnapshot(input); } catch { throw Error(message); }
  const relative = path.relative(root, output).replaceAll('\\', '/');
  const expected = snapshot.entries.find(item => item.path === relative);
  if (!expected || expected.status !== 'file') throw Error(message);
  const actual = completeSnapshot(root, [{ kind:'file', path:relative }], message).entries[0];
  if (actual.status !== 'file' || actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) throw Error(message);
}
function bindDerivedPayloads(root: string, outputs: string[], checkpoint?: BuildReceipt) {
  const receipt = checkpoint ? verifiedLocalReceipt(root, checkpoint) : verifyBuild(root);
  const bound = { ...receipt, derivedPayloads:addBoundFiles(root, receipt.derivedPayloads, outputs) };
  writeReceipt(root, bound, '升级载荷绑定');
  if (checkpoint) localCheckpoints.set(bound, checkpointRoot(root));
  return bound;
}
function bindDistribution(root: string, payload: string | readonly string[], output: string, checkpoint?: BuildReceipt) {
  const receipt = verifyBuildPayloads(root, payload, checkpoint);
  const distribution = addBoundFiles(root, receipt.distribution, [output]);
  const bound = { ...receipt, distribution, releaseCommit:identity.repository(root).commit };
  writeReceipt(root, bound, '发行封装绑定');
  installerBinding.writeInstallerManifest(root, bound, output);
  if (checkpoint) localCheckpoints.set(bound, checkpointRoot(root));
  return bound;
}
function verifyBoundDistribution(root: string, receipt: ReturnType<typeof verifyBuild>, output: string) {
  try { identity.validateSnapshot(receipt.distribution); }
  catch (error) { throw Error('缺少或无效的发行封装绑定回执，请重新封装', { cause:error }); }
  verifyBoundFile(root, receipt.distribution, output, '发行封装产物已变化，拒绝签名或上传');
}
function verifyDistribution(root: string, output: string, expectedProfile?: DesktopBuildProfile, checkpoint?: BuildReceipt) {
  const receipt = checkpoint ? verifiedLocalReceipt(root, checkpoint) : verifyBuild(root, undefined, expectedProfile);
  if (expectedProfile && desktopBuildProfile(receipt.buildProfile) !== expectedProfile) throw Error('构建回执档位与封装不一致');
  verifyBoundDistribution(root, receipt, output);
}
async function verifyDistributionParallel(root: string, output: string, expectedProfile?: DesktopBuildProfile, checkpoint?: BuildReceipt) {
  const receipt = checkpoint ? verifiedLocalReceipt(root, checkpoint) : await verifyBuildParallel(root, undefined, expectedProfile);
  if (expectedProfile && desktopBuildProfile(receipt.buildProfile) !== expectedProfile) throw Error('构建回执档位与封装不一致');
  verifyBoundDistribution(root, receipt, output);
  return receipt;
}
async function verifyDeployment(root:string,payload?:string){
  const receipt=await verifyBuildParallel(root);
  if(payload){const relative=path.relative(root,payload).replaceAll('\\','/');
    if(!receipt.build.entries.some((entry:{path:string;status:string})=>entry.status==='file'&&entry.path===relative)) {
      verifyBoundDistribution(root,receipt,payload);
    }
  }
  return receipt;
}
async function deploymentPlan(root: string, options: { installDir?: string; installed?: boolean } = {}) {
  const installed = options.installed ?? (options.installDir
    ? ['Huiyu.exe', 'ai-cg-studio-desktop.exe'].some(name => fs.existsSync(path.join(options.installDir!, name)))
    : undefined);
  if (installed === false) return { mode:'fresh', reason:'未检测到现有安装，需要发行完整包' };
  let receipt: ReturnType<typeof verifyBuild>;
  try { receipt = await verifyBuildParallel(root); }
  catch (error) { return { mode:'build', reason:error instanceof Error ? error.message : String(error) }; }
  let installationReason = '';
  if (options.installDir && installed) {
    try {
      const detail = await installerBinding.inspectInstalledBuild(root, receipt, options.installDir);
      if (detail.mismatchCount === 0) {
        const prefix = 'desktop-tauri/src-tauri/resources/';
        const staged = receipt.build.entries.filter(e => e.status === 'file' && e.path.startsWith(prefix))
          .map(e => ({ path: e.path.slice(prefix.length) }));
        try {
          if (hasPendingStaticRetirements(options.installDir, staged)) return { mode: 'resources', ...detail,
            reason: '当前应用文件已匹配，仍需按安装清单完成旧静态资源清理与登记' };
        } catch (error) {
          return { mode: 'resources', ...detail, reason: '当前应用文件已匹配，旧资源清单仍待核验：' + (error instanceof Error ? error.message : String(error)) };
        }
        return { mode:'current', ...detail,
          reason:`已安装文件与当前源码和构建完全一致（${detail.fileCount} 项），无需升级包或重复部署` };
      }
      if (detail.runtimeMismatchCount === 0) {
        return { mode:'resources', ...detail,
          reason:`已安装程序、后端和原生库与当前构建一致，仅 ${detail.mismatchCount} 项静态资源不同；无需升级包，自动同步资源` };
      }
    } catch (error) {
      // A comparison failure never authorizes a static overwrite. Continue to
      // the verified installer path, which retains installation prerequisites.
      installationReason = `安装文件核对未完成：${error instanceof Error ? error.message : String(error)}；`;
    }
  }
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const installer = path.join(root, 'runtime/desktop-updates', `AI-CG-Studio_${version}_x64-local-upgrade-setup.exe`);
  try {
    verifyBoundDistribution(root, receipt, installer);
  } catch (error) {
    return { mode:'package', reason:`${installationReason}原生构建匹配，仅重新封装升级包：${error instanceof Error ? error.message : String(error)}` };
  }
  return { mode:'installer', installer, reason:`${installationReason}源码、SDK、原生构建和升级包绑定均匹配，复用现有升级包` };
}
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--deployment-plan') {
    if (args.length < 2 || args.length > 4) throw Error('Expected source root, optional installation directory and installed flag (0|1)');
    if (args[3] !== undefined && args[3] !== '0' && args[3] !== '1') throw Error('Installed flag must be 0 or 1');
    const installDir = args[2] ? path.resolve(args[2]) : undefined;
    const installed = args[3] === undefined ? undefined : args[3] === '1';
    console.log(JSON.stringify(await deploymentPlan(path.resolve(args[1]), { installDir, installed })));
  } else {
    if (args.length < 1 || args.length > 2) throw Error('Expected source root and optional bound installer');
    await verifyDeployment(path.resolve(args[0]), args[1] || undefined);
  }
}
if (import.meta.main) void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode=1; });

export {
  assertBoundOutputs, dataCompressionState, frontendInput, webFrontendInput, shellFrontendInput,
  hostInput, hostOutputs, matchOutputs, readLocalReuse,
  uiOutputs, webUiOutputs, shellUiOutputs, receiptPath, sourceIdentity, sourceIdentityParallel, sdkIdentity, recordBuild, recordBuildParallel,
  verifyBuild, verifyBuildParallel, verifyBuildPayloads, extendBuild, bindDerivedPayloads, bindDistribution,
  verifyDistribution, verifyDistributionParallel,
};
