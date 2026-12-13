#!/usr/bin/env node

/**
 * 按参考标准生成 4 视角待审核候选；--output 必须显式指定隔离目录。
 *
 * 规范：
 * - 引擎：MiaoMiao Harem Anima v1.6（2026-09-06 由 v1.2 升级，用户指定；TeaCache 加速全开）
 * - 并发：3 并发任务池（安全稳定不爆显存）
 * - 尺寸：832 × 1216（兼顾出图速度与画面精细度）
 * - 断点：核验输入与图片哈希，恢复已知 job；明确失败才自动重试。
 * - 帮助/预览不写文件、不请求模型；候选不回填参考库、不自动审核。
 */

import { createRequire } from 'node:module';
import * as safety from '../lib/generation-candidates.ts';
const require = createRequire(import.meta.url);
const { endfieldAnimaBinding } = require('../../src/utils/loraCatalog.ts') as {
  endfieldAnimaBinding: (characterId: string | null | undefined, family?: string, modelId?: string) => { loraId: string; loraStrength: number } | null;
};
import type { GenerationOptions } from '../lib/generation-gateway.ts';
import type { CandidateOptions, CandidateTask } from '../lib/generation-candidates.ts';
import { readReferenceStandards, type ReferenceOutfit as Outfit, type ReferenceCharacter as Character,
  type ReferenceStandards as Standards } from '../lib/reference-store.ts';

type Options = CandidateOptions & { ids?: string; keys?: string };

import { PHOTO_VIEWS as PERSPECTIVE_CONFIGS, PHOTO_QUALITY, PHOTO_NEGATIVE } from '../../types/referencePortraitTemplates.ts';

function buildPrompt(char: Character, outfit: Outfit, persId: string) {
  const pConfig = PERSPECTIVE_CONFIGS[persId];
  const isNude = outfit.id === 'nsfw_nude' || outfit.name.includes('全裸') || outfit.name.includes('纯粹');

  let charTokens = Array.isArray(char.identityTokens) ? char.identityTokens.join(', ') : char.id;
  // 如果是全裸形态，剥离角色特征里可能自带的衣物 token
  if (isNude) {
    charTokens = charTokens.replace(/\b(witch_hat|cape|dress|uniform|blazer|skirt|shoes|boots|gloves|jacket|coat|hoodie|thighhighs|socks)\b/gi, '');
  }

  const outfitTokens = Array.isArray(outfit.tokens) && outfit.tokens.length > 0 ? outfit.tokens.join(', ') : '';
  const outfitProse = outfit.prose || '';

  const promptParts = [
    isNude ? "nude, completely naked, uncensored, full body bare, natural skin" : "",
    charTokens,
    outfitTokens,
    outfitProse,
    pConfig.suffix,
    PHOTO_QUALITY
  ].filter(Boolean);

  const negParts = [
    PHOTO_NEGATIVE,
    isNude ? "clothes, clothing, shirt, pants, dress, kimono, robe, towel, underwear, bra, panties, panties_pull, swimsuit, bikini, skirt, socks, footwear, shoes, fabric covering" : "",
    pConfig.negSuffix
  ].filter(Boolean);

  return {
    prompt: promptParts.join(', '),
    negative: negParts.join(', ')
  };
}

// 收集所有待渲染任务
function collectTasks(standards: Standards, opts: Options) {
  const tasks: CandidateTask[] = [];
  const only = opts.ids ? new Set(opts.ids.split(',').map(s => s.trim()).filter(Boolean)) : null;
  for (const char of standards.characters) {
    if (only && !only.has(char.id)) continue;
    for (const outfit of char.outfits) {
      for (const pers of standards.perspectives) {
        // 设计图三视图（ref_design_*）归 reference:design / render-design-sheets.js 专管：
        // 本脚本无其构图配置，混入只会逐任务三次空转失败（2026-09-06 修正）。
        if (!PERSPECTIVE_CONFIGS[pers.id]) continue;
        tasks.push({
          key: `reference:${char.id}:${outfit.id}:${pers.id}`,
          metadata: { batch: 'reference', engine: 'anima', characterId: char.id,
            charName: char.displayName, outfitId: outfit.id, outfitName: outfit.name,
            persId: pers.id, persName: pers.name,
            intendedReferencePath: `${char.id}/${outfit.id}/${pers.id}.png` },
          payload: () => buildPayload(char, outfit, pers.id, Math.floor(Math.random() * 1000000000) + 100000000)
        });
      }
    }
  }
  if (!opts.keys) return tasks;
  const selected = new Set(opts.keys.split(',').map(key => key.trim()).filter(Boolean));
  if (!selected.size || [...selected].some(key => !tasks.some(task => task.key === key))) throw new Error('Unknown reference candidate key');
  return tasks.filter(task => selected.has(task.key));
}

function buildPayload(char: Character, outfit: Outfit, persId: string, seed: number) {
  const { prompt, negative } = buildPrompt(char, outfit, persId);
  const modelId = 'anima-miaomiao-v1.6';
  const binding = char.id === 'nene'
    ? { character: 'nene', loraId: 'L_NENE_V21_ANIMA', loraStrength: 0.85 }
    : char.id === 'natsume'
      ? { character: 'natsume', loraId: 'L_NAT_V21_ANIMA', loraStrength: 0.85 }
      : endfieldAnimaBinding(char.id, 'anima', modelId);
  return {
    modelId,
    prompt,
    negative,
    width: 832,
    height: 1216,
    steps: 28,
    cfg: 4.5,
    teaCache: true,
    teaCacheThresh: 0.10,
    seed,
    ...(binding || {}),
  };
}

async function main(args: string[] = process.argv.slice(2), deps: GenerationOptions = {}) {
  const opts = safety.parseArgs(args, { ids: 'value', keys: 'value', force: 'flag' });
  if (opts.help) return safety.help(import.meta.filename, '[--ids=a,b,c] [--keys <reference keys>] [--force]');
  const input = safety.snapshot(opts.root, ['data/character-reference-standards.json']);
  const tasks = collectTasks(readReferenceStandards(input.data['data/character-reference-standards.json']), opts);
  return safety.runCandidates({ opts, script: import.meta.filename, tasks, sources: input.sources, maxAttempts: 5 }, deps);
}

export { main };
if (import.meta.main) safety.runCli(main);
