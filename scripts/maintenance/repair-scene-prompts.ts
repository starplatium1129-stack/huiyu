#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { RepairCatalog, changedIds, compile, hash, object, protectedReason, referenceId, type Data, type Kind } from '../lib/scene-repair-content.ts';
import { RepairModel, validatePatch, type Diagnosis } from '../lib/scene-repair-model.ts';
import { RepairTags } from '../lib/scene-repair-tags.ts';
import { RepairSession, type Item } from '../lib/scene-repair-session.ts';
import { errorMessage } from '../lib/runtime-errors.ts';
import { tagKey } from '../../src/utils/animaPromptOrder.ts';
import { tokenize } from '../../src/utils/promptPrimitives.ts';
import * as gateway from '../lib/generation-gateway.ts';
import * as safety from '../lib/generation-candidates.ts';

function repairLocally(kind: Kind, source: Data, tags: RepairTags, controls: string[]): Diagnosis {
  const normalized = tags.normalize(kind, source, controls);
  const candidate = { ...source, ...normalized.patch }, issues = [...normalized.issues];
  const action = String(source.action || '');
  const feeding = (!source.compositionIntent || source.compositionIntent === 'single')
    && /喂食|喂饭|喂汤|\bfeeding\b/i.test(action)
    && /向前|递向|递送|喂你|喂给你|给前辈|towards? (?:the )?viewer|feeding (?:the )?viewer/i.test(action);
  if (feeding && /spoon|木勺|汤勺|勺子/i.test(`${source.action || ''} ${source.promptProse || ''}`)) {
    for (const field of kind === 'blueprint' ? ['promptTokens'] : ['prompt']) {
      const original = Array.isArray(candidate[field]) ? candidate[field] as string[] : tokenize(String(candidate[field] || ''));
      const next = original.flatMap(token => {
        if (tagKey(token) === 'tasting food') return [];
        if (tagKey(token) === 'offering food' && tags.has('feeding')) return ['feeding'];
        return [token];
      });
      if (hash(next) !== hash(original)) {
        candidate[field] = Array.isArray(candidate[field]) ? next : next.join(', ');
        issues.push({ field, evidence: String(source.action), reason: '当前动作明确为喂食，去掉自己尝味的同时动作，使用已有来源的喂食词' });
      }
    }
    const caption = String(candidate.animaCaption || '');
    const updated = caption.replace(/^\s*tasting soup from a wooden spoon\b/i, 'Offering a wooden spoon of soup toward the viewer');
    if (updated !== caption) {
      candidate.animaCaption = updated;
      issues.push({ field: 'animaCaption', evidence: caption, reason: '尾句与作者指定的递勺喂食动作对齐，保留其余光影和表情' });
    }
  }
  const patch = Object.fromEntries(Object.entries(candidate).filter(([field, value]) => hash(value) !== hash(source[field])));
  return { verdict: Object.keys(patch).length ? 'repair' : 'keep', patch, issues };
}
function protectControls(kind: Kind, source: Data, candidate: Data, controls: string[]) {
  const fields = kind === 'blueprint' ? ['promptTokens', 'nsfwTokens'] : ['prompt'];
  const all = (data: Data) => new Set(fields.flatMap(field => Array.isArray(data[field]) ? data[field] as string[] : tokenize(String(data[field] || ''))).map(tagKey));
  const before = all(source), after = all(candidate);
  for (const control of controls.map(tagKey)) if (before.has(control) && !after.has(control))
    throw new Error(`候选丢失原有的精确控制词 ${control}`);
  for (const count of [...before].filter(token => /^(?:\d+\+?(?:girls?|boys?|others?|people)|solo|no humans|break)$/.test(token)))
    if (!after.has(count)) throw new Error(`候选改变了原有的人数或分区 ${count}`);
}
const comparableRecord = (value: Data) => hash({ ...value, revision: 0, updatedAt: null });
function atomicJsonWrite(file: string, value: unknown) {
  safety.noLinks(file);
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); fs.renameSync(temp, file);
}
async function exportSelection(catalog: RepairCatalog, selected: string[], items: Map<string, Item>, output: string) {
  const isolated = path.join(output, `snapshot-${randomUUID()}`);
  await catalog.call('export', ['--out', isolated, ...selected.flatMap(slot => ['--record', slot])]);
  const snapshot: unknown = JSON.parse(fs.readFileSync(path.join(isolated, 'manifest.json'), 'utf8'));
  if (!object(snapshot) || !Array.isArray(snapshot.files)) throw new Error('定向导出清单无效');
  const directory = path.join(catalog.root, 'data/catalog'), published: string[] = [], paths: string[] = [];
  for (const relative of snapshot.files) {
    catalog.signal.throwIfAborted();
    if (typeof relative !== 'string' || !/^(blueprint|scene)\/[a-z0-9_-]+-[a-f0-9]{12}\.json$/i.test(relative)) throw new Error('定向导出路径无效');
    const incoming: unknown = JSON.parse(fs.readFileSync(path.join(isolated, relative), 'utf8'));
    if (!object(incoming)) throw new Error('定向导出记录无效');
    const slot = `${incoming.kind}:${incoming.id}`, item = items.get(slot);
    if (!item || !selected.includes(slot) || hash(incoming.data) !== hash(item.rounds.at(-1)!.data))
      throw new Error('内容库在导出期间发生变化，保留项目快照');
    const target = safety.noLinks(path.join(directory, relative));
    const before = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
    if (before) {
      const previous: unknown = JSON.parse(before.toString('utf8'));
      if (!object(previous) || ![comparableRecord(item.original.record as unknown as Data), comparableRecord(incoming)].includes(comparableRecord(previous))) {
        console.error(`[导出待补] ${slot}：项目文件有独立修改，已保留`); continue;
      }
      if (comparableRecord(previous) !== comparableRecord(incoming)) incoming.revision = Math.max(Number(incoming.revision), Number(previous.revision) + 1);
      else { published.push(slot); paths.push(relative); continue; }
    }
    if (before && !fs.readFileSync(target).equals(before) || !before && fs.existsSync(target)) {
      console.error(`[导出待补] ${slot}：项目文件刚被其他会话修改，已保留`); continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true }); atomicJsonWrite(target, incoming);
    published.push(slot); paths.push(relative);
  }
  const manifestFile = safety.noLinks(path.join(directory, 'manifest.json')), bytes = fs.readFileSync(manifestFile);
  const manifest: unknown = JSON.parse(bytes.toString('utf8'));
  if (!object(manifest) || !Array.isArray(manifest.files) || !manifest.files.every(file => typeof file === 'string')) throw new Error('项目快照清单无效');
  const merged = [...new Set([...manifest.files as string[], ...paths])].sort();
  if (hash(merged) !== hash(manifest.files)) {
    if (!fs.readFileSync(manifestFile).equals(bytes)) throw new Error('清单发生并发修改，已保留；下次自动补导出');
    atomicJsonWrite(manifestFile, { ...manifest, files: merged });
  }
  return published;
}

