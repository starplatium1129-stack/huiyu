import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { VERSIONED_FILES } from './data-version.ts';

// Shared filesystem boundary. No function creates anything unless explicitly asked.

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code, statusCode: 409, recoveryRequired: true });
}
const keyPath = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a: string, b: string) => keyPath(path.resolve(a)) === keyPath(path.resolve(b));
function within(parent: string, file: string) {
  const relative = path.relative(keyPath(path.resolve(parent)), keyPath(path.resolve(file)));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function canonical(value: Record<string, unknown>): string;
function canonical(value: unknown): string | undefined;
function canonical(value: unknown): string | undefined {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
const digest = (bytes: string | NodeJS.ArrayBufferView) => crypto.createHash('sha256').update(bytes).digest('hex');
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function stat(file: string) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (runtimeErrorCode(error) === 'ENOENT') return null; throw error; }
}
function safePath(file: string, kind: 'file' | 'directory' = 'file', allowMissing = true) {
  const abs = path.resolve(file);
  const parsed = path.parse(abs);
  let cursor = parsed.root;
  const segments = abs.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (/[\x00-\x1f:*?"<>|]/.test(segment) || /[. ]$/.test(segment)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) throw failure('MAINTENANCE_PATH', '不安全的路径：' + abs);
    cursor = path.join(cursor, segment);
    const info = stat(cursor);
    if (!info) {
      if (allowMissing) return null;
      throw failure('MAINTENANCE_PATH', '路径不存在：' + cursor);
    }
    const last = index === segments.length - 1;
    if (info.isSymbolicLink() || !samePath(fs.realpathSync(cursor), cursor)) throw failure('MAINTENANCE_PATH', '拒绝符号链接或 junction：' + cursor);
    if ((!last || kind === 'directory') ? !info.isDirectory() : !info.isFile()) throw failure('MAINTENANCE_PATH', '文件类型不符：' + cursor);
    if (last && info.isFile() && info.nlink !== 1n) throw failure('MAINTENANCE_PATH', '拒绝硬链接文件：' + cursor);
    if (last) return info;
  }
  if (kind !== 'directory') throw failure('MAINTENANCE_PATH', '目标不能是文件系统根');
  return stat(abs);
}
function directoryIdentity(file: string) {
  const info = safePath(file, 'directory', false);
  return { path: keyPath(path.resolve(file)), dev: String(info!.dev), ino: String(info!.ino) };
}
function ensureDirectory(file: string) {
  if (safePath(file, 'directory')) return;
  ensureDirectory(path.dirname(file));
  try { fs.mkdirSync(file); } catch (error) { if (runtimeErrorCode(error) !== 'EEXIST') throw error; }
  safePath(file, 'directory', false);
}
function syncDirectory(dir: string) {
  // Windows does not expose directory fsync through Node. File contents are flushed.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function readBytes(file: string, allowMissing?: false): Buffer;
function readBytes(file: string, allowMissing: boolean): Buffer | null;
function readBytes(file: string, allowMissing = false): Buffer | null {
  const before = safePath(file, 'file', allowMissing);
  if (!before) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (before.dev !== opened.dev || before.ino !== opened.ino || !opened.isFile()) throw failure('MAINTENANCE_CONFLICT', '读取期间文件被替换：' + file);
    const bytes = fs.readFileSync(fd);
    const after = safePath(file, 'file', false);
    if (after!.ino !== before.ino || after!.dev !== before.dev || after!.size !== before.size || after!.mtimeNs !== before.mtimeNs) throw failure('MAINTENANCE_CONFLICT', '读取期间文件发生变化：' + file);
    return bytes;
  } finally { fs.closeSync(fd); }
}
function fileState(file: string) {
  const bytes = readBytes(file, true);
  if (bytes === null) return { exists: false, sha256: null, size: 0 };
  return { exists: true, sha256: digest(bytes), size: bytes.length };
}
function snapshotFiles(files: readonly string[]) {
  const seen = new Set();
  return files.filter(file => { const key = keyPath(path.resolve(file)); if (seen.has(key)) return false; seen.add(key); return true; }).map(file => {
    file = path.resolve(file);
    const content = readBytes(file, true);
    return content === null ? { file, exists: false as const, content } : { file, exists: true as const, content };
  });
}
function atomicWrite(file: string, bytes: Parameters<typeof fs.writeFileSync>[1], createParents = false) {
  if (createParents) ensureDirectory(path.dirname(file));
  safePath(path.dirname(file), 'directory', false);
  const old = safePath(file);
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  let owned = false;
  try {
    const fd = fs.openSync(temp, 'wx', old ? Number(old.mode & 0o777n) : 0o600);
    owned = true;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    safePath(file);
    fs.renameSync(temp, file);
    owned = false;
    syncDirectory(path.dirname(file));
  } finally {
    if (owned) { try { fs.unlinkSync(temp); } catch { /* Only this call's temporary file. */ } }
  }
}
function removeFile(file: string) {
  if (!safePath(file)) return;
  fs.unlinkSync(file);
  syncDirectory(path.dirname(file));
}
function writeJson(file: string, value: unknown) { atomicWrite(file, JSON.stringify(value, null, 2) + '\n'); }
function readJson(file: string): unknown {
  const bytes = readBytes(file);
  if (bytes.length > 32 * 1024 * 1024) throw failure('MAINTENANCE_INVALID_JOURNAL', '元数据过大');
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw failure('MAINTENANCE_INVALID_JOURNAL', '元数据不是有效 JSON：' + file); }
}

