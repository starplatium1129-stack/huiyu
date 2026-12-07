import { normalizeKey } from '../../src/utils/promptPrimitives.ts';

/**
 * Catalog pose contracts for sceneTags and thin Anima captions.
 *
 * Pose families mirror promptDiagnostics POSE_GROUPS (exact tokens). A blueprint
 * token or tag also hits a family when its normalized key starts with that token
 * plus an underscore, so phrases such as "kneeling in garden" count.
 * Seiza and kneeling may name the same tea-ceremony kneel; that pair is not a
 * disagreement. Generic sitting versus kneeling still is.
 *
 * Thin Anima captions are at most THIN_ANIMA_CAPTION_CHARS. The gap after the
 * current short cluster is the next caption at 157 characters. A thin caption
 * fails when it drops at least two strong pose categories that promptTokens and
 * nsfwTokens still carry, or when it stacks two or more open-leg synonyms
 * without stating a pose.
 */

const POSE_FAMILIES: ReadonlyArray<{ name: string; tokens: readonly string[] }> = [
  { name: '站姿', tokens: ['standing', 'standing_up', 'standing_split'] },
  { name: '坐姿', tokens: ['sitting', 'sitting_on_chair', 'sitting_on_bed', 'sitting_on_floor', 'sitting_on_ground', 'seiza', 'lotus_position', 'cross-legged'] },
  { name: '躺姿', tokens: ['lying', 'lying_on_back', 'lying_on_side', 'lying_on_stomach'] },
  { name: '跪姿', tokens: ['kneeling', 'all_fours'] },
  { name: '蹲姿', tokens: ['squatting'] },
];

const POSE_TOKEN_ORDER = POSE_FAMILIES
  .flatMap(family => family.tokens.map(token => ({ name: family.name, token, key: normalizeKey(token) })))
  .sort((a, b) => b.key.length - a.key.length);

export const THIN_ANIMA_CAPTION_CHARS = 120;

/** Another change already owns this blueprint. The diagnostic still flags it. */
export const THIN_CAPTION_EXEMPT_IDS = ['rossy_arknights_r18_bunk_spread_grease_stain'] as const;

export interface BlueprintPoseSource {
  id?: unknown
  sceneTags?: unknown
  promptTokens?: unknown
  nsfwTokens?: unknown
  animaCaption?: unknown
}

interface PoseHit {
  raw: string
  family: string
  seiza: boolean
  kneel: boolean
}

const STRONG_POSE_CATEGORIES = [
  { id: 'on_back', token: /^(?:on_back|lying_on_back|lying_on_side|lying_on_stomach)$/ },
  { id: 'open_leg', token: /^(?:spread_legs|knees_up|knees_apart)$/ },
  { id: 'stretching', token: /^stretching$/ },
  { id: 'overhead', token: /^(?:overhead|from_above|high_angle)$/ },
] as const;

type StrongPoseCategory = (typeof STRONG_POSE_CATEGORIES)[number]['id'];

const SUPINE_CAPTION_RE = /\b(?:on (?:her |his |their )?back|lying on (?:her |his |their )?(?:back|side|stomach)|lies on (?:her |his |their )?back|lies back|lying back|lying sideways|lies sideways|supine|prone|on (?:her |his |their )?(?:side|stomach)|face-up|face up)\b/i;
const OPEN_LEG_CAPTION_RE = /\b(?:spread(?:ing)? (?:her |his |their )?(?:legs|thighs)|legs (?:spread|apart|parted)|legs rest apart|parted (?:legs|thighs)|knees (?:up|raised|apart|spread)|raised knees|knees (?:draw|drawn) toward|knees toward (?:her |his |their )?chest)\b/i;
const STRETCH_CAPTION_RE = /\bstretch(?:es|ed|ing)?\b/i;
const OVERHEAD_CAPTION_RE = /\b(?:overhead|from above|high angle|high-angle|viewed from above|seen from above|looking down|above her|top-down|top down)\b/i;
const STATED_POSE_RE = /\b(?:on (?:her |his |their )?back|lies back|lying back|lying|lies|supine|sitting|sits|seated|seiza|kneeling|kneels|standing|stands|reclining|reclines)\b/i;

const OPEN_LEG_SYNONYM_GROUPS: ReadonlyArray<RegExp> = [
  /\bspread(?:ing)? (?:her |his |their )?(?:legs|thighs)\b/i,
  /\b(?:knees (?:up|raised)|raised knees)\b/i,
  /\bknees apart\b/i,
  /\b(?:legs (?:spread|apart|parted)|legs rest apart|parted (?:legs|thighs))\b/i,
];

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function poseHit(raw: string): PoseHit | null {
  const key = normalizeKey(raw);
  const matched = POSE_TOKEN_ORDER.find(entry => key === entry.key || key.startsWith(`${entry.key}_`));
  if (!matched) return null;
  const seiza = key === 'seiza' || key.startsWith('seiza_') || key.endsWith('_seiza') || key.includes('_seiza_');
  return { raw, family: matched.name, seiza, kneel: matched.name === '跪姿' };
}

