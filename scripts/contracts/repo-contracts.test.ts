import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

import { boundaryViolation } from '../lib/module-boundaries.mts';
import * as catalogSnapshot from '../lib/catalog-snapshot.ts';
import {
  checkDocCommandContracts,
  checkHtmlPlaceholderLinks,
  checkReleaseIndexParity,
} from '../maintenance/check-doc-links.ts';
import {
  checkArchiveIconHygiene,
  checkCssContracts,
  checkDesignTokenParity,
  checkLazyRoutes,
  checkNativeControls,
  checkTailwindTemplateHygiene,
  collectUiContractViolations,
} from '../maintenance/lint-ui-contracts.ts';
import { compilePromptRecipe } from '../../src/utils/promptRecipe.ts';
import { analyzeParts, formatNightSceneDaylight, mutualGroupWithCategory, nightSceneDaylightHits } from '../../src/utils/promptDiagnostics.ts';
import {
  POSE_FAMILIES,
  THIN_ANIMA_CAPTION_CHARS,
  THIN_CAPTION_EXEMPT_IDS,
  catalogBlueprintPoseIssues,
  openLegSynonymGroups,
  sceneTagPoseIssues,
  thinAnimaCaptionIssues,
} from '../lib/blueprint-pose-contracts.ts';
import { MOSS_NEGATIVE } from '../../src/utils/mossPrompt.ts';
import type { ModelProfile } from '../../src/utils/promptPolicy.ts';
import type { PopularCharacter, PopularOutfit } from '../../src/types/character.ts';
import type { SceneBlueprint } from '../../src/types/scene.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

function uiFixture(t: test.TestContext) {
  const parent = path.join(ROOT, 'runtime/tmp/ui-contracts');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'fixture-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    write(file: string, text: string) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    },
  };
}

function loadPresetProfile(modelId: string): ModelProfile {
  const presets = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/presets.json'), 'utf8')) as {
    model_profiles: ModelProfile[];
  };
  const found = presets.model_profiles.find(p => p.model_id === modelId || p.id === modelId);
  assert.ok(found, `Missing preset profile ${modelId}`);
  return found;
}

const SAMPLE_CHARACTER: PopularCharacter = {
  id: 'test_char',
  name: '测试角色',
  nameEn: 'Test Char',
  work: 'Test Series',
  workEn: 'Test Series',
  characterTokens: ['frieren'],
  copyrightTokens: ['sousou no frieren'],
  exactTokens: [],
  aliases: [],
  identityTokens: ['1girl', 'solo', 'frieren', 'white hair', 'green eyes', 'pointy ears'],
  identityProse: 'Frieren is a petite elf mage with long white hair and green eyes.',
  outfits: [],
} as unknown as PopularCharacter;

const SAMPLE_OUTFIT: PopularOutfit = {
  id: 'default_coat',
  name: '白色法袍',
  default: true,
  tokens: ['white jacket', 'striped shirt', 'white skirt', 'black tights', 'brown boots'],
  prose: 'wearing a white mage jacket over a striped shirt, white skirt, black tights, and brown boots',
} as unknown as PopularOutfit;

test('module-boundaries enforces layer, PhotoSwipe, storage, and tools isolation', () => {
  assert.ok(boundaryViolation('/repo/src/views/GalleryView.vue', 'photoswipe'));
  assert.equal(boundaryViolation('/repo/src/components/gallery/PhotoSwipeStage.vue', 'photoswipe'), null);

  assert.ok(boundaryViolation('/repo/src/application/artwork/save.ts', 'vue'));
  assert.ok(boundaryViolation('/repo/src/application/artwork/save.ts', '@/stores/promptHistoryStore'));
  assert.ok(boundaryViolation('/repo/src/application/artwork/save.ts', '@/platform/desktop/runtime'));
  assert.ok(boundaryViolation('/repo/src/application/artwork/save.ts', 'node:fs'));

  assert.ok(boundaryViolation('/repo/src/storage/requestDraft.ts', '@/views/HomeView.vue'));
  assert.ok(boundaryViolation('/repo/src/storage/requestDraft.ts', '@/stores/promptBuilderStore'));

  assert.ok(boundaryViolation('/repo/src/stores/promptBuilderStore.ts', '@/storage/requestDraft'));
  assert.equal(boundaryViolation('/repo/src/stores/promptBuilderStore.ts', '@/storage/requestDraft', true), null);

  assert.ok(boundaryViolation('/repo/tools/cli-anything-huiyu/cli.mjs', '../../src/utils/promptRecipe.ts'));
  assert.ok(boundaryViolation('/repo/tools/muse-relay/index.ts', '@/types/prompt'));
  assert.equal(boundaryViolation('/repo/tools/promotional-film/scale-comparison.mjs', '../../src/components/visual/icons/nav.ts'), null);
});

