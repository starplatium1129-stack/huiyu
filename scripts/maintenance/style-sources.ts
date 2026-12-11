import fs from 'node:fs';
import path from 'node:path';

/**
 * scripts/maintenance/style-sources.js
 *
 * 样式门槛的唯一取样口。
 *
 * 对比度、字面量、颜色与动效检查共用应用实际加载的样式来源：
 * `src/assets/css/`、各 SFC 的 <style> 块、Tailwind 类与静态文档。
 *
 * 所有门槛必须从这里取文件，新增样式载体也只改这一处。
 */


const ROOT = path.resolve(import.meta.dirname, '..', '..');

function rel(abs: string) {
  return path.relative(ROOT, abs).split(path.sep).join('/');
}

function walk(dir: string, test: (name: string) => boolean, includeArchive = false): string[] {
  const abs = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(abs, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || (entry.name === 'archive' && !includeArchive)) continue;
      out.push(...walk(full, test, includeArchive));
    } else if (test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function sourceFiles(rootDir: string, dir: string, test: (name: string) => boolean) {
  return walk(path.resolve(rootDir, dir), test).map(file => path.relative(rootDir, file).split(path.sep).join('/')).sort();
}

/** 应用真正加载的样式表（src/main.ts + 各视图 import） */
function appCssFiles(rootDir = ROOT) {
  return sourceFiles(rootDir, 'src/assets/css', name => name.endsWith('.css'));
}

/** Standalone component styles share the SFC theme policy. */
export function componentCssFiles(rootDir = ROOT) {
  return ['src/components', 'src/views'].flatMap(dir => sourceFiles(rootDir, dir, name => name.endsWith('.css')));
}

/** 单文件组件 */
function sfcFiles(rootDir = ROOT) {
  return sourceFiles(rootDir, 'src', name => name.endsWith('.vue'));
}

/** Tailwind also scans TS class maps; tests/declarations are not application UI. */
function utilityScriptFiles(rootDir = ROOT) {
  return sourceFiles(rootDir, 'src', name => name.endsWith('.ts') && !/\.(?:spec|d)\.ts$/.test(name));
}

/** 仍在服务端直出的静态页（docs/），以及 SPA 入口 */
function staticHtmlFiles() {
  const files: any[] = [];
  if (fs.existsSync(path.join(ROOT, 'index.html'))) files.push('index.html');
  files.push(...walk('docs', (n: string) => n.endsWith('.html'), true).map(rel).sort());
  return files;
}

/** docs/ 仍在加载的遗留样式表 */
function legacyDocsCssFiles() {
  return walk('css', (n: string) => n.endsWith('.css')).map(rel).sort();
}

function read(relPath: string) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

/** 抽出 SFC 的 <style> 块内容 */
function sfcStyleBlocks(source: string) {
  let css = '';
  for (const match of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) css += match[1] + '\n';
  return css;
}

/** 设计系统 token 定义所在的文件（应用加载的那一份） */
const DESIGN_SYSTEM = 'src/assets/css/design/tokens.css';

/** Source-level policy checks for the prefixed utilities used by this app.
 * This is not a CSS compiler: Tailwind still validates and builds candidates.
 * Keeping their policy-relevant declarations visible prevents @apply/classes
 * from bypassing the same literal and compositor gates as handwritten CSS.
 */
interface TailwindUtility {
  candidate: string;
  index: number;
  line: number;
  declarations: Array<{ property: string; value: string }>;
}

const layout: Record<string, string> = {
  w: 'width', h: 'height', 'min-w': 'min-width', 'min-h': 'min-height',
  'max-w': 'max-width', 'max-h': 'max-height', top: 'top', bottom: 'bottom',
  left: 'left', right: 'right', inset: 'inset', 'inset-x': 'inset-inline', 'inset-y': 'inset-block',
  start: 'inset-inline-start', end: 'inset-inline-end', p: 'padding', m: 'margin',
  pt: 'padding-top', pb: 'padding-bottom', pl: 'padding-left', pr: 'padding-right',
  mt: 'margin-top', mb: 'margin-bottom', ml: 'margin-left', mr: 'margin-right',
  px: 'padding-inline', py: 'padding-block', mx: 'margin-inline', my: 'margin-block',
  'grid-cols': 'grid-template-columns', 'grid-rows': 'grid-template-rows',
  gap: 'gap', 'gap-x': 'column-gap', 'gap-y': 'row-gap', basis: 'flex-basis',
};
const layoutEntries = Object.entries(layout).sort(([a], [b]) => b.length - a.length);
const colorPrefixes = /^(bg|text|border(?:-[xytrblse])?|ring|ring-offset|outline|accent|caret|fill|stroke|decoration|from|via|to|shadow|inset-shadow|divide-[xy])$/;
const literalColor = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const colorProperties = /^(?:color|background(?:-color|-image)?|border(?:-[\w-]+)?|(?:box|text)-shadow|(?:outline|text-decoration|caret|accent|fill|stroke)(?:-color)?|--tw-gradient-.+)$/;

function coreUtility(candidate: string) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < candidate.length; i++) {
    if (candidate[i] === '[' || candidate[i] === '(') depth++;
    else if (candidate[i] === ']' || candidate[i] === ')') depth--;
    else if (candidate[i] === ':' && depth === 0) start = i + 1;
  }
  return candidate.slice(start).replace(/^!|!$/g, '');
}

