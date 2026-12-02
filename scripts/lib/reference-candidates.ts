import { errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_ROOT, hash, noLinks } from './generation-candidates.ts';
import { validatePng } from './generation-gateway.ts';
import { object } from './content-history-reader.ts';
import { randomUUID } from 'node:crypto';
import { lockFile, writeJson, flushDir } from './resource-install-fs.ts';

// Candidate integrity and human decisions are separate evidence. This module
// never calls a model, edits a candidate, or decides whether an image is good.

type ReferenceRecord = Record<string, unknown> & {
  candidateId: string; attempt: number; characterId: string; outfitId: string; persId: string;
  key: string; recordId: string; image: string; intendedReferencePath: string;
  inputVersion: string; payload: Record<string, unknown>;
};
type Decision = { verdict: 'pass' | 'fail'; recordId: string; recordSha256: string;
  sha256: string | null; inputVersion: string; reviewedAt: string; notes: string };

const GENERATOR = 'render-all-outfits-references.js';
const SOURCE = 'data/character-reference-standards.json';
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const SHA = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9-]{36}$/;
const jsonHash = (value: unknown) => hash(JSON.stringify(value));

function readCandidateBytes(file: string, max = 64 * 1024 * 1024) {
  noLinks(file);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error('Expected a bounded, ordinary file: ' + file);
  return fs.readFileSync(file);
}