test('lint-ui-contracts rejects raw native controls, disabled opacity, bg-clip misuse, and bad Tailwind patterns', () => {
  assert.equal(checkNativeControls('src/views/Demo.vue', '<template><select><option>a</option></select></template>').length, 1);
  assert.equal(checkNativeControls('src/views/Demo.vue', '<template><audio controls src="a.mp3" /></template>').length, 1);
  assert.equal(checkNativeControls('src/views/Demo.vue', '<template><video controls src="a.mp4" /></template>').length, 1);
  assert.equal(checkNativeControls('src/components/ui/StudioMediaPlayer.vue', '<template><audio controls /></template>').length, 0);

  assert.equal(checkCssContracts('src/views/Demo.vue', 'button:disabled { opacity: 0.45; }').length, 1);
  assert.equal(checkCssContracts('src/views/Demo.vue', 'button:not(:disabled) { opacity: 0.5; }').length, 0);
  assert.equal(checkCssContracts('src/views/Demo.vue', 'button:disabled { opacity: 1; color: var(--text-disabled); }').length, 0);

  assert.equal(checkCssContracts('src/views/Demo.vue', '.body-copy { background-clip: text; }').length, 1);
  assert.equal(checkCssContracts('src/views/Demo.vue', '.hero-title { background-clip: text; }').length, 0);

  assert.equal(checkCssContracts('src/views/Demo.vue', '@import "../assets/css/tailwind.css";').length, 1);
  assert.equal(checkTailwindTemplateHygiene('src/views/Demo.vue', 'const c = `tw:bg-${color}`').length, 1);
});

test('native controls are checked after nested Vue templates', () => {
  const source = [
    '<script setup>const sample = "<template><select/></template>";</script>',
    '<template>',
    '  <Card>',
    '    <template #header><template v-if="show"><span>Title</span></template></template>',
    '    <select />',
    '  </Card>',
    '  <video controls />',
    '  <!-- <select /> -->',
    '</template>',
  ].join('\n');
  assert.deepEqual(checkNativeControls('Demo.vue', source).map(({ rule, line }) => [rule, line]), [
    ['no-native-select', 5],
    ['no-native-media-controls', 7],
  ]);
});

