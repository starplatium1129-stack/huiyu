import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import type { Finalization, FinalizationInspection, GateOrigin, GitFile, JsonRecord, ReadRecord, Repository, Selection, SourceProof, TrackedDocument } from './delivery-types.ts';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { object, canonical, sha256, readJson, relative, within, excluded, resolveSafe } from './delivery-paths.ts';
import { trackedDocument } from './delivery-records.ts';
import { get, set, state, MAIN_FIELDS } from './delivery-state.ts';
import { validateSnapshot } from './delivery-identity.ts';
const COMMIT = /^[a-f\d]{40}$/;
const MAX_BLOB = 64 * 1024 * 1024;

function git(root: string, args: string[], input?: string | Buffer) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, input, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
    windowsHide: true, timeout: 10000, maxBuffer: MAX_BLOB + 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw Error(result.error?.message || result.stderr?.toString().trim() || 'Git 只读证明失败');
  return result.stdout;
}
function assertRoot(root: string) {
  if (fs.realpathSync(git(root, ['rev-parse', '--show-toplevel']).toString().trim()) !== root) throw Error('finalize root 必须为 Git 工作树根');
}
function ancestor(root: string, before: string, after: string) {
  if (!COMMIT.test(before) || !COMMIT.test(after)) throw Error('finalize 需要完整 Git SHA-1');
  if (git(root, ['rev-parse', '--verify', `${after}^{commit}`]).toString().trim() !== after) throw Error('最终提交不存在');
  git(root, ['merge-base', '--is-ancestor', before, after]);
}
function nulRecords(buffer: Buffer) {
  const value = buffer.toString('utf8');
  if (!value) return [];
  if (!value.endsWith('\0') || !Buffer.from(value).equals(buffer)) throw Error('Git 路径输出无效');
  return value.slice(0, -1).split('\0');
}
const chosen = (selection: Selection[], name: string) => !excluded(name) && selection.some(s =>
  s.path === name || (s.kind === 'tree' && (s.path === '.' || within(s.path, name))));