const root = path.resolve(import.meta.dirname, '../..');
const help = `content:autofix [--changed | --ids <ID,...> | --character <ID> | --all]
  [--kind blueprint|scene] [--runtime-root runtime] [--output runtime/scene-repair/automatic]
  [--model anima-miaomiao-v1.6] [--reviewer <模型>] [--concurrency 1-8] [--limit <数量>]
  [--apply] [--dry-run] [--no-model] [--online-tags] [--render] [--gateway <URL>]
默认检查 Git 改动所指向的权威库记录；本地来源词库优先，确定规则先修，模型可用时只调用一次。
--apply：自动批量预览、写回内容库并合批定向导出，不要求先出图、不逐条确认。
--online-tags：按批补查 D/G 词条，2.5 秒超时、失败熔断；未核实词保留，不妨碍确定修正。
--render：可选同种子出图复审；服务离线、失败或画面问题记入断点，批次继续；不冒称视觉通过。
--no-model：仅执行确定的本地修正。--dry-run：只读上下文与编译，无写入、无模型或外站请求。
默认 4 路处理，共享角色上下文与来源缓存；同一 output 自动复用逐条断点，已完成项不重复修改。
定稿、优质参考和已保存成片配方跳过。Ctrl+C 停止并请求取消当前出图任务。
示例：npm run wf -- content:autofix --changed --apply`;

