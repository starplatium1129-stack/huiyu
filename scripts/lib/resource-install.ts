import type { ResourceManifest, DeltaMetadata } from './resource-manifest/schema.ts';
import path from 'node:path';
import { compareManifests, checkManifestPath, verifyManifestEntries } from './resource-manifest.ts';
import { manifestContentIdentity } from './resource-pack-delta.ts';
import { verifyDeltaPackContent, checkDeltaMetadataForm } from './resource-pack-verify.ts';
import {
  access, fail, object, digest, child, noLinks, readBytes, relativePath, context, locked, mkdir,
  readJson, writeJson, unlink, ensureSpace, cancelled, yieldForCancellation, flushDir,
  cleanAtomicTemps, copyEntry, fileMatches,
} from './resource-install-fs.ts';
import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import { randomUUID } from 'node:crypto';

type Release = {
  approved: true; releaseId: string; packageIdentity: string; targetIdentity: string;
  kind: 'full' | 'delta'; sourceId: string; path: string;
  source: { approved: true; kind: 'offline'; root: string } | { approved: true; kind: 'http'; baseUrl: unknown };
};

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const EXECUTABLE = /\.(exe|dll|com|bat|cmd|ps1|psm1|sh|bash|msi|msp|scr|vbs|vbe|hta|js|mjs|cjs|html|htm|wasm)$/i;

