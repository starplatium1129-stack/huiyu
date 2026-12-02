import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';

import { randomUUID } from 'node:crypto';
import { context, access, locked, child, noLinks, mkdir, readJson, writeJson, unlink, ensureSpace, cancelled, yieldForCancellation, fail, flushDir, cleanAtomicTemps, object } from './resource-install-fs.ts';
import { HASH, releasePolicy, reference, readPack, targetManifest, verifyTree, manifest, validateReference } from './resource-install-policy.ts';
import { manifestContentIdentity } from './resource-pack-delta.ts';
import { copyEntry, fileMatches } from './resource-install-copy.ts';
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
export { createResourceInstaller };
