import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import fs from 'node:fs';
import type { PathLike } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder, isDeepStrictEqual as equal } from 'node:util';
import { safeRelative, object, validId } from './content-history-reader.ts';

const hash = (value: string|NodeJS.ArrayBufferView<ArrayBufferLike>|NonSharedBuffer) => createHash('sha256').update(value).digest('hex');
const jsonHash = (value: unknown) => hash(JSON.stringify(value));
const SHA = /^[a-f0-9]{64}$/;

function evidencePath(file: string) {
  safeRelative(file);
  if (/[\x00-\x1f\x7f%]/.test(file) || file.split('/').some((part: string) => /[. ]$/.test(part)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('Unsafe evidence path');
  return file;
}

type CachedRead = { value: Buffer | null; sha256: string; bytes: number; status: 'read'; limit: number; error?: never }
  | { status: 'missing' | 'invalid'; error: unknown; limit: number; value?: never; sha256?: never; bytes?: never };
function evidenceReader(root: PathLike, label: string) {
  const base = fs.realpathSync(root);
  const cache = new Map<string, CachedRead>(), directories = new Map<string, string[]>();
  const resolve = (file: string) => {
    let current = base;
    for (const part of evidencePath(file).split('/')) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      const rel = path.relative(base, fs.realpathSync(current));
      if (stat.isSymbolicLink() || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('Evidence links/junctions are not allowed');
    }
    return current;
  };
  const read = (file: string, limit: number) => {
    const target = resolve(file);
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > limit) throw new Error('Expected a bounded ordinary evidence file');
    const value = fs.readFileSync(target);
    if (value.length > limit) throw new Error('Evidence file grew beyond the read limit');
    return value;
  };
  return {
    root: base,
    bytes(file: string, limit = 16 * 1024 * 1024): Buffer {
      evidencePath(file);
      if (!cache.has(file)) {
        try { const value = read(file, limit); cache.set(file, { value, sha256: hash(value), bytes: value.length, status: 'read', limit }); }
        catch (error) { cache.set(file, { status: runtimeErrorCode(error) === 'ENOENT' ? 'missing' : 'invalid', error, limit }); }
      }
      const item = cache.get(file)!;
      if (item.status !== 'read') throw item.error;
      if (item.bytes > limit) throw new Error('Evidence exceeds this caller read limit');
      if (!item.value) {
        const value = read(file, limit);
        if (hash(value) !== item.sha256) throw new Error('Evidence changed after fingerprinting');
        item.value = value;
      }
      return item.value;
    },
    fingerprint(file: string, limit?: number) {
      this.bytes(file, limit);
      const item = cache.get(file)!;
      if (item.status !== 'read') throw item.error;
      // Keep hashes, not all image buffers, for the final stability check.
      item.value = null;
      return { bytes: item.bytes, sha256: item.sha256 };
    },
    json(file: string): unknown { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(this.bytes(file))); },
    list(directory: string) {
      if (!directories.has(directory)) directories.set(directory, fs.readdirSync(resolve(directory)).sort());
      return [...directories.get(directory)!];
    },
    evidence() {
      return [...[...cache].map(([file, item]) => ({ scope: label, file, status: item.status, sha256: item.sha256 || null, bytes: item.bytes ?? null })),
        ...[...directories].map(([file, names]) => ({ scope: label, file, kind: 'directory', sha256: jsonHash(names) }))];
    },
    verify() {
      const changed = [];
      for (const [file, item] of cache) {
        try { if (hash(read(file, item.limit)) !== item.sha256) changed.push(`${label}:${file}: changed during audit`); }
        catch (error) { if (item.status === 'read' || runtimeErrorCode(error) !== runtimeErrorCode(item.error) || runtimeErrorMessage(error) !== runtimeErrorMessage(item.error)) changed.push(`${label}:${file}: changed during audit`); }
      }
      for (const [directory, names] of directories) {
        try { if (jsonHash(fs.readdirSync(resolve(directory)).sort()) !== jsonHash(names)) changed.push(`${label}:${directory}: membership changed during audit`); }
        catch { changed.push(`${label}:${directory}: unavailable during audit`); }
      }
      return changed;
    },
  };
}