function manifest(value: unknown) {
  const result = compareManifests({ oldManifest: value, newManifest: value });
  if (!result.ok) fail('MANIFEST_INVALID', 'Manifest structure is invalid', result.errors);
  const validated = value as ResourceManifest; // compareManifests checked every entry and schema field.
  const identities = new Set<string>();
  let total = 0;
  for (const entry of validated.entries) {
    relativePath(entry.path);
    if (!checkManifestPath(entry.path).ok || /^assets\/(?:character-references|live2d-candidates)(?:\/|$)/i.test(entry.path)) fail('UNSAFE_PATH', 'Excluded resource domain');
    if (EXECUTABLE.test(entry.path)) fail('EXECUTABLE_REJECTED', 'Executable/web script content is not a resource update');
    const identity = entry.path.toLowerCase();
    if (identities.has(identity)) fail('MANIFEST_INVALID', 'Case-insensitive path collision');
    identities.add(identity);
    total += entry.bytes;
    if (!Number.isSafeInteger(total)) fail('SIZE_INVALID', 'Manifest byte total is not a safe integer');
  }
  for (const identity of identities) {
    const segments = identity.split('/');
    while (segments.length > 1) {
      segments.pop();
      if (identities.has(segments.join('/'))) fail('MANIFEST_INVALID', 'A file is also used as a directory');
    }
  }
  return { schemaVersion: 1 as const, kind: 'resource-manifest', entries: validated.entries.map(e => ({ path: e.path, bytes: e.bytes, sha256: e.sha256.toLowerCase() })), unverified: [] };
}
function releasePolicy(ctx: Context, releaseId: unknown): Release {
  access(ctx);
  if (typeof releaseId !== 'string' || !ID.test(releaseId)) throw fail('CONFIG_REQUIRED', 'A configured release ID is required');
  const release = object(ctx.policy) && object(ctx.policy.releases) ? ctx.policy.releases[releaseId] : undefined;
  if (!object(release) || release.approved !== true || typeof release.packageIdentity !== 'string' || !HASH.test(release.packageIdentity)
    || typeof release.targetIdentity !== 'string' || !HASH.test(release.targetIdentity) || (release.kind !== 'full' && release.kind !== 'delta')) {
    throw fail('APPROVAL_REQUIRED', 'Release requires independent approval and pinned package/target identities');
  }
  if (typeof release.sourceId !== 'string' || !ID.test(release.sourceId)) throw fail('SOURCE_REQUIRED', 'A configured source ID is required');
  const source = object(ctx.policy) && object(ctx.policy.sources) ? ctx.policy.sources[release.sourceId] : undefined;
  if (!object(source) || source.approved !== true || (source.kind !== 'offline' && source.kind !== 'http')) throw fail('SOURCE_REQUIRED', 'An approved source is required');
  const releasePath = relativePath(release.path);
  let approvedSource: Release['source'];
  if (source.kind === 'offline') {
    if (typeof source.root !== 'string' || !path.isAbsolute(source.root)) throw fail('SOURCE_REQUIRED', 'Offline source root must be absolute');
    approvedSource = { ...source, approved: true, kind: 'offline', root: source.root };
  } else approvedSource = { ...source, approved: true, kind: 'http', baseUrl: source.baseUrl };
  return { ...release, approved: true, releaseId, packageIdentity: release.packageIdentity, targetIdentity: release.targetIdentity,
    kind: release.kind, sourceId: release.sourceId, path: releasePath, source: approvedSource };
}
function reference(release: Release) {
  return { identity: release.targetIdentity, packageIdentity: release.packageIdentity, releaseId: release.releaseId, sourceId: release.sourceId };
}
function validateReference(ctx: Context, ref: unknown) {
  if (!object(ref) || typeof ref.identity !== 'string' || !HASH.test(ref.identity) || typeof ref.packageIdentity !== 'string' || !HASH.test(ref.packageIdentity)) throw fail('STATE_INVALID', 'Invalid installed reference');
  const expected = reference(releasePolicy(ctx, ref.releaseId));
  if (JSON.stringify(expected) !== JSON.stringify(ref)) fail('APPROVAL_REQUIRED', 'Installed receipt differs from the independently approved release');
  return ref as ReturnType<typeof reference>; // Exact JSON equality with the approved reference above.
}
function packageIdentity(manifestBytes: Buffer, deltaBytes: Buffer | null = null) {
  return digest(JSON.stringify([digest(manifestBytes), deltaBytes === null ? null : digest(deltaBytes)]));
}
function parse(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString('utf8')); } catch { fail('METADATA_INVALID', 'Package metadata is not JSON'); }
}
function decodePack(manifestBytes: Buffer, deltaBytes: Buffer | null, release: Release) {
  if (packageIdentity(manifestBytes, deltaBytes) !== release.packageIdentity) fail('PACKAGE_UNAPPROVED', 'Package metadata differs from the approved fingerprint');
  if ((release.kind === 'delta') !== (deltaBytes !== null)) fail('PACKAGE_KIND', 'Full/delta package kind differs from approval');
  const normalized = manifest(parse(manifestBytes));
  let delta: DeltaMetadata | null = null;
  if (deltaBytes !== null) {
    const value = parse(deltaBytes);
    const errors = checkDeltaMetadataForm(value);
    if (errors.length) fail('METADATA_INVALID', 'Delta metadata is malformed', errors);
    delta = value as DeltaMetadata; // All identity, totals, removed and candidate fields were validated.
  }
  if (!delta && manifestContentIdentity(normalized) !== release.targetIdentity) fail('TARGET_MISMATCH', 'Full package target differs from approval');
  if (delta && delta.newManifest?.contentIdentity !== release.targetIdentity) fail('TARGET_MISMATCH', 'Delta target differs from approval');
  return { manifest: normalized, delta, manifestBytes, deltaBytes };
}
function inventory(ctx: Context, root: string, declared: ReadonlySet<string>) {
  if (!noLinks(ctx.io, root)?.isDirectory()) fail('UNSAFE_PATH', 'Package/version root is not a directory');
  const seen = new Set<string>();
  const directories = new Set(['assets']);
  for (const rel of declared) {
    const segments = rel.split('/');
    while (segments.length > 1) { segments.pop(); directories.add(segments.join('/')); }
  }
  const visit = (dir: string, prefix = '') => {
    noLinks(ctx.io, dir);
    for (const name of ctx.io.readdirSync(dir)) {
      const rel = prefix + name;
      const absolute = child(root, rel);
      const st = noLinks(ctx.io, absolute);
      if (st!.isDirectory()) {
        if (!directories.has(rel)) fail('UNLISTED_FILE', 'Unlisted directory in resource tree: ' + rel);
        visit(absolute, rel + '/');
      } else {
        if (!declared.has(rel)) fail('UNLISTED_FILE', 'Unlisted file in resource tree: ' + rel);
        seen.add(rel);
      }
    }
  };
  visit(root);
  if (seen.size !== declared.size) fail('CONTENT_INVALID', 'Resource tree is incomplete');
}
function verifyTree(ctx: Context, root: string, value: unknown, metadata: string[] = ['manifest.json']) {
  const normalized = manifest(value);
  inventory(ctx, root, new Set([...metadata, ...normalized.entries.map(e => e.path)]));
  // Reuse the existing verifier for all bytes/hash checks, after stronger install path checks.
  const result = verifyManifestEntries({ root, manifest: normalized, io: ctx.io });
  if (!result.ok) fail('CONTENT_INVALID', 'Resource bytes failed verification', result.errors);
  return result;
}
function packRoot(ctx: Context, release: Release) {
  return release.source.kind === 'offline'
    ? child(path.resolve(release.source.root), release.path)
    : child(ctx.store, 'downloads/' + release.packageIdentity + '/pack');
}
function readPack(ctx: Context, release: Release) {
  const root = packRoot(ctx, release);
  noLinks(ctx.io, root);
  const raw = readBytes(ctx.io, child(root, 'manifest.json'));
  const deltaFile = child(root, 'delta.json');
  const delta = noLinks(ctx.io, deltaFile, { missing: true }) ? readBytes(ctx.io, deltaFile) : null;
  const decoded = decodePack(raw, delta, release);
  verifyTree(ctx, root, decoded.manifest, delta === null ? ['manifest.json'] : ['manifest.json', 'delta.json']);
  return { root, ...decoded };
}
function targetManifest(pack: ReturnType<typeof decodePack>, base: ResourceManifest | null | undefined, release: Release) {
  if (!pack.delta) return pack.manifest;
  if (!base) throw fail('BASELINE_REQUIRED', 'Delta installation needs a verified installed baseline');
  const result = verifyDeltaPackContent({ baseManifest: base, packManifest: pack.manifest, delta: pack.delta });
  if (!result.ok) fail('BASELINE_MISMATCH', 'Delta is incompatible with installed baseline', result.errors);
  const removed = new Set(pack.delta.removed.map(e => e.path));
  const entries = new Map(base.entries.filter(e => !removed.has(e.path)).map(e => [e.path, e]));
  for (const entry of pack.manifest.entries) entries.set(entry.path, entry);
  const target = manifest({ schemaVersion: 1, entries: [...entries.values()], unverified: [] });
  if (manifestContentIdentity(target) !== release.targetIdentity) fail('TARGET_MISMATCH', 'Reconstructed target differs from approval');
  return target;
}