test('design parity requires the stylesheet and every mapped color', t => {
  const { root, write } = uiFixture(t);
  const stylesheet = 'src/assets/css/design/tokens.css';
  assert.deepEqual(checkDesignTokenParity(root).map(v => v.file), [stylesheet]);

  const pairs = [
    ['primary', 'accent'], ['on-primary', 'text-inverse'], ['primary-hover', 'accent-hover'],
    ['secondary', 'accent-violet'], ['neutral', 'bg-base'], ['neutral-deep', 'bg-deep'],
    ['surface', 'bg-surface'], ['surface-elevated', 'bg-elevated'], ['text-primary', 'text-primary'],
    ['text-secondary', 'text-secondary'], ['disabled-text', 'text-disabled'], ['success', 'success'],
    ['warning', 'warning'], ['danger', 'danger'], ['info', 'info'], ['nene', 'nene-violet'],
    ['natsume', 'natsume-amber'],
  ];
  write(stylesheet, `:root { ${pairs.map(([, token]) => `--${token}: #abc123;`).join(' ')} }`);
  assert.deepEqual(checkDesignTokenParity(root).map(v => v.file), ['DESIGN.md']);

  const entries = pairs.map(([name], index) => `  ${name}: ${index % 2 ? '"#abc123"' : "'#ABC123'"}`);
  const design = (colors: string[]) => ['---', 'colors: # baseline', ...colors, '---'].join('\r\n');
  write('DESIGN.md', design([...entries.slice(0, 2), '', '  # remaining colors', ...entries.slice(2)]));
  assert.deepEqual(checkDesignTokenParity(root), []);

  write('DESIGN.md', design(entries.slice(0, -1)));
  const violations = checkDesignTokenParity(root);
  assert.equal(violations.length, 1);
  assert.match(violations[0].detail, /colors\.natsume.*missing/);

  write('DESIGN.md', design([...entries.slice(0, -1), '  natsume: "#def456"']));
  assert.match(checkDesignTokenParity(root)[0].detail, /colors\.natsume.*--natsume-amber/);
});

test('lazy route check requires a router and rejects eager view imports', t => {
  const { root, write } = uiFixture(t);
  const router = 'src/router/index.ts';
  assert.deepEqual(checkLazyRoutes(root).map(v => v.file), [router]);
  write(router, "const view = () => import('@/views/Fixture.vue');");
  assert.deepEqual(checkLazyRoutes(root), []);
  write(router, "import View from '@/views/Fixture.vue';");
  assert.deepEqual(checkLazyRoutes(root).map(v => v.rule), ['lazy-route-views']);
});

test('archive icon check rejects missing sources and hardcoded colors', t => {
  const { root, write } = uiFixture(t);
  assert.match(checkArchiveIconHygiene(root)[0].detail, /No ArchiveIcon source files/);
  write('src/components/visual/ArchiveIcon.vue', '<template><svg fill="currentColor" /></template>');
  assert.deepEqual(checkArchiveIconHygiene(root), []);
  const icon = 'src/components/visual/icons/fixture.ts';
  write(icon, '// ignored #abc\nexport const fill = "#abcdef";');
  assert.deepEqual(checkArchiveIconHygiene(root).map(({ file, line }) => [file, line]), [[icon, 2]]);
});

test('UI contract collection requires each source group inside the supplied root', t => {
  const { root, write } = uiFixture(t);
  const sourceErrors = collectUiContractViolations(root).filter(v => v.rule === 'ui-contract-sources');
  assert.equal(sourceErrors.length, 3);

  write('src/assets/css/fixture.css', 'button:disabled { opacity: 0.5; }');
  write('src/Fixture.vue', '<template><select /></template>');
  write('src/fixture.ts', 'const c = `tw:bg-${color}`;');
  const violations = collectUiContractViolations(root);
  assert.equal(violations.filter(v => v.rule === 'ui-contract-sources').length, 0);
  assert.deepEqual(violations.slice(0, 3).map(v => v.rule), [
    'no-disabled-opacity', 'no-native-select', 'no-dynamic-tailwind-class',
  ]);
});

test('repository passes all UI & architecture contracts with zero violations', () => {
  const violations = collectUiContractViolations(ROOT);
  assert.deepEqual(violations, []);
});

test('prompt compiler enforces Anima 6-segment order, animaCaption precedence, fair-skin collision, and aesthetic stripping', () => {
  const miaomiao = loadPresetProfile('anima-miaomiao-v1.6');
  const aesthetic = loadPresetProfile('anima-aesthetic-v1.1');

  const adultBlueprint = {
    id: 'bp_adult_test',
    characterId: 'test_char',
    outfitId: 'default_coat',
    title: 'Test Adult',
    adult: true,
    rating: 'R18',
    promptTokens: ['lying on bed', 'bedroom', 'warm lamp light'],
    nsfwTokens: ['nude', 'spread legs'],
    promptProse: 'She lies across the bed in warm lamplight.',
    nsfwProse: 'NSFW_PROSE_SHOULD_NOT_OVERRIDE_ANIMACAPTION',
    animaCaption: 'She rests nude on the sheets under a warm bedside lamp.',
    negativeTokens: [],
  } as unknown as SceneBlueprint;

  const withCaption = compilePromptRecipe({
    kind: 'popular',
    character: SAMPLE_CHARACTER,
    outfit: SAMPLE_OUTFIT,
    blueprint: adultBlueprint,
    engine: 'anima',
    profile: miaomiao,
  });
  const [tagLine, captionLine = ''] = withCaption.prompt.split('\n');
  const tagList = tagLine.split(',').map(s => s.trim());
  assert.ok(tagList.includes('frieren'), 'character token present');
  assert.ok(tagList.includes('sousou no frieren'), 'copyright token present');
  assert.ok(tagList.includes('nude'), 'nsfw token enters tag segment');
  assert.ok(tagList.indexOf('frieren') < tagList.indexOf('sousou no frieren'), 'character precedes copyright');
  assert.ok(tagList.indexOf('sousou no frieren') < tagList.indexOf('lying on bed'), 'copyright precedes general tags');
  assert.ok(captionLine.includes('bedside lamp'), 'Anima uses animaCaption');
  assert.ok(!captionLine.includes('NSFW_PROSE_SHOULD_NOT_OVERRIDE_ANIMACAPTION'), 'Anima ignores nsfwProse when animaCaption is set');

  const darkSkinChar = {
    ...SAMPLE_CHARACTER,
    identityTokens: ['1girl', 'solo', 'dark skin', 'white hair'],
  } as unknown as PopularCharacter;
  const darkCompiled = compilePromptRecipe({
    kind: 'popular',
    character: darkSkinChar,
    outfit: SAMPLE_OUTFIT,
    blueprint: null,
    engine: 'anima',
    profile: miaomiao,
    manual: ['standing', 'outdoors'],
  });
  assert.ok(!/\bfair skin\b/i.test(darkCompiled.prompt), 'MiaoMiao 1.6 strips fair skin when dark skin is present');

  const aestheticCompiled = compilePromptRecipe({
    kind: 'free',
    engine: 'anima',
    profile: aesthetic,
    manual: ['masterpiece', 'score_9', '1girl', 'forest'],
  });
  assert.ok(!/\bscore_9\b|\bmasterpiece\b/i.test(aestheticCompiled.prompt), 'anima-aesthetic-v1.1 strips quality tokens');
});

test('prompt compiler enforces Krea 2 prose-only & empty negative and MOSS text-negative stripping', () => {
  const krea = loadPresetProfile('krea2-turbo');
  const kreaCompiled = compilePromptRecipe({
    kind: 'free',
    engine: 'krea2',
    profile: krea,
    visualDescription: 'A girl standing by a rainy cafe window holding a warm ceramic mug.',
  });
  assert.equal(kreaCompiled.negative, '', 'local Krea 2 branch outputs empty negative');
  assert.ok(kreaCompiled.prompt.includes('rainy cafe window'));
  assert.ok(!/\([a-z ]+:\d+\.\d+\)/.test(kreaCompiled.prompt), 'Krea 2 output has no weighted tag parens');

  const mossWithText = compilePromptRecipe({
    kind: 'free',
    engine: 'moss',
    visualDescription: 'A poster at the top edge with title text reading "SPRING FESTIVAL".',
  });
  assert.ok(mossWithText.prompt.includes('SPRING FESTIVAL'));
  assert.ok(!/(?:^|,\s*)(?:english\s+)?text(?:,|$)/i.test(mossWithText.negative), 'MOSS strips text/english text from MOSS_NEGATIVE when text is requested');
  assert.ok(MOSS_NEGATIVE.includes('english text'));
});

test('catalog snapshots satisfy outfit, blueprint, and scene source contracts', () => {
  const records = catalogSnapshot.read(ROOT);
  assert.ok(records && records.length > 0, 'tracked data/catalog snapshot present');
  const views = catalogSnapshot.views(records);
  const chars = (views.popular ?? []) as Array<{ id: string; outfits?: Array<{ id: string; default?: boolean; prose?: string }> }>;
  assert.ok(chars.length > 0, 'popular characters present');

  const badDefaultChars: string[] = [];
  const cjkOutfitProse: string[] = [];
  for (const c of chars) {
    const outfits = c.outfits ?? [];
    const defaultCount = outfits.filter(o => o.default === true).length;
    if (defaultCount !== 1) badDefaultChars.push(`${c.id}(${defaultCount})`);
    for (const o of outfits) {
      if (o.prose && /[\u4e00-\u9fff]/.test(o.prose)) {
        cjkOutfitProse.push(`${c.id}/${o.id}`);
      }
    }
  }
  assert.deepEqual(badDefaultChars, [], 'every popular character has exactly 1 default outfit');
  assert.deepEqual(cjkOutfitProse, [], 'outfit.prose must be English (no CJK)');

  const placeholderRe = /\{\{[^{}\r\n]+\}\}|\$\{[^{}\r\n]+\}|<(?:character|character_id|outfit|outfit_id|scene|prompt|name)>/i;
  const retrievalRe = /(?:^|[^a-z0-9_])(?:official[ _]cg|visual[ _]audited)(?:$|[^a-z0-9_])/i;
  const boilerplateNegs = new Set([
    'worst quality', 'low quality', 'normal quality', 'bad quality',
    'score 1', 'score 2', 'score 3',
    'bad anatomy', 'bad hands', 'bad fingers', 'extra fingers', 'missing fingers',
    'extra limbs', 'missing limbs', 'mutated hands', 'blurry', 'jpeg artifacts', 'artist name',
  ]);

  const blueprints = (views.blueprints ?? []) as Array<Record<string, unknown>>;
  assert.ok(blueprints.length > 0, 'scene blueprints present');
  const bpIssues: string[] = [];
  for (const bp of blueprints) {
    const id = String(bp.id ?? '');
    const promptFields = [
      ...(Array.isArray(bp.promptTokens) ? bp.promptTokens : []),
      ...(Array.isArray(bp.nsfwTokens) ? bp.nsfwTokens : []),
      bp.promptProse, bp.nsfwProse, bp.animaCaption,
    ].filter((v): v is string => typeof v === 'string');
    for (const text of promptFields) {
      if (placeholderRe.test(text)) bpIssues.push(`${id}: placeholder`);
      if (retrievalRe.test(text)) bpIssues.push(`${id}: retrieval token`);
    }
    if (!bp.generatedRecipe && Array.isArray(bp.negativeTokens)) {
      for (const tok of bp.negativeTokens) {
        if (typeof tok === 'string' && boilerplateNegs.has(tok.trim().toLowerCase().replace(/_/g, ' '))) {
          bpIssues.push(`${id}: negative boilerplate (${tok})`);
        }
      }
    }
  }
  assert.deepEqual(bpIssues, [], 'editorial blueprints satisfy prompt_guard source rules');

  const pinCheck = spawnSync(process.execPath, [path.join(ROOT, 'scripts/maintenance/pin-scene-prompts.ts'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(pinCheck.status, 0, `pinned scene prompts drifted:\n${pinCheck.stdout}\n${pinCheck.stderr}`);
});

test('night blueprints reject daylight lighting that earlier cleanups deleted by hand', () => {
  const lala = nightSceneDaylightHits({
    timeOfDay: '深夜',
    tokens: ['1girl', 'solo', 'adult', 'wet camisole', 'bare breasts', 'knee up', 'fingering', 'bath', 'steam', 'pink camisole', 'yellow piping', 'reclining', 'wet hair', 'water reflection', 'medium shot', 'sunlight', 'water_reflection'],
  });
  assert.deepEqual(lala, ['sunlight'], 'a53bb488b^ lala_r18_bathroom_tub_solo_fingering kept sunlight on timeOfDay 深夜 with no night token');
  assert.match(formatNightSceneDaylight(lala), /删掉 sunlight、sunshine、daylight、sunlit/);

  const kaoruko = nightSceneDaylightHits({
    timeOfDay: '深夜',
    tokens: ['wide shot', 'indoors', 'bedroom', 'night', 'warm lighting', 'blush', 'white apron', 'navy skirt', 'untied apron straps', 'breast slip', 'bent over', 'looking back', 'bakery kitchen', 'adult', 'hand on table', 'holding apron', 'flustered', 'sunlight', 'warm_lighting', 'soft_lighting'],
  });
  assert.ok(kaoruko.includes('sunlight'), 'a53bb488b^ kaoruko_nsfw_apron_tie_malfunction paired night with sunlight');

  const afternoon = nightSceneDaylightHits({
    timeOfDay: '午后',
    tokens: ['afternoon', 'sunlight'],
    prose: 'Warm afternoon sunlight crosses the desk.',
  });
  assert.deepEqual(afternoon, []);

  const colorAndMood = nightSceneDaylightHits({
    timeOfDay: '午夜',
    tokens: ['night', 'sunny-yellow tank top'],
    prose: 'She wears a sunny-yellow tank top and offers a sunny grin.',
  });
  assert.deepEqual(colorAndMood, []);

  const nightPrompt = analyzeParts([{ cls: 'p', text: 'night, sunlight, warm lighting' }]);
  assert.ok(nightPrompt.warnings.some(warning => warning.includes('sunlight')));
  const afternoonPrompt = analyzeParts([{ cls: 'p', text: 'afternoon, sunlight, warm lighting' }]);
  assert.equal(afternoonPrompt.warnings.some(warning => warning.includes('日光词')), false);

  const records = catalogSnapshot.read(ROOT);
  assert.ok(records && records.length > 0);
  const blueprints = (catalogSnapshot.views(records).blueprints ?? []) as Array<Record<string, unknown>>;
  assert.ok(blueprints.length > 0, 'scene blueprints present');
  const issues: string[] = [];
  for (const bp of blueprints) {
    const tokens = ['promptTokens', 'nsfwTokens', 'sceneTags'].flatMap(field => {
      const value = bp[field];
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    });
    const prose = ['promptProse', 'animaCaption', 'nsfwProse']
      .map(field => bp[field])
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    const hits = nightSceneDaylightHits({
      tokens,
      prose,
      timeOfDay: typeof bp.timeOfDay === 'string' ? bp.timeOfDay : '',
    });
    if (hits.length) issues.push(`${String(bp.id)}: ${formatNightSceneDaylight(hits)}`);
  }
  assert.deepEqual(issues, []);
});

test('sceneTags pose families stay inside prompt tokens, and thin Anima captions cover strong poses', () => {
  for (const family of POSE_FAMILIES) {
    for (const token of family.tokens) {
      const hit = mutualGroupWithCategory(token);
      assert.equal(hit?.category, 'pose', token);
      assert.equal(hit?.group, family.name, token);
    }
  }

  const makimaBefore = sceneTagPoseIssues({
    id: 'makima_lingerie_whisper',
    sceneTags: ['standing', 'window', 'rain_on_glass'],
    promptTokens: ['sitting', 'crossed legs', 'hands clasped'],
  });
  assert.equal(makimaBefore.length, 1);
  assert.match(makimaBefore[0], /站姿/);
  assert.deepEqual(sceneTagPoseIssues({
    id: 'makima_lingerie_whisper',
    sceneTags: ['sitting', 'window'],
    promptTokens: ['sitting', 'crossed legs'],
  }), []);

  const platinumBefore = sceneTagPoseIssues({
    id: 'platinum_sniper_dawn_vantage',
    sceneTags: ['standing', 'kneeling', 'holding bow'],
    promptTokens: ['kneeling', 'holding bow', 'aiming'],
  });
  assert.equal(platinumBefore.length, 1);
  assert.match(platinumBefore[0], /站姿/);
  assert.deepEqual(sceneTagPoseIssues({
    id: 'platinum_sniper_dawn_vantage',
    sceneTags: ['kneeling', 'holding bow'],
    promptTokens: ['kneeling', 'holding bow'],
  }), []);

  assert.deepEqual(sceneTagPoseIssues({
    id: 'wuwa_chisa_sc05',
    sceneTags: ['seiza', 'kneeling', 'holding teacup'],
    promptTokens: ['kneeling', 'seiza', 'holding ceramic tea bowl'],
  }), [], 'seiza together with kneeling is one tea-ceremony pose when both are in the tokens');
  assert.deepEqual(sceneTagPoseIssues({
    id: 'shinobu_mansion_breakfast_morning',
    sceneTags: ['kneeling', 'seiza'],
    promptTokens: ['seiza', 'hands together'],
  }), []);
  assert.deepEqual(sceneTagPoseIssues({
    id: 'suzuran_arknights_tea_pouring',
    sceneTags: ['kneeling'],
    promptTokens: ['seiza'],
  }), []);
  assert.equal(sceneTagPoseIssues({
    id: 'mash_kyrielight_lingerie_whisper',
    sceneTags: ['sitting'],
    promptTokens: ['kneeling'],
  }).length, 1, 'generic sitting is not seiza and still disagrees with kneeling');
  assert.deepEqual(sceneTagPoseIssues({
    id: 'angelina_arknights_flower_delivery',
    sceneTags: ['standing'],
    promptTokens: ['holding bouquet'],
  }), [], 'tags may name a pose when the tokens name none');

  const rossy = {
    id: 'rossy_arknights_r18_bunk_spread_grease_stain',
    sceneTags: ['bed', 'on_back', 'spread_legs', 'full_nude'],
    promptTokens: ['nude', 'on back', 'spread legs', 'knees up', 'grease stain', 'cot', 'stretching', 'knees apart', 'looking up'],
    animaCaption: 'She looks upward from the workshop cot beneath the small bedside lamp.',
  };
  const rossyGaps = thinAnimaCaptionIssues(rossy);
  assert.equal(rossyGaps.length, 1);
  assert.match(rossyGaps[0], /on_back:on back/);
  assert.match(rossyGaps[0], /open_leg:spread legs\/knees up\/knees apart/);
  assert.match(rossyGaps[0], /stretching:stretching/);
  assert.deepEqual(sceneTagPoseIssues(rossy), []);

  const stacked = 'Knees up, knees apart, and spread legs fill the cot under the lamp.';
  assert.ok(stacked.length <= THIN_ANIMA_CAPTION_CHARS);
  assert.equal(openLegSynonymGroups(stacked), 3);
  const stackedIssues = thinAnimaCaptionIssues({
    id: 'stacked_open_leg_caption',
    promptTokens: ['smile'],
    animaCaption: stacked,
  });
  assert.equal(stackedIssues.length, 1);
  assert.match(stackedIssues[0], /开腿近义词/);
  assert.deepEqual(thinAnimaCaptionIssues({
    id: 'stacked_open_leg_caption',
    promptTokens: ['on back', 'spread legs', 'knees up'],
    animaCaption: 'Lying on her back with her knees raised, she looks up from the cot.',
  }), []);

  const longOmission = `${'She watches the lamp. '.repeat(8)}She looks upward from the cot.`;
  assert.ok(longOmission.length > THIN_ANIMA_CAPTION_CHARS);
  assert.deepEqual(thinAnimaCaptionIssues({
    id: 'long_caption',
    promptTokens: ['on back', 'spread legs', 'from above'],
    animaCaption: longOmission,
  }), []);

  const records = catalogSnapshot.read(ROOT);
  assert.ok(records && records.length > 0);
  const blueprints = (catalogSnapshot.views(records).blueprints ?? []) as Array<Record<string, unknown>>;
  assert.ok(blueprints.length > 0, 'scene blueprints present');
  assert.deepEqual(THIN_CAPTION_EXEMPT_IDS, [], 'no live blueprint remains exempt after upgrading Rossy');
  const liveRossy = blueprints.find(bp => bp.id === 'rossy_arknights_r18_bunk_spread_grease_stain');
  assert.ok(liveRossy, 'rossy bunk blueprint is present');
  assert.deepEqual(thinAnimaCaptionIssues(liveRossy), [], 'upgraded rossy bunk caption satisfies thin-pose gate');
  assert.deepEqual(catalogBlueprintPoseIssues(blueprints), []);
});

test('doc contracts reject stale npm scripts, unknown workflows, dead href="#", and missing release index links', t => {
  const { root, write } = uiFixture(t);
  write('package.json', JSON.stringify({ version: '1.3.1', scripts: { wf: 'node scripts/workflow.ts', build: 'vite build' } }));
  write('scripts/workflow.ts', "const WORKFLOWS = { 'check': { desc: 'ok' } };");
  write('AGENTS.md', 'Run `npm run build` and `npm run wf -- check`.');
  write('docs/INDEX.md', '- [1.3.1](releases/v1.3.1.md)');
  write('docs/releases/v1.3.1.md', '# 1.3.1');
  write('docs/index.html', '<a href="INDEX.md">Index</a>');
  assert.deepEqual(checkDocCommandContracts(root), []);
  assert.deepEqual(checkHtmlPlaceholderLinks(root), []);
  assert.deepEqual(checkReleaseIndexParity(root), []);

  write('AGENTS.md', 'Run `npm run nonexistent` and `npm run wf -- missing:cmd`.');
  write('docs/index.html', '<a href="#">Dead</a>');
  write('docs/INDEX.md', '- [1.3.0](releases/v1.3.0.md)');
  assert.equal(checkDocCommandContracts(root).length, 2);
  assert.equal(checkHtmlPlaceholderLinks(root).length, 1);
  assert.equal(checkReleaseIndexParity(root).length, 1);
});

test('repository satisfies doc command contracts and runtime/tmp gitignore hygiene', () => {
  assert.deepEqual(checkDocCommandContracts(ROOT), []);
  assert.deepEqual(checkHtmlPlaceholderLinks(ROOT), []);
  assert.deepEqual(checkReleaseIndexParity(ROOT), []);
  const ignored = spawnSync('git', ['check-ignore', 'runtime/tmp/probe.txt'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(ignored.status, 0, 'runtime/tmp/ must remain gitignored');
});
