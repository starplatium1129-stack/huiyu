#!/usr/bin/env node
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * scripts/maintenance/render-showcase-gaps.js — 样张缺口补齐（showcase:fill-gaps）
 *
 * 只读活跃 manifest，缺口生成到 --output 待审核候选，人工审核后另行发布。
 * 装配层与生图台 UI 完全同参（usePopularPromptAssembly 对齐）：
 *   - resolveModelProfile 解析引擎模型 profile（quality_prefix / negative_prefix 契约）
 *   - compilePromptRecipe 统一解析蓝图导演默认值与无画师正负提示词
 *   - matureTokens 池（tags.json Mature 分类）与 UI 同源
 *   - TeaCache 加速（thresh 0.10）、按蓝图 recommendedSize 出图（画幅轴向契约）
 *   - 中断保留 job ID，重跑继续查询原任务；失败后先检查原因
 *   - --redo-mine: 只重出带旧版 gap-render 指纹的问题条目（provenance notes 指纹识别）
 *   - --keys: 精确选择蓝图，允许为已有样张生成独立候选
 *
 * 用法:
 *   node scripts/maintenance/render-showcase-gaps.js [--only <charId,charId>] [--concurrency <n>]
 *       --output <候选目录> [--gateway <url>] [--dry-run] [--redo-mine] [--manifest <源manifest>]
 */

import fs from 'fs';
import path from 'path';
import * as safety from '../lib/generation-candidates.ts';
import { object } from '../lib/content-history-reader.ts';
import type { GenerationOptions } from '../lib/generation-gateway.ts';
import type { CandidateOptions, CandidateTask } from '../lib/generation-candidates.ts';
import type { PopularCharacter, SceneBlueprint } from '../../src/utils/popularContent.ts';

type Options = CandidateOptions & { only?: string; keys?: string; 'redo-mine'?: boolean; manifest?: string };

const MODEL_ID = 'anima-miaomiao-v1.6';
const PROFILE_ID = 'anima_miaomiao_v16';
const ENGINE = 'anima';

function resolveManifest(opts: Options) {
  if (opts.manifest) return safety.noLinks(path.resolve(opts.manifest));
  const { resolveSceneShowcaseDir }: typeof import('../lib/content-contract-root.ts') = require('../lib/content-contract-root.ts');
  const workspace = opts.env.AI_WORKSPACE_ROOT || path.resolve(opts.root, '..', 'AI');
  const directory = resolveSceneShowcaseDir(opts.root, opts.env.SCENE_SHOWCASE_DIR, workspace);
  if (!directory) throw new Error('no source showcase manifest; supply --manifest explicitly');
  if (opts.env.SCENE_SHOWCASE_DIR) {
    const relative = path.relative(path.resolve(opts.env.SCENE_SHOWCASE_DIR), directory);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('configured SCENE_SHOWCASE_DIR unavailable; refusing fallback');
    }
  }
  return safety.noLinks(path.join(directory, 'manifest.json'));
}

function loadInputs(opts: Options) {
  const input = safety.snapshot(opts.root, ['data/popular-characters.json', 'data/scene-blueprints.json', 'data/presets.json', 'data/tags.json']);
  const manifestFile = resolveManifest(opts);
  const bytes = fs.readFileSync(manifestFile);
  const manifest: unknown = JSON.parse(bytes.toString('utf8'));
  if (!object(manifest) || !Array.isArray(manifest.entries)) throw new Error('source manifest must contain entries');
  const entries = manifest.entries.map((entry: unknown) => {
    if (!object(entry) || typeof entry.id !== 'string' || typeof entry.type !== 'string') throw new Error('Invalid source manifest entry');
    return entry;
  });
  input.sources.push({ path: manifestFile, bytes: bytes.length, sha256: safety.hash(bytes) });
  return { ...input, entries, manifestFile };
}