function commitFiles(root: string, commit: string, selection: Selection[]) {
  const result = [];
  for (const line of nulRecords(git(root, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit]))) {
    const match = /^(\d{6}) (blob|commit) ([a-f\d]{40})\s+(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) throw Error('Git tree 输出无效');
    const [, mode, type, oid, bytes, name] = match;
    if (!chosen(selection, name)) continue;
    if (!['100644', '100755'].includes(mode) || type !== 'blob') throw Error(`受审输入不是普通 Git blob: ${name}`);
    relative(name);
    if (Number(bytes) > MAX_BLOB) throw Error(`Git blob 超过 64 MiB 只读上限: ${name}`);
    result.push({ path: name, mode, oid, bytes: Number(bytes) });
  }
  return result.sort((a, b) => a.path < b.path ? -1 : 1);
}
function indexFiles(root: string, selection: Selection[]) {
  const result = [];
  for (const line of nulRecords(git(root, ['ls-files', '--stage', '-z']))) {
    const match = /^(\d{6}) ([a-f\d]{40}) (\d)\t([\s\S]+)$/.exec(line);
    if (!match) throw Error('Git index 输出无效');
    const [, mode, oid, stage, name] = match;
    if (!chosen(selection, name)) continue;
    if (stage !== '0') throw Error(`受审输入存在未解决的索引冲突: ${name}`);
    result.push({ path: relative(name), mode, oid });
  }
  return result.sort((a, b) => a.path < b.path ? -1 : 1);
}
function attributes(root: string, names: string[]) {
  const values = nulRecords(git(root, ['check-attr', '--cached', '-z', '--stdin', 'text', 'filter', 'working-tree-encoding', 'ident'], `${names.join('\0')}\0`));
  if (values.length !== names.length * 12) throw Error('Git attributes 输出不完整');
  const result = new Map<string, Record<string, string>>();
  for (let i = 0; i < values.length; i += 3) {
    const [name, key, value] = values.slice(i, i + 3);
    const entry = result.get(name) || {};
    entry[key] = value;
    result.set(name, entry);
  }
  return result;
}
function blobs(root: string, files: GitFile[], visit: (item: GitFile, content: Buffer) => void) {
  for (let i = 0; i < files.length;) {
    const batch = []; let bytes = 0;
    do { const item = files[i++]; batch.push(item); bytes += item.bytes; }
    while (i < files.length && batch.length < 128 && bytes + files[i].bytes < 8 * 1024 * 1024);
    const output = git(root, ['cat-file', '--batch'], batch.map(f => f.oid).join('\n') + '\n');
    let offset = 0;
    for (const item of batch) {
      const end = output.indexOf(10, offset);
      if (end < 0 || output.subarray(offset, end).toString() !== `${item.oid} blob ${item.bytes}`) throw Error('Git blob header 不一致');
      offset = end + 1;
      const content = output.subarray(offset, offset + item.bytes);
      offset += item.bytes;
      if (content.length !== item.bytes || output[offset++] !== 10) throw Error('Git blob 内容不完整');
      visit(item, content);
    }
    if (offset !== output.length) throw Error('Git blob 输出含额外内容');
  }
}
function sourceProof(root: string, commit: string, input: unknown): SourceProof {
  assertRoot(root);
  const source = validateSnapshot(input);
  if (!COMMIT.test(commit) || source.status !== 'complete') throw Error('源码/最终提交身份不可用');
  const files = commitFiles(root, commit, source.selectors), recorded = source.entries.filter(e => e.status === 'file');
  if (canonical(files.map(e => e.path)) !== canonical(recorded.map(e => e.path))) throw Error('最终提交未包含完整受审源码集合（新增/删除未提交或存在未跟踪输入）');
  const index = indexFiles(root, source.selectors), expectedIndex = files.map(({ path, mode, oid }) => ({ path, mode, oid }));
  if (canonical(index) !== canonical(expectedIndex)) throw Error('受审源码索引与最终提交不一致');
  const byName = new Map(recorded.map(e => [e.path, e])), proof: SourceProof['files'] = [], attrs = attributes(root, files.map(e => e.path));
  blobs(root, files, (item, content) => {
    const entry = byName.get(item.path)!, blobSha256 = sha256(content);
    let representation: SourceProof['files'][number]['representation'] = 'exact';
    if (entry.sha256 !== blobSha256 || entry.bytes !== content.length) {
      const a = attrs.get(item.path) || {}, raw = fs.readFileSync(resolveSafe(root, item.path));
      const plain = ['filter', 'working-tree-encoding', 'ident'].every(k => ['unspecified', 'unset'].includes(a?.[k]));
      if (!plain || !['set', 'auto'].includes(a?.text) || raw.includes(0) || content.includes(0)
        || sha256(raw) !== entry.sha256 || raw.length !== entry.bytes
        || !Buffer.from(raw.toString('latin1').replace(/\r\n/g, '\n'), 'latin1').equals(content)) {
        throw Error(`最终提交 blob 与已测源码字节不对应: ${item.path}`);
      }
      representation = 'git-crlf-to-lf';
    }
    proof.push({ ...item, blobSha256, sourceSha256: entry.sha256, representation });
  });
  const tree = git(root, ['rev-parse', '--verify', `${commit}^{tree}`]).toString().trim();
  if (!COMMIT.test(tree)) throw Error('Git tree 身份无效');
  return { tree, files: proof, indexSha256: sha256(canonical(expectedIndex)),
    scope: 'selected-source-only', buildCommitCoverage: 'not-asserted' };
}

type LineageNode = ReadRecord<TrackedDocument & { commit: string; handoff: JsonRecord }> & {
  record: ReadRecord | null; executionCommit: unknown;
};

