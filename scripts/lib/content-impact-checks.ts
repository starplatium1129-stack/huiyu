import { errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import { loadDomain, PRODUCTS, relations, relationshipIssues } from './content-history-snapshot.ts';
import { compareReferenceProjection } from '../maintenance/content-impact-references.ts';
import { createRequire } from 'node:module';
import type { PathLike } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { localReader, object } from './content-history-reader.ts';

// Only import pure inspection functions. In particular do not import builders,
// stores with a process-global root, or the production-data contract test suite.
function inspectDomain(reader: Parameters<typeof loadDomain>[0], domain: string) {
  const snapshot = loadDomain(reader, domain);
  if (domain === 'references') {
    try {
      const check = compareReferenceProjection(reader.json('data/character-reference-standards.json'), reader.json('data/character-reference-view.json'));
      snapshot.checks.push(check);
      snapshot.issues.push(...check.issues);
      if (check.status === 'unknown') { snapshot.complete = false; snapshot.unknown.push(check.reason || 'Reference projection unknown'); }
    } catch (error) { snapshot.complete = false; snapshot.unknown.push(runtimeErrorMessage(error)); }
  }
  return snapshot;
}

function summarizeConsistency(snapshot: ReturnType<typeof loadDomain>) {
  return { domain: snapshot.domain, status: snapshot.issues.length ? 'mismatch' : !snapshot.complete ? 'unknown'
    : snapshot.checks.length ? 'current' : 'not-derived',
  scope: 'Explicit JSON projections/fields only; no build, rendering or full-library validation',
  groups: Object.entries(snapshot.groups).map(([name, group]) => ({ name, complete: group.complete })),
  checks: snapshot.checks, issues: snapshot.issues, unknown: snapshot.unknown,
  untracked: ['compressed products', 'DATA_VERSION', 'schema/semantic validation', 'asset existence and review authenticity'] };
}

const require = createRequire(import.meta.url);


type Snapshot = ReturnType<typeof inspectDomain>;
type Snapshots = Record<string, Snapshot>;
type History = ReturnType<typeof import('../maintenance/content-impact-history.ts').historyImpact>;
type HistoryContext = Parameters<NonNullable<Parameters<typeof import('../maintenance/content-impact-history.ts').historyImpact>[1]>>[0];
type CheckIssue = { reason?: string; key?: string; file?: string; location?: string; field?: string; path?: string; schemaPath?: string; domain?: string };
type UnknownFinding = string | { domain: string; reason: string };

const DOMAINS = ['popular', 'blueprints', 'scenes', 'characters', 'curation', 'retired', 'references'];
const UNTRACKED = [
  'DATA_VERSION and compressed companions require the full content gate',
  'Unexported popular/blueprint semantic predicates and field readers require the full content gate',
  'Asset existence, human review, rendering and publication are not certified by structure checks',
];

const FIELD_VALIDATION: Record<string, { rules: string[]; unknown: string[] }> = {
  popular: { rules: ['src/utils/popularContent.ts:parsePopularCharacter', 'content-history-relations.js:relationshipIssues'], unknown: ['Normalized/dropped input fields', 'Complete writer coverage', 'Model semantics'] },
  blueprints: { rules: ['src/utils/popularContent.ts:parseSceneBlueprint', 'content-history-relations.js:relationshipIssues'], unknown: ['Optional normalized fields', 'Complete writer coverage', 'Model semantics'] },
  scenes: { rules: ['content-history-snapshot.js:loadDomain', 'validate-scenes.js scalar prompt/negative/rating/mature contracts'], unknown: ['Unexported full scene policy', 'Rendering', 'Other field readers/writers'] },
  characters: { rules: ['validate-content-contracts.js:validateContent'], unknown: ['Portrait existence', 'Fields outside the exported predicate'] },
  references: { rules: ['scripts/contracts/character-reference-standards.schema.json', 'scripts/contracts/character-reference-view.schema.json', 'content-impact-references.js:compareReferenceProjection'], unknown: ['Assets/review authenticity', 'Writer dependency completeness'] },
};

/**
 * Return the observed top-level fields for source and derived rows.  This is
 * deliberately an inventory, not a second schema: field meaning and runtime
 * readers remain in FIELD_VALIDATION.  Keeping both sides visible makes a
 * newly added source field impossible to hide behind a successful JSON
 * projection check.
 */
function fieldInventory(snapshots: Snapshots) {
  return Object.entries(snapshots).map(([domain, snapshot]) => {
    const sourceRows = snapshot.rows.filter(row => row.role === 'source');
    const derivedRows = snapshot.rows.filter(row => row.role === 'derived');
    const fields = (rows: Snapshot['rows']) => [...new Set(rows.flatMap(row => Object.keys(row.value)))].sort();
    const sourceFields = fields(sourceRows);
    const derivedFields = fields(derivedRows);
    return {
      domain,
      sourceRows: sourceRows.length,
      derivedRows: derivedRows.length,
      sourceFields,
      derivedFields,
      sourceOnlyFields: sourceFields.filter((field: string) => !derivedFields.includes(field)),
      derivedOnlyFields: derivedFields.filter((field: string) => !sourceFields.includes(field)),
      sourceComplete: snapshot?.groups?.[`${domain}:source`]?.complete !== false && snapshot?.complete !== false,
      derivedComplete: Object.entries(snapshot.groups).filter(([name]) => name.includes(':derived:')).every(([, group]) => group.complete !== false),
    };
  });
}

function selectExecution(report: History | null, forceFull = false, context?: HistoryContext) {
  const reasons = [];
  if (forceFull) reasons.push('Explicit --full');
  if (!report || report.gitHistory?.status !== 'compared') reasons.push('No proved historical comparison');
  if (report) {
    reasons.push(...report.unknown);
    const knownPaths = new Set((report.evidence?.files || []).map(entry => entry.file));
    for (const snapshots of [context?.before, context?.after]) for (const snapshot of Object.values(snapshots || {})) {
      for (const [file, value] of Object.entries(snapshot.metadata)) if (file.endsWith('/manifest.json') && object(value) && Array.isArray(value.files)) {
        for (const entry of value.files) if (object(entry) && typeof entry.file === 'string') knownPaths.add(path.posix.join(path.posix.dirname(file), entry.file));
      }
    }
    for (const file of new Set([...(report.gitHistory?.paths || []), ...(report.input?.paths || [])])) {
      if (!knownPaths.has(file)) reasons.push(`${file}: no traced source, product or declared logical group; require full`);
    }
    if (report.history.metadata.length || report.history.ordering.length) reasons.push('Global manifest/order/count projection changed');
    for (const change of report.history.entities) {
      if (!['blueprints', 'scenes'].includes(change.domain) || change.change !== 'modified'
        || !change.beforeComplete || !change.afterComplete
        || change.changedFields.some((field: string) => !['/prompt', '/negative', '/animaCaption'].includes(field))
        || !equal(change.oldRelations, change.newRelations)) reasons.push(`${change.domain}/${change.id}: membership, relation or untracked fields require full structure checks`);
    }
    if (!report.history.entities.length) reasons.push('No record delta proved; explicit targets or an empty diff do not prove a full baseline');
  }
  const mode = reasons.length ? 'full' : 'incremental';
  const targets = (report?.affected || []).filter(row => row.impact === 'revalidate').map(row => row.key);
  return { mode, reasons: [...new Set(reasons)], targets: mode === 'incremental' ? [...new Set(targets)] : null,
    predicateScope: mode === 'full' ? 'all supported structural domains' : 'enumerated stable IDs; complete indexes read for proof',
    fullGate: 'required-not-run', wholeLibrary: 'not-validated' };
}

function outcome(id: string, scope: string | string[], issues: CheckIssue[] = [], unknown: UnknownFinding[] = []) {
  return { id, scope, executed: true, status: issues.length ? 'failed' : unknown.length ? 'unknown' : 'passed', issues, unknown };
}

function recordEquality(snapshots: Snapshots, keys: ReadonlySet<string>) {
  const issues: CheckIssue[] = [], unknown = [];
  for (const key of keys) {
    const identity: unknown = JSON.parse(key);
    if (!Array.isArray(identity) || typeof identity[0] !== 'string' || typeof identity[2] !== 'string') { unknown.push(`${key}: invalid record identity`); continue; }
    const [kind, , id] = identity;
    const domain = ({ blueprint: 'blueprints', scene: 'scenes', character: 'popular', outfit: 'popular' } as Record<string, string>)[kind];
    if (!domain) { unknown.push(`${key}: no record projection predicate`); continue; }
    const snapshot = snapshots[domain];
    if (!snapshot?.complete) { unknown.push(`${key}: incomplete source/derived index`); continue; }
    const source = snapshot.rows.filter(row => row.role === 'source' && row.key === key);
    if (source.length !== 1) { issues.push({ key, reason: 'Source identity is absent or ambiguous' }); continue; }
    const value = source[0].value;
    for (const [group, data] of Object.entries(snapshot.groups).filter(([name]) => name.includes(':derived:'))) {
      const file = group.slice(group.indexOf(':derived:') + 9);
      let count = 1;
      if (domain === 'scenes' && file !== PRODUCTS.scenes) {
        const owner = value.char === 'natsume' ? 'natsume' : value.char === 'triad' ? 'shared' : 'nene';
        if (file === 'data/scenes-core.json') {
          const curation = snapshot.metadata['data/curation.json'];
          if (!object(curation) || !Array.isArray(curation.personaCoreSceneIds)) { unknown.push(`${file}: incomplete curation projection`); continue; }
          count = curation.personaCoreSceneIds.slice(0, 2000).filter((value: unknown) => value === id).length;
        } else count = Number(file === `data/scenes-${owner}.json`);
      }
      const actual = data.rows.filter(row => row.key === key);
      if (!data.complete) unknown.push(`${file}: incomplete projection`);
      else if (actual.length !== count || actual.some(row => !equal(row.value, value))) issues.push({ key, file, reason: 'Selected source/derived record mismatch' });
    }
  }
  return outcome('record-equality', [...keys], issues, unknown);
}

function relationCheck(snapshots: Snapshots, keys?: ReadonlySet<string>) {
  const unknown = [];
  for (const snapshot of Object.values(snapshots)) {
    if (!snapshot.groups[`${snapshot.domain}:source`]?.complete) unknown.push(`${snapshot.domain}: source relationship coverage incomplete`);
    for (const row of snapshot.rows.filter(row => row.role === 'source' && (!keys || keys.has(row.key)))) relations(row, snapshots, unknown);
  }
  return outcome('source-relationships', keys ? [...keys] : 'all supported source IDs', relationshipIssues(snapshots, { keys }), [...new Set(unknown)]);
}

function runtimeFieldChecks(snapshots: Snapshots, keys?: ReadonlySet<string>) {
  const issues = [], unknown = [], coverage = [];
  let parsers;
  try { parsers = (require('../../src/utils/popularContent.ts') as typeof import('../../src/utils/popularContent.ts')); }
  catch (error) { unknown.push(`Existing runtime parsers unavailable: ${runtimeErrorMessage(error)}`); }
  for (const snapshot of Object.values(snapshots)) for (const row of snapshot.rows) {
    if (row.role !== 'source' || (keys && !keys.has(row.key))) continue;
    if (!['character', 'blueprint', 'scene', 'profile'].includes(row.kind)) continue;
    const value = row.value;
    try {
      if (row.kind === 'profile') {
        for (const field of ['id', 'name', 'source', 'speech']) {
          if (typeof value[field] !== 'string' || !value[field].trim()) issues.push({ key: row.key, field, reason: 'Character profile field must be a nonempty string' });
        }
        if (value.type !== undefined && typeof value.type !== 'string') issues.push({ key: row.key, field: 'type', reason: 'Expected string' });
        if (value.tags !== undefined && !Array.isArray(value.tags)) issues.push({ key: row.key, field: 'tags', reason: 'Expected array' });
        coverage.push({ key: row.key, rule: 'character profile required-field predicate',
          unknownFields: Object.keys(value).filter((field) => !['id', 'name', 'type', 'icon', 'source', 'alias', 'voice', 'speech', 'tags', 'bg_story', 'personality', 'likes', 'identity', 'portrait', 'lora'].includes(field)),
          boundary: 'Required profile fields only; visual DNA, prompt and asset semantics remain outside this reader' });
      } else if (row.kind === 'scene') {
        // Only these scalar contracts from validate-scenes are claimed here.
        // Prompt semantics, the other required fields and rendering remain full.
        for (const field of ['prompt', 'negative']) if (typeof value[field] !== 'string' || !value[field].trim()) {
          issues.push({ key: row.key, field, reason: 'Scene text field must be a nonempty string' });
        }
        if (value.mature !== undefined && typeof value.mature !== 'boolean') issues.push({ key: row.key, field: 'mature', reason: 'Expected boolean' });
        if (value.rating !== undefined && (typeof value.rating !== 'string' || !['All', 'R15', 'R18'].includes(value.rating))) issues.push({ key: row.key, field: 'rating', reason: 'Unknown rating enum' });
        if ((value.rating === 'R18') !== (value.mature === true)) issues.push({ key: row.key, reason: 'Rating/mature interlock mismatch' });
        coverage.push({ key: row.key, rule: 'validate-scenes scalar fields; full semantic rule not executed', unknownFields: Object.keys(value).filter((field) => !['id', 'prompt', 'negative', 'rating', 'mature'].includes(field)) });
      } else if (parsers) {
        const parsed = row.kind === 'character' ? parsers.parsePopularCharacter(value) : parsers.parseSceneBlueprint(value);
        if (!parsed || parsed.id !== value.id) issues.push({ key: row.key, reason: 'Runtime parser rejected identity' });
        coverage.push({ key: row.key, rule: `src/utils/popularContent.ts:${row.kind === 'character' ? 'parsePopularCharacter' : 'parseSceneBlueprint'}`,
          unknownFields: Object.keys(value).filter((field) => !Object.hasOwn(parsed || {}, field)),
          boundary: 'Runtime parser acceptance only; normalized/dropped fields and model semantics are not certified' });
      }
    } catch (error) { issues.push({ key: row.key, reason: runtimeErrorMessage(error) }); }
  }
  return { ...outcome('runtime-field-contracts', keys ? [...keys] : 'all supported source rows', issues, unknown), coverage };
}

function fullFieldChecks(reader: ReturnType<typeof localReader>, snapshots: Snapshots) {
  const checks = [];
  // The exported validator is pure. Do not call its CLI or private I/O helpers.
  try {
    const { validateContent }: typeof import('../maintenance/validate-content-contracts.ts') = require('../maintenance/validate-content-contracts.ts');
    const data = { characters: reader.json('data/characters.json'), loras: reader.json('data/loras.json'), scenes: reader.json('data/scenes.json') };
    const issues = validateContent(data, () => true).map((reason) => ({ reason }));
    checks.push(outcome('existing-core-field-contract', 'validateContent; portrait existence excluded', issues));
  } catch (error) { checks.push(outcome('existing-core-field-contract', 'core fields', [], [runtimeErrorMessage(error)])); }
  for (const name of ['standards', 'view']) {
    try {
      const { Ajv }: typeof import('ajv') = require('ajv');
      const schema: unknown = require(`../contracts/character-reference-${name}.schema.json`);
      if (!object(schema) && typeof schema !== 'boolean') throw new Error('Invalid reference schema container');
      const validate = new Ajv({ allErrors: true }).compile<unknown>(schema);
      const valid = validate(reader.json(`data/character-reference-${name}.json`));
      checks.push(outcome(`existing-reference-${name}-schema`, 'all declared schema fields', valid ? [] : (validate.errors || []).map(error => ({
        path: error.instancePath, schemaPath: error.schemaPath, reason: error.message,
      }))));
    } catch (error) { checks.push(outcome(`existing-reference-${name}-schema`, 'reference fields', [], [runtimeErrorMessage(error)])); }
  }
  const coverage = fieldInventory(snapshots);
  checks.push(outcome('field-inventory', 'all supported source/derived rows', [],
    coverage.filter(entry => !entry.sourceComplete || !entry.derivedComplete).map(entry => ({ domain: entry.domain, reason: 'source or derived field projection is incomplete' }))));
  return { checks, fieldCoverage: coverage };
}

function executePredicates(selection: ReturnType<typeof selectExecution>, context: HistoryContext | undefined, root: PathLike) {
  const reader = context?.currentReader || localReader(root);
  const snapshots = { ...(context?.after || {}) };
  const checks = [];
  let fieldCoverage: ReturnType<typeof fieldInventory> = [];
  if (selection.mode === 'full') {
    for (const domain of DOMAINS) {
      snapshots[domain] ||= inspectDomain(reader, domain);
      const summary = summarizeConsistency(snapshots[domain]);
      checks.push(outcome(`structure-and-projection:${domain}`, 'complete domain', summary.issues, summary.unknown));
    }
    checks.push(relationCheck(snapshots));
    checks.push(runtimeFieldChecks(snapshots));
    const fields = fullFieldChecks(reader, snapshots);
    checks.push(...fields.checks);
    fieldCoverage = fields.fieldCoverage;
  } else {
    const keys = new Set(selection.targets);
    checks.push(recordEquality(snapshots, keys), relationCheck(snapshots, keys), runtimeFieldChecks(snapshots, keys));
  }
  const drift = reader.verify();
  checks.push(outcome('input-stability', 'all read files and directory membership', [], drift));
  const failed = checks.some((check) => check.status === 'failed');
  const unknown = checks.some((check) => check.status === 'unknown');
  return { executed: true, status: failed ? 'failed' : unknown ? 'incomplete' : 'passed-scoped',
    selection, checks, fieldCoverage, untracked: UNTRACKED,
    fullGate: { status: 'required-not-run', reason: 'These predicates do not replace the full content gate; no implicit-writing builder was invoked' },
    evidence: [...reader.evidence.values()], wholeLibrary: 'not-validated', exitCode: failed ? 1 : 3 };
}

export { inspectDomain, summarizeConsistency, DOMAINS, FIELD_VALIDATION, selectExecution, executePredicates };