function collectTasks(opts: Options, input: ReturnType<typeof loadInputs>) {
  const popular: typeof import('../../src/utils/popularContent.ts') = require('../../src/utils/popularContent.ts');
  const { compilePromptRecipe }: typeof import('../../src/utils/promptRecipe.ts') = require('../../src/utils/promptRecipe.ts');
  const { parsePresetCatalog }: typeof import('../../src/utils/modelProfileDefaults.ts') = require('../../src/utils/modelProfileDefaults.ts');
  const { endfieldAnimaBinding } = require('../../src/utils/loraCatalog.ts') as {
    endfieldAnimaBinding: (character: string, family: string, model: string) =>
      { character: string; loraId: string; loraStrength: number } | null;
  };
  const characters = popular.parsePopularCharacters(input.data['data/popular-characters.json']);
  const blueprints = popular.parseSceneBlueprints(input.data['data/scene-blueprints.json']);
  const catalog = parsePresetCatalog(input.data['data/presets.json']);
  const profile = catalog.modelProfiles.find(item =>
    item.id === PROFILE_ID && item.model_id === MODEL_ID && item.engine === ENGINE);
  if (!profile) throw new Error(`找不到 ${MODEL_ID} 的模型 profile ${PROFILE_ID}，拒绝执行`);
  const tagsData = input.data['data/tags.json'];
  if (!Array.isArray(tagsData) || !tagsData.every(object)) throw new Error('tags.json must contain tag objects');
  const matureTokenSet = new Set<string>(tagsData.filter(t => t.cat === 'Mature').map(t => String(t.en).trim().toLowerCase().replace(/\s+/g, '_')));
  const have = new Set(input.entries.filter(e => e.type === 'popular').map(e => e.id));
  const only = opts.only ? opts.only.split(',').map(s => s.trim()).filter(Boolean) : null;
  const keys = opts.keys ? new Set(opts.keys.split(',').map(s => s.trim()).filter(Boolean)) : null;
  if (opts.keys && !keys?.size) throw new Error('--keys 需要至少一个 popular:角色:蓝图');
  /** 与 UI 一致的装配参数（usePopularPromptAssembly 对齐）。 */
  function buildPlan(character: PopularCharacter, bp: SceneBlueprint) {
    return compilePromptRecipe({
      kind: 'popular',
      character,
      outfit: character.outfits.find(o => o.id === bp.outfitId) || character.outfits[0],
      blueprint: bp,
      engine: ENGINE,
      profile,
      matureTokens: matureTokenSet,
      style: null,
    });
  }
  const tasks: CandidateTask[] = [];
  for (const character of characters) {
    if (only && !only.includes(character.id)) continue;
    const own = blueprints.filter(b => b.characterId === character.id);
    for (const bp of own) {
      const key = `popular:${character.id}:${bp.id}`;
      if (keys && !keys.has(key)) continue;
      const entryId = `pc_${character.id}_${bp.id}`;
      const existing = input.entries.find(e => e.id === entryId && e.type === 'popular');
      if (opts['redo-mine']) {
        // 原有指纹筛选只决定候选选择，不赋予覆盖或审核权限。
        const provenance = object(existing?.provenance) ? existing.provenance : {};
        const review = object(provenance.review) ? provenance.review : {};
        if (!existing || !/(?:gap-render|fill-gaps 批量补齐)/.test(String(review.notes || provenance.notes || ''))) continue;
      } else if (have.has(entryId) && !keys) continue;
      const [w, h] = String(bp.recommendedSize || '832x1216').split('x').map(Number);
      const plan = buildPlan(character, bp);
      const prompt = plan.prompt;
      const baseSeed = seedFor(entryId, 1);
      const binding = endfieldAnimaBinding(character.id, ENGINE, MODEL_ID);
      tasks.push({
        key,
        metadata: { batch: 'popular', engine: ENGINE, characterId: character.id,
          blueprintId: bp.id, blueprintTitle: bp.title,
          outfitId: (character.outfits.find(o => o.id === bp.outfitId) || character.outfits[0])?.id,
          title: `${character.displayName} / ${bp.title}`, story: bp.description || '', category: '热门角色',
          displayName: character.displayName, rating: bp.adult ? 'R18' : 'All', adult: !!bp.adult,
          ...(binding ? { loraId: binding.loraId, loraStrength: binding.loraStrength } : {}),
          intendedEntryId: entryId, sourceManifest: input.manifestFile },
        payload: attempt => ({
          modelId: MODEL_ID, prompt, negative: plan.negative,
          width: w || 832, height: h || 1216, steps: 30,
          cfg: 4.5, teaCache: true, teaCacheThresh: 0.10,
          seed: baseSeed + (attempt - 1) * 7919,
          ...(binding || {}),
        }),
      });
    }
  }
  if (keys && tasks.length !== keys.size) {
    const found = new Set(tasks.map(task => task.key));
    throw new Error(`未找到指定蓝图：${[...keys].filter(key => !found.has(key)).join(', ')}`);
  }
  return tasks;
}

function seedFor(entryId: string, attempt: number) {
  const hash = [...entryId].reduce((a, ch) => a + ch.charCodeAt(0) * 31, 0);
  return 70000000 + (hash + attempt * 7919) % 90000000;
}

async function main(args: string[] = process.argv.slice(2), deps: GenerationOptions = {}) {
  const opts = safety.parseArgs(args, { only: 'value', keys: 'value', 'redo-mine': 'flag', manifest: 'value' });
  if (opts.help) return safety.help(import.meta.filename, '[--only a,b] [--keys popular:角色:蓝图,...] [--redo-mine] [--manifest <source manifest>]');
  const input = loadInputs(opts);
  const tasks = collectTasks(opts, input);
  return safety.runCandidates({ opts, script: import.meta.filename, tasks, sources: input.sources, maxAttempts: 1,
    pollMs: 1500, timeoutMs: 300000, protectedPaths: [path.dirname(input.manifestFile)] }, deps);
}

if (import.meta.main) safety.runCli(main);