function options() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, ids: { type: 'string' }, changed: { type: 'boolean' }, all: { type: 'boolean' },
    character: { type: 'string' }, kind: { type: 'string', default: 'blueprint' }, 'runtime-root': { type: 'string', default: 'runtime' },
    output: { type: 'string' }, model: { type: 'string', default: 'anima-miaomiao-v1.6' }, reviewer: { type: 'string' },
    concurrency: { type: 'string', default: '4' }, limit: { type: 'string' }, gateway: { type: 'string' },
    'dry-run': { type: 'boolean' }, 'no-model': { type: 'boolean' }, 'online-tags': { type: 'boolean' }, render: { type: 'boolean' }, apply: { type: 'boolean' },
  } });
  if (values.help) return null;
  if (values.kind !== 'blueprint' && values.kind !== 'scene') throw new Error('--kind 仅支持 blueprint 或 scene');
  const selections = [values.ids !== undefined, !!values.changed, !!values.all, values.character !== undefined].filter(Boolean).length;
  if (selections > 1) throw new Error('范围只选一个：--ids、--changed、--character 或 --all');
  if (!selections) values.changed = true;
  if (values.apply && values['dry-run']) throw new Error('--apply 不能与 --dry-run 同用');
  const concurrency = Number(values.concurrency), limit = Number(values.limit ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('并发为 1–8，limit 为正整数');
  const runtime = path.resolve(root, values['runtime-root']);
  return { ...values, kind: values.kind as Kind, runtime, concurrency, limit, model: values.model!, gateway: gateway.gatewayUrl(values.gateway),
    output: path.resolve(values.output || path.join(runtime, 'scene-repair/automatic')) };
}
type Options = NonNullable<ReturnType<typeof options>>;
const sourceHash = (ctx: Item['original']) => hash({ record: ctx.record, dependencies: ctx.dependencies });
const delta = (before: Data, after: Data) => Object.fromEntries(Object.entries(after).filter(([field, value]) => hash(value) !== hash(before[field])));
const candidate = (item: Item) => item.rounds.at(-1)!;