function reference(root: string, entry: unknown) {
  if (!object(entry) || typeof entry.path !== 'string') throw Error('finalize 缺少证据文件索引');
  const read = readJson(root, entry.path, true);
  if (read.entry.sha256 !== entry.sha256 || read.entry.bytes !== entry.bytes) throw Error(`finalize 证据文件缺失/改变: ${entry.path}`);
  return read;
}
function resultFor(root: string, entry: unknown, baseline: ReadRecord) {
  const read = reference(root, entry), value = read.value;
  if (value.schemaVersion !== 1 || typeof value.baselineSha256 !== 'string'
    || value.baselineSha256.toLowerCase() !== baseline.entry.sha256) throw Error('finalize 结果未绑定执行前快照');
  if (value.commit !== undefined && value.commit !== baseline.value.commit) throw Error('finalize 结果声明提交与执行前 HEAD 不符');
  if (value.build !== undefined && canonical(value.build) !== canonical(baseline.value.build)) throw Error('finalize 结果构建身份不符');
  return read;
}
// Walk only the explicitly linked, immutable delivery chain; no latest-file scan.
function lineage(root: string, first: ReadRecord): LineageNode[] {
  const nodes: LineageNode[] = [], seen = new Set<string>(); let current: ReadRecord | null = first;
  while (current) {
    if (nodes.length >= 64 || seen.has(current.entry.path)) throw Error('finalize 证据链循环或超过 64 阶段');
    seen.add(current.entry.path);
    const value = trackedDocument(current.value);
    if (value.schemaVersion !== 1 || value.kind !== 'office-main-handoff' || !object(value.handoff) || value.handoff.stage !== 'office'
      || typeof value.commit !== 'string' || !COMMIT.test(value.commit) || get(value.handoff, 'commit.commit') !== value.commit) throw Error('finalize 需要明确办公机 HEAD 与交接链');
    for (const group of ['source', 'build'] as const) {
      if (value.tracking[group].sha256 !== get(first.value, `tracking.${group}.sha256`)) throw Error('finalize 证据链源码/构建发生过变化');
    }
    const previous: ReadRecord | null = value.handoff.previous ? reference(root, value.handoff.previous) : null;
    if (value.handoff.resultRecord && !previous) throw Error('finalize 执行结果缺少前阶段快照');
    const record = value.handoff.resultRecord && previous ? resultFor(root, value.handoff.resultRecord, previous) : null;
    nodes.push({ ...current, value: { ...value, commit: value.commit, handoff: value.handoff }, record, executionCommit: previous?.value.commit });
    current = previous;
  }
  return nodes;
}
function gateFingerprint(value: unknown, binding: unknown) {
  return { valueSha256: sha256(canonical(value)), bindingSha256: sha256(canonical(binding)) };
}
function origins(root: string, nodes: LineageNode[], appended: ReadRecord | null): Record<string, GateOrigin> {
  // Lazy import keeps the freshness -> commit relation dependency acyclic.
  const { bindGate }: typeof import('./delivery-freshness.ts') = require('./delivery-freshness.ts');
  const first = nodes[0], tested = structuredClone(first.value);
  if (appended) {
    if (appended.value.checks !== undefined && !object(appended.value.checks)) throw Error('finalize 结果 checks 无效');
    for (const field of Object.keys(tested.tracking.gates)) {
      const value = get(appended.value, field);
      if (value === undefined) continue;
      if (!object(value) || (value.commit !== undefined && value.commit !== tested.commit)) throw Error('finalize 单项结果提交不符');
      const machine = MAIN_FIELDS.includes(field) ? 'main' : 'office';
      if (value.machine !== undefined && value.machine !== machine) throw Error('finalize 结果机器不符');
      if (machine === 'main' && state(value) === 'passed') throw Error('finalize 不能授予主力验收通过');
      set(tested, field, value);
      tested.tracking.gates[field] = bindGate(root, value, tested.tracking.gates[field].dependsOn, tested.tracking, machine);
    }
  }
  const candidates = [
    ...(appended ? [{ record: appended, executionCommit: first.value.commit }] : []),
    ...nodes.filter((node): node is LineageNode & { record: ReadRecord } => node.record !== null),
  ];
  const result: Record<string, GateOrigin> = {};
  for (const [field, binding] of Object.entries(tested.tracking.gates)) {
    if (MAIN_FIELDS.includes(field)) continue;
    const value = get(tested, field), candidate = candidates.find(node => get(node.record.value, field) !== undefined);
    if (binding.machine !== 'office') throw Error('finalize 只能关联办公机门禁');
    if (candidate && canonical(get(candidate.record.value, field)) !== canonical(value)) throw Error(`finalize 门禁与原始结果不符: ${field}`);
    if (!candidate && state(value) === 'passed') throw Error(`finalize 门禁缺少执行结果索引: ${field}`);
    const executionCommit = candidate?.executionCommit || nodes.at(-1)!.value.commit;
    if (typeof executionCommit !== 'string' || !COMMIT.test(executionCommit)
      || (get(value, 'commit') !== undefined && get(value, 'commit') !== executionCommit)) throw Error(`finalize 门禁执行 HEAD 不符: ${field}`);
    const expectedBinding = bindGate(root, value, binding.dependsOn, tested.tracking, 'office');
    if (canonical(expectedBinding) !== canonical(binding)) throw Error(`finalize 门禁日志或绑定已改变: ${field}`);
    result[field] = { executionCommit, ...gateFingerprint(value, binding),
      ...(candidate ? { resultRecord: candidate.record.entry } : {}) };
  }
  return result;
}
function createFinalization(root: string, document: TrackedDocument, baseline: ReadRecord, resultRecord: ReadRecord | null, finalCommit: string, repo: Repository): Finalization {
  if (!COMMIT.test(finalCommit) || repo.commit !== finalCommit) throw Error('显式 finalCommit 必须等于当前 HEAD');
  // lineage starts with the supplied baseline, so a successful result is nonempty.
  const nodes = lineage(root, baseline), original = nodes.at(-1)!;
  ancestor(root, original.value.commit, finalCommit);
  ancestor(root, nodes[0].value.commit, finalCommit);
  const appended = resultRecord ? resultFor(root, resultRecord.entry, baseline) : null;
  const gates = origins(root, nodes, appended);
  for (const [field, origin] of Object.entries(gates)) {
    const actual = gateFingerprint(get(document, field), document.tracking.gates[field]);
    if (actual.valueSha256 !== origin.valueSha256 || actual.bindingSha256 !== origin.bindingSha256) throw Error(`finalize 不得重写已测结果: ${field}`);
  }
  return { schemaVersion: 1, baselineHead: original.value.commit, finalCommit, previousCommit: nodes[0].value.commit,
    baseline: original.entry, evidence: baseline.entry, lineage: nodes.map(node => node.entry),
    ...(appended ? { resultRecord: appended.entry } : {}),
    sourceSha256: document.tracking.source.sha256, buildSha256: document.tracking.build.sha256,
    sourceProof: sourceProof(root, finalCommit, document.tracking.source), gates,
    worktree: { baseline: get(original.value.handoff, 'commit.worktree'), final: repo.worktree,
      source: 'matches-final-commit', sourceIndex: 'matches-final-commit', scope: 'selected-source-only' } };
}
function inspectFinalization(root: string, document: unknown): FinalizationInspection | null {
  const value = get(document, 'finalization');
  if (value === undefined) return null;
  try {
    if (!object(value) || value.schemaVersion !== 1 || typeof value.finalCommit !== 'string'
      || value.finalCommit !== get(document, 'commit')) throw Error('finalize 身份或版本无效');
    const first = reference(root, value.evidence), nodes = lineage(root, first), original = nodes.at(-1)!;
    if (canonical(value.baseline) !== canonical(original.entry) || value.baselineHead !== original.value.commit
      || value.previousCommit !== first.value.commit || canonical(value.lineage) !== canonical(nodes.map(n => n.entry))) throw Error('finalize 基线 HEAD/阶段关系不一致');
    if (value.sourceSha256 !== get(document, 'tracking.source.sha256') || value.buildSha256 !== get(document, 'tracking.build.sha256')
      || value.sourceSha256 !== nodes[0].value.tracking.source.sha256 || value.buildSha256 !== nodes[0].value.tracking.build.sha256) throw Error('finalize 源码/构建身份被替换');
    ancestor(root, original.value.commit, value.finalCommit); ancestor(root, nodes[0].value.commit, value.finalCommit);
    const appended = value.resultRecord ? resultFor(root, value.resultRecord, first) : null;
    const gates = origins(root, nodes, appended);
    if (canonical(value.gates) !== canonical(gates)) throw Error('finalize 原始结果/日志/执行 HEAD 关系不一致');
    const proof = sourceProof(root, value.finalCommit, get(document, 'tracking.source'));
    if (canonical(proof) !== canonical(value.sourceProof)) throw Error('finalize 提交源码证明不一致');
    if (!object(value.worktree) || value.worktree.source !== 'matches-final-commit' || value.worktree.sourceIndex !== 'matches-final-commit'
      || value.worktree.baseline !== get(original.value.handoff, 'commit.worktree')
      || (value.worktree.final !== 'clean' && value.worktree.final !== 'dirty') || value.worktree.scope !== 'selected-source-only') throw Error('finalize 工作树证明不完整');
    return { status: 'matched', baselineHead: original.value.commit, finalCommit: value.finalCommit,
      worktree: value.worktree, sourceProof: proof, gates };
  } catch (error) { return { status: 'invalid', message: runtimeErrorMessage(error) }; }
}
function isReboundGate(document: unknown, field: string, verdict: FinalizationInspection | null | undefined) {
  const origin = verdict?.status === 'matched' ? verdict.gates?.[field] : null, value = get(document, field);
  if (!origin || MAIN_FIELDS.includes(field) || get(value, 'commit') !== origin.executionCommit) return false;
  const gates = get(document, 'tracking.gates');
  const actual = gateFingerprint(value, object(gates) ? gates[field] : undefined);
  return actual.valueSha256 === origin.valueSha256 && actual.bindingSha256 === origin.bindingSha256;
}
export { createFinalization, inspectFinalization, isReboundGate };
