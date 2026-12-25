#!/usr/bin/env node
/**
 * lint-ui-contracts.ts — Mechanically enforces UI, icon, CSS, Tailwind, routing,
 * and DESIGN.md ↔ CSS token parity rules that were previously prose-only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'vue/compiler-sfc';
import { parse as parseCss } from 'postcss';
import * as sources from './style-sources.ts';

export interface UiContractViolation {
  rule: string;
  file: string;
  line: number;
  detail: string;
}

const ROOT = sources.ROOT;

const DESIGN_TOKEN_MAP: ReadonlyArray<readonly [string, string]> = [
  ['primary', '--accent'],
  ['on-primary', '--text-inverse'],
  ['primary-hover', '--accent-hover'],
  ['secondary', '--accent-violet'],
  ['neutral', '--bg-base'],
  ['neutral-deep', '--bg-deep'],
  ['surface', '--bg-surface'],
  ['surface-elevated', '--bg-elevated'],
  ['text-primary', '--text-primary'],
  ['text-secondary', '--text-secondary'],
  ['disabled-text', '--text-disabled'],
  ['success', '--success'],
  ['warning', '--warning'],
  ['danger', '--danger'],
  ['info', '--info'],
  ['nene', '--nene-violet'],
  ['natsume', '--natsume-amber'],
];

const BG_CLIP_TEXT_ALLOWLIST = /(?:^|[\s,+~>])(?:\.hero-title|\.page-header(?:\s+h[1-6])?|\.title-gradient)\b/;

function lineNumber(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '));
}

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, block => block.replace(/[^\n]/g, ' '));
}

export function checkNativeControls(relPath: string, source: string): UiContractViolation[] {
  if (relPath === 'src/components/ui/StudioMediaPlayer.vue') return [];
  const block = parse(source, { filename: relPath }).descriptor.template;
  if (!block) return [];
  const baseOffset = block.loc.start.offset;
  const template = stripHtmlComments(block.content);
  const violations: UiContractViolation[] = [];
  for (const match of template.matchAll(/<select\b/gi)) {
    violations.push({
      rule: 'no-native-select',
      file: relPath,
      line: lineNumber(source, baseOffset + match.index),
      detail: 'Use StudioSelect instead of raw <select>.',
    });
  }
  for (const match of template.matchAll(/<(audio|video)\b[^>]*\bcontrols\b/gi)) {
    violations.push({
      rule: 'no-native-media-controls',
      file: relPath,
      line: lineNumber(source, baseOffset + match.index),
      detail: `Use StudioMediaPlayer instead of raw <${match[1]} controls>.`,
    });
  }
  for (const match of template.matchAll(/\s([a-zA-Z][\w-]*)="[^"]*\{\{[^"]*\}\}[^"]*"/g)) {
    violations.push({
      rule: 'no-attribute-mustache',
      file: relPath,
      line: lineNumber(source, baseOffset + match.index),
      detail: `Vue does not evaluate mustache interpolation inside attribute "${match[1]}"; use :${match[1]}="..." binding instead.`,
    });
  }
  return violations;
}

// Exceptions are deliberately exact (file + selector), not a file-level bypass.
// When unavoidable pixel artwork/frame structure needs an exception, document
// the reason here and keep ordinary color/shape/spacing in the theme tables.
const THEME_BRANCH_EXCEPTIONS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map();
const COMPONENT_THEME_BRANCH = /\[\s*data-(?:theme(?:-style|-palette)?|glass-material)(?=\s|[~|^$*]?=|\])/i;

export function checkComponentThemeBranches(relPath: string, css: string, lineOffset = 0): UiContractViolation[] {
  if (!/^src\/(?:components|views)\//.test(relPath)) return [];
  const violations: UiContractViolation[] = [];
  const permitted = THEME_BRANCH_EXCEPTIONS.get(relPath);
  try {
    const report = (target: string, line = 1) => {
      const selector = target.replace(/\s+/g, ' ').trim();
      if (!COMPONENT_THEME_BRANCH.test(selector) || permitted?.has(selector)) return;
      violations.push({
        rule: 'no-component-theme-branches',
        file: relPath,
        line: lineOffset + line,
        detail: `Consume a semantic token instead of "${selector}". Structural exceptions require an exact selector and rationale.`,
      });
    };
    const parsed = parseCss(css, { from: relPath });
    parsed.walkRules(rule => report(rule.selector, rule.source?.start?.line));
    parsed.walkAtRules('scope', rule => report(`@scope ${rule.params}`, rule.source?.start?.line));
  } catch (error) {
    violations.push({ rule: 'ui-contract-css-parse', file: relPath, line: lineOffset + 1, detail: String(error) });
  }
  return violations;
}

export function checkCssContracts(relPath: string, css: string, lineOffset = 0): UiContractViolation[] {
  const clean = stripCssComments(css);
  const violations: UiContractViolation[] = [];

  for (const rule of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1].trim();
    const body = rule[2];
    const ruleLine = lineOffset + lineNumber(clean, rule.index);

    const strippedNot = selector.replace(/:not\([^)]*\)/g, '');
    if (/(?::disabled|\[disabled\]|\[aria-disabled=['"]?true['"]?\])/.test(strippedNot) && !/::(?:before|after)\b/.test(strippedNot)) {
      for (const op of body.matchAll(/(?<![-\w])opacity\s*:\s*([0-9.]+)/g)) {
        const val = Number(op[1]);
        if (Number.isFinite(val) && val < 1) {
          violations.push({
            rule: 'no-disabled-opacity',
            file: relPath,
            line: ruleLine,
            detail: `Disabled rule dims text with opacity: ${op[1]}; use color: var(--text-disabled) with opacity: 1.`,
          });
        }
      }
    }

    if (/background-clip\s*:\s*text\b/i.test(body)) {
      const selectors = selector.split(',').map(s => s.trim()).filter(Boolean);
      const invalid = selectors.filter(s => !BG_CLIP_TEXT_ALLOWLIST.test(s));
      if (invalid.length) {
        violations.push({
          rule: 'background-clip-text-allowlist',
          file: relPath,
          line: ruleLine,
          detail: `background-clip: text is only allowed on .hero-title, .page-header headings, or .title-gradient (got: ${invalid.join(', ')}).`,
        });
      }
    }
  }

  if (relPath !== 'src/assets/css/tailwind.css') {
    for (const imp of clean.matchAll(/@import\s+['"][^'"]*tailwind\.css['"]/g)) {
      violations.push({
        rule: 'no-duplicate-tailwind-import',
        file: relPath,
        line: lineOffset + lineNumber(clean, imp.index),
        detail: 'Use @reference "./tailwind.css" instead of @import in component/partial CSS.',
      });
    }
  }

  return violations;
}

export function checkTailwindTemplateHygiene(relPath: string, source: string): UiContractViolation[] {
  const violations: UiContractViolation[] = [];
  for (const match of source.matchAll(/tw:[a-z-]+-\$\{/g)) {
    violations.push({
      rule: 'no-dynamic-tailwind-class',
      file: relPath,
      line: lineNumber(source, match.index),
      detail: `Dynamic Tailwind class concatenation (${match[0]}...) breaks static scanning; use CSS custom properties or explicit class maps.`,
    });
  }
  return violations;
}

export function checkLazyRoutes(rootDir = ROOT): UiContractViolation[] {
  const relPath = 'src/router/index.ts';
  const abs = path.join(rootDir, relPath);
  if (!fs.existsSync(abs)) {
    return [{ rule: 'lazy-route-views', file: relPath, line: 1, detail: 'Router source is missing.' }];
  }
  const source = fs.readFileSync(abs, 'utf8');
  const violations: UiContractViolation[] = [];
  for (const match of source.matchAll(/^import\s+(?!type\b)[^\n]*?from\s+['"](?:@\/|\.\.?\/)views\/[^'"]+['"]/gm)) {
    violations.push({
      rule: 'lazy-route-views',
      file: relPath,
      line: lineNumber(source, match.index),
      detail: 'Route views must be lazy-loaded via () => import(...), not eagerly imported.',
    });
  }
  return violations;
}

export function checkArchiveIconHygiene(rootDir = ROOT): UiContractViolation[] {
  const targets: string[] = [];
  const mainIcon = 'src/components/visual/ArchiveIcon.vue';
  if (fs.existsSync(path.join(rootDir, mainIcon))) targets.push(mainIcon);
  const iconDir = path.join(rootDir, 'src/components/visual/icons');
  if (fs.existsSync(iconDir)) {
    for (const ent of fs.readdirSync(iconDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.ts')) {
        targets.push(`src/components/visual/icons/${ent.name}`);
      }
    }
  }
  if (!targets.length) {
    return [{ rule: 'archive-icon-no-hardcoded-color', file: mainIcon, line: 1, detail: 'No ArchiveIcon source files found.' }];
  }
  const violations: UiContractViolation[] = [];
  for (const relPath of targets) {
    const source = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    const clean = source.replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '))
      .replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length));
    for (const match of clean.matchAll(/(?:#[0-9a-fA-F]{3,8}\b|rgba?\s*\()/g)) {
      violations.push({
        rule: 'archive-icon-no-hardcoded-color',
        file: relPath,
        line: lineNumber(source, match.index),
        detail: `ArchiveIcon definitions must inherit currentColor, not hardcode ${match[0]}.`,
      });
    }
  }
  return violations;
}

export function checkDesignTokenParity(rootDir = ROOT): UiContractViolation[] {
  const designPath = path.join(rootDir, 'DESIGN.md');
  const tokensPath = path.join(rootDir, sources.DESIGN_SYSTEM);
  if (!fs.existsSync(tokensPath)) {
    return [{ rule: 'design-token-parity', file: sources.DESIGN_SYSTEM, line: 1, detail: 'Design token stylesheet is missing.' }];
  }
  if (!fs.existsSync(designPath)) {
    return [{ rule: 'design-token-parity', file: 'DESIGN.md', line: 1, detail: 'DESIGN.md color frontmatter is missing.' }];
  }

  const designRaw = fs.readFileSync(designPath, 'utf8');
  const fmMatch = designRaw.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) {
    return [{ rule: 'design-token-parity', file: 'DESIGN.md', line: 1, detail: 'DESIGN.md has no YAML color frontmatter.' }];
  }

  const fmColors: Record<string, string> = {};
  const frontmatter = fmMatch[1].split(/\r?\n/);
  const colorsStart = frontmatter.findIndex(line => /^colors:[ \t]*(?:#.*)?$/.test(line));
  if (colorsStart !== -1) {
    for (const line of frontmatter.slice(colorsStart + 1)) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      if (!/^[ \t]/.test(line)) break;
      const m = line.match(/^[ \t]+([a-z0-9-]+):[ \t]*(['"])(#[\da-fA-F]{3,8})\2[ \t]*(?:#.*)?$/);
      if (m) fmColors[m[1]] = m[3].toLowerCase();
    }
  }

  const tokensCss = stripCssComments(fs.readFileSync(tokensPath, 'utf8'));
  const rootBlock = tokensCss.match(/:root\s*\{([\s\S]*?)\}/);
  const cssTokens: Record<string, string> = {};
  if (rootBlock) {
    for (const m of rootBlock[1].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\s*;/g)) {
      cssTokens[m[1]] = m[2].toLowerCase();
    }
  }

  const violations: UiContractViolation[] = [];
  for (const [fmKey, cssKey] of DESIGN_TOKEN_MAP) {
    const expected = fmColors[fmKey];
    const actual = cssTokens[cssKey];
    if (!expected || actual !== expected) {
      violations.push({
        rule: 'design-token-parity',
        file: 'DESIGN.md',
        line: 1,
        detail: expected
          ? `DESIGN.md colors.${fmKey} (${expected}) != tokens.css ${cssKey} (${actual ?? 'missing'}).`
          : `DESIGN.md colors.${fmKey} is missing or is not a quoted hex color.`,
      });
    }
  }
  return violations;
}

export function checkRouteTransitionTokenParity(rootDir = ROOT): UiContractViolation[] {
  const tokensRel = sources.DESIGN_SYSTEM;
  const routeRel = 'src/composables/useRouteTransition.ts';
  const tokensPath = path.join(rootDir, tokensRel);
  const routePath = path.join(rootDir, routeRel);
  if (!fs.existsSync(tokensPath) || !fs.existsSync(routePath)) return [];
  const tokensCss = stripCssComments(fs.readFileSync(tokensPath, 'utf8'));
  const routeTs = fs.readFileSync(routePath, 'utf8');
  const violations: UiContractViolation[] = [];
  const cssDuration = tokensCss.match(/--motion-route\s*:\s*(\d+)ms\s*;/)?.[1];
  const tsDuration = routeTs.match(/\bROUTE_DURATION\s*=\s*(\d+)\b/)?.[1];
  if (!cssDuration || !tsDuration || cssDuration !== tsDuration) {
    violations.push({
      rule: 'route-transition-token-parity',
      file: routeRel,
      line: 1,
      detail: `ROUTE_DURATION (${tsDuration ?? 'missing'}) != tokens.css --motion-route (${cssDuration ?? 'missing'}ms).`,
    });
  }
  const cssEasing = tokensCss.match(/--ease-out\s*:\s*([^;]+);/)?.[1]?.replace(/\s+/g, ' ').trim();
  const tsEasing = routeTs.match(/\bROUTE_EASING\s*=\s*['"]([^'"]+)['"]/)?.[1]?.replace(/\s+/g, ' ').trim();
  if (!cssEasing || !tsEasing || cssEasing !== tsEasing) {
    violations.push({
      rule: 'route-transition-token-parity',
      file: routeRel,
      line: 1,
      detail: `ROUTE_EASING (${tsEasing ?? 'missing'}) != tokens.css --ease-out (${cssEasing ?? 'missing'}).`,
    });
  }
  return violations;
}

export function collectUiContractViolations(rootDir = ROOT): UiContractViolation[] {
  const violations: UiContractViolation[] = [];
  function existingFiles(files: string[], directory: string, label: string) {
    const existing = files.filter(file => fs.existsSync(path.join(rootDir, file)));
    if (!existing.length) {
      violations.push({ rule: 'ui-contract-sources', file: directory, line: 1, detail: `No ${label} found to check.` });
    }
    return existing;
  }
  for (const relPath of existingFiles(sources.appCssFiles(rootDir), 'src/assets/css', 'application CSS files')) {
    violations.push(...checkCssContracts(relPath, fs.readFileSync(path.join(rootDir, relPath), 'utf8')));
  }
  for (const relPath of sources.componentCssFiles(rootDir)) {
    const raw = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    violations.push(...checkCssContracts(relPath, raw), ...checkComponentThemeBranches(relPath, raw));
  }
  for (const relPath of existingFiles(sources.sfcFiles(rootDir), 'src', 'Vue single-file components')) {
    const raw = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    violations.push(...checkNativeControls(relPath, raw));
    violations.push(...checkTailwindTemplateHygiene(relPath, raw));
    for (const styleMatch of raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      const lineOffset = lineNumber(raw, styleMatch.index) - 1;
      violations.push(...checkCssContracts(relPath, styleMatch[1], lineOffset), ...checkComponentThemeBranches(relPath, styleMatch[1], lineOffset));
    }
  }
  for (const relPath of existingFiles(sources.utilityScriptFiles(rootDir), 'src', 'utility script files')) {
    violations.push(...checkTailwindTemplateHygiene(relPath, fs.readFileSync(path.join(rootDir, relPath), 'utf8')));
  }
  violations.push(...checkLazyRoutes(rootDir));
  violations.push(...checkArchiveIconHygiene(rootDir));
  violations.push(...checkDesignTokenParity(rootDir));
  violations.push(...checkRouteTransitionTokenParity(rootDir));
  return violations;
}

function main() {
  const violations = collectUiContractViolations();
  if (!violations.length) {
    console.log('UI & architecture contracts passed (0 violations).');
    return;
  }
  console.error(`UI & architecture contracts failed (${violations.length} violations):`);
  for (const v of violations) {
    console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.detail}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) main();