function poseHits(values: readonly string[]): PoseHit[] {
  return values.map(poseHit).filter((hit): hit is PoseHit => hit !== null);
}

function familySatisfied(tag: PoseHit, tokens: readonly PoseHit[]): boolean {
  if (tokens.some(token => token.family === tag.family)) return true;
  const tokenSeiza = tokens.some(token => token.seiza);
  const tokenKneel = tokens.some(token => token.kneel);
  if (tag.seiza && tokenKneel) return true;
  if (tag.kneel && tokenSeiza) return true;
  return false;
}

export function sceneTagPoseIssues(blueprint: BlueprintPoseSource): string[] {
  const id = String(blueprint.id ?? '');
  const tokens = poseHits([...textList(blueprint.promptTokens), ...textList(blueprint.nsfwTokens)]);
  if (!tokens.length) return [];
  const tokenFamilies = [...new Set(tokens.map(token => token.family))];
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const tag of poseHits(textList(blueprint.sceneTags))) {
    if (seen.has(tag.family) || familySatisfied(tag, tokens)) continue;
    seen.add(tag.family);
    issues.push(`${id}: sceneTags 姿势「${tag.family}」（${tag.raw}）不是 promptTokens/nsfwTokens 已写出的姿势族（${tokenFamilies.join('、')}）`);
  }
  return issues;
}

function carriedStrongPoses(tokens: readonly string[]): Map<StrongPoseCategory, string[]> {
  const carried = new Map<StrongPoseCategory, string[]>();
  for (const raw of tokens) {
    const key = normalizeKey(raw);
    for (const category of STRONG_POSE_CATEGORIES) {
      if (!category.token.test(key)) continue;
      const list = carried.get(category.id) ?? [];
      list.push(raw);
      carried.set(category.id, list);
    }
  }
  return carried;
}

function coveredStrongPoses(caption: string): Set<StrongPoseCategory> {
  const covered = new Set<StrongPoseCategory>();
  if (SUPINE_CAPTION_RE.test(caption)) covered.add('on_back');
  if (OPEN_LEG_CAPTION_RE.test(caption)) covered.add('open_leg');
  if (STRETCH_CAPTION_RE.test(caption)) covered.add('stretching');
  if (OVERHEAD_CAPTION_RE.test(caption)) covered.add('overhead');
  return covered;
}

export function openLegSynonymGroups(caption: string): number {
  return OPEN_LEG_SYNONYM_GROUPS.filter(pattern => pattern.test(caption)).length;
}

export function thinAnimaCaptionIssues(blueprint: BlueprintPoseSource): string[] {
  const caption = typeof blueprint.animaCaption === 'string' ? blueprint.animaCaption.trim() : '';
  if (!caption || caption.length > THIN_ANIMA_CAPTION_CHARS) return [];
  const id = String(blueprint.id ?? '');
  const issues: string[] = [];
  const carried = carriedStrongPoses([...textList(blueprint.promptTokens), ...textList(blueprint.nsfwTokens)]);
  const covered = coveredStrongPoses(caption);
  const omitted = [...carried.keys()].filter(category => !covered.has(category));
  if (carried.size >= 2 && omitted.length >= 2) {
    const evidence = omitted.map(category => `${category}:${(carried.get(category) ?? []).join('/')}`).join(', ');
    issues.push(`${id}: animaCaption 只有 ${caption.length} 个字符，漏掉词条中至少两类强姿势（${evidence}）`);
  }
  const synonyms = openLegSynonymGroups(caption);
  if (synonyms >= 2 && !STATED_POSE_RE.test(caption)) {
    issues.push(`${id}: animaCaption 堆叠 ${synonyms} 个开腿近义词，却没有写明主体姿势`);
  }
  return issues;
}

export function catalogBlueprintPoseIssues(blueprints: readonly BlueprintPoseSource[]): string[] {
  const exempt = new Set<string>(THIN_CAPTION_EXEMPT_IDS);
  const issues: string[] = [];
  for (const blueprint of blueprints) {
    issues.push(...sceneTagPoseIssues(blueprint));
    if (exempt.has(String(blueprint.id ?? ''))) continue;
    issues.push(...thinAnimaCaptionIssues(blueprint));
  }
  return issues;
}

export { POSE_FAMILIES };