// Imported absolute source paths are identities only. They never grant read access.
function explicitSource(root: string, embedded: string, allowed: readonly string[]) {
  if (typeof embedded !== 'string' || embedded.includes('\0')) return null;
  let relative = path.isAbsolute(embedded) ? path.relative(root, embedded).replace(/\\/g, '/') : embedded.replace(/\\/g, '/');
  try { relative = evidencePath(relative); } catch { return null; }
  const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  return allowed.find((file: string) => same(file, relative)) || null;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const STATES = ['planned', 'succeeded', 'failed', 'invalid-asset', 'interrupted', 'submission-unknown', 'recoverable', 'submitting', 'submitted', 'running', 'downloading'];
const METADATA: Record<string, readonly string[]> = {
  'render-all-outfits-references.js': ['batch', 'engine', 'characterId', 'charName', 'outfitId', 'outfitName', 'persId', 'persName', 'intendedReferencePath'],
  'render-showcase-gaps.js': ['batch', 'engine', 'characterId', 'blueprintId', 'blueprintTitle', 'outfitId', 'title', 'story', 'category', 'displayName', 'rating', 'adult', 'intendedEntryId', 'sourceManifest'],
  'generate-all-scenes-showcase-miaomiao.js': ['batch', 'engine', 'characterId', 'blueprintId', 'blueprintTitle', 'sceneId', 'outfitId', 'adult', 'title', 'story', 'category', 'rating', 'checkpoint', 'intendedEntryId'],
};
type Source = { path: string; sha256: string; bytes: number };
type CandidateRecord = Record<string, unknown> & {
  schemaVersion: 1; runId: string; generator: string; candidateId: string; key: string; attempt: number; recordId: string;
  status: string; batch: 'reference' | 'popular' | 'scene'; inputVersion: string; payloadSha256: string; payload: Record<string, unknown>;
  sources: Source[]; recipeSource: Record<string, unknown> & { path: string; sha256: string }; image: string;
  review: { verdict: 'pending'; recordId: string; reviewedAt?: unknown }; asset?: Source;
};
function validateRecord(record: unknown, marker: { runId: string; generator: string }): CandidateRecord {
  if (!object(record) || record.schemaVersion !== 1 || record.runId !== marker.runId || record.generator !== marker.generator
    || typeof record.candidateId !== 'string' || !UUID.test(record.candidateId) || !validId(record.key) || typeof record.attempt !== 'number' || !Number.isSafeInteger(record.attempt) || record.attempt < 1
    || record.recordId !== `${record.key}@attempt-${record.attempt}-${record.candidateId}`
    || typeof record.status !== 'string' || !STATES.includes(record.status) || typeof record.batch !== 'string' || !['reference', 'popular', 'scene'].includes(record.batch)
    || typeof record.inputVersion !== 'string' || !SHA.test(record.inputVersion) || typeof record.payloadSha256 !== 'string' || !SHA.test(record.payloadSha256) || !object(record.payload)
    || !Array.isArray(record.sources) || !record.sources.length || record.sources.some((source: unknown) => !object(source)
      || typeof source.path !== 'string' || typeof source.sha256 !== 'string' || !SHA.test(source.sha256) || typeof source.bytes !== 'number' || !Number.isSafeInteger(source.bytes) || source.bytes < 0)
    || !object(record.recipeSource) || typeof record.recipeSource.sha256 !== 'string' || !SHA.test(record.recipeSource.sha256) || typeof record.recipeSource.path !== 'string'
    || record.image !== `images/${record.candidateId}.png`
    || !object(record.review) || record.review.verdict !== 'pending' || record.review.recordId !== record.recordId || record.review.reviewedAt || record.publishedAt) {
    throw new Error('Invalid candidate identity, container, source declarations or inline review state');
  }
  evidencePath(record.image);
  if (new Set(record.sources.map((source: Source) => source.path)).size !== record.sources.length) throw new Error('Duplicate candidate source declarations');
  if (record.asset !== undefined && (!object(record.asset) || record.asset.path !== record.image
    || typeof record.asset.sha256 !== 'string' || !SHA.test(record.asset.sha256) || typeof record.asset.bytes !== 'number' || !Number.isSafeInteger(record.asset.bytes) || record.asset.bytes <= 0)) throw new Error('Invalid candidate asset evidence');
  return record as CandidateRecord;
}
function inputVersion(record: CandidateRecord) {
  const keys = Object.hasOwn(METADATA, record.generator) ? METADATA[record.generator] : null;
  if (!keys) return { status: 'unknown', reason: 'Generator metadata mapping is not implemented' };
  const metadata = Object.fromEntries(keys.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
  const { seed: ignoredSeed, ...recipe } = record.payload;
  void ignoredSeed;
  const expected = jsonHash({ sources: record.sources, recipeSource: record.recipeSource, key: record.key, metadata, recipe });
  return { status: expected === record.inputVersion ? 'verified' : 'mismatch', expected, actual: record.inputVersion,
    rule: 'generation-candidates.runCandidates: sources/recipeSource/key/metadata/recipe without seed' };
}
function reviewState(record: CandidateRecord, integrity: string, decisionFile: ReturnType<typeof validateDecisions> | null, manifestSha256: string, runId: string) {
  if (!decisionFile) return { status: 'pending', authenticity: 'unverified' };
  const decision = decisionFile.records[record.key];
  if (!decision) return { status: 'pending', authenticity: 'unverified' };
  if (!object(decision) || (decision.verdict !== 'pass' && decision.verdict !== 'fail') || typeof decision.reviewedAt !== 'string'
    || !Number.isFinite(Date.parse(decision.reviewedAt))) return { status: 'invalid', reason: 'Invalid explicit human decision metadata', authenticity: 'unverified' };
  const binding = { recordId: record.recordId, recordSha256: jsonHash(record), sha256: record.asset?.sha256, inputVersion: record.inputVersion };
  const stale = decisionFile.manifestSha256 !== manifestSha256 || decisionFile.runId !== runId
    || Object.entries(binding).some(([key, value]) => !value || decision[key] !== value) || integrity !== 'current';
  return { status: stale ? 'stale' : decision.verdict === 'pass' ? 'approved' : 'rejected',
    verdict: decision.verdict, reviewedAt: decision.reviewedAt, authenticity: 'unverified',
    reason: stale ? 'CandidateRecord, source, request or asset changed; decision requires revalidation' : 'Explicit decision bindings match; audit does not authenticate the reviewer or image quality' };
}
function validateDecisions(value: unknown) {
  if (!object(value) || value.schemaVersion !== 1 || typeof value.kind !== 'string' || !['content-human-review', 'reference-human-review'].includes(value.kind)
    || typeof value.runId !== 'string' || !UUID.test(value.runId) || typeof value.manifestSha256 !== 'string' || !SHA.test(value.manifestSha256) || !object(value.records)) throw new Error('Unsupported human-decision file');
  return { ...value, runId: value.runId, manifestSha256: value.manifestSha256, records: value.records };
}
type Reader = ReturnType<typeof evidenceReader>;
type AuditOptions = { root: string; manifest: string; candidateRoot?: string; publishedRoot?: string; sources?: string[]; recipe?: string; decisions?: string; publication?: string; expectManifestSha256?: string };
type SourceEvidence = { role: string; file: string | null; expectedSha256: string; status: string; reason?: string; actualSha256?: string; bytes?: number };
type AuditItem = {
  key: string; recordId: string; recordSha256: string; inputVersion: string; structure: string; generation: string;
  source: ReturnType<typeof sourceEvidence>; payload: { status: string; actualSha256: string; expectedSha256: string };
  version: ReturnType<typeof inputVersion>; asset: ReturnType<typeof assetEvidence>; freshness: string;
  review: ReturnType<typeof reviewState>; publication: ReturnType<typeof publicationState>;
};
type AuditResult = {
  schemaVersion: number; kind: string; readOnly: boolean; executed: boolean; structure: { status: string }; items: AuditItem[];
  errors: string[]; unknown: string[]; evidence: ReturnType<Reader['evidence']>; exitCode: number; status?: string;
  manifest?: { file: string; sha256: string };
  acceptance: { imageQuality: string; reviewerAuthenticity: string; publicationPerformed: boolean; wholeLibrary: string };
};

function sourceEvidence(record: CandidateRecord, reader: Reader, options: AuditOptions) {
  const files: SourceEvidence[] = [];
  const declarations: [string, { path: string; sha256: string; bytes?: unknown }, string[]][] = [
    ...record.sources.map(source => ['source', source, options.sources || []] as [string, typeof source, string[]]),
    ['recipe', record.recipeSource, options.recipe ? [options.recipe] : []],
  ];
  for (const [role, declaration, allowed] of declarations) {
    const file = explicitSource(reader.root, declaration.path, allowed);
    const item: SourceEvidence = { role, file, expectedSha256: declaration.sha256, status: 'unknown' };
    files.push(item);
    if (!file) { item.reason = 'Path was not explicitly allowed by --source/--recipe; not read'; continue; }
    try {
      const bytes = reader.bytes(file);
      item.actualSha256 = hash(bytes);
      item.bytes = bytes.length;
      item.status = item.actualSha256 === declaration.sha256 && (declaration.bytes === undefined || declaration.bytes === bytes.length) ? 'verified' : 'stale';
    } catch (error) { item.status = runtimeErrorCode(error) === 'ENOENT' ? 'missing' : 'invalid'; item.reason = runtimeErrorMessage(error); }
  }
  return { status: files.every((item) => item.status === 'verified') ? 'verified'
    : files.some((item) => item.status === 'stale') ? 'stale' : 'unknown', files,
  coverage: 'Only explicitly declared and allowed files; no claim of complete generator dependencies' };
}

function assetEvidence(reader: Reader, file: string, declared: { sha256: string; bytes: number } | undefined) {
  try {
    const { bytes, sha256 } = reader.fingerprint(file, 64 * 1024 * 1024);
    return { status: !declared ? 'unverified' : declared.sha256 === sha256 && declared.bytes === bytes ? 'verified' : 'mismatch',
      file, bytes, sha256, imageQuality: 'unverified' };
  } catch (error) { return { status: runtimeErrorCode(error) === 'ENOENT' ? 'missing' : 'invalid', file, reason: runtimeErrorMessage(error), imageQuality: 'unverified' }; }
}

function publicationState(record: CandidateRecord, item: Pick<AuditItem, 'recordSha256' | 'review'>, publication: unknown, publishedReader: Reader | null, bindings: { manifestSha256: string; decisionSha256: string | null }) {
  if (!publication) return { status: 'not-provided', activation: 'unknown' };
  if (!object(publication) || publication.schemaVersion !== 1 || publication.kind !== 'content-publication-evidence' || !object(publication.records)) {
    return { status: 'unknown', reason: 'Unsupported publication format; use its dedicated release audit', activation: 'unknown' };
  }
  const receipt = publication.records[record.key];
  if (!receipt) return { status: 'not-listed', activation: 'unknown' };
  if (!object(receipt) || typeof receipt.publishedAt !== 'string' || !Number.isFinite(Date.parse(receipt.publishedAt))
    || typeof receipt.path !== 'string' || typeof receipt.sha256 !== 'string' || !SHA.test(receipt.sha256) || typeof receipt.bytes !== 'number' || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0) return { status: 'invalid', activation: 'unknown' };
  let file;
  try { file = evidencePath(receipt.path); } catch (error) { return { status: 'invalid', reason: runtimeErrorMessage(error), activation: 'unknown' }; }
  const asset = publishedReader ? assetEvidence(publishedReader, file, { sha256: receipt.sha256, bytes: receipt.bytes }) : { status: 'unknown', reason: '--published-root not provided; no published file accessed' };
  const same = publication.runId === record.runId && publication.manifestSha256 === bindings.manifestSha256
    && !!bindings.decisionSha256 && publication.reviewSha256 === bindings.decisionSha256
    && receipt.recordId === record.recordId && receipt.recordSha256 === item.recordSha256
    && receipt.inputVersion === record.inputVersion && receipt.sha256 === record.asset?.sha256 && receipt.bytes === record.asset?.bytes;
  return { status: !same || item.review.status !== 'approved' ? 'stale' : asset.status === 'verified' ? 'evidence-verified'
    : ['mismatch', 'missing', 'invalid'].includes(asset.status) ? 'invalid' : 'unknown',
  publishedAt: receipt.publishedAt, asset, activation: 'unknown',
  reason: 'Only explicit local receipt/bytes verified; no publication performed or service activation inferred' };
}

function auditContentEvidence(options: AuditOptions) {
  const result: AuditResult = { schemaVersion: 1, kind: 'content-evidence-audit', readOnly: true, executed: true,
    structure: { status: 'unknown' }, items: [], errors: [], unknown: [], evidence: [], exitCode: 3,
    acceptance: { imageQuality: 'unverified', reviewerAuthenticity: 'unverified', publicationPerformed: false, wholeLibrary: 'not-validated' } };
  const readers = [];
  try {
    const candidates = evidenceReader(options.candidateRoot || options.root, 'candidate'); readers.push(candidates);
    const sources = evidenceReader(options.root, 'source'); readers.push(sources);
    const published = options.publishedRoot ? evidenceReader(options.publishedRoot, 'published') : null;
    if (published) readers.push(published);
    const manifestFile = evidencePath(options.manifest);
    const directory = path.posix.dirname(manifestFile);
    const nearby = (file: string) => path.posix.join(directory, evidencePath(file));
    const name = path.posix.basename(manifestFile);
    const match = /^(?:(reference|popular|scene)-)?generation-manifest\.json$/.exec(name);
    if (!match) throw new Error('Use an explicit generation-manifest.json or batch-generation-manifest.json');
    const batch = match[1] || null;
    const raw = candidates.bytes(manifestFile);
    const manifestSha256 = hash(raw);
    result.manifest = { file: manifestFile, sha256: manifestSha256 };
    if (options.expectManifestSha256 && options.expectManifestSha256 !== manifestSha256) throw new Error('Explicit manifest SHA-256 does not match');
    const records = candidates.json(manifestFile);
    const marker = candidates.json(nearby('candidate-run.json'));
    if (!object(marker) || marker.kind !== 'generation-candidates' || marker.schemaVersion !== 1 || typeof marker.runId !== 'string' || !UUID.test(marker.runId)
      || typeof marker.generator !== 'string') throw new Error('Invalid candidate run marker');
    if (!Array.isArray(records) || records.length > 100000) throw new Error('Invalid candidate manifest container');
    const identities = new Set<string>(), candidatesSeen = new Set<string>(), attempts = new Set<string>(), latest = new Map<string, CandidateRecord>();
    const runMarker = { runId: marker.runId, generator: marker.generator };
    for (const value of records) {
      const record = validateRecord(value, runMarker);
      if (batch && record.batch !== batch) throw new Error('Batch manifest contains another batch');
      if (identities.has(record.recordId) || candidatesSeen.has(record.candidateId) || attempts.has(`${record.key}@${record.attempt}`)) throw new Error('Duplicate candidate identity or ambiguous attempt');
      identities.add(record.recordId); candidatesSeen.add(record.candidateId); attempts.add(`${record.key}@${record.attempt}`);
      const ledger = candidates.json(nearby(`records/${record.candidateId}.json`));
      if (!equal(ledger, record)) throw new Error('Manifest differs from authoritative candidate record');
      const previous = latest.get(record.key);
      if (!previous || previous.attempt < record.attempt) latest.set(record.key, record);
    }
    // Exports must not conceal a newer attempt. Other batch ledgers are validated
    // for identity, but are never interpreted as selected assets or decisions.
    const names = candidates.list(nearby('records'));
    if (names.length > 100000) throw new Error('Candidate ledger exceeds entry limit');
    for (const name of names.filter((file) => file.endsWith('.json'))) {
      if (!UUID.test(name.slice(0, -5))) throw new Error('Unrecognized authoritative record filename');
      const ledger = validateRecord(candidates.json(nearby(`records/${name}`)), runMarker);
      if (name !== `${ledger.candidateId}.json`) throw new Error('Ledger filename and candidate ID differ');
      if ((!batch || ledger.batch === batch) && !identities.has(ledger.recordId)) throw new Error('Candidate manifest omits authoritative records');
    }
    let decisions = null, decisionSha256 = null;
    if (options.decisions) {
      decisions = validateDecisions(candidates.json(options.decisions));
      decisionSha256 = hash(candidates.bytes(options.decisions));
      if (Object.keys(decisions.records).some((key) => !latest.has(key))) result.unknown.push('Decision file includes identities not in the selected candidate manifest');
    }
    const publication = options.publication ? candidates.json(options.publication) : null;
    result.structure.status = 'passed';
    for (const record of latest.values()) {
      const source = sourceEvidence(record, sources, options);
      const payload = { status: jsonHash(record.payload) === record.payloadSha256 ? 'verified' : 'mismatch',
        actualSha256: jsonHash(record.payload), expectedSha256: record.payloadSha256 };
      const version = inputVersion(record);
      const asset = assetEvidence(candidates, nearby(record.image), record.asset);
      const freshness = source.status === 'stale' ? 'stale'
        : source.status === 'verified' && payload.status === 'verified' && version.status === 'verified' && asset.status === 'verified' ? 'current' : 'unknown';
      const item = { key: record.key, recordId: record.recordId, recordSha256: jsonHash(record), inputVersion: record.inputVersion,
        structure: 'passed', generation: record.status, source, payload, version, asset, freshness,
        review: reviewState(record, record.status === 'succeeded' ? freshness : 'unknown', decisions, manifestSha256, marker.runId) };
      result.items.push({ ...item, publication: publicationState(record, item, publication, published, { manifestSha256, decisionSha256 }) });
    }
    if (!records.length) result.unknown.push('Empty candidate manifest does not prove completed assets');
  } catch (error) { result.structure.status = 'invalid'; result.errors.push(runtimeErrorMessage(error)); }
  const drift = readers.flatMap((reader) => reader.verify());
  result.evidence = readers.flatMap((reader) => reader.evidence());
  result.unknown.push(...drift);
  if (drift.length) for (const item of result.items) {
    item.freshness = 'stale';
    if (['approved', 'rejected'].includes(item.review.status)) item.review.status = 'stale';
    if (item.publication.status === 'evidence-verified') item.publication.status = 'stale';
  }
  const failed = result.errors.length || result.items.some(item => item.payload.status === 'mismatch' || item.version.status === 'mismatch'
    || ['mismatch', 'invalid'].includes(item.asset.status) || (item.generation === 'succeeded' && item.asset.status === 'missing')
    || ['invalid', 'rejected'].includes(item.review.status) || item.publication.status === 'invalid'
    || ['mismatch', 'missing', 'invalid'].includes(item.publication.asset?.status || ''));
  const unresolved = result.unknown.length || !result.items.length || result.items.some(item => item.freshness !== 'current'
    || item.generation !== 'succeeded' || item.review.status !== 'approved'
    || !['not-provided', 'evidence-verified'].includes(item.publication.status));
  result.exitCode = failed ? 1 : unresolved ? 3 : 0;
  result.status = failed ? 'failed' : unresolved ? 'requires-revalidation' : 'evidence-verified';
  return result;
}

export { SHA, evidencePath, auditContentEvidence };