async function main(signal: AbortSignal) {
  const opts = options();
  if (!opts) { console.log(help); return; }
  const started = Date.now(), catalog = new RepairCatalog(root, opts.runtime, signal);
  const ids = [...new Set(opts.ids !== undefined ? opts.ids.split(',').map(id => id.trim()).filter(Boolean)
    : opts.changed ? changedIds(root, opts.kind) : await catalog.select(opts.kind, opts.character))].slice(0, opts.limit);
  if (!ids.length) { console.log('没有待处理记录。'); return; }
  if (opts['dry-run']) {
    for (const id of ids) {
      const ctx = await catalog.context(opts.kind, id), reason = protectedReason(ctx);
      const plan = reason ? undefined : compile(ctx, ctx.record.data, root, opts.model);
      console.log(`${id}: ${reason ? `跳过（${reason}）` : `可检查，编译 ${plan!.payload.width}x${plan!.payload.height}`}`);
    }
    return;
  }
  const session = new RepairSession(opts.output, opts.runtime, { version: 2, root, runtime: opts.runtime, kind: opts.kind,
    model: opts.model, reviewer: opts.reviewer || process.env.VISION_MODEL || 'gemini-3.7-flash-high', render: !!opts.render, gateway: opts.gateway,
    online: !!opts['online-tags'], policy: hash(['content', 'local', 'tags', 'model'].map(name =>
      fs.readFileSync(path.join(root, `scripts/lib/scene-repair-${name}.ts`), 'utf8'))) });
  try {
    const tagsRecord = await catalog.read<unknown[]>('document', 'tags');
    let cache: unknown;
    try { cache = JSON.parse(fs.readFileSync(path.join(opts.output, 'tag-cache.json'), 'utf8')); } catch { /* New local cache. */ }
    const tags = new RepairTags(tagsRecord.data, signal, (label, value) => session.raw(label, value), !!opts['online-tags'], cache);
    const model = new RepairModel(opts.reviewer, signal, (label, value) => session.raw(label, value));
    const modelAvailable = !opts['no-model'] && await model.available();
    let reference: Data | undefined;
    if (modelAvailable) {
      try { reference = (await catalog.read('blueprint', referenceId)).data; } catch { /* Reference is optional. */ }
    }
    console.log(`处理 ${ids.length} 条，${opts.concurrency} 路；${modelAvailable ? '按需单次模型纠正' : '本地快速纠正，模型步骤待补'}；${opts['online-tags'] ? '可选批量联网' : '使用本地 D/G 来源词库'}`);
    const prepared = new Map<string, Item>(), exports = new Map<string, Item>();
    let cursor = 0, kept = 0, deferred = 0;
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, ids.length) }, async () => {
      while (cursor < ids.length) {
        signal.throwIfAborted();
        const id = ids[cursor++], slot = `${opts.kind}:${id}`;
        try {
          const ctx = await catalog.context(opts.kind, id), reason = protectedReason(ctx);
          if (reason) { kept++; console.log(`[跳过] ${id}：${reason}`); continue; }
          let previous = session.get(slot);
          if (previous?.applying && ctx.record.revision === previous.applying.expectedRevision + 1 && hash(ctx.record.data) === previous.applying.dataHash) {
            previous.appliedRevision = ctx.record.revision; previous.status = 'applied'; session.save(slot);
          }
          if (previous?.appliedRevision === ctx.record.revision && hash(candidate(previous).data) === hash(ctx.record.data)) {
            if (!previous.exported) exports.set(slot, previous);
            if (opts.render && !candidate(previous).visual) await supplementVisual(previous, slot, opts, session, model, signal);
            if (previous.semantic || !modelAvailable) { kept++; console.log(`[复用] ${id}：修正已应用`); continue; }
            previous = undefined;
          }
          const fingerprint = sourceHash(ctx), baseline = compile(ctx, ctx.record.data, root, opts.model);
          if (previous?.sourceHash === fingerprint && hash(previous.baseline) === hash(baseline)
            && (previous.semantic || !modelAvailable)) {
            if (opts.render && previous.rounds.length && !candidate(previous).visual)
              await supplementVisual(previous, slot, opts, session, model, signal);
            if (previous.rounds.length && !previous.appliedRevision) prepared.set(slot, previous);
            else kept++;
            console.log(`[复用] ${id}：已有断点`); continue;
          }
          const originalTags = await tags.scan(opts.kind, ctx.record.data, baseline);
          const local = repairLocally(opts.kind, ctx.record.data, tags, baseline.protectedTags);
          let data = { ...ctx.record.data, ...local.patch }, diagnosis = local, semantic = false;
          const notes: string[] = [];
          if (modelAvailable && await model.available() && (local.verdict === 'repair' || originalTags.bad.length)) {
            try {
              const localPlan = compile(ctx, data, root, opts.model);
              const outfitId = String(ctx.record.data.outfitId || '');
              const dependencies = ctx.dependencies.filter(dep => dep.kind !== 'outfit' || !outfitId || dep.id.endsWith(`/${outfitId}`));
              const answer = await model.diagnose(`${id}-diagnose`, opts.kind, data, {
                originalIntent: ctx.record.data, current: data, compiled: localPlan, characterAndOutfits: dependencies,
                unresolved: originalTags.bad, allowedTags: tags.vocabulary(originalTags.bad.map(tag => tag.token)), qualityReference: reference,
                instruction: '只修明确冲突。优先使用已核实词表的等义标签；未知词查不到不等于自创，不能猜删。细节关系保留在自然语言。',
              });
              semantic = true;
              if (answer.verdict === 'repair') {
                const proposed = { ...data, ...answer.patch };
                protectControls(opts.kind, ctx.record.data, proposed, baseline.protectedTags);
                const plan = compile(ctx, proposed, root, opts.model), scan = await tags.scan(opts.kind, proposed, plan);
                const existing = new Set(originalTags.bad.map(tag => tagKey(tag.token)));
                if (scan.bad.some(tag => !existing.has(tagKey(tag.token)))) notes.push('模型引入未核实词，已舍弃该建议并保留本地修正');
                else { data = proposed; diagnosis = { verdict: 'repair', patch: delta(ctx.record.data, data), issues: [...local.issues, ...answer.issues] }; }
              } else if (answer.verdict === 'uncertain') notes.push('语义不确定，保留本地确定修正');
            } catch (error) { signal.throwIfAborted(); notes.push(`模型步骤待补：${errorMessage(error)}`); }
          } else if (!modelAvailable) notes.push('模型不可用，已执行本地确定修正');
          protectControls(opts.kind, ctx.record.data, data, baseline.protectedTags);
          const patch = validatePatch(opts.kind, ctx.record.data, delta(ctx.record.data, data));
          const plan = compile(ctx, data, root, opts.model), scan = await tags.scan(opts.kind, data, plan);
          if (scan.bad.length) notes.push(`${scan.bad.length} 个词未核实，原样保留，后续补查`);
          const item: Item = { sourceHash: fingerprint, original: ctx, baseline, tags: originalTags, rounds: [],
            status: Object.keys(patch).length ? 'prepared' : 'kept', semantic, notes };
          if (Object.keys(patch).length) item.rounds.push({ data, compiled: plan, diagnosis, tags: scan });
          session.set(slot, item);
          if (item.rounds.length) {
            if (opts.render) await supplementVisual(item, slot, opts, session, model, signal);
            prepared.set(slot, item);
            console.log(`[已纠正] ${id}：${Object.keys(patch).join(', ')}${notes.length ? '；部分补充步骤待办' : ''}`);
          } else { kept++; console.log(`[保持] ${id}${scan.bad.length ? '；未知词保留' : ''}`); }
        } catch (error) { signal.throwIfAborted(); deferred++; console.error(`[稍后处理] ${id}：${errorMessage(error)}`); }
      }
    }));
    session.write('tag-cache.json', tags.snapshot());
    if (opts.apply && prepared.size) {
      catalog.invalidate();
      const fresh: Array<[string, Item]> = [];
      for (const [slot, item] of prepared) {
        try {
          const current = await catalog.context(opts.kind, item.original.record.id);
          if (protectedReason(current) || sourceHash(current) !== item.sourceHash
            || hash(compile(current, candidate(item).data, root, opts.model)) !== hash(candidate(item).compiled))
            throw new Error('内容或关联资料已变化，本条留到下次，不覆盖新修改');
          fresh.push([slot, item]);
        } catch (error) { signal.throwIfAborted(); deferred++; console.error(`[稍后处理] ${slot}：${errorMessage(error)}`); }
      }
      for (let offset = 0; offset < fresh.length; offset += 25)
        await applyBatch(fresh.slice(offset, offset + 25), opts, catalog, session, exports);
    }
    if (opts.apply && exports.size) {
      let selected: string[] = [], length = 0;
      const flush = async () => {
        if (!selected.length) return;
        try {
          const published = await exportSelection(catalog, selected, exports, opts.output);
          for (const slot of published) { const item = exports.get(slot)!; item.exported = true; session.save(slot); }
        } catch (error) { signal.throwIfAborted(); console.error(`[导出待补] 内容库已修正：${errorMessage(error)}`); }
        selected = []; length = 0;
      };
      for (const slot of exports.keys()) {
        if (length + slot.length > 16000) await flush();
        selected.push(slot); length += slot.length + 12;
      }
      await flush();
    }
    console.log(`完成：${opts.apply ? `${exports.size} 条已写回` : `${prepared.size} 条候选`}，${kept} 条保持，${deferred} 条稍后处理；用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒。`);
  } finally { session.close(); }
}