function context(options: { rootDir?: string; runtimeRoot?: string; showcaseRoot?: string } = {}) {
  if (!options.rootDir) throw failure('MAINTENANCE_ARGUMENT', '必须明确指定 rootDir');
  const rootDir = path.resolve(options.rootDir);
  const root = directoryIdentity(rootDir);
  const runtimeRoot = path.resolve(options.runtimeRoot || path.join(rootDir, 'runtime'));
  if (samePath(runtimeRoot, rootDir) || !path.dirname(runtimeRoot) || samePath(runtimeRoot, path.parse(runtimeRoot).root)
    || ['data', 'src', '.git'].some(name => samePath(path.join(rootDir, name), runtimeRoot) || within(path.join(rootDir, name), runtimeRoot))) {
    throw failure('MAINTENANCE_PATH', 'runtime 必须是独立目录');
  }
  safePath(runtimeRoot, 'directory');
  // A fixed root-local anchor prevents two runtime configurations from bypassing each other.
  const stateDir = path.join(rootDir, 'runtime', 'maintenance-transactions');
  safePath(stateDir, 'directory');
  const showcaseRoot = options.showcaseRoot ? path.resolve(options.showcaseRoot) : null;
  if (showcaseRoot) {
    safePath(showcaseRoot, 'directory', false);
    if (samePath(showcaseRoot, rootDir) || within(showcaseRoot, rootDir)
      || ['data', 'src', '.git', 'runtime'].some(name => samePath(path.join(rootDir, name), showcaseRoot) || within(path.join(rootDir, name), showcaseRoot))
      || samePath(showcaseRoot, runtimeRoot) || within(runtimeRoot, showcaseRoot) || within(showcaseRoot, runtimeRoot)) throw failure('MAINTENANCE_PATH', '样张根与受保护范围重叠');
  }
  return { rootDir, root, runtimeRoot, showcaseRoot, stateDir, leaseDir: path.join(stateDir, 'lease'), backupRoot: path.join(runtimeRoot, 'maintenance-backups') };
}
const DATA_NAMES = new Set([...VERSIONED_FILES, 'retired-scenes.json', 'character-reference-standards.json', 'character-reference-view.json']);
function targetPath(ctx: ReturnType<typeof context>, source: unknown) {
  if (typeof source !== 'string' || !path.isAbsolute(source)) throw failure('MAINTENANCE_PATH', '备份 source 必须是绝对路径');
  const file = path.resolve(source);
  const relative = path.relative(ctx.rootDir, file).replace(/\\/g, '/');
  const stem = relative.replace(/\.(gz|br)$/, '');
  const inData = stem.startsWith('data/') && (DATA_NAMES.has(stem.slice(5)) || /^data\/(scenes|blueprints|popular|references)\/[A-Za-z0-9][A-Za-z0-9_.-]*\.json$/.test(stem));
  if (within(ctx.rootDir, file) && (inData || relative === 'src/stores/sceneStore.ts')) {
    safePath(file);
    return file;
  }
  if (ctx.showcaseRoot && within(ctx.showcaseRoot, file)) {
    const rel = path.relative(ctx.showcaseRoot, file).replace(/\\/g, '/');
    if (/^(manifest|home-hero)\.json$/.test(rel) || /^(images|thumbs|home)\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(rel)) { safePath(file); return file; }
  }
  throw failure('MAINTENANCE_UNSUPPORTED_SCOPE', '未授权的恢复范围；外部样张必须显式配置 showcaseRoot：' + file);
}
function readKey(ctx: ReturnType<typeof context>, create = false) {
  const file = path.join(ctx.stateDir, 'key');
  if (create) {
    ensureDirectory(ctx.stateDir);
    if (!safePath(file)) {
      let fd;
      try { fd = fs.openSync(file, 'wx', 0o600); }
      catch (error) { if (runtimeErrorCode(error) !== 'EEXIST') throw error; }
      if (fd !== undefined) { try { fs.writeFileSync(fd, crypto.randomBytes(32)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
    }
  }
  const key = readBytes(file);
  if (key.length !== 32) throw failure('MAINTENANCE_INVALID_JOURNAL', '维护签名密钥不完整，拒绝恢复');
  return key;
}
function seal<T extends Record<string, unknown>>(value: T, key: Buffer) { return { ...value, hmacSha256: crypto.createHmac('sha256', key).update(canonical(value)).digest('hex') }; }
function unseal(value: unknown, key: Buffer) {
  if (!object(value)) throw failure('MAINTENANCE_INVALID_JOURNAL', '签名记录格式无效');
  const { hmacSha256, ...body } = value;
  const expected = seal(body, key).hmacSha256;
  if (typeof hmacSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(hmacSha256)
    || !crypto.timingSafeEqual(Buffer.from(hmacSha256, 'hex'), Buffer.from(expected, 'hex'))) throw failure('MAINTENANCE_INVALID_JOURNAL', '元数据签名不匹配，拒绝篡改或损坏记录');
  return body;
}

type ContextOptions = Parameters<typeof context>[0];
type SnapshotEntry = ReturnType<typeof snapshotFiles>[number];
type RestoreEntry = SnapshotEntry & { expected?: ReturnType<typeof fileState> };

function saveSnapshotBackup(snapshot: readonly SnapshotEntry[], backupRoot: string, label: string, options: ContextOptions) {
  if (!Array.isArray(snapshot) || snapshot.length > 20000 || !/^[A-Za-z0-9_-]{1,100}$/.test(label)) throw failure('MAINTENANCE_ARGUMENT', '备份参数无效');
  const ctx = context(options);
  if (!samePath(backupRoot, ctx.backupRoot)) throw failure('MAINTENANCE_PATH', '备份必须位于专用 runtime/maintenance-backups');
  const seen = new Set();
  const items = snapshot.map((item: SnapshotEntry) => {
    const file = targetPath(ctx, item.file);
    safePath(file);
    if (seen.has(keyPath(file)) || typeof item.exists !== 'boolean' || (item.exists && !Buffer.isBuffer(item.content) && typeof item.content !== 'string')) throw failure('MAINTENANCE_ARGUMENT', '备份条目无效或重复');
    seen.add(keyPath(file));
    return item.exists ? { file, exists: true as const, content: Buffer.from(item.content) } : { file, exists: false as const, content: null };
  });
  const key = readKey(ctx);
  ensureDirectory(backupRoot);
  const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + label + '-' + crypto.randomUUID();
  const target = path.join(backupRoot, id);
  const staging = path.join(backupRoot, '.pending-' + crypto.randomUUID());
  ensureDirectory(path.join(staging, 'files'));
  const files = items.map((item, index) => {
    const backup = item.exists ? String(index).padStart(5, '0') + '.bin' : '';
    if (item.exists) atomicWrite(path.join(staging, 'files', backup), item.content);
    return { source: item.file, existed: item.exists, backup, sha256: item.exists ? digest(item.content) : null, size: item.exists ? item.content.length : 0 };
  });
  const manifest = { schemaVersion: 2, kind: 'maintenance-backup', createdAt: new Date().toISOString(), label, files,
    root: ctx.root, runtimeRoot: ctx.runtimeRoot, showcaseRoot: ctx.showcaseRoot,
    runtimeIdentity: directoryIdentity(ctx.runtimeRoot),
    showcaseIdentity: ctx.showcaseRoot ? directoryIdentity(ctx.showcaseRoot) : null };
  writeJson(path.join(staging, 'manifest.json'), seal(manifest, key));
  safePath(backupRoot, 'directory', false);
  fs.renameSync(staging, target);
  syncDirectory(backupRoot);
  return target;
}

function readBackup(options: ContextOptions, id: string, expectedHash?: string) {
  const ctx = context(options);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw failure('MAINTENANCE_PATH', '备份 ID 必须是专用目录内的单个名称');
  const directory = path.join(ctx.backupRoot, id);
  safePath(directory, 'directory', false);
  const bytes = readBytes(path.join(directory, 'manifest.json'));
  const sha256 = digest(bytes);
  if (expectedHash && sha256 !== expectedHash) throw failure('MAINTENANCE_INVALID_BACKUP', '备份 manifest 哈希不匹配');
  const manifest = unseal(readJson(path.join(directory, 'manifest.json')), readKey(ctx));
  if (manifest.schemaVersion !== 2 || manifest.kind !== 'maintenance-backup' || !equal(manifest.root, ctx.root)
    || typeof manifest.runtimeRoot !== 'string' || !samePath(manifest.runtimeRoot, ctx.runtimeRoot) || manifest.showcaseRoot !== ctx.showcaseRoot
    || !equal(manifest.runtimeIdentity, directoryIdentity(ctx.runtimeRoot))
    || !equal(manifest.showcaseIdentity, ctx.showcaseRoot ? directoryIdentity(ctx.showcaseRoot) : null)
    || !Array.isArray(manifest.files) || manifest.files.length > 20000) throw failure('MAINTENANCE_INVALID_BACKUP', '拒绝 legacy、未知 schema 或根身份不匹配的备份');
  if (fs.readdirSync(directory).sort().join('|') !== 'files|manifest.json') throw failure('MAINTENANCE_INVALID_BACKUP', '备份中存在未知文件');
  safePath(path.join(directory, 'files'), 'directory', false);
  const names = new Set();
  const targets = new Set();
  const entries = manifest.files.map((item: unknown) => {
    if (!object(item)) throw failure('MAINTENANCE_INVALID_BACKUP', '备份条目格式无效');
    const file = targetPath(ctx, item.source);
    if (targets.has(keyPath(file)) || typeof item.existed !== 'boolean') throw failure('MAINTENANCE_INVALID_BACKUP', '备份目标重复或格式无效');
    targets.add(keyPath(file));
    if (item.existed) {
      if (typeof item.backup !== 'string' || !/^\d{5}\.bin$/.test(item.backup) || names.has(item.backup)) throw failure('MAINTENANCE_INVALID_BACKUP', '备份文件名无效');
      names.add(item.backup);
      const content = readBytes(path.join(directory, 'files', item.backup));
      const contentHash = digest(content);
      if (contentHash !== item.sha256 || content.length !== item.size) throw failure('MAINTENANCE_INVALID_BACKUP', '备份内容哈希不匹配：' + item.source);
      return { file, exists: true as const, content, expected: { exists: true, sha256: contentHash, size: content.length } };
    } else if (item.backup !== '' || item.sha256 !== null || item.size !== 0) throw failure('MAINTENANCE_INVALID_BACKUP', '不存在文件的备份身份无效');
    return { file, exists: false as const, content: null, expected: { exists: false, sha256: null, size: 0 } };
  });
  if (fs.readdirSync(path.join(directory, 'files')).sort().join('|') !== [...names].sort().join('|')) throw failure('MAINTENANCE_INVALID_BACKUP', '备份包含未声明的文件');
  return { directory, id, sha256, manifest, entries };
}

function restoreEntries(options: ContextOptions, entries: readonly RestoreEntry[], assertOwned: () => unknown = () => {}) {
  const ctx = context(options);
  // Validate the entire scope before the first mutation, then each path again on use.
  for (const item of entries) targetPath(ctx, item.file);
  for (const item of entries) {
    assertOwned();
    const file = targetPath(context(options), item.file);
    const expected = item.expected || { exists: item.exists, sha256: item.exists ? digest(item.content) : null, size: item.exists ? item.content.length : 0 };
    if (equal(fileState(file), expected)) continue;
    if (item.exists) atomicWrite(file, item.content, true);
    else removeFile(file);
  }
  for (const item of entries) {
    const expected = item.expected || { exists: item.exists, sha256: item.exists ? digest(item.content) : null, size: item.exists ? item.content.length : 0 };
    if (!equal(fileState(targetPath(ctx, item.file)), expected)) throw failure('MAINTENANCE_INCONSISTENT', '恢复后字节核验失败：' + item.file);
  }
}

const phases = new Set(['preparing', 'writing', 'rolling-back', 'committed', 'rolled-back', 'recovering', 'recovery-failed', 'recovered', 'INCONSISTENT']);
type Context = ReturnType<typeof context>;
type Participant = { pid: number; state: 'running' | 'exited' };
type BackupIdentity = { id: string; sha256: string };
type Journal = Record<string, unknown> & {
  pid: number; nonce: string; phase: string; participants: Participant[]; backup?: BackupIdentity | null;
};
const validPid = (pid: unknown): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
const validNonce = (nonce: unknown): nonce is string => typeof nonce === 'string' && /^[0-9a-f-]{36}$/.test(nonce);
const validParticipant = (item: unknown): item is Participant => object(item) && validPid(item.pid) && (item.state === 'running' || item.state === 'exited');
const validBackup = (value: unknown): value is BackupIdentity => object(value) && typeof value.id === 'string' && typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256);

function pidStatus(pid: unknown) {
  if (!validPid(pid)) return 'unknown';
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return runtimeErrorCode(error) === 'ESRCH' ? 'dead' : 'unknown'; }
}
function readLease(ctx: Context) {
  if (!safePath(ctx.leaseDir, 'directory')) return null;
  const file = path.join(ctx.leaseDir, 'journal.json');
  const bytes = readBytes(file);
  const journal = unseal(readJson(file), readKey(ctx));
  if (journal.schemaVersion !== 1 || journal.kind !== 'maintenance-journal' || !validPid(journal.pid) || !validNonce(journal.nonce)
    || !equal(journal.root, ctx.root) || typeof journal.runtimeRoot !== 'string' || !samePath(journal.runtimeRoot, ctx.runtimeRoot)
    || !equal(journal.runtimeIdentity, directoryIdentity(ctx.runtimeRoot))
    || typeof journal.phase !== 'string' || !phases.has(journal.phase) || !Array.isArray(journal.participants)
    || !journal.participants.every(validParticipant)
    || (journal.backup != null && !validBackup(journal.backup))) throw failure('MAINTENANCE_INVALID_JOURNAL', '维护 journal 格式或根身份无效');
  if (journal.phase !== 'preparing' && !(journal.phase === 'recovered' && journal.noMutation === true)
    && !validBackup(journal.backup)) throw failure('MAINTENANCE_INVALID_JOURNAL', '维护 journal 缺少已建立备份');
  // Signature verification authenticates bytes; the checks above validate the fields used by the lease.
  return { journal: journal as Journal, sha256: digest(bytes), directory: directoryIdentity(ctx.leaseDir) };
}
function ownerDead(journal: Journal) {
  return pidStatus(journal.pid) === 'dead' && journal.participants.every(item => item.state === 'exited' || pidStatus(item.pid) === 'dead');
}
function recoveryOwners(ctx: Context, journal: Journal) {
  const owners = [];
  let directory = path.join(ctx.leaseDir, 'recovery');
  for (let depth = 0; safePath(directory, 'directory'); depth++, directory = path.join(directory, 'next')) {
    if (depth >= 32) throw failure('MAINTENANCE_INVALID_JOURNAL', '恢复重入层数超过安全上限');
    const owner = unseal(readJson(path.join(directory, 'owner.json')), readKey(ctx));
    if (!validPid(owner.pid) || !validNonce(owner.nonce) || owner.transaction !== journal.nonce) throw failure('MAINTENANCE_INVALID_JOURNAL', '恢复锁身份无效');
    let finished = false;
    if (safePath(path.join(directory, 'finished.json'))) {
      const value = unseal(readJson(path.join(directory, 'finished.json')), readKey(ctx));
      if (value.nonce !== owner.nonce || value.transaction !== journal.nonce) throw failure('MAINTENANCE_INVALID_JOURNAL', '恢复结束标记无效');
      finished = true;
    }
    owners.push({ ...owner, pid: owner.pid, nonce: owner.nonce, directory, finished, process: pidStatus(owner.pid) });
  }
  return owners;
}
function inspectMaintenanceLease(options: ContextOptions) {
  try {
    const ctx = context(options);
    const current = readLease(ctx);
    if (!current) return { status: 'free', recoveryRequired: false };
    const owners = recoveryOwners(ctx, current.journal);
    const activeRecovery = owners.find(owner => !owner.finished && owner.process !== 'dead');
    const active = !ownerDead(current.journal) || Boolean(activeRecovery);
    return { status: active ? 'active' : 'stale', recoveryRequired: true, journal: current.journal,
      journalSha256: current.sha256, recoveryOwner: activeRecovery ? { pid: activeRecovery.pid, nonce: activeRecovery.nonce } : null };
  } catch (error) { return { status: 'invalid', recoveryRequired: true, code: runtimeErrorCode(error) || 'MAINTENANCE_INVALID_JOURNAL', error: runtimeErrorMessage(error) }; }
}
function blocked(state: ReturnType<typeof inspectMaintenanceLease>) {
  const code = state.status === 'active' ? 'MAINTENANCE_BUSY' : state.status === 'invalid' ? 'MAINTENANCE_INVALID_JOURNAL' : 'MAINTENANCE_RECOVERY_REQUIRED';
  return Object.assign(failure(code, state.status === 'active' ? '维护事务仍在运行，请稍后重试' : '维护事务尚未完整结束，请先预览并执行恢复'), {
    transactionId: state.journal?.nonce, phase: state.journal?.phase, leaseStatus: state.status,
  });
}
function publishDirectory(ctx: Context, destination: string, fileName: string, value: Record<string, unknown>) {
  const staging = path.join(ctx.stateDir, '.claim-' + crypto.randomUUID());
  ensureDirectory(staging);
  writeJson(path.join(staging, fileName), seal(value, readKey(ctx)));
  try {
    safePath(path.dirname(destination), 'directory', false);
    fs.renameSync(staging, destination);
    syncDirectory(path.dirname(destination));
  } catch (error) {
    // This directory was never published; remove only the exact files we created.
    try { removeFile(path.join(staging, fileName)); fs.rmdirSync(staging); } catch { /* Keep failed metadata for inspection. */ }
    throw error;
  }
}
function writeJournal(ctx: Context, journal: Journal) {
  writeJson(path.join(ctx.leaseDir, 'journal.json'), seal({ ...journal, updatedAt: new Date().toISOString() }, readKey(ctx)));
}
function archiveLease(ctx: Context, nonce: string) {
  const directory = path.join(ctx.stateDir, 'completed');
  ensureDirectory(directory);
  const target = path.join(directory, nonce);
  if (safePath(target, 'directory')) throw failure('MAINTENANCE_CONFLICT', '事务归档身份已存在');
  writeJson(path.join(ctx.stateDir, 'epoch.json'), seal({ nonce, root: ctx.root }, readKey(ctx)));
  // Rename the whole owned metadata directory. Never unlink a shared lock pathname.
  fs.renameSync(ctx.leaseDir, target);
  syncDirectory(ctx.stateDir);
  return target;
}

function acquireMaintenanceLease(options: ContextOptions) {
  const ctx = context(options);
  const before = inspectMaintenanceLease(options);
  if (before.status !== 'free') throw blocked(before);
  ensureDirectory(ctx.runtimeRoot);
  readKey(ctx, true);
  const journal = { schemaVersion: 1, kind: 'maintenance-journal', root: ctx.root, runtimeRoot: ctx.runtimeRoot,
    runtimeIdentity: directoryIdentity(ctx.runtimeRoot),
    pid: process.pid, nonce: crypto.randomUUID(), phase: 'preparing', backup: null, participants: [], final: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  try { publishDirectory(ctx, ctx.leaseDir, 'journal.json', journal); }
  catch (error) {
    const current = inspectMaintenanceLease(options);
    if (current.status !== 'free') throw blocked(current);
    throw error;
  }
  const identity = directoryIdentity(ctx.leaseDir);
  let released = false;
  function own() {
    if (released) throw failure('MAINTENANCE_CONFLICT', '维护 lease 已释放');
    const current = readLease(context(options));
    if (!current || current.journal.pid !== process.pid || current.journal.nonce !== journal.nonce || !equal(identity, current.directory)) throw failure('MAINTENANCE_CONFLICT', '维护锁 PID/nonce/目录身份已变化');
    return current.journal;
  }
  function update(patch: Partial<Journal>) { const current = own(); writeJournal(ctx, { ...current, ...patch }); return own(); }
  const handle = {
    nonce: journal.nonce,
    assertOwned: own,
    setBackup(directory: string) {
      const current = own();
      if (current.phase !== 'preparing' || current.backup) throw failure('MAINTENANCE_CONFLICT', '事务备份只能建立一次');
      if (!samePath(path.dirname(directory), ctx.backupRoot)) throw failure('MAINTENANCE_PATH', '备份不在本事务 runtime 内');
      const backup = readBackup(options, path.basename(directory));
      update({ phase: 'writing', backup: { id: backup.id, sha256: backup.sha256 } });
      return backup;
    },
    assertQuiescent() {
      const current = own();
      if (current.participants.some(item => item.state !== 'exited' && pidStatus(item.pid) !== 'dead')) throw failure('MAINTENANCE_BUSY', '子进程仍可能写盘，拒绝提交或回滚');
    },
    beginRollback() { handle.assertQuiescent(); update({ phase: 'rolling-back' }); },
    markInconsistent(message: unknown) { update({ phase: 'INCONSISTENT', error: String(message).slice(0, 2000) }); },
    complete(phase: 'committed' | 'rolled-back') {
      if (!['committed', 'rolled-back'].includes(phase)) throw failure('MAINTENANCE_ARGUMENT', '结束状态无效');
      handle.assertQuiescent();
      const current = own();
      if (!current.backup) { if (phase !== 'rolled-back') throw failure('MAINTENANCE_CONFLICT', '事务未建立备份'); return; }
      const backup = readBackup(options, current.backup.id, current.backup.sha256);
      const final = backup.entries.map(item => ({ source: item.file, ...fileState(item.file) }));
      if (phase === 'rolled-back' && final.some((item, index) => !equal({ exists: item.exists, sha256: item.sha256, size: item.size }, backup.entries[index].expected))) throw failure('MAINTENANCE_INCONSISTENT', '回滚后原始字节不匹配');
      update({ phase, final });
    },
    release() {
      const current = own();
      handle.assertQuiescent();
      if (!['preparing', 'committed', 'rolled-back'].includes(current.phase) || (current.phase === 'preparing' && current.backup)) throw failure('MAINTENANCE_RECOVERY_REQUIRED', '尚未确认提交或完整回滚，保留维护锁');
      archiveLease(ctx, current.nonce);
      released = true;
    },
  };
  return handle;
}

export {
  failure, keyPath, samePath, within, object, digest, equal, safePath, readBytes, fileState, snapshotFiles, atomicWrite,
  readJson, context, targetPath, saveSnapshotBackup, readBackup, restoreEntries, acquireMaintenanceLease,
};