type Context = ReturnType<typeof context>;
type Reference = ReturnType<typeof validateReference>;
type State = { schemaVersion: 1; sequence: number; current: Reference | null; previous: Reference | null };
type Journal = { schemaVersion: 1; id: string; phase: 'copying' | 'prepared'; before: State; target: Reference } & (
  { kind: 'install'; releaseId: string; packageIdentity: string } | { kind: 'rollback'; releaseId?: unknown; packageIdentity?: unknown }
);
function emptyState(): State { return { schemaVersion: 1, sequence: 0, current: null, previous: null }; }
function equal(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }
function validateState(ctx: Context, state: unknown): State {
  if (!object(state) || state.schemaVersion !== 1 || typeof state.sequence !== 'number' || !Number.isSafeInteger(state.sequence) || state.sequence < 0
    || !Object.hasOwn(state, 'current') || !Object.hasOwn(state, 'previous')) throw fail('STATE_INVALID', 'Installed state is malformed');
  for (const ref of [state.current, state.previous]) if (ref !== null) validateReference(ctx, ref);
  return state as State;
}
function readState(ctx: Context) {
  return validateState(ctx, readJson(ctx.io, child(ctx.store, 'current.json'), true) || emptyState());
}
function verifyVersion(ctx: Context, input: unknown) {
  const ref = validateReference(ctx, input);
  const root = child(ctx.store, 'versions/' + ref.identity);
  const saved = manifest(readJson(ctx.io, child(root, 'manifest.json')));
  if (manifestContentIdentity(saved) !== ref.identity) fail('INSTALLED_TAMPERED', 'Installed manifest identity differs from approved target');
  const receipt = readJson(ctx.io, child(root, 'receipt.json'));
  if (!equal(receipt, { schemaVersion: 1, reference: ref })) fail('INSTALLED_TAMPERED', 'Installed receipt is invalid');
  const verification = verifyTree(ctx, root, saved, ['manifest.json', 'receipt.json']);
  return { root, manifest: saved, reference: ref, verification };
}
function existingVersion(ctx: Context, identity: string) {
  const root = child(ctx.store, 'versions/' + identity);
  if (!noLinks(ctx.io, root, { missing: true })) return null;
  const receipt = readJson(ctx.io, child(root, 'receipt.json'));
  if (!object(receipt) || !object(receipt.reference) || receipt.reference.identity !== identity) throw fail('INSTALLED_TAMPERED', 'Existing target has an invalid receipt');
  return verifyVersion(ctx, receipt.reference);
}
function nextState(journal: Journal): State {
  return { schemaVersion: 1, sequence: journal.before.sequence + 1, current: journal.target, previous: journal.before.current };
}
function readJournal(ctx: Context): Journal | null {
  const journal = readJson(ctx.io, child(ctx.store, 'pending.json'), true);
  if (!journal) return null;
  if (!object(journal) || journal.schemaVersion !== 1 || typeof journal.id !== 'string' || !/^[\da-f-]{36}$/.test(journal.id)
    || (journal.kind !== 'install' && journal.kind !== 'rollback') || (journal.phase !== 'copying' && journal.phase !== 'prepared')
    || (journal.kind === 'install' && (typeof journal.releaseId !== 'string' || typeof journal.packageIdentity !== 'string'))) {
    throw fail('JOURNAL_INVALID', 'Recovery journal is malformed');
  }
  const before = validateState(ctx, journal.before);
  validateReference(ctx, journal.target);
  if (!Number.isSafeInteger(before.sequence + 1)) fail('JOURNAL_INVALID', 'State sequence overflow');
  return journal as Journal;
}