async function supplementVisual(item: Item, slot: string, opts: Options, session: RepairSession, model: RepairModel, signal: AbortSignal) {
  try {
    if (!await model.available()) throw new Error('视觉模型不可用');
    const response = await fetch(`${opts.gateway}/api/anima/status`, { signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
    const status: unknown = await response.json();
    if (!response.ok || !object(status) || status.online !== true) throw new Error('出图服务未就绪');
    const before = await session.render(item, item.baseline, slot, 0, opts.gateway, signal);
    const after = await session.render(candidate(item), candidate(item).compiled, slot, 1, opts.gateway, signal);
    candidate(item).visual = await model.visual(`${slot}-visual`, { original: item.original.record.data, candidate: candidate(item).data }, [before, after]);
    item.notes.push(`补充视觉结论：${candidate(item).visual!.verdict}`);
    console.log(`[画面复审] ${slot}：${candidate(item).visual!.verdict}`);
  } catch (error) { signal.throwIfAborted(); item.notes.push(`出图复审待补：${errorMessage(error)}`); }
  item.notes = [...new Set(item.notes)];
  session.save(slot);
}

async function applyBatch(batch: Array<[string, Item]>, opts: Options, catalog: RepairCatalog, session: RepairSession, exports: Map<string, Item>): Promise<void> {
  if (!batch.length) return;
  const changes = batch.map(([, item]) => ({ kind: opts.kind, id: item.original.record.id, expectedRevision: item.original.record.revision,
    patch: validatePatch(opts.kind, item.original.record.data, delta(item.original.record.data, candidate(item).data)) }));
  const file = `patch-${hash(changes).slice(0, 24)}.json`;
  session.write(file, { changes });
  try {
    await catalog.call('patch', ['--file', path.join(opts.output, file)]);
    for (const [slot, item] of batch) {
      item.applying = { expectedRevision: item.original.record.revision, dataHash: hash(candidate(item).data) }; session.save(slot);
    }
    const receipt = await catalog.call('patch', ['--file', path.join(opts.output, file), '--apply']);
    session.raw('patch-applied', receipt);
  } catch (error) {
    catalog.signal.throwIfAborted();
    // Split only a failed transaction, so one conflict cannot hold up the other records.
    const remaining: Array<[string, Item]> = [];
    for (const [slot, item] of batch) {
      try {
        const saved = await catalog.read(opts.kind, item.original.record.id);
        if (item.applying && saved.revision === item.applying.expectedRevision + 1 && hash(saved.data) === item.applying.dataHash) {
          item.appliedRevision = saved.revision; item.status = 'applied'; exports.set(slot, item); session.save(slot);
        } else remaining.push([slot, item]);
      } catch { catalog.signal.throwIfAborted(); remaining.push([slot, item]); }
    }
    if (remaining.length > 1) {
      const middle = Math.ceil(remaining.length / 2);
      await applyBatch(remaining.slice(0, middle), opts, catalog, session, exports);
      await applyBatch(remaining.slice(middle), opts, catalog, session, exports);
    } else if (remaining.length) console.error(`[稍后处理] ${remaining[0][0]}：${errorMessage(error)}`);
    return;
  }
  for (const [slot, item] of batch) {
    try {
      const saved = await catalog.read(opts.kind, item.original.record.id);
      if (hash(saved.data) !== hash(candidate(item).data)) throw new Error('写回内容与候选不一致');
      item.appliedRevision = saved.revision; item.status = 'applied'; exports.set(slot, item); session.save(slot);
    } catch (error) { catalog.signal.throwIfAborted(); console.error(`[写回核对待补] ${slot}：${errorMessage(error)}`); }
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('用户取消'));
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  void main(controller.signal).catch(error => { console.error(errorMessage(error)); process.exitCode = controller.signal.aborted ? 130 : 1; })
    .finally(() => { process.off('SIGINT', cancel); process.off('SIGTERM', cancel); });
}
