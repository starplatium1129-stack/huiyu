import { errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import { isDeepStrictEqual as equal } from 'node:util';
import { object, validId, isSceneId } from './content-history-reader.ts';

const TIERS = ['curatedSceneIds', 'signatureSceneIds', 'personaCoreSceneIds'] as const;
const PRODUCTS: Record<string, string> = { popular: 'data/popular-characters.json', blueprints: 'data/scene-blueprints.json', scenes: 'data/scenes.json' };
const ENTITY: Record<string, string> = { popular: 'character', blueprints: 'blueprint', scenes: 'scene', characters: 'profile', curation: 'curation', retired: 'retired' };
const keyFor = (kind: string, id: unknown, characterId: unknown = null) => JSON.stringify([kind, characterId, id]);
type Entity = Record<string, unknown> & { id: string };
type SnapshotRow = { group: string; file: string; domain: string; role: 'derived' | 'source'; kind: string; id: string; value: Record<string, unknown>; key: string; characterId?: string };
type SnapshotCheck = { file: string; status: 'current' | 'mismatch' | 'unknown'; scope: string; reason?: string; comparison?: string; serialization?: 'current' | 'different' | 'unknown'; sourceFiles?: string[] };
type DomainSnapshot = {
  domain: string; complete: boolean; rows: SnapshotRow[]; groups: Record<string, { complete: boolean; rows: SnapshotRow[] }>;
  metadata: Record<string, unknown>; unknown: string[]; issues: { file: string; location?: string; reason: string }[]; checks: SnapshotCheck[]; files: string[];
};
type Curation = Record<typeof TIERS[number], string[]>;
const validCuration = (value: unknown): value is Curation => object(value) && TIERS.every(tier => Array.isArray(value[tier]) && value[tier].every(isSceneId));
type ManifestEntry = Record<string, unknown> & { file: string };
function validManifest(value: unknown): value is Record<string, unknown> & { files: ManifestEntry[] } {
  return object(value) && Array.isArray(value.files)
    && value.files.every((entry: unknown) => object(entry) && typeof entry.file === 'string' && /^[^/\\:\x00]+\.json$/.test(entry.file) && entry.file !== 'manifest.json' && entry.file !== '..json')
    && new Set(value.files.map((entry: ManifestEntry) => entry.file)).size === value.files.length;
}

function loadDomain(reader: ReturnType<typeof import('./content-history-reader.ts').reader>, domain: string) {
  const result: DomainSnapshot = { domain, complete: true, rows: [], groups: {}, metadata: {}, unknown: [], issues: [], checks: [], files: [] };
  const seenFiles = new Set<string>();
  const issue = (file: string, reason: string) => result.issues.push({ file, reason });
  const unknown = (file: string, reason: string) => { result.complete = false; result.unknown.push(`${file}: ${reason}`); };
  const json = (file: string) => {
    if (!seenFiles.has(file)) { seenFiles.add(file); result.files.push(file); }
    return reader.json(file);
  };
  const read = <T>(file: string, validate: (value: unknown) => value is T): T => {
    const value = json(file);
    if (!validate(value)) throw new Error(`${file}: invalid container/IDs`);
    return value;
  };
  const validRows = (rows: unknown, scene = false): rows is Entity[] => Array.isArray(rows) && rows.every((row: unknown) => object(row) && (scene ? isSceneId(row.id) : validId(row.id)));
  const put = (group: string, file: string, kind: string, id: string, value: Record<string, unknown>, extra: { characterId?: string } = {}) => {
    const row: SnapshotRow = { group, file, domain, role: group.includes(':derived:') ? 'derived' : 'source', kind, id, value, ...extra,
      key: keyFor(kind, id, kind.includes('outfit') ? extra.characterId : null) };
    result.rows.push(row);
    result.groups[group] ||= { complete: true, rows: [] };
    result.groups[group].rows.push(row);
  };
  const entities = (group: string, file: string, values: Entity[]) => {
    result.groups[group] ||= { complete: true, rows: [] };
    for (const row of values) {
      put(group, file, ENTITY[domain], row.id, row);
      if (domain !== 'popular') continue;
      if (!validRows(row.outfits)) { result.groups[group].complete = false; unknown(file, `${row.id}: outfits invalid`); continue; }
      for (const outfit of row.outfits) put(group, file, 'outfit', outfit.id, outfit, { characterId: row.id });
    }
  };
  const metadata = (file: string, value: Record<string, unknown>, omit: readonly string[]) => {
    result.metadata[file] = Object.fromEntries(Object.entries(value).filter(([key]) => !omit.includes(key)));
  };
  const recordsKey = domain === 'popular' ? 'characters' : 'blueprints';
  const rowsFrom = (value: unknown, file: string): Entity[] => {
    if (domain === 'scenes' && validRows(value, true)) return value;
    if (domain !== 'scenes' && object(value) && validRows(value[recordsKey])) return value[recordsKey];
    throw new Error(`${file}: invalid container/IDs`);
  };
  const product = (file: string, expected: unknown) => {
    try {
      const actual = json(file);
      const rows = rowsFrom(actual, file);
      const group = `${domain}:derived:${file}`;
      if (ENTITY[domain] && domain !== 'curation') entities(group, file, rows);
      if (object(actual)) metadata(file, actual, ['characters', 'blueprints']);
      const status = expected === undefined ? 'unknown' : equal(actual, expected) ? 'current' : 'mismatch';
      const raw = reader.read(file).raw;
      result.checks.push({ file, status, comparison: 'JSON structure, values and array order',
        serialization: expected === undefined ? 'unknown' : raw === JSON.stringify(expected, null, 2) + '\n' ? 'current' : 'different',
        scope: 'domain-projection', sourceFiles: [...new Set([`data/${domain}/manifest.json`,
          ...result.rows.filter(row => row.role === 'source').map(row => row.file),
          ...(file === 'data/scenes-core.json' ? ['data/curation.json'] : [])])] });
      if (status === 'mismatch') issue(file, 'source/derived projection mismatch; current snapshot, not attributed to this change');
      if (status === 'unknown') unknown(file, 'source projection could not be proved');
    } catch (error) {
      result.groups[`${domain}:derived:${file}`] = { complete: false, rows: [] };
      result.checks.push({ file, status: 'unknown', reason: runtimeErrorMessage(error), scope: 'domain-projection' });
      unknown(file, runtimeErrorMessage(error));
    }
  };

  if (Object.hasOwn(PRODUCTS, domain)) {
    const directory = `data/${domain}`;
    const sourceGroup = `${domain}:source`;
    result.groups[sourceGroup] = { complete: true, rows: [] };
    let sourceComplete = true;
    const sourceRows: Entity[] = [];
    try {
      const manifestFile = `${directory}/manifest.json`;
      const manifest = read(manifestFile, validManifest);
      result.metadata[manifestFile] = manifest;
      if (!manifest.files.length) issue(manifestFile, 'empty source manifest is not accepted by the store builder');
      const names = reader.list(directory);
      const managed = new Set(['manifest.json']);
      for (const entry of manifest.files) {
        let files = [entry.file];
        try {
          if (domain === 'scenes') {
            const stem = entry.file.slice(0, -5);
            const batches = names.filter((file: string) => file.startsWith(`${stem}.`) && /^\d+\.json$/.test(file.slice(stem.length + 1)))
              .sort((a: string, b: string) => Number(a.slice(stem.length + 1, -5)) - Number(b.slice(stem.length + 1, -5)));
            if (batches.length) {
              files = batches;
              if (names.includes(entry.file) || batches.some((file: string, i: number) => file !== `${stem}.${i + 1}.json`)) throw new Error('ambiguous source: batch gap/noncanonical number or single file coexists');
            }
          }
          const loaded: { file: string; row: Entity }[] = [];
          for (const name of files) {
            managed.add(name);
            const file = `${directory}/${name}`;
            const value = json(file);
            const rows = rowsFrom(value, file);
            if (object(value)) metadata(file, value, [recordsKey]);
            for (const row of rows) loaded.push({ file, row });
          }
          if (entry.count !== undefined && (!Number.isInteger(entry.count) || entry.count !== loaded.length)) issue(manifestFile, `${entry.file}: count mismatch`);
          for (const { file, row } of loaded) {
            if (domain === 'scenes' && entry.character && row.char && entry.character !== row.char) issue(file, `${row.id}: char conflicts with manifest character`);
            entities(sourceGroup, file, [row]);
            sourceRows.push(row);
          }
        } catch (error) { sourceComplete = false; unknown(`${directory}/${entry.file}`, runtimeErrorMessage(error)); }
      }
      for (const file of names) if (file.endsWith('.json') && !managed.has(file)) {
        sourceComplete = false;
        unknown(`${directory}/${file}`, 'unregistered source file; no authoritative membership inferred');
      }
    } catch (error) { sourceComplete = false; unknown(directory, runtimeErrorMessage(error)); }
    result.groups[sourceGroup].complete &&= sourceComplete;
    if (domain === 'scenes') sourceRows.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
    const expected = sourceComplete ? domain === 'scenes' ? sourceRows : { version: domain === 'popular' ? 1 : 2, [recordsKey]: sourceRows } : undefined;
    product(PRODUCTS[domain], expected);
    if (domain === 'scenes') {
      const grouped: Record<string, Entity[]> = { nene: [], natsume: [], shared: [] };
      const seen = new Set();
      for (const scene of sourceRows) {
        if (seen.has(scene.id)) continue;
        seen.add(scene.id);
        grouped[scene.char === 'natsume' ? 'natsume' : scene.char === 'triad' ? 'shared' : 'nene'].push(scene);
      }
      for (const [group, rows] of Object.entries(grouped)) product(`data/scenes-${group}.json`, sourceComplete ? rows : undefined);
      let coreIds: string[] | undefined;
      try {
        const curation = read('data/curation.json', validCuration);
        result.metadata['data/curation.json'] = curation;
        coreIds = curation.personaCoreSceneIds.slice(0, 2000).filter(id => seen.has(id));
      } catch (error) { unknown('data/curation.json', runtimeErrorMessage(error)); }
      const byId = new Map(sourceRows.map((row) => [row.id, row]));
      product('data/scenes-core.json', sourceComplete && coreIds ? coreIds.map(id => byId.get(id)) : undefined);
      const index = sourceComplete && coreIds ? { version: 1, total: sourceRows.length,
        shards: Object.fromEntries(Object.entries(grouped).map(([key, rows]) => [key, { file: `scenes-${key}.json`, count: rows.length }])),
        tiers: { core: coreIds }, orderedIds: sourceRows.map((row) => row.id) } : undefined;
      // Index contains global ordering/count constraints, not scene records.
      try {
        const actual = read('data/scenes-index.json', object);
        result.metadata['data/scenes-index.json'] = actual;
        const status = index === undefined ? 'unknown' : equal(actual, index) ? 'current' : 'mismatch';
        result.checks.push({ file: 'data/scenes-index.json', status, scope: 'global-counts-order-tiers', comparison: 'JSON projection' });
        if (status === 'mismatch') issue('data/scenes-index.json', 'source/derived counts, ordering or core membership mismatch');
        if (status === 'unknown') unknown('data/scenes-index.json', 'projection unknown');
      } catch (error) { unknown('data/scenes-index.json', runtimeErrorMessage(error)); }
    }
  } else if (['characters', 'curation', 'retired'].includes(domain)) {
    const file = ({ characters: 'data/characters.json', curation: 'data/curation.json', retired: 'data/retired-scenes.json' } as Record<string, string>)[domain]!;
    const group = `${domain}:source`;
    result.groups[group] = { complete: true, rows: [] };
    try {
      const value = json(file);
      if (domain === 'characters') {
        if (!validRows(value)) throw new Error('invalid profile IDs');
        entities(group, file, value);
      } else if (domain === 'retired') {
        if (!object(value) || !validRows(value.records, true)) throw new Error('invalid retired records');
        entities(group, file, value.records);
        metadata(file, value, ['records']);
      } else {
        if (!validCuration(value)) throw new Error('invalid curation tiers');
        const tierSets = new Map(TIERS.map((tier) => [tier, new Set(value[tier])] as const));
        for (const id of new Set(TIERS.flatMap((tier) => value[tier]))) {
          put(group, file, 'curation', id, { id, tiers: TIERS.filter((tier) => tierSets.get(tier)!.has(id)) });
        }
        // Order and repeated members matter even when the per-ID membership is unchanged.
        result.metadata[file] = value;
        for (const tier of TIERS) if (tierSets.get(tier)!.size !== value[tier].length) issue(file, `${tier}: duplicate member IDs`);
      }
    } catch (error) { result.groups[group].complete = false; unknown(file, runtimeErrorMessage(error)); }
  } else if (domain === 'references') {
    for (const [role, file] of [['source', 'data/character-reference-standards.json'], ['derived', 'data/character-reference-view.json']]) {
      const group = role === 'source' ? 'references:source' : `references:derived:${file}`;
      result.groups[group] = { complete: true, rows: [] };
      try {
        const value = json(file);
        if (!object(value)) throw new Error('invalid reference container');
        const characters = role === 'source' ? value.characters : Object.entries(value).map(([id, row]) => {
          if (!object(row)) throw new Error('invalid reference character record');
          return { ...row, id };
        });
        const validCharacter = (row: Entity): row is Entity & { outfits: Record<string, unknown>[] } => Array.isArray(row.outfits)
          && row.outfits.every((outfit: unknown) => object(outfit) && validId(role === 'source' ? outfit.id : outfit.outfitId)
            && (role !== 'derived' || (Array.isArray(outfit.references) && outfit.references.every((ref: unknown) => object(ref) && validId(ref.id)))));
        if (!validRows(characters) || !characters.every(validCharacter)) throw new Error('invalid reference character/outfit records');
        if (role === 'source') {
          if (!validRows(value.perspectives)) throw new Error('invalid perspective IDs');
          for (const perspective of value.perspectives) put(group, file, 'perspective', perspective.id, perspective);
          metadata(file, value, ['characters', 'perspectives']);
        }
        for (const character of characters) {
          put(group, file, 'reference-character', character.id, character);
          for (const outfit of character.outfits) {
            const id = role === 'source' ? outfit?.id : outfit?.outfitId;
            if (!object(outfit) || !validId(id)) throw new Error('invalid reference outfit ID');
            put(group, file, 'reference-outfit', id, outfit, { characterId: character.id });
          }
        }
      } catch (error) {
        result.groups[group].complete = false;
        unknown(file, runtimeErrorMessage(error));
      }
    }
  } else unknown(domain, 'untracked domain');

  for (const [group, data] of Object.entries(result.groups)) {
    const keys = new Set();
    for (const row of data.rows) {
      if (keys.has(row.key)) { issue(row.file, `${row.kind} ${row.id}: duplicate stable ID (${group})`); data.complete = false; }
      keys.add(row.key);
    }
    if (!data.complete) result.complete = false;
  }
  return result;
}

type Snapshot = ReturnType<typeof loadDomain>;
type Row = Snapshot['rows'][number];
type Snapshots = Record<string, Snapshot | undefined>;

function target(kind: string, id: string, characterId: unknown = null) {
  return { kind, id, ...(characterId === null ? {} : { characterId }), key: keyFor(kind, id, characterId) };
}

type SnapshotIndex = {
  popularCharsById: Map<string, Row[]>;
  characterIds: Set<string>;
  outfitKeys: Set<string>;
  sceneIds: Set<string>;
  perspectiveIds: Set<string>;
};

const snapshotIndexCache = new WeakMap<Snapshots, SnapshotIndex>();

function getSnapshotIndex(snapshots: Snapshots): SnapshotIndex {
  const cached = snapshotIndexCache.get(snapshots);
  if (cached) return cached;
  const popularCharsById = new Map<string, Row[]>();
  const characterIds = new Set<string>(['triad']);
  const outfitKeys = new Set<string>();
  const sceneIds = new Set<string>();
  const perspectiveIds = new Set<string>();
  for (const row of snapshots.characters?.rows ?? []) {
    if (row.role === 'source' && row.kind === 'profile') characterIds.add(row.id);
  }
  for (const row of snapshots.popular?.rows ?? []) {
    if (row.role !== 'source') continue;
    if (row.kind === 'character') {
      characterIds.add(row.id);
      let list = popularCharsById.get(row.id);
      if (!list) { list = []; popularCharsById.set(row.id, list); }
      list.push(row);
    } else if (row.kind === 'outfit') {
      outfitKeys.add(`${row.characterId ?? ''}\0${row.id}`);
    }
  }
  for (const row of snapshots.references?.rows ?? []) {
    if (row.role !== 'source') continue;
    if (row.kind === 'reference-character') characterIds.add(row.id);
    else if (row.kind === 'reference-outfit') outfitKeys.add(`${row.characterId ?? ''}\0${row.id}`);
    else if (row.kind === 'perspective') perspectiveIds.add(row.id);
  }
  for (const row of snapshots.scenes?.rows ?? []) {
    if (row.role === 'source' && row.kind === 'scene') sceneIds.add(row.id);
  }
  const index: SnapshotIndex = { popularCharsById, characterIds, outfitKeys, sceneIds, perspectiveIds };
  snapshotIndexCache.set(snapshots, index);
  return index;
}

function relations(row: Row, snapshots: Snapshots, unknown: string[]) {
  const value = row.value;
  const output: (ReturnType<typeof target> & { via: string })[] = [];
  const add = (kind: string, id: unknown, characterId: unknown = null, via = '') => {
    if (validId(id)) output.push({ ...target(kind, id, characterId), via });
  };
  if (row.kind === 'blueprint') {
    add('character', value.characterId, null, 'characterId');
    if (!validId(value.characterId)) unknown.push(`${row.file}#${row.id}: characterId unknown`);
    if (validId(value.outfitId)) add('outfit', value.outfitId, value.characterId, 'outfitId');
    else {
      const characters = typeof value.characterId === 'string'
        ? (getSnapshotIndex(snapshots).popularCharsById.get(value.characterId) ?? [])
        : [];
      const outfits = characters.length === 1 ? characters[0].value.outfits : null;
      const validOutfits = Array.isArray(outfits) && outfits.every(object) ? outfits : [];
      const defaults = validOutfits.filter(o => o.default === true);
      if (validOutfits.length && validOutfits.every(o => typeof o.default === 'boolean' && typeof o.isDefault === 'boolean' && o.default === o.isDefault)
        && defaults.length === 1 && validOutfits.filter(o => o.id === defaults[0].id).length === 1) {
        add('outfit', defaults[0].id, value.characterId, 'proven-default-outfit');
      } else unknown.push(`${row.file}#${row.id}: omitted outfit has no unique consistent default; runtime fallback not assumed`);
    }
  } else if (row.kind === 'scene') {
    add('character', value.char, null, 'char');
    for (const characterId of Array.isArray(value.character) ? value.character : []) {
      add('character', characterId, null, 'character[]');
      if (!validId(characterId)) unknown.push(`${row.file}#${row.id}: character[] contains unknown id ${characterId}`);
    }
    if (validId(value.outfitId)) add('outfit', value.outfitId, value.char, 'outfitId');
    else if (value.outfitId !== undefined) unknown.push(`${row.file}#${row.id}: outfitId is not a valid id`);
  } else if (row.kind === 'outfit' || row.kind === 'reference-outfit') {
    add('character', row.characterId, null, 'owner');
    if (row.kind === 'reference-outfit') {
      add('outfit', row.id, row.characterId, 'outfitId');
      if (value.references !== undefined && !Array.isArray(value.references)) unknown.push(`${row.file}#${row.id}: reference perspectives unknown`);
      for (const reference of Array.isArray(value.references) ? value.references : []) {
        const id = object(reference) ? reference.id : undefined;
        add('perspective', id, null, 'references[].id');
        if (!validId(id)) unknown.push(`${row.file}#${row.id}: references[] contains unknown perspective id ${id}`);
      }
    }
  } else if (row.kind === 'reference-character') add('character', row.id, null, 'character-id');
  else if (row.kind === 'curation' || row.kind === 'retired') add('scene', row.id, null, 'scene-id');
  else if (row.kind === 'profile') {
    const ids = object(value.lora) ? value.lora.recommended_scene : undefined;
    if (ids !== undefined && !Array.isArray(ids)) unknown.push(`${row.file}#${row.id}: lora.recommended_scene unknown`);
    for (const id of Array.isArray(ids) ? ids : []) {
      add('scene', id, null, 'lora.recommended_scene');
      if (!validId(id)) unknown.push(`${row.file}#${row.id}: lora.recommended_scene contains unknown scene id ${id}`);
    }
  }
  return output;
}

function targetExists(index: SnapshotIndex, relation: ReturnType<typeof target>): boolean {
  if (relation.kind === 'character') return index.characterIds.has(relation.id);
  if (relation.kind === 'outfit') return index.outfitKeys.has(`${relation.characterId ?? ''}\0${relation.id}`);
  if (relation.kind === 'scene') return index.sceneIds.has(relation.id);
  if (relation.kind === 'perspective') return index.perspectiveIds.has(relation.id);
  return false;
}

function relationshipIssues(snapshots: Snapshots, { keys }: { keys?: ReadonlySet<string> } = {}) {
  const issues = [];
  const index = getSnapshotIndex(snapshots);
  const selected = (row: Row) => !keys || keys.has(row.key);
  const popular = snapshots.popular?.groups['popular:source'];
  const blueprints = snapshots.blueprints?.groups['blueprints:source'];
  if (popular?.complete) for (const character of popular.rows) {
    if (character.kind !== 'character') continue;
    const outfits = character.value.outfits;
    if (!Array.isArray(outfits) || !outfits.every(object)) continue;
    if (!selected(character) && !outfits.some(o => keys?.has(keyFor('outfit', o.id, character.id)))) continue;
    const complete = outfits.length && outfits.every((o) => typeof o.default === 'boolean' && typeof o.isDefault === 'boolean');
    if (outfits.some((o) => typeof o.default === 'boolean' && typeof o.isDefault === 'boolean' && o.default !== o.isDefault)
      || ['default', 'isDefault'].some((field) => outfits.filter((o) => o[field] === true).length > 1)
      || (complete && outfits.filter((o) => o.default).length !== 1)) {
      issues.push({ domain: 'popular', file: character.file, id: character.id, reason: 'default/isDefault flags do not identify one consistent outfit' });
    }
  }
  if (popular?.complete && blueprints?.complete) {
    const popularById = new Map<string, Row[]>();
    const outfitSetsByChar = new Map<string, Set<unknown>>();
    for (const r of popular.rows) {
      if (r.kind !== 'character') continue;
      let list = popularById.get(r.id);
      if (!list) { list = []; popularById.set(r.id, list); }
      list.push(r);
    }
    for (const [charId, list] of popularById) {
      if (list.length === 1 && Array.isArray(list[0].value.outfits)) {
        const set = new Set<unknown>();
        for (const o of list[0].value.outfits) if (object(o)) set.add(o.id);
        outfitSetsByChar.set(charId, set);
      }
    }
    for (const bp of blueprints.rows) {
      if (!selected(bp)) continue;
      const charId = typeof bp.value.characterId === 'string' ? bp.value.characterId : '';
      const candidates = popularById.get(charId) ?? [];
      if (!candidates.length) issues.push({ domain: 'blueprints', file: bp.file, id: bp.id, reason: 'dangling characterId' });
      else if (candidates.length === 1 && validId(bp.value.outfitId) && outfitSetsByChar.has(charId)
        && !outfitSetsByChar.get(charId)!.has(bp.value.outfitId)) {
        issues.push({ domain: 'blueprints', file: bp.file, id: bp.id, reason: `dangling outfitId ${bp.value.characterId}/${bp.value.outfitId}` });
      }
    }
  }
  const scenes = snapshots.scenes?.groups['scenes:source'];
  if (scenes?.complete) {
    const sceneIdSet = new Set(scenes.rows.map(scene => scene.id));
    for (const domain of ['curation', 'retired']) {
      const group = snapshots[domain]?.groups[`${domain}:source`];
      if (!group?.complete) continue;
      for (const row of group.rows) {
        if (!selected(row)) continue;
        const exists = sceneIdSet.has(row.id);
        if ((domain === 'curation' && !exists) || (domain === 'retired' && exists)) issues.push({ domain, file: row.file, id: row.id,
          reason: domain === 'curation' ? 'curation references absent scene' : 'retired ID is still active' });
      }
    }
  }
  const seen = new Set(issues.map(issue => `${issue.domain}|${issue.file}|${issue.id}|${issue.reason}`));
  for (const snapshot of Object.values(snapshots)) {
    if (!snapshot) continue;
    const group = snapshot.groups[`${snapshot.domain}:source`];
    if (!group?.complete) continue;
    for (const row of group.rows) {
      if (!selected(row) || snapshot.domain === 'retired') continue;
      for (const relation of relations(row, snapshots, [])) {
        if (targetExists(index, relation)) continue;
        const issue = { domain: snapshot.domain, file: row.file, id: row.id,
          reason: `dangling ${relation.kind} ${relation.characterId ? `${relation.characterId}/` : ''}${relation.id} via ${relation.via}` };
        const key = `${issue.domain}|${issue.file}|${issue.id}|${issue.reason}`;
        if (!seen.has(key)) { seen.add(key); issues.push(issue); }
      }
    }
  }
  return issues;
}

export { loadDomain, PRODUCTS, keyFor, relations, relationshipIssues, target };