function savedJournal(ctx: Context, journal: Journal) { writeJson(ctx.io, child(ctx.store, 'pending.json'), journal); }
function forgetJournal(ctx: Context) { unlink(ctx.io, child(ctx.store, 'pending.json')); }
function verifyBefore(ctx: Context, journal: Journal) {
  if (journal.before.current) verifyVersion(ctx, journal.before.current);
}
function result<T extends object>(ctx: Context, state: State, action: string, extra?: T) {
  return { ok: true, kind: 'resource-install-result', action, state,
    installedRoot: state.current ? child(ctx.store, 'versions/' + state.current.identity) : null, ...extra };
}
function quarantineFailedTarget(ctx: Context, journal: Journal) {
  if (journal.kind !== 'install' || [journal.before.current, journal.before.previous]
    .some(ref => ref?.identity === journal.target.identity)) return;
  const target = child(ctx.store, 'versions/' + journal.target.identity);
  if (!noLinks(ctx.io, target, { missing: true })) return;
  const receipt = readJson(ctx.io, child(target, 'receipt.json'));
  if (!equal(receipt, { schemaVersion: 1, reference: journal.target })) fail('INSTALLED_TAMPERED', 'Cannot quarantine a target with unknown ownership');
  const transaction = child(ctx.store, 'transactions/' + journal.id);
  mkdir(ctx.io, transaction);
  const rejected = child(transaction, 'rejected-' + randomUUID());
  noLinks(ctx.io, target);
  ctx.io.renameSync(target, rejected);
  flushDir(ctx.io, transaction);
}

