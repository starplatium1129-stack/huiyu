import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  object, canonical, sha256, relative, excluded, pathScan, fileEntry, fileEntriesParallel,
} from './delivery-paths.ts';

// Persisted JSON enters as unknown; these types describe validated records and
// values produced by the delivery tools, not unchecked JSON casts.
export type JsonRecord = Record<string, unknown>;
export type Machine = 'office' | 'main';
type IdentityGroup = 'source' | 'build';
export type Selection = { path: string; kind: 'file' | 'tree' };
export type FileIdentity = { path: string; status: 'file'; bytes: number; sha256: string };
export type FileFailure = { path: string; status: 'missing' | 'unsafe-or-unreadable'; message: string };
type SnapshotEntry = FileIdentity | {
  path: string;
  status: 'directory' | 'empty' | 'missing' | 'unsafe-or-unreadable' | 'not-directory';
  message?: string;
};
export type Snapshot = {
  selectors: Selection[];
  entries: SnapshotEntry[];
  status: 'complete' | 'incomplete';
  sha256: string;
};
type SnapshotChange = {
  path: string; status: 'added' | 'removed' | 'changed'; before?: SnapshotEntry; after?: SnapshotEntry;
};
type SnapshotComparison = {
  status: 'fresh' | 'stale' | 'unavailable'; expectedSha256: string; actualSha256: string;
  changes: SnapshotChange[]; problems: SnapshotEntry[]; current: Snapshot; message?: never;
} | { status: 'invalid'; message: string; changes: SnapshotChange[] };
export type Repository = {
  status: 'recorded'; commit: string; worktree: 'dirty' | 'clean';
} | { status: 'unknown'; commit: null; worktree: 'unknown'; message: string };
type GateState = 'passed' | 'failed' | 'unknown' | 'unrun' | 'pending';
type GateBinding = {
  dependsOn: IdentityGroup[]; identities: Partial<Record<IdentityGroup, string>>;
  machine: Machine; reports: FileIdentity[];
};
type Tracking = {
  schemaVersion: 1; algorithm: 'sha256'; source: Snapshot; build: Snapshot; gates: Record<string, GateBinding>;
};
export type TrackedDocument = JsonRecord & { tracking: Tracking };
export type ReadRecord<T = JsonRecord> = { value: T; entry: FileIdentity };
type GateInspection = {
  status: 'unknown' | 'invalid' | 'fresh' | 'stale'; declaredStatus: GateState;
  effectiveStatus: GateState | 'stale'; message?: string; dependsOn?: IdentityGroup[]; machine?: Machine;
  reports: { path: string; status: 'fresh' | 'stale'; expectedSha256: string; actual: FileIdentity | FileFailure }[];
};
export type TrackingInspection = {
  status: 'unknown' | 'invalid' | 'fresh' | 'stale'; message?: string;
  source?: SnapshotComparison; build?: SnapshotComparison; gates: Record<string, GateInspection>;
  finalization?: FinalizationInspection | null;
};
export type GitFile = { path: string; mode: string; oid: string; bytes: number };
export type SourceProof = {
  tree: string;
  files: (GitFile & { blobSha256: string; sourceSha256: string; representation: 'exact' | 'git-crlf-to-lf' })[];
  indexSha256: string; scope: 'selected-source-only'; buildCommitCoverage: 'not-asserted';
};
export type GateOrigin = { executionCommit: string; valueSha256: string; bindingSha256: string; resultRecord?: FileIdentity };
export type Finalization = {
  schemaVersion: 1; baselineHead: string; finalCommit: string; previousCommit: string;
  baseline: FileIdentity; evidence: FileIdentity; lineage: FileIdentity[]; resultRecord?: FileIdentity;
  sourceSha256: string; buildSha256: string; sourceProof: SourceProof; gates: Record<string, GateOrigin>;
  worktree: { baseline: unknown; final: Repository['worktree']; source: 'matches-final-commit';
    sourceIndex: 'matches-final-commit'; scope: 'selected-source-only' };
};
export type FinalizationInspection = {
  status: 'matched'; baselineHead: string; finalCommit: string; worktree: JsonRecord;
  sourceProof: SourceProof; gates: Record<string, GateOrigin>;
} | { status: 'invalid'; message: string };
export type MainRequirement = { field: string; machine: 'main'; action: string };
export type HandoffInspection = {
  status: 'pending' | 'failed' | 'passed'; errors: string[]; pending: string[];
  source?: SnapshotComparison; build?: SnapshotComparison; stage?: Machine;
  environment?: JsonRecord; install?: JsonRecord;
  requiredMain?: (MainRequirement & { status: GateState | 'stale' })[];
  commit?: { expected: unknown; actual: string | null; status: 'unknown' | 'matched' | 'mismatch' };
  finalization?: FinalizationInspection | null;
};
export type CaptureOptions = {
  machine?: string; baseline?: string; record?: string; scope?: string; finalizeCommit?: string;
  source: Selection[]; build: Selection[]; gates: Record<string, IdentityGroup[]>;
};
export type AuditEntry = { file?: string; field?: string; message: unknown; status?: string };
type AuditIdentity = { files: string[]; ids: Record<string, string> };
export type AuditComparison = {
  file: string; status: 'failed' | 'matched'; sharedIds: string[]; primary?: AuditIdentity; other?: AuditIdentity; message?: string;
};
export type VerifiedFile = {
  file: string; expectedSha256?: string; actualSha256?: string; realPath?: string; message?: string;
  status?: 'outside-root' | 'not-file' | 'mismatch' | 'matched' | 'exists' | 'missing' | 'error';
};
export type RepositoryHead = {
  root: string; commit: string | null; evidenceCommit: unknown;
  status: 'pending' | 'unavailable' | 'missing-commit' | 'mismatch' | 'matched'; message?: string;
};
export type RepositoryWorktree = {
  root: string; status: 'unavailable' | 'dirty' | 'clean'; rawPorcelain?: string; message?: string;
  changedFiles: { kind: 'untracked' | 'uncommitted'; indexStatus: string; worktreeStatus: string; pathPorcelain: string; raw: string }[];
};
export type AuditRecord = { file: string; commit: unknown; baseline: unknown; scope: unknown; environment: unknown };
export type AuditRecommendation = { name: string; command: string[] | null | undefined; nature: string[]; executed: false };
export type AuditDetails = {
  schemaVersion: 1; passed: AuditEntry[]; pending: AuditEntry[]; limitations: AuditEntry[];
  records: AuditRecord[]; recommendations: AuditRecommendation[]; verifiedFiles: VerifiedFile[];
  comparisons?: AuditComparison[]; repositoryHead?: RepositoryHead; repositoryWorktree?: RepositoryWorktree;
  freshness?: TrackingInspection; handoff?: HandoffInspection | null;
};
export type AuditReport = Partial<AuditDetails> & { status: 'failed' | 'pending' | 'passed'; exitCode: number; errors: AuditEntry[] };

