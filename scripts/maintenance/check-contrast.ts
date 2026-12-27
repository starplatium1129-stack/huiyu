import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// 对比度核算 —— 验证设计 token 是否满足 DESIGN.md §Colors 的 WCAG AA。
// 核算深色基线与应用真实加载的浅色覆盖；解析失败必须报错。
// 用法: node scripts/maintenance/check-contrast.js
//
// 只核算"会被当文字色使用"的 token(功能色 + mood + 角色品牌色)。
// AA 正文阈值 4.5:1;大号文字/图形 3:1。这里一律按 4.5 严格核算。

import * as sources from './style-sources.ts';
import { object } from '../lib/content-history-reader.ts';
type Tokens = Partial<Record<string, string>>;
type RGB = readonly [number, number, number];
type Theme = [string, Tokens];

// 必须读应用真正加载的那一份。曾经这里读 css/design-system.css，
// 而 SPA 加载的是 src/assets/css/design-system.css —— 门槛在审计一棵死树。
const css = sources.read(sources.DESIGN_SYSTEM);
const lightCss = sources.read('src/assets/css/light-theme.css');
const lightSurfaceCss = sources.read('src/assets/css/light-surfaces.css');
const terrariaCss = sources.read('src/assets/css/terraria-theme.css');

function hexToRgb(hex: string | undefined): RGB {
  if (hex === undefined) throw new Error('Missing hex color token');
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map(c => c + c).join('') : value;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function luminance(rgb: RGB) {
  const [r, g, b] = rgb.map(channel => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(fg: RGB, bg: RGB) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// 精确匹配选择器，避免 :root 误取 :root[data-theme] 或嵌套规则。
function block(selector: string, source = css): Tokens {
  const map: Tokens = {};
  const clean = source.replace(/\/\*[^]*?\*\//g, '')
    // Statement at-rules precede the first selector after Tailwind migration.
    // They have no token declarations and must not become part of its name.
    .replace(/@(?:reference|import|charset|layer)\s+[^;{}]*;/g, '');
  for (const rule of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!rule[1].split(',').map(s => s.trim()).includes(selector)) continue;
    for (const match of rule[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) map[match[1]] = match[2].trim();
  }
  if (!Object.keys(map).length) throw new Error('Missing CSS token block: ' + selector);
  return map;
}
const dark = block(':root');
const light = { ...dark, ...block(':root[data-theme="light"]', lightCss) };
const yozakuraDark = { ...dark, ...block(':root[data-theme-palette="yozakura"]') };
const yozakuraLight = { ...light, ...block(':root[data-theme="light"][data-theme-palette="yozakura"]', lightCss) };
const pixel = block(":root[data-theme-style='terraria']", terrariaCss);
const themes: Theme[] = [['dark', dark], ['light', light],
  ['yozakura-dark', yozakuraDark], ['yozakura-light', yozakuraLight],
  ['terraria-dark', { ...dark, ...pixel }],
  ['terraria-light', { ...light, ...pixel, ...block(":root[data-theme-style='terraria'][data-theme='light']", terrariaCss) }]];

// 真正会被当文字色使用的 token。
// 功能色与 mood 色的原 token 只做背景/描边,故不在此列 —— 文字走 --*-text。
const TEXT_TOKENS = [
  '--success-text', '--warning-text', '--danger-text', '--info-text',
  '--mood-joy-text', '--mood-love-text', '--mood-calm-text',
  '--mood-sad-text', '--mood-tension-text', '--mood-warmth-text',
  '--nene-violet', '--natsume-amber', '--accent', '--accent-violet',
  '--text-primary', '--text-reading', '--text-secondary', '--text-muted', '--text-disabled'
];

// 解开 var(--x) 别名链,拿到最终字面值
function resolve(tokens: Tokens, name: string, depth = 0): string | null {
  const raw = tokens[name];
  if (!raw) return null;
  if (depth > 8) return null;
  const alias = raw.match(/^var\(\s*(--[\w-]+)\s*\)$/);
  return alias ? resolve(tokens, alias[1], depth + 1) : raw;
}

// 文字实际会落在的表面。只测 --bg-deep 是不够的:
// --text-muted 合成到 --bg-elevated 上只有 4.03,而它确实用在那个表面。
const SURFACES = ['--bg-deep', '--bg-base', '--bg-surface', '--bg-elevated'];

// 括号内的逗号属于 var/color-mix 参数，不能用单个正则截断。
function splitArgs(value: string) {
  const parts: string[] = []; let depth = 0, start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++;
    if (value[i] === ')') depth--;
    if (value[i] === ',' && depth === 0) { parts.push(value.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(value.slice(start).trim());
  return parts;
}
function compositeSurface(tokens: Tokens, name: string, parentRgb?: RGB | null) {
  return resolveColor(tokens, tokens[name], parentRgb);
}
function blend(rgb: RGB, parentRgb: RGB | null | undefined, alpha: number): RGB {
  const channel = (i: 0 | 1 | 2) => rgb[i] * alpha + (parentRgb?.[i] || 0) * (1 - alpha);
  return [channel(0), channel(1), channel(2)];
}

const CSS_NUMBER = '[+-]?(?:\\d*\\.\\d+|\\d+)(?:e[+-]?\\d+)?';
const HSL_HUE = new RegExp(`^(${CSS_NUMBER})(deg|grad|rad|turn)?$`, 'i');
const HSL_PERCENTAGE = new RegExp(`^(${CSS_NUMBER})%$`, 'i');
const HSL_ALPHA = new RegExp(`^(${CSS_NUMBER})(%)?$`, 'i');
const DEGREES_PER_UNIT = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };

function resolveHsl(args: string, parentRgb?: RGB | null): RGB | null {
  const [channels, alphaValue, extra] = args.split('/').map(part => part.trim());
  if (extra !== undefined || (alphaValue !== undefined && channels.includes(','))) return null;
  const parts = channels.includes(',') ? splitArgs(channels) : channels.split(/\s+/);
  const [hueValue, saturationValue, lightnessValue, legacyAlpha] = parts;
  if (parts.length !== 3 && !(parts.length === 4 && channels.includes(','))) return null;
  const hueMatch = HSL_HUE.exec(hueValue);
  const saturationMatch = HSL_PERCENTAGE.exec(saturationValue);
  const lightnessMatch = HSL_PERCENTAGE.exec(lightnessValue);
  const alphaMatch = HSL_ALPHA.exec(alphaValue ?? legacyAlpha ?? '1');
  if (!hueMatch || !saturationMatch || !lightnessMatch || !alphaMatch) return null;

  const unit = (hueMatch[2]?.toLowerCase() ?? 'deg') as keyof typeof DEGREES_PER_UNIT;
  const degrees = Number(hueMatch[1]) * DEGREES_PER_UNIT[unit];
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const saturation = clamp(Number(saturationMatch[1]) / 100);
  const lightness = clamp(Number(lightnessMatch[1]) / 100);
  const alpha = clamp(Number(alphaMatch[1]) / (alphaMatch[2] ? 100 : 1));
  if (!Number.isFinite(degrees) || (alpha < 1 && !parentRgb)) return null;

  const hue = ((degrees % 360) + 360) % 360;
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    return 255 * (lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return blend([channel(0), channel(8), channel(4)], parentRgb, alpha);
}

function resolveColor(tokens: Tokens, expr: string | undefined, parentRgb?: RGB | null, depth = 0): RGB | null {
  if (!expr || depth > 16) return null;
  const value = expr.replace(/!important$/i, '').trim();
  const alias = value.match(/^var\((.*)\)$/);
  if (alias) {
    const [name, fallback] = splitArgs(alias[1]);
    return resolveColor(tokens, tokens[name] === undefined ? fallback : tokens[name], parentRgb, depth + 1);
  }
  if (value === 'transparent') return parentRgb || null;
  if (value.toLowerCase() === 'white') return [255, 255, 255];
  const hex = value.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i);
  if (hex) {
    const full = hex[1].length <= 4 ? [...hex[1]].map(c => c + c).join('') : hex[1];
    const rgb = hexToRgb('#' + full.slice(0, 6));
    const alpha = full.length === 8 ? parseInt(full.slice(6), 16) / 255 : 1;
    if (alpha < 1 && !parentRgb) return null;
    return blend(rgb, parentRgb, alpha);
  }
  const rgba = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*(?:[,/]\s*([\d.]+)(%)?)?\s*\)$/);
  if (rgba) {
    const rgb: RGB = [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])];
    const alpha = rgba[4] === undefined ? 1 : Number(rgba[4]) / (rgba[5] ? 100 : 1);
    if (rgb.some(c => !Number.isFinite(c) || c > 255) || !Number.isFinite(alpha) || alpha > 1 || (alpha < 1 && !parentRgb)) return null;
    return blend(rgb, parentRgb, alpha);
  }
  const hsl = value.match(/^hsla?\(([\s\S]*)\)$/i);
  if (hsl) return resolveHsl(hsl[1], parentRgb);
  const mix = value.match(/^color-mix\((.*)\)$/);
  if (mix) {
    const [space, first, second, extra] = splitArgs(mix[1]);
    if (space !== 'in srgb' || !first || !second || extra) return null;
    const weighted = first.match(/^(.*)\s+([\d.]+)%$/);
    if (!weighted || !Number.isFinite(Number(weighted[2])) || Number(weighted[2]) > 100) return null;
    const weight = Number(weighted[2]) / 100;
    const a = resolveColor(tokens, weighted[1], parentRgb, depth + 1);
    const b = resolveColor(tokens, second, parentRgb, depth + 1);
    return a && b ? [a[0] * weight + b[0] * (1 - weight),
      a[1] * weight + b[1] * (1 - weight), a[2] * weight + b[2] * (1 - weight)] : null;
  }
  return null;
}

function characterThemes(): Theme[] {
  const director = sources.read('src/assets/css/director/tokens.css');
  const { characterThemeStyle }: typeof import('../../src/utils/characterTheme.ts') = require('../../src/utils/characterTheme.ts');
  const { POPULAR_CHARACTER_THEMES }: typeof import('../../src/utils/characterThemeCatalog.ts') = require('../../src/utils/characterThemeCatalog.ts');
  const records: unknown = JSON.parse((require('node:fs') as typeof import('node:fs')).readFileSync('data/characters.json', 'utf8'));
  if (!Array.isArray(records) || !records.length || !records.every(object)) throw new Error('Invalid character theme records');
  const base = block('.pb', director);
  return themes.flatMap(([theme, tokens]) => records.map((record): Theme => {
    const id = String(record?.id || '');
    const inline: Tokens = {};
    for (const [token, value] of Object.entries(characterThemeStyle(id, records, POPULAR_CHARACTER_THEMES))) {
      if (typeof value !== 'string') throw new Error('Non-string character theme token: ' + token);
      inline[token] = value;
    }
    return [theme + ' / .pb[data-character="' + id + '"]', {
      ...tokens,
      ...base,
      ...inline,
      ...(theme.endsWith('light') ? block(':root[data-theme="light"] .pb', lightSurfaceCss) : {}),
    }];
  }));
}

// These colors depend on artwork, inline styles, or scoped ancestor selectors.
// The SFC check only has theme tokens and the declarations of a single rule.
const CONTEXTUAL_SFC_TOKENS: Readonly<Record<string, readonly string[]>> = {
  'src/components/director/PromptPreviewContent.vue': ['--prompt-layer-color'],
  'src/components/home/HomeChibiLightbox.vue': ['--stamp-color'],
  'src/components/home/HomeChibiStrip.vue': ['--stamp-color'],
  'src/components/library/CharacterRelationTerritory.vue': ['--territory-color'],
  'src/components/popular/PopularCharacterPicker.vue': ['--pb-active'],
  'src/components/ui/StudioProgressDownload.vue': ['--ux-page', '--ux-accent-ink'],
  'src/components/visual/ArchiveStatePanel.vue': ['--state-accent'],
  'src/components/visual/ToggleSwitch.vue': ['--toggle-active-track'],
  'src/views/LoraView.vue': ['--model-color'],
};

function run() {
  let failures = 0;

  for (const [themeName, tokens] of themes) {
    const deepRaw = tokens['--bg-deep'];
    if (!/^#/.test(deepRaw || '')) { failures++; console.error(themeName + ': 背景无法解析'); continue; }
    const deep = hexToRgb(deepRaw);

    for (const surfaceToken of SURFACES) {
      const bg = compositeSurface(tokens, surfaceToken, deep);
      if (!bg) { failures++; console.error(themeName + ': 无法解析 ' + surfaceToken); continue; }
      const hex = '#' + bg.map(c => Math.round(c).toString(16).padStart(2, '0')).join('');
      console.log('\n=== ' + themeName + ' theme / ' + surfaceToken + ' (合成后 ' + hex + ') ===');
      for (const name of TEXT_TOKENS) {
        const raw = resolve(tokens, name) ?? tokens[name] ?? '';
        const fg = compositeSurface(tokens, name, bg);
        if (!fg) { failures++; console.error('FAIL 无法解析 ' + name + ': ' + raw); continue; }
        const value = ratio(fg, bg);
        const ok = value >= 4.5;
        if (!ok) failures += 1;
        console.log('  ' + (ok ? 'OK  ' : 'FAIL') + ' ' + name.padEnd(22) + raw.padEnd(10) + value.toFixed(2) + ':1');
      }
    }
  }

  // 每个已注册角色的操作/文字强调色也要经过实际表面核算。
  let characterChecks = 0;
  for (const [name, tokens] of characterThemes()) {
    const deep = compositeSurface(tokens, '--bg-deep');
    for (const surface of SURFACES) {
      const bg = compositeSurface(tokens, surface, deep);
      const fg = bg && compositeSurface(tokens, '--accent', bg);
      characterChecks++;
      if (!bg || !fg || ratio(fg, bg) < 4.5) {
        failures++;
        console.error('FAIL character ' + name + ' / ' + surface + ': ' + (fg && bg ? ratio(fg, bg).toFixed(2) : 'unresolved'));
      }
    }
  }
  console.log('角色强调色检查: ' + characterChecks + ' 项');

  // SC 1.4.11:非文字图形（图标、状态点、分隔边框）阈值 3:1。
  // AppToast 的四种类型只靠图标颜色区分,浅色主题下曾低到 1.90。
  const NON_TEXT_TOKENS = ['--success', '--warning', '--danger', '--info'];
  let nonTextFailures = 0;
  for (const [themeName, tokens] of themes) {
    const deep = hexToRgb(tokens['--bg-deep']);
    const bg = compositeSurface(tokens, '--bg-elevated', deep);
    if (!bg) {
      nonTextFailures++;
      console.error('FAIL ' + themeName + ': 无法解析 --bg-elevated');
      continue;
    }
    console.log('\n=== ' + themeName + ' theme / 非文字图形 3:1 (--bg-elevated) ===');
    for (const name of NON_TEXT_TOKENS) {
      const raw = resolve(tokens, name) ?? tokens[name] ?? '';
      const fg = compositeSurface(tokens, name, bg);
      if (!fg) { nonTextFailures++; console.error('FAIL 无法解析 ' + name); continue; }
      const value = ratio(fg, bg);
      const ok = value >= 3;
      if (!ok) nonTextFailures += 1;
      console.log('  ' + (ok ? 'OK  ' : 'FAIL') + ' ' + name.padEnd(22) + raw.padEnd(10) + value.toFixed(2) + ':1');
    }
  }

  console.log('\n未达 AA(4.5:1) 的文字 token: ' + failures + ' 项');
  console.log('未达 3:1 的非文字图形 token: ' + nonTextFailures + ' 项');

  // ---- SFC <style> 块局部文字色（2026-08-29 接入，补组件级盲区，覆及深浅双主题）----
  // 令牌全绿不代表组件全绿：各 SFC 里还散落着字面 hex / rgba / color-mix 的 color: 声明，
  // 它们不经过 design-system.css，令牌检查天然看不到。这里补一层：
  // 同时核算 dark 与 light 两套主题；按选择器上的 data-theme / data-theme-style 过滤专属规则。
  // 落点候选 = 全局 4 个表面 + 规则自身声明的背景色（hover 亮底配黑字这类
  // "on-accent" 文字落在规则自己的背景上，不能错杀）。
  console.log('\n=== SFC <style> 局部文字色（组件级双主题盲区补扫） ===');
  let sfcChecks = 0;
  let sfcFailures = 0;
  let sfcExempt = 0;
  const contextualColors = new Set<string>();
  const sfcThemes: Array<{ name: 'dark' | 'light'; tokens: Tokens; deep: RGB; surfaces: RGB[] }> = ([
    ['dark', dark],
    ['light', light],
  ] as const).map(([name, themeTokens]) => {
    const deep = hexToRgb(themeTokens['--bg-deep']);
    const surfaces = SURFACES.map(surfaceName => compositeSurface(themeTokens, surfaceName, deep))
      .filter((bg): bg is RGB => bg !== null);
    return { name, tokens: themeTokens, deep, surfaces };
  });

  // 从声明值里解析出可计算的颜色。除字面 hex 外，也解析 rgba() / rgb() /
  // color-mix() / var() 令牌 —— 半透明白字（rgba(255,255,255,.6)）是组件里最常见的
  // 漏网写法，不合成到落点上根本看不出它压线不过。
  const SKIP_VALUES = new Set(['transparent', 'inherit', 'initial', 'unset', 'currentColor', 'none']);
  function declColor(themeTokens: Tokens, raw: string, parentRgb: RGB) {
    const value = raw.replace(/!important\s*$/i, '').trim();
    if (!value || SKIP_VALUES.has(value)) return null;
    return resolveColor(themeTokens, value, parentRgb);
  }
  function selectorThemes(selector: string) {
    if (/data-theme-style\s*=\s*['"]?terraria/i.test(selector)) return [];
    const lightOnly = /data-theme\s*=\s*['"]?light\b/i.test(selector);
    const darkOnly = /data-theme\s*=\s*['"]?dark\b/i.test(selector);
    if (lightOnly && !darkOnly) return sfcThemes.filter(theme => theme.name === 'light');
    if (darkOnly && !lightOnly) return sfcThemes.filter(theme => theme.name === 'dark');
    return sfcThemes;
  }

  for (const file of sources.sfcFiles()) {
    const source = sources.read(file);
    for (const styleMatch of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
      const bodyOffset = styleMatch.index + styleMatch[0].indexOf('>') + 1;
      const baseLine = source.slice(0, bodyOffset).split('\n').length - 1;
      const styleBody = styleMatch[1];
      for (const rule of styleBody.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
        const ruleBody = rule[2].replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
        const targetThemes = selectorThemes(rule[1]);
        if (!targetThemes.length) continue;
        // 装饰性渐变/水印：按项目约定显式写 contrast-exempt 并给理由，与动效门禁的
        // compositor-exempt 同一治理思路（可见、可查、可评审），不用通符放行。
        // 标记写在规则的选择器段（选择器与 `{` 之间的注释块）里，只作用于紧随的那条规则，
        // 不会顺带豁免邻居。
        const exempt = /contrast-exempt\s*:/.test(rule[1]);
        if (exempt) sfcExempt += 1;
        const localTokens = Array.from(ruleBody.matchAll(/(?:^|(?<=;))\s*(--[\w-]+)\s*:\s*([^;]+)/g), token => [token[1], token[2]]);
        for (const theme of targetThemes) {
          const ruleTokens = localTokens.length ? { ...theme.tokens, ...Object.fromEntries(localTokens) } : theme.tokens;
          const ownBackgrounds: RGB[] = [];
          let ownBgUnknown = false; // 规则自身声明了底色但解析不动（动态 var/渐变/图像）
          for (const bg of ruleBody.matchAll(/(?:^|;)\s*(?:background(?:-color)?|backdrop)\s*:\s*([^;}]+)/g)) {
            const rgb = declColor(ruleTokens, bg[1], theme.deep);
            if (rgb) ownBackgrounds.push(rgb);
            else if (!SKIP_VALUES.has(bg[1].replace(/!important\s*$/i, '').trim())) ownBgUnknown = true;
          }
          for (const decl of ruleBody.matchAll(/(?:^|(?<=;))\s*(color)\s*:\s*([^;}]+)/gi)) {
            const rawValue = decl[2].replace(/!important\s*$/i, '').trim();
            if (exempt || !/^(?:#|(?:rgba?|hsla?|color-mix|var)\()/i.test(rawValue)) continue;
            const index = rule.index + rule[1].length + 1 + decl.index + decl[0].indexOf(decl[1]);
            const line = baseLine + styleBody.slice(0, index).split('\n').length;
            const token = rawValue.match(/^var\(\s*(--[\w-]+)\s*\)$/)?.[1];
            if (token && ruleTokens[token] === undefined && CONTEXTUAL_SFC_TOKENS[file]?.includes(token)) {
              contextualColors.add(`${file}:${line} ${rawValue}`);
              continue;
            }
            const candidates = theme.surfaces.concat(ownBackgrounds);
            // 前景色随落点合成（alpha 值要在具体背景上才算得准）。
            const results = candidates.map(bg => {
              const fg = declColor(ruleTokens, rawValue, bg);
              return fg ? ratio(fg, bg) : NaN;
            });
            if (!results.length || results.some(result => !Number.isFinite(result))) {
              sfcFailures++;
              console.error('  FAIL [' + theme.name + '] ' + file + ':' + line + '  unresolved color: ' + rawValue);
              continue;
            }
            if (token === '--on-art-primary' || token === '--on-art-secondary') {
              contextualColors.add(`${file}:${line} ${rawValue}`);
              continue;
            }
            if (ownBgUnknown) continue;
            sfcChecks += 1;
            // 判定语义：规则自身声明了可解析背景 → 文字必然落在它上面，硬判该落点；
            // 没有自身背景 → 落在父级表面但具体是哪个未知，要求 4 个表面全部达标。
            let ok, detail;
            if (ownBackgrounds.length && results[theme.surfaces.length] !== undefined) {
              ok = results[theme.surfaces.length] >= 4.5;
              detail = '自身背景 ' + results[theme.surfaces.length].toFixed(2) + ':1';
            } else {
              const min = Math.min.apply(null, results);
              ok = min >= 4.5;
              detail = '全表面最低 ' + min.toFixed(2) + ':1';
            }
            if (!ok) {
              sfcFailures += 1;
              console.log('  FAIL [' + theme.name + '] ' + file + ':' + line + '  color: ' + rawValue + '  ' + detail);
            }
          }
        }
      }
    }
  }
  if (!sfcChecks) {
    sfcFailures++;
    console.error('FAIL: no SFC text colors were checked.');
  }
  if (contextualColors.size) {
    console.log(`  SFC colors requiring artwork or component context (${contextualColors.size}):`);
    for (const color of contextualColors) console.log(`    ${color}`);
  }
  console.log('  SFC 局部文字色检查 ' + sfcChecks + ' 处，FAIL ' + sfcFailures + ' 处，已豁免 ' + sfcExempt + ' 处');

  return failures + nonTextFailures + sfcFailures;
}

if (import.meta.main) {
  const failures = run();
  if (process.argv.includes('--check') && failures) process.exitCode = 1;
}