function json(file: string): unknown { return JSON.parse(readCandidateBytes(file).toString('utf8')); }
function within(root: string, file: string) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function relativeImage(value: unknown) {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('%') || value.includes(':')) throw new Error('Unsafe reference image path');
  const parts = value.split('/');
  if (parts.length < 2 || !/\.(png|webp|jpg|jpeg)$/i.test(parts.at(-1)!)
      || parts.some(part => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(part) || part === '..' || /[. ]$/.test(part)
        || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('Unsafe reference image path: ' + value);
  return value;
}

function verifyRecord(record: unknown, marker: { runId: string }): ReferenceRecord {
  if (!object(record) || record.schemaVersion !== 1 || record.batch !== 'reference' || record.generator !== GENERATOR
      || record.runId !== marker.runId || typeof record.candidateId !== 'string' || !uuid.test(record.candidateId)
      || typeof record.attempt !== 'number' || !Number.isSafeInteger(record.attempt) || record.attempt < 1
      || ![record.characterId, record.outfitId, record.persId].every(value => typeof value === 'string' && ID.test(value))
      || record.key !== `reference:${record.characterId}:${record.outfitId}:${record.persId}`
      || record.recordId !== `${record.key}@attempt-${record.attempt}-${record.candidateId}`
      || record.image !== `images/${record.candidateId}.png`
      || record.intendedReferencePath !== `${record.characterId}/${record.outfitId}/${record.persId}.png`
      || typeof record.inputVersion !== 'string' || !SHA.test(record.inputVersion) || !object(record.payload) || jsonHash(record.payload) !== record.payloadSha256
      || !object(record.review) || record.review.verdict !== 'pending' || record.review.recordId !== record.recordId
      || record.review.reviewedAt || record.publishedAt) throw new Error('Invalid reference candidate identity/evidence');
  relativeImage(record.intendedReferencePath);
  return record as ReferenceRecord;
}

function currentInput(record: ReferenceRecord, root: string) {
  // Never follow arbitrary file paths embedded in an imported ledger.
  const source = path.join(root, SOURCE);
  const recipe = path.join(CODE_ROOT, 'scripts/maintenance', GENERATOR);
  if (!Array.isArray(record.sources) || record.sources.length !== 1
      || !object(record.sources[0]) || typeof record.sources[0].path !== 'string'
      || path.resolve(record.sources[0].path || '') !== path.resolve(source)
      || !object(record.recipeSource) || typeof record.recipeSource.path !== 'string'
      || path.resolve(record.recipeSource.path || '') !== path.resolve(recipe)) return false;
  const actual = readCandidateBytes(source);
  if (record.sources[0].sha256 !== hash(actual) || record.sources[0].bytes !== actual.length
      || record.recipeSource.sha256 !== hash(readCandidateBytes(recipe))) return false;
  const { seed: _seed, ...recipePayload } = record.payload;
  const metadata = {
    batch: 'reference', engine: 'anima', characterId: record.characterId,
    charName: record.charName, outfitId: record.outfitId, outfitName: record.outfitName,
    persId: record.persId, persName: record.persName, intendedReferencePath: record.intendedReferencePath,
  };
  return jsonHash({ sources: record.sources, recipeSource: record.recipeSource, key: record.key, metadata, recipe: recipePayload }) === record.inputVersion;
}

function inspectCandidates({ from, root = CODE_ROOT }: { from: string; root?: string }) {
  const manifestFile = path.resolve(from);
  const directory = path.dirname(manifestFile);
  if (!['generation-manifest.json', 'reference-generation-manifest.json'].includes(path.basename(manifestFile))) throw new Error('Use an explicit reference candidate manifest');
  const marker = json(path.join(directory, 'candidate-run.json'));
  if (!object(marker) || marker.kind !== 'generation-candidates' || marker.schemaVersion !== 1 || marker.generator !== GENERATOR || typeof marker.runId !== 'string' || !uuid.test(marker.runId)) throw new Error('Unrecognized reference candidate directory');
  const raw = readCandidateBytes(manifestFile);
  const values: unknown = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(values) || values.length > 100000) throw new Error('Invalid candidate manifest');
  const runId = marker.runId;
  const records = values.map((value: unknown) => verifyRecord(value, { runId }));
  const ids = new Set<string>();
  const ledgerIds = new Set<string>();
  const latest = new Map<string, ReferenceRecord>();
  for (const record of records) {
    if (ids.has(record.recordId)) throw new Error('Duplicate candidate record');
    ids.add(record.recordId);
    ledgerIds.add(`${record.candidateId}.json`);
    const ledger = json(path.join(directory, 'records', `${record.candidateId}.json`));
    if (jsonHash(ledger) !== jsonHash(record)) throw new Error('Manifest and authoritative candidate record differ');
    const previous = latest.get(record.key);
    if (previous?.attempt === record.attempt) throw new Error('Ambiguous candidate attempt');
    if (!previous || previous.attempt < record.attempt) latest.set(record.key, record);
  }
  // A stale exported manifest must not hide a newer authoritative attempt.
  const ledgerNames = fs.readdirSync(noLinks(path.join(directory, 'records'))).filter(name => name.endsWith('.json'));
  if (ledgerNames.length !== records.length || ledgerNames.some(name => !ledgerIds.has(name))) throw new Error('Candidate manifest omits authoritative records');
  const items = [...latest.values()].sort((a, b) => a.key.localeCompare(b.key)).map(record => {
    let integrity = 'pending';
    let reason = record.status === 'succeeded' ? '' : 'Generation has not succeeded';
    try {
      if (!currentInput(record, root)) { integrity = 'stale'; reason = 'Source or generation recipe changed'; }
      else if (record.status === 'succeeded') {
        const image = readCandidateBytes(path.join(directory, record.image));
        validatePng(image);
        if (!object(record.asset) || record.asset.sha256 !== hash(image) || record.asset.bytes !== image.length || record.asset.path !== record.image) throw new Error('Candidate bytes differ from generated evidence');
        integrity = 'pass';
      }
    } catch (error) { integrity = 'invalid'; reason = runtimeErrorMessage(error); }
    return { key: record.key, recordId: record.recordId, inputVersion: record.inputVersion, recordSha256: jsonHash(record),
      sha256: object(record.asset) && typeof record.asset.sha256 === 'string' ? record.asset.sha256 || null : null,
      image: record.image, intendedReferencePath: record.intendedReferencePath,
      integrity, reason, review: 'pending' };
  });
  return { schemaVersion: 1, kind: 'reference-candidate-inspection', runId: marker.runId,
    manifestSha256: hash(raw), sourceRoot: path.resolve(root), items, records,
    directory, sourceFile: path.join(path.resolve(root), SOURCE), review: 'pending' };
}