function decode(value: string) {
  return value.replace(/(?<!\\)_/g, ' ').replace(/\\_/g, '_');
}

function utilityDeclarations(candidate: string): TailwindUtility['declarations'] {
  const core = coreUtility(candidate);
  const declaration = (property: string, value: string) => [{ property, value }];
  const size = (value: string) => [{ property: 'width', value }, { property: 'height', value }];
  if (core.startsWith('[') && core.endsWith(']')) {
    const match = core.slice(1, -1).match(/^([\w-]+):(.+)$/);
    return match ? declaration(match[1], decode(match[2])) : [];
  }
  const arbitrary = core.match(/^-?([\w-]+)-\[([\s\S]+)\](?:\/[^\s]+)?$/);
  if (arbitrary) {
    const [, prefix, raw] = arbitrary;
    const value = decode(raw).replace(/^(?:color|length|percentage|number):/, '');
    if (prefix === 'text' && (/^(?:length|percentage):/.test(raw) || /^(?:[-.\d]|calc\(|clamp\(|min\(|max\()/i.test(value))) return declaration('font-size', value);
    if (/^rounded(?:-[\w-]+)?$/.test(prefix)) return declaration('border-radius', value);
    if (prefix === 'z') return declaration('z-index', value);
    if (prefix === 'transition') return declaration('transition-property', value);
    if (prefix === 'animate') return declaration('animation', value);
    if (prefix === 'ease') return declaration('transition-timing-function', value);
    if (prefix === 'size') return size(value);
    if (layout[prefix]) return declaration(layout[prefix], value);
    if (colorPrefixes.test(prefix)) {
      const property = prefix === 'text' ? 'color' : prefix === 'bg' ? 'background' : `${prefix}-color`;
      return declaration(property, value);
    }
  }
  if (core === 'transition-all') return declaration('transition-property', 'all');
  if (core === 'transition-none') return declaration('transition-property', 'none');
  if (/^-?z-\d+$/.test(core)) return declaration('z-index', core.replace(/^-?z-/, core.startsWith('-') ? '-' : ''));
  const layoutCore = core.replace(/^-/, '');
  if (layoutCore.startsWith('size-')) return size(layoutCore.slice(5));
  for (const [prefix, property] of layoutEntries) {
    if (layoutCore.startsWith(`${prefix}-`)) return declaration(property, layoutCore.slice(prefix.length + 1));
  }
  return [];
}

/** Complete candidates include variants/arbitrary selectors; comments are ignored. */
export function tailwindUtilities(source: string): TailwindUtility[] {
  const text = source.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, ' '));
  const result: TailwindUtility[] = [];
  let line = 1;
  let lineCursor = 0;
  for (const match of text.matchAll(/\btw:/g)) {
    const start = match.index;
    for (let pos = text.indexOf('\n', lineCursor); pos !== -1 && pos < start; pos = text.indexOf('\n', pos + 1)) {
      line++;
    }
    lineCursor = start;
    let depth = 0;
    let end = start;
    for (; end < text.length; end++) {
      const char = text[end];
      if (char === '\\') { end++; continue; }
      if (char === '[' || char === '(') depth++;
      else if (char === ']' || char === ')') { if (!depth) break; depth--; }
      else if (!depth && /[\s'"`<>;{},]/.test(char)) break;
    }
    const candidate = text.slice(start, end);
    result.push({ candidate, index: start, line, declarations: utilityDeclarations(candidate) });
  }
  return result;
}

export function utilityCss(utility: TailwindUtility) {
  return utility.declarations.map(({ property, value }) => `${property}: ${value};`).join(' ');
}

export function expandTailwindApply(css: string) {
  return css.replace(/@apply\s+([^;]+);/g, (_, candidates: string) => tailwindUtilities(candidates).map(utilityCss).join(' '));
}

export function tailwindColorLiterals(source: string) {
  return tailwindUtilities(source).filter(utility => utility.declarations.some(({ property, value }) => {
    if (!colorProperties.test(property) && !property.endsWith('-color')) return false;
    if (literalColor.test(value)) return true;
    // Arbitrary named colors are literals too; CSS keywords and runtime tokens are not.
    return (property === 'color' || property.endsWith('-color') || /^(background|fill|stroke)$/.test(property))
      && /^[a-z]+$/i.test(value) && !/^(transparent|currentcolor|inherit|initial|unset|revert|none)$/i.test(value);
  }));
}

export { ROOT, rel, read, appCssFiles, sfcFiles, utilityScriptFiles, staticHtmlFiles, legacyDocsCssFiles, sfcStyleBlocks, DESIGN_SYSTEM };