// A pointer written before a process exit is accepted only after re-reading all installed
// bytes. Invalid new bytes restore the independently verified old pointer.
function finishInterruptedSwitch(ctx: Context, journal: Journal, state: State) {
  if (!equal(state, nextState(journal))) return null;
  try {
    verifyVersion(ctx, journal.target);
  } catch (error) {
    verifyBefore(ctx, journal);
    writeJson(ctx.io, child(ctx.store, 'current.json'), journal.before);
    quarantineFailedTarget(ctx, journal);
    forgetJournal(ctx);
    return result(ctx, journal.before, 'rolled-back', { cause: { code: runtimeErrorCode(error), message: runtimeErrorMessage(error) } });
  }
  forgetJournal(ctx);
  return result(ctx, state, 'recovered');
}
async function commit(ctx: Context, journal: Journal, signal?: AbortSignal) {
  cancelled(signal);
  access(ctx);
  const state = readState(ctx);
  if (!equal(state, journal.before)) fail('STATE_CONFLICT', 'Installed state changed during transaction');
  verifyVersion(ctx, journal.target);
  const next = nextState(journal);
  try {
    ensureSpace(ctx, 65536);
    writeJson(ctx.io, child(ctx.store, 'current.json'), next);
    await yieldForCancellation(signal);
    access(ctx);
    verifyVersion(ctx, journal.target);
    cancelled(signal);
    forgetJournal(ctx);
    return result(ctx, next, journal.kind === 'rollback' ? 'rolled-back' : 'installed');
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(runtimeErrorMessage(error), { cause: error });
    const current = readState(ctx);
    if (equal(current, next)) {
      try {
        verifyBefore(ctx, journal);
        writeJson(ctx.io, child(ctx.store, 'current.json'), journal.before);
        Object.assign(failure, { rolledBack: true });
      } catch (rollbackError) {
        Object.assign(failure, { recoveryRequired: true, rollbackError: { code: runtimeErrorCode(rollbackError), message: runtimeErrorMessage(rollbackError) } });
      }
    }
    throw failure;
  }
}
async function performInstall(ctx: Context, releaseId: string, signal?: AbortSignal) {
  const release = releasePolicy(ctx, releaseId);
  cancelled(signal);
  let journal = readJournal(ctx);
  const before = readState(ctx);
  if (journal) {
    if (journal.kind !== 'install' || journal.releaseId !== releaseId || journal.packageIdentity !== release.packageIdentity) {
      fail('PENDING_TRANSACTION', 'Recover the existing transaction before starting another release');
    }
    const finished = finishInterruptedSwitch(ctx, journal, before);
    if (finished) return finished;
    if (!equal(before, journal.before)) fail('STATE_CONFLICT', 'Journal baseline differs from installed state');
    if (journal.target.identity !== release.targetIdentity) fail('JOURNAL_INVALID', 'Journal target differs from approved release');
    // A prepared version is self-contained: recovery no longer depends on the removable source.
    let existing;
    try { existing = existingVersion(ctx, release.targetIdentity); }
    catch (error) {
      if (!['CONTENT_INVALID', 'INSTALLED_TAMPERED', 'UNLISTED_FILE'].includes(String(runtimeErrorCode(error)))) throw error;
      quarantineFailedTarget(ctx, journal);
      existing = existingVersion(ctx, release.targetIdentity);
    }
    if (existing) {
      verifyBefore(ctx, journal);
      journal.target = existing.reference;
      journal.phase = 'prepared';
      savedJournal(ctx, journal);
      return commit(ctx, journal, signal);
    }
  }
  const installed = before.current ? verifyVersion(ctx, before.current) : null;
  const pack = readPack(ctx, release);
  if (!journal && before.current?.identity === release.targetIdentity) {
    if (pack.delta) {
      const identity = pack.delta.baseManifest?.contentIdentity;
      if (!HASH.test(identity || '')) fail('BASELINE_MISMATCH', 'Invalid delta baseline identity');
      const base = existingVersion(ctx, identity);
      targetManifest(pack, base?.manifest, release);
    }
    return result(ctx, before, 'already-installed');
  }
  const target = targetManifest(pack, installed?.manifest, release);
  if (!journal) {
    const reusable = existingVersion(ctx, release.targetIdentity);
    journal = { schemaVersion: 1, id: randomUUID(), kind: 'install', phase: 'copying',
      releaseId, packageIdentity: release.packageIdentity, before, target: reusable?.reference || reference(release) };
    ensureSpace(ctx, 65536);
    savedJournal(ctx, journal);
    await yieldForCancellation(signal);
    if (reusable) {
      journal.phase = 'prepared';
      savedJournal(ctx, journal);
      return commit(ctx, journal, signal);
    }
  }
  const transaction = child(ctx.store, 'transactions/' + journal.id);
  const tree = child(transaction, 'tree');
  const parts = child(transaction, 'parts');
  mkdir(ctx.io, tree);
  cleanAtomicTemps(ctx.io, tree, ['manifest.json', 'receipt.json']);
  let remaining = Buffer.byteLength(JSON.stringify(target)) + 65536;
  for (const entry of target.entries) {
    if (!fileMatches(ctx, child(tree, entry.path), entry)) remaining += entry.bytes;
  }
  ensureSpace(ctx, remaining);
  const candidatePaths = new Set(pack.manifest.entries.map(entry => entry.path));
  for (const entry of target.entries) {
    access(ctx);
    // Only a delta can reuse a baseline file; targetManifest already required that baseline.
    const sourceRoot = candidatePaths.has(entry.path) ? pack.root : installed!.root;
    await copyEntry(ctx, { sourceRoot, tree, parts, entry, signal });
  }
  writeJson(ctx.io, child(tree, 'manifest.json'), target);
  writeJson(ctx.io, child(tree, 'receipt.json'), { schemaVersion: 1, reference: journal.target });
  verifyTree(ctx, tree, target, ['manifest.json', 'receipt.json']);
  await yieldForCancellation(signal);
  const versions = child(ctx.store, 'versions');
  mkdir(ctx.io, versions);
  const destination = child(versions, journal.target.identity);
  if (noLinks(ctx.io, destination, { missing: true })) fail('TARGET_EXISTS', 'Target appeared during installation');
  noLinks(ctx.io, tree);
  ctx.io.renameSync(tree, destination);
  flushDir(ctx.io, versions);
  verifyVersion(ctx, journal.target);
  journal.phase = 'prepared';
  savedJournal(ctx, journal);
  await yieldForCancellation(signal);
  return commit(ctx, journal, signal);
}