function collectReview(inspection: ReturnType<typeof inspectCandidates>, decisions: unknown, decisionSource: { file: string; sha256: string }) {
  if (!object(decisions)) throw new Error('Decisions must be an object keyed by reference identity');
  const items = new Map(inspection.items.map(item => [item.key, item]));
  const reviewed: Record<string, Decision> = {};
  for (const [key, decision] of Object.entries(decisions)) {
    const item = items.get(key);
    if (!item || item.integrity !== 'pass' || !object(decision) || (decision.verdict !== 'pass' && decision.verdict !== 'fail')
        || decision.recordId !== item.recordId || decision.sha256 !== item.sha256
        || decision.inputVersion !== item.inputVersion || typeof decision.reviewedAt !== 'string'
        || !Number.isFinite(Date.parse(decision.reviewedAt))) throw new Error('Decision must identify the current verified image, source version and review time: ' + key);
    reviewed[key] = { verdict: decision.verdict, recordId: item.recordId, recordSha256: item.recordSha256,
      sha256: item.sha256, inputVersion: item.inputVersion, reviewedAt: decision.reviewedAt,
      notes: typeof decision.notes === 'string' ? decision.notes : '' };
  }
  return { schemaVersion: 1, kind: 'reference-human-review', runId: inspection.runId,
    manifestSha256: inspection.manifestSha256, decisionSource, recordedAt: new Date().toISOString(), records: reviewed,
    pending: inspection.items.filter(item => !reviewed[item.key]).map(item => item.key) };
}

function attachReview(inspection: ReturnType<typeof inspectCandidates>, review: unknown) {
  if (!object(review) || review.schemaVersion !== 1 || review.kind !== 'reference-human-review'
      || review.runId !== inspection.runId || review.manifestSha256 !== inspection.manifestSha256
      || !object(review.records)) throw new Error('Review is missing or belongs to a different candidate version');
  const records = review.records;
  if (Object.keys(records).some(key => !inspection.items.some(item => item.key === key))) throw new Error('Review contains unknown candidates');
  const items = inspection.items.map(item => {
    const decision = records[item.key];
    if (!decision) return { ...item, review: 'pending' };
    if (!object(decision) || (decision.verdict !== 'pass' && decision.verdict !== 'fail')
        || typeof decision.reviewedAt !== 'string' || !Number.isFinite(Date.parse(decision.reviewedAt))
        || (['recordId', 'recordSha256', 'sha256', 'inputVersion'] as const).some(key => decision[key] !== item[key])) throw new Error('Review evidence no longer matches candidate: ' + item.key);
    return { ...item, review: item.integrity === 'pass' ? decision.verdict : 'stale' };
  });
  return { items, records };
}