const HASH = /^[a-f\d]{64}$/;

function hasTreeAncestor(name: string, trees: ReadonlySet<string>): boolean {
  if (name !== '.' && trees.has('.')) return true;
  for (let slash = name.lastIndexOf('/'); slash > 0; slash = name.lastIndexOf('/', slash - 1)) {
    if (trees.has(name.slice(0, slash))) return true;
  }
  return false;
}
function selectors(input: unknown): Selection[] {
  if (!Array.isArray(input) || !input.length) throw Error('必须明确选择至少一个文件或目录');
  const items: unknown[] = input;
  const result = items.map((item): Selection => {
    if (!object(item) || (item.kind !== 'file' && item.kind !== 'tree')) throw Error('选择项需要 file/tree kind');
    const name = relative(item.path, item.kind === 'tree');
    if (excluded(name)) throw Error(`证据目录和 .git 不能作为内容输入: ${name}`);
    return { path: name, kind: item.kind };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const names = new Set<string>(), trees = new Set<string>();
  for (const item of result) {
    const name = item.path.toLowerCase();
    if (names.has(name)) throw Error('同组选择项重复或覆盖重叠');
    names.add(name);
    if (item.kind === 'tree') trees.add(name);
  }
  for (const name of names) if (hasTreeAncestor(name, trees)) throw Error('同组选择项重复或覆盖重叠');
  return result;
}
// Only paths, types and bytes enter identities. No timestamps, root, environment,
// Git status or commit: a docs-only commit need not invalidate an unrelated gate.
function payload(snapshot: Pick<Snapshot, 'selectors' | 'entries'>) {
  return { version: 1, algorithm: 'sha256', selectors: snapshot.selectors,
    entries: snapshot.entries.map(entry => ({ path: entry.path, status: entry.status,
      ...(entry.status === 'file' ? { bytes: entry.bytes, sha256: entry.sha256 } : {}) })) };
}
function snapshotInputs(root: string, input: unknown, parallel: boolean) {
  const selection = selectors(input), entries: SnapshotEntry[] = [], names = new Set<string>();
  const files: string[] = [];
  const scan = pathScan(root);
  function visit(name: string, kind: Selection['kind'], selectedRoot = false) {
    if (excluded(name)) return;
    if (names.has(name.toLowerCase())) throw Error(`路径大小写冲突: ${name}`);
    names.add(name.toLowerCase());
    try {
      if (parallel && kind === 'file') { files.push(name); return; }
      const checked = scan(name);
      if (kind === 'file' || !checked.stat.isDirectory()) {
        if (selectedRoot && kind === 'tree') entries.push({ path: name, status: 'not-directory' });
        else if (parallel) files.push(name);
        else entries.push(fileEntry(root, name, scan, checked));
        return;
      }
      // Empty intermediate directories carry no input bytes. In particular,
      // creating runtime/ solely to save excluded evidence must not cause drift.
      if (selectedRoot) entries.push({ path: name, status: 'directory' });
      if (parallel) {
        for (const child of fs.readdirSync(checked.file, { withFileTypes: true })) {
          visit(name === '.' ? child.name : `${name}/${child.name}`, child.isDirectory() ? 'tree' : 'file');
        }
      } else {
        for (const child of fs.readdirSync(checked.file).sort()) visit(name === '.' ? child : `${name}/${child}`, 'tree');
      }
    } catch (error) {
      entries.push({ path: name, status: runtimeErrorCode(error) === 'ENOENT' ? 'missing' : 'unsafe-or-unreadable', message: runtimeErrorMessage(error) });
    }
  }
  for (const item of selection) visit(item.path, item.kind, true);
  return { selection, entries, files };
}
function finishSnapshot(selection: Selection[], entries: SnapshotEntry[]): Snapshot {
  const directories = new Set(entries.filter(entry => entry.status === 'directory').map(entry => entry.path));
  const nonempty = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== 'file') continue;
    if (directories.has('.')) nonempty.add('.');
    for (let slash = entry.path.lastIndexOf('/'); slash > 0; slash = entry.path.lastIndexOf('/', slash - 1)) {
      const ancestor = entry.path.slice(0, slash);
      if (directories.has(ancestor)) { nonempty.add(ancestor); break; }
    }
  }
  for (const entry of entries) if (entry.status === 'directory' && !nonempty.has(entry.path)) entry.status = 'empty';
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const result: Omit<Snapshot, 'sha256'> = { selectors: selection, entries, status: entries.every(v => ['file', 'directory'].includes(v.status)) ? 'complete' : 'incomplete' };
  return { ...result, sha256: sha256(canonical(payload(result))) };
}
function snapshot(root: string, input: unknown): Snapshot {
  const { selection, entries } = snapshotInputs(root, input, false);
  return finishSnapshot(selection, entries);
}
async function snapshotParallel(root: string, input: unknown): Promise<Snapshot> {
  const { selection, entries, files } = snapshotInputs(root, input, true);
  for (const entry of await fileEntriesParallel(root, files)) entries.push(entry);
  return finishSnapshot(selection, entries);
}
function validateSnapshot(record: unknown): Snapshot {
  if (!object(record) || typeof record.sha256 !== 'string' || !HASH.test(record.sha256) || !Array.isArray(record.entries)) throw Error('内容身份记录缺失或格式错误');
  const selection = selectors(record.selectors), entries: unknown[] = record.entries;
  if (canonical(selection) !== canonical(record.selectors)) throw Error('选择项不是规范化列表');
  // Stored membership is case-sensitive, unlike selection collision checks.
  const selected = new Set(selection.map(item => item.path));
  const trees = new Set(selection.filter(item => item.kind === 'tree').map(item => item.path));
  const seen = new Set(), entryPaths = new Set();
  let previous = '';
  for (const entry of entries) {
    if (!object(entry)) throw Error('文件身份条目格式错误');
    const name = relative(entry.path, true), lower = name.toLowerCase();
    if (excluded(name) || seen.has(lower) || (previous && previous >= name)) throw Error('文件身份含排除路径、重复或乱序条目');
    if (!selected.has(name) && !hasTreeAncestor(name, trees)) throw Error('文件不属于明确选择的输入');
    seen.add(lower); previous = name;
    entryPaths.add(entry.path);
    if (typeof entry.status !== 'string' || !['file', 'directory', 'empty', 'missing', 'unsafe-or-unreadable', 'not-directory'].includes(entry.status)) throw Error('文件身份状态不支持');
    if (entry.status === 'file' && (typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)
      || typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0)) throw Error('文件哈希或大小错误');
    if (entry.status !== 'file' && entry.message !== undefined && typeof entry.message !== 'string') throw Error('文件身份错误说明必须为字符串');
  }
  if (!entries.length || !selection.every(s => entryPaths.has(s.path))) throw Error('身份清单遗漏选择项');
  // Selection and every entry were checked above; retain the original bytes and
  // extension fields while computing the same identity projection.
  const validatedEntries = entries as SnapshotEntry[];
  const status = validatedEntries.every(e => ['file', 'directory'].includes(e.status)) ? 'complete' : 'incomplete';
  if (record.status !== status || record.sha256 !== sha256(canonical(payload({ selectors: selection, entries: validatedEntries })))) throw Error('身份摘要与清单不一致');
  return record as Snapshot;
}
function compareSnapshot(root: string, input: unknown): SnapshotComparison {
  try {
    const recorded = validateSnapshot(input);
    const current = snapshot(root, recorded.selectors), changes: SnapshotChange[] = [];
    const old = new Map(recorded.entries.map(e => [e.path, e]));
    const now = new Map(current.entries.map(e => [e.path, e]));
    for (const name of [...new Set([...old.keys(), ...now.keys()])].sort()) {
      const before = old.get(name), after = now.get(name);
      const identity = (entry: SnapshotEntry | undefined) => entry && canonical(payload({ selectors: [], entries: [entry] }).entries[0]);
      if (identity(before) !== identity(after)) changes.push({ path: name, status: !before ? 'added' : !after || after.status === 'missing' ? 'removed' : 'changed', before, after });
    }
    const status = recorded.status !== 'complete' || current.status !== 'complete' ? 'unavailable'
      : recorded.sha256 === current.sha256 ? 'fresh' : 'stale';
    return { status, expectedSha256: recorded.sha256, actualSha256: current.sha256, changes,
      problems: current.entries.filter(e => !['file', 'directory'].includes(e.status)), current };
  } catch (error) { return { status: 'invalid', message: runtimeErrorMessage(error), changes: [] }; }
}
function repository(root: string): Repository {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  function git(args: string[]) {
    const result = spawnSync('git', args, { cwd: root, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw Error(result.error?.message || result.stderr?.trim() || 'Git 不可用');
    return result.stdout;
  }
  try {
    // Do not accidentally use a parent repository when --root is a subdirectory.
    const canonicalRoot = (directory: string) => {
      const real = fs.realpathSync.native(directory);
      return process.platform === 'win32' ? real.toLowerCase() : real;
    };
    if (canonicalRoot(git(['rev-parse', '--show-toplevel']).trim()) !== canonicalRoot(root)) throw Error('root 必须是 Git 工作树根');
    const commit = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    if (!/^[a-f\d]{40}$/i.test(commit)) throw Error('HEAD 不是完整 Git SHA-1');
    const worktree = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return { status: 'recorded', commit: commit.toLowerCase(), worktree: worktree ? 'dirty' : 'clean' };
  } catch (error) { return { status: 'unknown', commit: null, worktree: 'unknown', message: runtimeErrorMessage(error) }; }
}

const get = (value: unknown, key: string): unknown => key.split('.').reduce<unknown>((a, k) => object(a) && Object.hasOwn(a, k) ? a[k] : undefined, value);
const MAIN_FIELDS = ['installation', 'deviceAcceptance', 'modelAcceptance'];
const gatePath = (value: unknown): value is string => typeof value === 'string' && /^(fullGate|gate|checks\.[a-zA-Z][a-zA-Z\d_]*)$/.test(value);
const identityGroup = (value: unknown): value is IdentityGroup => value === 'source' || value === 'build';
function set(value: JsonRecord, key: string, record: unknown) {
  const parts = key.split('.');
  if (!(gatePath(key) || MAIN_FIELDS.includes(key))) throw Error(`不支持的门禁字段: ${key}`);
  if (parts.length === 2) {
    value[parts[0]] ||= {};
    const parent = value[parts[0]];
    if (!object(parent)) throw Error('门禁 checks 必须为对象');
    parent[parts[1]] = record;
  }
  else value[key] = record;
}
function state(v: unknown): GateState {
  if (!object(v)) return 'unknown';
  const raw = v.status ?? v.result;
  const states: Record<string, GateState> = { pass: 'passed', passed: 'passed', fail: 'failed', failed: 'failed', unknown: 'unknown', unrun: 'unrun', 'not-run': 'unrun', pending: 'pending', skipped: 'unrun' };
  let s = typeof raw === 'string' ? (Object.hasOwn(states, raw.toLowerCase()) ? states[raw.toLowerCase()] : 'unknown') : typeof v.passed === 'boolean' ? (v.passed ? 'passed' : 'failed') : 'unknown';
  if (['failed', 'unexpected', 'runnerErrors'].some(k => typeof v[k] === 'number' && v[k] > 0) || (typeof v.exitCode === 'number' && v.exitCode !== 0)) s = 'failed';
  if (s === 'passed' && (Number(v.skipped) > 0 || Number(v.flaky) > 0)) s = 'pending';
  if (v.status !== undefined && v.result !== undefined && String(v.status).toLowerCase() !== String(v.result).toLowerCase()) s = 'failed';
  if (s === 'passed' && v.passed === false) s = 'failed';
  return s;
}

function readGateBinding(value: unknown): GateBinding {
  if (!object(value) || !Array.isArray(value.dependsOn) || !value.dependsOn.length
    || new Set(value.dependsOn).size !== value.dependsOn.length
    || !value.dependsOn.every(identityGroup) || !object(value.identities)
    || (value.machine !== 'office' && value.machine !== 'main')) throw Error('门禁依赖绑定格式错误');
  for (const key of ['source', 'build'] as const) {
    const hash = value.identities[key];
    if ((value.dependsOn.includes(key) || hash !== undefined)
      && (typeof hash !== 'string' || !HASH.test(hash))) throw Error('门禁依赖身份格式错误');
  }
  if (!Array.isArray(value.reports)) throw Error('缺少报告文件绑定列表');
  const reports: unknown[] = value.reports;
  for (const entry of reports) {
    if (!object(entry) || entry.status !== 'file' || typeof entry.path !== 'string'
      || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)
      || typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw Error('报告文件身份不完整');
  }
  // Keep extension fields and the original representation for fingerprinting.
  return value as GateBinding;
}

function readTracking(value: unknown): Tracking {
  if (!object(value) || value.schemaVersion !== 1 || value.algorithm !== 'sha256' || !object(value.gates)
    || Object.keys(value.gates).some(k => !gatePath(k) && !MAIN_FIELDS.includes(k))) throw Error('tracking 格式或版本不支持');
  validateSnapshot(value.source);
  validateSnapshot(value.build);
  for (const binding of Object.values(value.gates)) readGateBinding(binding);
  return value as Tracking;
}

function trackedDocument(value: JsonRecord): TrackedDocument {
  return { ...value, tracking: readTracking(value.tracking) };
}

function gateFingerprint(value: unknown, binding: unknown) {
  return { valueSha256: sha256(canonical(value)), bindingSha256: sha256(canonical(binding)) };
}

function isReboundGate(document: unknown, field: string, verdict: FinalizationInspection | null | undefined) {
  const origin = verdict?.status === 'matched' ? verdict.gates?.[field] : null, value = get(document, field);
  if (!origin || MAIN_FIELDS.includes(field) || get(value, 'commit') !== origin.executionCommit) return false;
  const gates = get(document, 'tracking.gates');
  const actual = gateFingerprint(value, object(gates) ? gates[field] : undefined);
  return actual.valueSha256 === origin.valueSha256 && actual.bindingSha256 === origin.bindingSha256;
}

function inspectTracking(root: string, document: unknown): TrackingInspection {
  const record = get(document, 'tracking');
  if (record === undefined) return { status: 'unknown', message: '旧记录没有输入追踪；历史通过声明的新鲜度未知', gates: {} };
  if (!object(record) || record.schemaVersion !== 1 || record.algorithm !== 'sha256' || !object(record.gates)
    || Object.keys(record.gates).some(k => !gatePath(k) && !MAIN_FIELDS.includes(k))) {
    return { status: 'invalid', message: 'tracking 格式或版本不支持', gates: {} };
  }
  const source = compareSnapshot(root, record.source), build = compareSnapshot(root, record.build);
  const status = [source, build].some(v => v.status === 'invalid') ? 'invalid'
    : [source, build].some(v => v.status !== 'fresh') ? 'stale' : 'fresh';
  return { status, source, build, gates: {} };
}
function reportPaths(value: unknown): string[] {
  return [...new Set(['log', 'transcript', 'report'].map(k => get(value, k)).filter((v): v is string => typeof v === 'string' && v.length > 0))].sort();
}
function inspectGate(root: string, document: unknown, freshness: TrackingInspection, field: string): GateInspection {
  const declaredStatus = state(get(document, field));
  const result: GateInspection = { status: 'unknown', declaredStatus, effectiveStatus: declaredStatus, reports: [] };
  const tracking = get(document, 'tracking'), gates = get(tracking, 'gates');
  const rawBinding = object(gates) ? gates[field] : undefined;
  try {
    if (freshness.status === 'invalid') throw Error('追踪身份记录不可用');
    const value = get(document, field);
    if (get(document, 'finalization') && get(value, 'commit') !== undefined && get(value, 'commit') !== get(document, 'commit')
      && !isReboundGate(document, field, freshness.finalization)) throw Error('旧提交结果缺少有效 finalize 关联');
    if (!rawBinding) result.message = '缺少此项执行时的输入身份绑定';
    else {
      const binding = readGateBinding(rawBinding);
      if (MAIN_FIELDS.includes(field) && (binding.machine !== 'main' || !binding.dependsOn.includes('source') || !binding.dependsOn.includes('build'))) throw Error('主力机验收必须绑定 source/build 与 main 机器');
      if (get(value, 'machine') !== undefined && get(value, 'machine') !== binding.machine) throw Error('结果声明机器与身份绑定机器矛盾');
      result.dependsOn = binding.dependsOn;
      result.machine = binding.machine;
      result.status = binding.dependsOn.every(key => binding.identities[key] === get(tracking, `${key}.sha256`)
        && freshness[key]?.status === 'fresh') ? 'fresh' : 'stale';
      if (result.status === 'stale') result.message = '执行时绑定的输入/构建身份已改变或不可用，须复验';
      const expectedPaths = reportPaths(get(document, field));
      const recordedPaths = binding.reports.map(entry => relative(entry.path));
      if (canonical(recordedPaths) !== canonical(expectedPaths)) throw Error('结果的日志/报告引用与已绑定文件不一致');
      for (const entry of binding.reports) {
        const actual = fileEntry(root, entry.path);
        const status = actual.status === 'file' && actual.sha256 === entry.sha256 && actual.bytes === entry.bytes ? 'fresh' : 'stale';
        result.reports.push({ path: entry.path, status, expectedSha256: entry.sha256, actual });
        if (status !== 'fresh') { result.status = 'stale'; result.message = '已绑定日志/报告改变、缺失或不安全'; }
      }
      if (declaredStatus === 'passed' && !binding.reports.length && result.status === 'fresh') {
        result.status = 'unknown'; result.message = '通过声明没有实际报告文件的字节身份';
      }
      if (MAIN_FIELDS.includes(field) && declaredStatus === 'passed' && get(document, 'handoff.stage') !== 'main') throw Error('办公机交付不能声明主力机安装/设备/模型验收通过');
    }
  } catch (error) { result.status = 'invalid'; result.message = runtimeErrorMessage(error); }
  if (declaredStatus === 'passed' && result.status !== 'fresh') result.effectiveStatus = result.status === 'unknown' ? 'unknown' : 'stale';
  Object.defineProperty(freshness.gates, field, { value: result, enumerable: true, configurable: true, writable: true });
  return result;
}
function bindGate(root: string, value: unknown, dependsOn: IdentityGroup[], identities: Record<IdentityGroup, Snapshot>, machine: Machine): GateBinding {
  const reports = reportPaths(value).map(name => fileEntry(root, relative(name)));
  if (!reports.every(v => v.status === 'file')) throw Error('结果引用的日志/报告缺失、不安全或不可读');
  if (state(value) === 'passed' && !reports.length) throw Error('通过结果必须提供 root 内实际 log/transcript/report 文件');
  return { dependsOn, identities: Object.fromEntries(dependsOn.map(k => [k, identities[k].sha256])), machine, reports };
}

export {
  HASH, selectors, snapshot, snapshotParallel, validateSnapshot, repository, MAIN_FIELDS, gatePath,
  identityGroup, get, set, state, trackedDocument, inspectTracking, inspectGate, bindGate, gateFingerprint,
  isReboundGate,
};