function createResourceInstaller(options: Parameters<typeof context>[0]) {
  const ctx = context(options);
  return {
    root: ctx.store,
    async install({ releaseId, signal }: { releaseId?: string; signal?: AbortSignal } = {}) {
      const release = releasePolicy(ctx, releaseId); // Fail closed before creating a directory or lock.
      return locked(ctx, () => performInstall(ctx, release.releaseId, signal));
    },
    async recover({ signal }: { signal?: AbortSignal } = {}) {
      access(ctx);
      return locked(ctx, async () => {
        const journal = readJournal(ctx);
        const state = readState(ctx);
        if (!journal) {
          if (state.current) verifyVersion(ctx, state.current);
          return result(ctx, state, 'nothing-to-recover');
        }
        const finished = finishInterruptedSwitch(ctx, journal, state);
        if (finished) return finished;
        if (journal.kind === 'install') return performInstall(ctx, journal.releaseId, signal);
        return commit(ctx, journal, signal);
      });
    },
    async rollback({ signal }: { signal?: AbortSignal } = {}) {
      access(ctx);
      return locked(ctx, async () => {
        if (readJournal(ctx)) fail('PENDING_TRANSACTION', 'Recover the pending transaction first');
        const before = readState(ctx);
        if (!before.previous) throw fail('NO_PREVIOUS_VERSION', 'No previous resource installation is retained');
        verifyVersion(ctx, before.previous);
        const journal: Journal = { schemaVersion: 1, id: randomUUID(), kind: 'rollback', phase: 'prepared',
          before, target: before.previous };
        savedJournal(ctx, journal);
        return commit(ctx, journal, signal);
      });
    },
    async status() {
      access(ctx);
      if (!noLinks(ctx.io, ctx.store, { missing: true })) return { ok: true, action: 'not-installed', state: null, installedRoot: null };
      return locked(ctx, async () => {
        const state = readState(ctx);
        const current = state.current ? verifyVersion(ctx, state.current) : null;
        const pending = readJournal(ctx);
        let previous = null;
        if (state.previous) {
          try { verifyVersion(ctx, state.previous); previous = { ok: true, identity: state.previous.identity }; }
          catch (error) { previous = { ok: false, code: runtimeErrorCode(error), message: runtimeErrorMessage(error) }; }
        }
        return result(ctx, state, current ? 'verified-installed' : 'not-installed', {
          verifiedFiles: current?.manifest.entries.length || 0,
          pending: pending ? { kind: pending.kind, phase: pending.phase, releaseId: pending.releaseId || null } : null, previous });
      });
    },
    plan({ releaseId }: { releaseId?: string } = {}) {
      const release = releasePolicy(ctx, releaseId);
      return { ok: true, mode: 'preview', releaseId, sourceId: release.sourceId, sourceKind: release.source.kind,
        kind: release.kind, targetIdentity: release.targetIdentity, store: ctx.store,
        note: 'No writes or network requests. Approval is external; a matching hash alone is not a trusted source.' };
    },
  };
}

export { manifest, releasePolicy, packageIdentity, decodePack, verifyTree, readPack, createResourceInstaller };