function saveReview(inspection: ReturnType<typeof inspectCandidates>, output: string, review: ReturnType<typeof collectReview>) {
  const target = path.resolve(output);
  if (!within(inspection.directory, target) || !/^manual-review(?:-[a-zA-Z0-9_-]+)?\.json$/.test(path.basename(target))
      || path.dirname(target) !== inspection.directory) throw new Error('Review output must be a new manual-review*.json beside the candidate manifest');
  noLinks(target);
  fs.writeFileSync(target, JSON.stringify(review, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return target;
}

// Publication creates an immutable sibling version. The active directory and
// project indexes are never overwritten; configuration activation is explicit.
const MARKER = 'reference-release.json';
const VIEW = 'character-reference-view.json';
type ImageFile = { path: string; bytes: number; sha256: string };
type Approval = Record<string, unknown> & { key: string };
type Release = {
  schemaVersion: 1; kind: 'reference-release'; identity: string; files: ImageFile[];
  viewSha256: string; sourceStandardsSha256: string; sourceViewSha256: string;
  candidateManifestSha256: string; reviewSha256: string; baseIdentity: string;
  approvals?: Approval[]; createdAt?: unknown;
};
type ViewReference = Record<string, unknown> & { id: string; url?: string; pending?: boolean };
type ReferenceView = Record<string, Record<string, unknown> & {
  outfits?: (Record<string, unknown> & { outfitId: string; references?: ViewReference[] | null })[] | null;
}>;
type PublicationOptions = { from: string; root?: string; review: string; source: string; target: string; apply?: boolean };

function scanImages(root: string) {
  noLinks(root);
  if (!fs.statSync(root).isDirectory()) throw new Error('Reference source must be a directory');
  const files: ImageFile[] = [];
  function visit(directory: string, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const rel = prefix + name;
      noLinks(file);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(file, rel + '/');
      else if (!prefix && [MARKER, VIEW].includes(name)) continue;
      else {
        relativeImage(rel);
        const value = readCandidateBytes(file);
        files.push({ path: rel, bytes: value.length, sha256: hash(value) });
      }
    }
  }
  visit(root);
  const keys = new Set<string>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    if (keys.has(key)) throw new Error('Reference paths collide on Windows');
    keys.add(key);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function seal(release: Omit<Release, 'schemaVersion' | 'kind' | 'identity'>) {
  return jsonHash({ files: release.files, viewSha256: release.viewSha256,
    sourceStandardsSha256: release.sourceStandardsSha256, sourceViewSha256: release.sourceViewSha256,
    candidateManifestSha256: release.candidateManifestSha256, reviewSha256: release.reviewSha256,
    baseIdentity: release.baseIdentity, ...(release.approvals ? { approvals: release.approvals } : {}) });
}

function readView(value: unknown): ReferenceView {
  if (!object(value) || !Object.values(value).every(character => object(character)
    && (character.outfits == null || (Array.isArray(character.outfits) && character.outfits.every((outfit: unknown) => object(outfit)
      && typeof outfit.outfitId === 'string' && (outfit.references == null || (Array.isArray(outfit.references)
        && outfit.references.every((reference: unknown) => object(reference) && typeof reference.id === 'string'
          && (reference.url === undefined || typeof reference.url === 'string')
          && (reference.pending === undefined || typeof reference.pending === 'boolean'))))))))) {
    throw new Error('Invalid reference view');
  }
  return value as ReferenceView;
}

function validateView(view: ReferenceView, files: ImageFile[]) {
  const available = new Set(files.map(file => file.path));
  for (const character of Object.values(view)) {
    for (const outfit of character.outfits || []) {
      for (const reference of outfit.references || []) {
        if (reference.pending || !reference.url?.startsWith('/character-references/')) continue;
        const rel = relativeImage(reference.url.slice('/character-references/'.length));
        if (!available.has(rel)) throw new Error('Published reference view points to a missing image: ' + rel);
      }
    }
  }
}

function resolveReferenceRelease(directory: string, { dataRoot = CODE_ROOT }: { dataRoot?: string } = {}) {
  const root = path.resolve(directory);
  const marker = path.join(root, MARKER);
  noLinks(marker);
  if (!fs.existsSync(marker)) return null; // Existing unversioned libraries retain their old handling.
  const value = json(marker);
  if (!object(value) || value.schemaVersion !== 1 || value.kind !== 'reference-release'
      || !['identity', 'viewSha256', 'sourceStandardsSha256', 'sourceViewSha256', 'candidateManifestSha256', 'reviewSha256', 'baseIdentity']
        .every(key => typeof value[key] === 'string' && SHA.test(value[key]))
      || !Array.isArray(value.files)
      || (value.approvals !== undefined && (!Array.isArray(value.approvals)
        || !value.approvals.every((approval: unknown) => object(approval) && typeof approval.key === 'string')))) throw new Error('Invalid reference release identity');
  const files = scanImages(root);
  if (jsonHash(files) !== jsonHash(value.files)) throw new Error('Reference release is incomplete or its bytes changed');
  const release = value as Release; // File records match the scanned files; seal fields and approval keys are checked above.
  if (seal(release) !== release.identity) throw new Error('Invalid reference release identity');
  const viewFile = path.join(root, VIEW);
  const viewBytes = readCandidateBytes(viewFile);
  if (hash(viewBytes) !== release.viewSha256) throw new Error('Reference release index changed');
  const sourceView = path.join(dataRoot, 'data', VIEW);
  if (hash(readCandidateBytes(sourceView)) !== release.sourceViewSha256
      || hash(readCandidateBytes(path.join(dataRoot, SOURCE))) !== release.sourceStandardsSha256) throw new Error('Reference release belongs to a different source version');
  validateView(readView(JSON.parse(viewBytes.toString('utf8'))), files);
  return { referenceRoot: root, viewFile, identity: release.identity, release };
}

function paths(options: PublicationOptions, inspection: ReturnType<typeof inspectCandidates>) {
  const source = noLinks(path.resolve(options.source));
  const target = noLinks(path.resolve(options.target));
  if (within(source, target) || within(target, source)
      || within(inspection.directory, target) || within(target, inspection.directory)) throw new Error('Publication must use a separate new version directory');
  for (const root of [CODE_ROOT, inspection.sourceRoot]) {
    const archive = path.join(root, 'scripts/archive/reference-releases');
    if (within(target, root) || (within(root, target) && !within(archive, target))) throw new Error('Release output overlaps project sources or runtime files');
  }
  if (!fs.statSync(noLinks(path.dirname(target))).isDirectory()) throw new Error('Release parent directory must already exist');
  return { source, target };
}

function preparePublication(options: PublicationOptions) {
  const inspection = inspectCandidates(options);
  const review = json(path.resolve(options.review));
  const { items, records: decisions } = attachReview(inspection, review);
  const selected = paths(options, inspection);
  const base = resolveReferenceRelease(selected.source, { dataRoot: inspection.sourceRoot });
  const originals = scanImages(selected.source);
  const sourceView = readCandidateBytes(path.join(inspection.sourceRoot, 'data', VIEW));
  const view = readView(base ? json(base.viewFile) : JSON.parse(sourceView.toString('utf8')));
  const additions = items.filter(item => item.integrity === 'pass' && item.review === 'pass');
  const approvals = new Map<string, Approval>((base?.release.approvals || []).map(approval => [approval.key, approval]));
  for (const item of additions) {
    const record = inspection.records.find(record => record.recordId === item.recordId)!;
    const outfits = view[record.characterId]?.outfits;
    const matches = outfits?.filter(outfit => outfit.outfitId === record.outfitId) || [];
    const refs = matches.length === 1 ? matches[0].references?.filter(reference => reference.id === record.persId) || [] : [];
    if (refs.length !== 1) throw new Error('Candidate target is absent or ambiguous in the current reference index: ' + item.key);
    Object.assign(refs[0], { url: '/character-references/' + item.intendedReferencePath,
      fileName: path.posix.basename(item.intendedReferencePath), pending: false });
    // Evidence belongs to the sealed release, not the strict runtime view schema.
    approvals.set(item.key, { key: item.key, path: item.intendedReferencePath,
      recordId: item.recordId, inputVersion: item.inputVersion, sha256: item.sha256,
      review: decisions[item.key], candidateManifestSha256: inspection.manifestSha256 });
  }
  const planned = new Map(originals.map(file => [file.path, file]));
  for (const item of additions) {
    const record = inspection.records.find(record => record.recordId === item.recordId)!;
    if (!object(record.asset) || typeof record.asset.bytes !== 'number' || typeof item.sha256 !== 'string') throw new Error('Missing verified candidate asset');
    planned.set(item.intendedReferencePath, { path: item.intendedReferencePath, bytes: record.asset.bytes, sha256: item.sha256 });
  }
  const files = [...planned.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (new Set(files.map(file => file.path.toLowerCase())).size !== files.length) throw new Error('Publication paths collide on Windows');
  validateView(view, files);
  const viewBytes = Buffer.from(JSON.stringify(view, null, 2) + '\n');
  const release: Release = { schemaVersion: 1, kind: 'reference-release', files,
    viewSha256: hash(viewBytes), sourceStandardsSha256: hash(readCandidateBytes(inspection.sourceFile)),
    sourceViewSha256: hash(sourceView), candidateManifestSha256: inspection.manifestSha256,
    reviewSha256: hash(readCandidateBytes(path.resolve(options.review))), baseIdentity: base?.identity || jsonHash(originals),
    approvals: [...approvals.values()].sort((a, b) => a.key.localeCompare(b.key)),
    createdAt: new Date().toISOString(), identity: '' };
  release.identity = seal(release);
  return { ...selected, inspection, items, originals, additions, viewBytes, release,
    ready: items.length > 0 && additions.length === items.length };
}

async function publishReferenceCandidates(options: PublicationOptions) {
  const plan = preparePublication(options);
  const summary = { mode: options.apply ? 'publish' : 'preview', target: plan.target, identity: plan.release.identity,
    candidates: plan.items.length, approved: plan.additions.length, ready: plan.ready,
    pending: plan.items.filter(item => item.review === 'pending').map(item => item.key),
    rejected: plan.items.filter(item => item.integrity !== 'pass' || item.review === 'fail' || item.review === 'stale').map(item => item.key),
    activation: 'Configure the gateway reference root explicitly; the active library and source indexes are unchanged.' };
  if (!options.apply) return { ...summary, exitCode: plan.ready ? 0 : 3 };
  if (!plan.ready) throw new Error('Every selected reference candidate must have current, explicit human approval');
  const store = noLinks(path.join(path.dirname(plan.target), '.aics-reference-publish'));
  if (!fs.existsSync(store)) fs.mkdirSync(store);
  const marker = path.join(store, 'store.json');
  if (!fs.existsSync(marker)) {
    if (fs.readdirSync(store).length) throw new Error('Unrecognized reference publication staging directory');
    fs.writeFileSync(marker, JSON.stringify({ kind: 'reference-publication-staging', schemaVersion: 1 }), { flag: 'wx' });
  }
  const owner = json(marker);
  if (!object(owner) || owner.kind !== 'reference-publication-staging' || owner.schemaVersion !== 1) throw new Error('Invalid publication staging owner');
  const locks = noLinks(path.join(store, 'locks'));
  fs.mkdirSync(locks, { recursive: true });
  const unlock = lockFile({ io: fs, store }, hash(plan.target));
  try {
    if (fs.existsSync(plan.target)) {
      const existing = resolveReferenceRelease(plan.target, { dataRoot: plan.inspection.sourceRoot });
      if (existing?.identity !== plan.release.identity) throw new Error('Target already exists with different content');
      return { ...summary, mode: 'already-published', exitCode: 0 };
    }
    const staging = path.join(store, 'version-' + randomUUID());
    fs.mkdirSync(staging);
    for (const file of plan.originals) {
      const target = path.join(staging, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const image = readCandidateBytes(path.join(plan.source, file.path));
      if (hash(image) !== file.sha256) throw new Error('Source reference changed during publication');
      fs.writeFileSync(target, image, { flag: 'wx' });
    }
    for (const item of plan.additions) {
      const target = path.join(staging, item.intendedReferencePath);
      const image = readCandidateBytes(path.join(plan.inspection.directory, item.image));
      if (hash(image) !== item.sha256) throw new Error('Candidate changed during publication');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, image);
    }
    writeJson(fs, path.join(staging, MARKER), plan.release);
    fs.writeFileSync(path.join(staging, VIEW), plan.viewBytes, { flag: 'wx' });
    resolveReferenceRelease(staging, { dataRoot: plan.inspection.sourceRoot });
    const finalPlan = preparePublication(options);
    if (!finalPlan.ready || finalPlan.release.identity !== plan.release.identity) throw new Error('Publication inputs changed before commit');
    if (fs.existsSync(plan.target)) throw new Error('Target appeared during publication');
    fs.renameSync(staging, plan.target);
    flushDir(fs, path.dirname(plan.target));
    resolveReferenceRelease(plan.target, { dataRoot: plan.inspection.sourceRoot });
    return { ...summary, exitCode: 0 };
  } finally { unlock(); }
}

export { readCandidateBytes, within, inspectCandidates, collectReview, saveReview, publishReferenceCandidates };
