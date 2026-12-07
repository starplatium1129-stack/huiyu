

// 设计 token 统一检查：扫描 HTML <style> 块和 CSS 文件中未被 token 替代的硬编码颜色
// 用法: node scripts/maintenance/lint-colors.js
// npm 快捷: npm run lint:colors

import fs from 'fs';
import path from 'path';

const HEX_RE = /(?<!#)#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b/gi;

// 允许存在的 hex 值（data URLs, design token 初始值, 显式忽略）
const ALLOWED = new Set([
  '#fff', '#000',
  '#f4a6d7', '#f2bb68', '#bba7ff', '#b895ff', '#e7e4ff', '#8b6258',
  '#90d9ff', '#3f93c1',
  '#100d1b', '#171329', '#efedf3', '#f7f6f8',
  '#E8E8F0', '#2C2C3A', '#A8A8C0', '#5A5A6E', '#8C8CA3', '#6F6F80',
  '#17171C', '#FFFFFF', '#ffc1e8',
  '#66BB6A', '#FFA726', '#EF5350', '#42A5F5',
  '#FFD54F', '#F06292', '#81C784', '#64B5F6', '#BA68C8', '#FFB74D',
  '#7656c9', '#ad467f', '#9e3f7b',
  '#e53935',
  '#2E7D32', '#E65100', '#C62828',
  '#FFEBEE', '#FFF3E0', '#E8F5E9',
  '#cf75ab', '#7456a8', '#372c5c', '#b97983', '#72505c', '#33283c',
  '#FF80AB', '#CE93D8', '#AD1457', '#6A1B9A', '#00838F', '#0288D1',
  '#D84315', '#388E3C', '#311B92', '#4FC3F7', '#80DEEA', '#CFD8DC',
  '#37474F', '#7C4DFF', '#B71C1C', '#FF8A65',
  '#e85d75', '#8d1732', '#d6a039', '#7a5210',
  '#521b29', '#ffb4c1', '#4b3817', '#ffd489',
  '#17131b', '#8b5cf6',
  '#0d0b14', '#ff75a0', '#ffa3c2', '#a093b5',
  '#FF9EC4', '#FFD3E0', '#FFB86C', '#FFD8A8', '#C8E6C9', '#BBDEFB',
  '#E1BEE7',
  '#81D4FA', '#F48FB1', '#A5D6A7', '#F8BBD0', '#FFCC80',
  '#FFE082', '#FFB300', '#FF8F00', '#FFF8E1', '#EC407A',
  '#FFF0F5', '#4CAF50', '#1E88E5', '#0D47A1', '#E3F2FD',
  '#8E24AA', '#4A148C', '#F3E5F5', '#FFE0B2', '#F57C00',
  '#FFD08B', '#EFC5FF', '#BD5793', '#9B621F', '#8159B5',
  '#68439C', '#D9A4EF',
  '#4D3D67', '#2A233D', '#171422', '#E9DDF4', '#C8B9DF', '#8C789F',
  '#F5F2ED', '#F0ECE6', '#E0DCE6', '#EBE7EE', '#C8C2D0',
  '#23232A', '#2A2A33', '#14141A', '#3A3A46', '#303039', '#4E4E5C',
  '#3F8F55', '#A96C12', '#D94B52', '#327CA8',
  '#ee2a3c', '#a80d1b', '#77717f', '#4a4553',
].map(hex => hex.toLowerCase()));

// 必须扫应用真正加载的样式:src/assets/css + SFC 的 <style> 块。
// 曾经只扫 tools/docs/css,而 SPA 一个字节都不加载它们 —— 于是 ALLOWED 越长越大,
// 把 HomeView/CharacterView 的硬编码渐变当"允许"收了进来。
import * as sources from './style-sources.ts';
const scanDirs = ['src', 'docs', 'css'];

// 注释里的 hex 是文档示例（常常正是在解释为什么某个值不合格），不是漂移。
// 逐行把注释内容抹成空格，保留行号与行数。
function mask(text: string) {
  return text.replace(/[^\n]/g, ' ');
}

function scanFile(filepath: string) {
  const raw = fs.readFileSync(filepath, 'utf8');

  // New utility declarations use the project's semantic tokens. Hex, CSS color
  // functions and named colors in arbitrary values must not create a new palette.
  const warnings = sources.tailwindColorLiterals(raw).map(utility => ({
    file: filepath, line: utility.line, hex: utility.candidate, text: 'Tailwind 任意颜色必须引用设计令牌',
  }));
  function scanCss(css: string, lineOffset: number) {
    const content = css.replace(/\/\*[\s\S]*?\*\/|@apply\s+[^;]+;/g, mask)
      .replace(/url\(\s*(?:"data:image[^"\n]*"|'data:image[^'\n]*'|data:image[^)]*)\s*\)/gi, mask)
      // Mask token definitions without hiding other declarations on the same line.
      .replace(/(?:^|(?<=[;{]))[ \t]*--[\w-]+[ \t]*:[^;{}\n]*/gm, mask);
    content.split('\n').forEach((line, index) => {
      // Numeric rgba() channels never match HEX_RE.
      for (const hex of line.match(HEX_RE) ?? []) {
        if (ALLOWED.has(hex.toLowerCase())) continue;
        warnings.push({ file: filepath, line: lineOffset + index + 1, hex, text: line.trim().slice(0, 120) });
      }
    });
  }

  if (filepath.endsWith('.css')) {
    scanCss(raw, 0);
  } else if (filepath.endsWith('.html') || filepath.endsWith('.vue')) {
    const markup = raw.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, mask);
    for (const match of markup.matchAll(/(<style(?=\s|>)(?:[^'">]|"[^"]*"|'[^']*')*>)([\s\S]*?)<\/style\s*>/gi)) {
      const lineOffset = markup.slice(0, match.index + match[1].length).split('\n').length - 1;
      scanCss(match[2], lineOffset);
    }
  }

  return warnings;
}

function main() {
  let root = path.join(import.meta.dirname, '..', '..');
  let allWarnings: any[] = [];
  let scannedFiles = 0;

  scanDirs.forEach(function (dir: any) {
    let dirPath = path.join(root, dir);
    if (!fs.existsSync(dirPath)) return;
    walkDir(dirPath);
  });

  function walkDir(dirPath: string) {
    let entries = fs.readdirSync(dirPath, { withFileTypes: true });
    entries.forEach(function (entry: any) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') return;
      let full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'vendor' && entry.name !== 'archive') walkDir(full);
      } else if (entry.name.endsWith('.html') || entry.name.endsWith('.css') || entry.name.endsWith('.vue')
        || (entry.name.endsWith('.ts') && !/\.(?:spec|d)\.ts$/.test(entry.name) && path.relative(root, full).startsWith('src' + path.sep))) {
        allWarnings = allWarnings.concat(scanFile(full));
        scannedFiles++;
      }
    });
  }
  if (!scannedFiles) throw new Error('Color lint found no source files to scan.');

  let counts: Record<string, any> = {};
  allWarnings.forEach(function (w: any) {
    let key = path.relative(root, w.file);
    counts[key] = (counts[key] || 0) + 1;
  });

  if (allWarnings.length === 0) {
    console.log('  ✅ No hardcoded colors found. All colors use design tokens.');
    return;
  }

  console.log('  ⚠️  ' + allWarnings.length + ' hardcoded hex color(s) found:\n');
  let keys = Object.keys(counts).sort();
  keys.forEach(function (f: any) {
    console.log('  ' + f + ' (' + counts[f] + ')');
    allWarnings
      .filter(function (w: any) { return path.relative(root, w.file) === f; })
      .forEach(function (w: any) {
        console.log('    L' + w.line + ': ' + w.hex + '  →  ' + w.text);
      });
    console.log('');
  });

  console.log('  💡 Run "npm run lint:colors" after making CSS changes.');
  console.log('     See src/assets/css/design/tokens.css for token reference.');

  // 之前无论发现多少漂移都以 0 退出 —— 等于只是打印,进不了门槛。
  if (process.argv.includes('--check')) process.exitCode = 1;
}

if (import.meta.main) main();
