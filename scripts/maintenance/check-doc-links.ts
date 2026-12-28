import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '../..');

function documents(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git') return [];
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? documents(file) : /\.(md|html)$/.test(entry.name) ? [file] : [];
  });
}

function activeMarkdownDocs(rootDir = root): string[] {
  const list: string[] = [];
  if (fs.existsSync(path.join(rootDir, 'docs'))) {
    list.push(...documents(path.join(rootDir, 'docs')).filter(f => f.endsWith('.md')));
  }
  for (const rel of [
    'README.md', 'README_zh.md', 'README_ja.md', 'DESIGN.md', 'AGENTS.md', 'AGENT_INSTALL.md', 'STARTUP.md',
    'desktop-tauri/src-tauri/installer/vendor/README.md',
  ]) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) list.push(abs);
  }
  const rsDocs = path.join(rootDir, 'runtime-rs/docs');
  if (fs.existsSync(rsDocs)) list.push(...documents(rsDocs).filter(f => f.endsWith('.md')));
  const toolsDir = path.join(rootDir, 'tools');
  if (fs.existsSync(toolsDir)) {
    list.push(...documents(toolsDir).filter(f => path.basename(f).toLowerCase() === 'readme.md'));
  }
  return [...new Set(list)].sort();
}

export function markdownHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  const body = markdown.replace(/```[\s\S]*?```/g, '');
  for (const match of body.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const raw = match[1]
      .replace(/<[^>]+>/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .trim()
      .toLowerCase();
    const base = raw
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    if (!base) continue;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    slugs.add(count === 0 ? base : `${base}-${count}`);
  }
  return slugs;
}

function generatedSourceExists(target: string): boolean {
  const relative = path.relative(root, target).replaceAll('\\', '/');
  const script = /^scripts\/(?!archive\/).*\.m?js$/.test(relative) && !relative.includes('/vendor/');
  const browser = /^(?:tools\/.*|assets\/theme-bootstrap|docs\/guides\/prompts\/[^/]+)\.js$/.test(relative);
  if ((!script && !browser) || /\.d\.m?js$/.test(relative)) return false;
  const source = target.replace(/\.mjs$/, '.mts').replace(/\.js$/, '.ts');
  return fs.statSync(source, { throwIfNoEntry: false })?.isFile() === true;
}
export function checkDocCommandContracts(rootDir = root): string[] {
  const errors: string[] = [];
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return ['package.json is missing'];
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
  const npmScripts = new Set(Object.keys(pkg.scripts ?? {}));

  const wfFiles = [
    path.join(rootDir, 'scripts/workflow.ts'),
    path.join(rootDir, 'scripts/lib/workflow-registry-extra.ts'),
  ];
  const workflows = new Set<string>();
  for (const wfFile of wfFiles) {
    if (!fs.existsSync(wfFile)) continue;
    const src = fs.readFileSync(wfFile, 'utf8');
    for (const m of src.matchAll(/(?:^|[{,\s])'([a-z0-9]+(?::[a-z0-9-]+)*)'\s*:\s*\{/gm)) {
      workflows.add(m[1]);
    }
  }

  const mdFiles = activeMarkdownDocs(rootDir)
    .filter(file => !file.replaceAll('\\', '/').includes('/docs/releases/'));

  for (const file of mdFiles) {
    const rel = path.relative(rootDir, file).replaceAll('\\', '/');
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
      const script = m[1];
      if (!npmScripts.has(script)) {
        errors.push(`${rel}: unknown npm script "npm run ${script}"`);
      }
    }
    for (const m of text.matchAll(/\bnpm\s+run\s+(?:wf|workflow)\s+--\s+([a-z0-9]+(?::[a-z0-9-]+)*)/g)) {
      const wfName = m[1];
      if (!workflows.has(wfName)) {
        errors.push(`${rel}: unknown workflow "npm run wf -- ${wfName}"`);
      }
    }
  }
  return errors;
}

export function checkHtmlPlaceholderLinks(rootDir = root): string[] {
  const files = [
    ...(fs.existsSync(path.join(rootDir, 'docs')) ? documents(path.join(rootDir, 'docs')) : []),
    ...['README.md', 'README_zh.md', 'README_ja.md', 'AGENTS.md', 'STARTUP.md'].map(file => path.join(rootDir, file)).filter(file => fs.existsSync(file)),
  ];
  const errors: string[] = [];
  for (const file of files) {
    const rel = path.relative(rootDir, file).replaceAll('\\', '/');
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    if (/\bhref=["']#["']/.test(text)) {
      errors.push(`${rel}: contains dead placeholder link href="#"`);
    }
  }
  return errors;
}

export function checkDocCodePathContracts(rootDir = root): string[] {
  const errors: string[] = [];
  const mdFiles = activeMarkdownDocs(rootDir)
    .filter(file => !file.replaceAll('\\', '/').includes('/docs/releases/'));
  const codePathRe = /(?:^|[\s`"'(=])((?:src|scripts|tools|blood-runtime|contracts|runtime-rs|desktop-tauri|types)\/[A-Za-z0-9_./-]+\.(?:ts|mts|js|mjs|vue|blood|c|rs|py|ps1|json|toml|nsh|nsi|patch|cuh|hpp|cu))(?:::\S+|:\d+(?:-\d+)?)?(?=$|[\s`"'),;:!?）\]，。；：])/gm;
  for (const file of mdFiles) {
    const rel = path.relative(rootDir, file).replaceAll('\\', '/');
    const text = fs.readFileSync(file, 'utf8');
    const seen = new Set<string>();
    for (const m of text.matchAll(codePathRe)) {
      const candidate = m[1].replace(/\/+$/, '');
      if (seen.has(candidate) || candidate.includes('...')) continue;
      // Repo `src/` is the Vue/TS frontend; `src/*.rs|*.hpp|*.cu` are crate-relative or upstream C++ paths.
      if (candidate.startsWith('src/') && /\.(?:rs|hpp|cu|cuh)$/.test(candidate)) continue;
      // Skip ignored runtime/build/generated output paths intentionally absent from clean checkouts.
      if (/^desktop-tauri\/src-tauri\/(?:binaries|target|resources|installer\/generated)\//.test(candidate)) continue;
      if (/^runtime-rs\/target\//.test(candidate)) continue;
      if (/^tools\/inference\/sdcpp-ada\/sd-server-png\.exe$/.test(candidate)) continue;
      seen.add(candidate);
      const abs = path.join(rootDir, candidate);
      if (!fs.existsSync(abs) && !generatedSourceExists(abs)) {
        errors.push(`${rel}: missing referenced code path \`${candidate}\``);
      }
    }
  }
  return errors;
}

export function checkDocEnvVarContracts(rootDir = root): string[] {
  const errors: string[] = [];
  const mdFiles = activeMarkdownDocs(rootDir)
    .filter(file => !file.replaceAll('\\', '/').includes('/docs/releases/'));
  const docRefs: Array<[string, string]> = [];
  const remaining = new Set<string>();
  for (const file of mdFiles) {
    const rel = path.relative(rootDir, file).replaceAll('\\', '/');
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    const seen = new Set<string>();
    for (const m of text.matchAll(/`((?:AICS|HUIYU)_[A-Z0-9_]{3,})(?:=[^`]*)?`/g)) {
      const name = m[1];
      if (seen.has(name) || name.endsWith('_')) continue;
      seen.add(name);
      remaining.add(name);
      docRefs.push([rel, name]);
    }
  }
  if (!remaining.size) return errors;

  // Check backend/script/desktop/tools roots first so passing runs short-circuit before scanning 1,800+ frontend files;
  // still walks all 5 roots (including `src`) whenever any documented env var remains unresolved.
  const sourceRoots = ['blood-runtime', 'scripts', 'tools', 'src'];
  const envRe = /\b((?:AICS|HUIYU)_[A-Z0-9_]{3,})\b/g;
  function scanCode(dir: string) {
    if (!remaining.size || !fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!remaining.size) return;
      if (['node_modules', 'target', 'dist', 'resources', 'archive', '.git', '__pycache__'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) scanCode(full);
      else if (/\.(?:ts|mts|js|mjs|vue|blood|c|rs|py|ps1|bat|cmd|cs|cu|cuh|cpp|hpp|h|nsh|nsi|json|toml)$/.test(ent.name)) {
        const content = fs.readFileSync(full, 'utf8');
        if (!content.includes('AICS_') && !content.includes('HUIYU_')) continue;
        for (const m of content.matchAll(envRe)) {
          if (remaining.delete(m[1]) && !remaining.size) return;
        }
      }
    }
  }
  for (const sr of sourceRoots) {
    if (!remaining.size) break;
    scanCode(path.join(rootDir, sr));
  }
  for (const [rel, name] of docRefs) {
    if (remaining.has(name)) {
      errors.push(`${rel}: documented env var \`${name}\` not found in codebase`);
    }
  }
  return errors;
}

const MAX_AGENTS_BYTES = 1200;
const MAX_BENCHMARKS_BYTES = 20 * 1024;
const FORBIDDEN_PARALLEL_AGENT_RULES = [
  '.cursorrules',
  '.cursor/rules',
  'CLAUDE.md',
  '.claude/CLAUDE.md',
  'GEMINI.md',
  '.gemini/GEMINI.md',
];
const DISALLOWED_EPHEMERAL_DOC_RE = /(?:^|\/)(?:docs|runtime-rs\/docs)\/.*-(?:plan|handoff|parity|benchmark|performance)\.md$/i;

export function checkAgentTextBudgets(rootDir = root): string[] {
  const errors: string[] = [];

  const agentsPath = path.join(rootDir, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    const size = fs.statSync(agentsPath).size;
    if (size > MAX_AGENTS_BYTES) {
      errors.push(`AGENTS.md: ${size} bytes exceeds ${MAX_AGENTS_BYTES}-byte budget; convert enforceable rules into lint/types/contract tests instead of adding prose.`);
    }
  }

  for (const rel of FORBIDDEN_PARALLEL_AGENT_RULES) {
    if (fs.existsSync(path.join(rootDir, rel))) {
      errors.push(`${rel}: duplicate agent instruction file is disallowed; keep AGENTS.md as the single concise root instruction or enforce rules in code.`);
    }
  }

  const benchPath = path.join(rootDir, 'docs/benchmarks.md');
  if (fs.existsSync(benchPath)) {
    const size = fs.statSync(benchPath).size;
    if (size > MAX_BENCHMARKS_BYTES) {
      errors.push(`docs/benchmarks.md: ${size} bytes exceeds ${MAX_BENCHMARKS_BYTES}-byte archive budget; keep only concise verified tables and drop superseded entries.`);
    }
  }

  const rsDocsDir = path.join(rootDir, 'runtime-rs/docs');
  if (fs.existsSync(rsDocsDir)) {
    for (const file of documents(rsDocsDir).filter(f => f.endsWith('.md'))) {
      const rel = path.relative(rootDir, file).replaceAll('\\', '/');
      errors.push(`${rel}: avoid standalone runtime-rs/docs specs; encode invariants as Rust types/tests or module doc comments, and log verified benchmarks in docs/benchmarks.md.`);
    }
  }

  const docsDir = path.join(rootDir, 'docs');
  if (fs.existsSync(docsDir)) {
    const entrySources = [
      'docs/INDEX.md', 'docs/guides/README.md', 'README.md', 'README_zh.md', 'README_ja.md',
      'STARTUP.md', 'AGENT_INSTALL.md', 'scripts/workflow.ts',
    ].map(rel => path.join(rootDir, rel)).filter(p => fs.existsSync(p))
      .map(p => fs.readFileSync(p, 'utf8')).join('\n');

    for (const file of documents(docsDir).filter(f => f.endsWith('.md'))) {
      const rel = path.relative(rootDir, file).replaceAll('\\', '/');
      if (DISALLOWED_EPHEMERAL_DOC_RE.test(rel)) {
        errors.push(`${rel}: ephemeral plan/handoff/benchmark doc is disallowed; fold verified numbers into docs/benchmarks.md or enforce rules via lint/tests.`);
      }
      if (rel === 'docs/INDEX.md' || rel === 'docs/guides/README.md' || rel.startsWith('docs/releases/')) continue;
      const base = path.basename(rel);
      if (!entrySources.includes(base)) {
        errors.push(`${rel}: orphan markdown doc has no entry link in docs/INDEX.md, docs/guides/README.md, README*, STARTUP.md, AGENT_INSTALL.md, or scripts/workflow.ts.`);
      }
    }
  }

  return errors;
}

export function checkReleaseIndexParity(rootDir = root): string[] {
  const pkgPath = path.join(rootDir, 'package.json');
  const indexPath = path.join(rootDir, 'docs/INDEX.md');
  if (!fs.existsSync(pkgPath) || !fs.existsSync(indexPath)) return [];
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
  const version = pkg.version?.trim();
  if (!version) return [];
  const releaseFile = `releases/v${version}.md`;
  if (!fs.existsSync(path.join(rootDir, 'docs', releaseFile))) return [];
  const indexText = fs.readFileSync(indexPath, 'utf8');
  return indexText.includes(releaseFile)
    ? []
    : [`docs/INDEX.md: missing link to current release note ${releaseFile}`];
}

function check() {
  const files = [...new Set([
    ...documents(path.join(root, 'docs')),
    ...activeMarkdownDocs(root),
  ])].sort();
  const errors: string[] = [];
  const repositoryLinks = new Map<string, string[]>();
  const slugCache = new Map<string, Set<string>>();
  const getSlugs = (absPath: string) => {
    let cached = slugCache.get(absPath);
    if (!cached) {
      cached = markdownHeadingSlugs(fs.readFileSync(absPath, 'utf8'));
      slugCache.set(absPath, cached);
    }
    return cached;
  };
  const appPaths = new Set([...fs.readFileSync(path.join(root, 'src/router/index.ts'), 'utf8').matchAll(/path:\s*['"]([^'"]*)['"]/g)].map(match => '/' + match[1].replace(/^\//, '')));
  let links = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
    const urls = [...text.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1]);
    urls.push(...[...text.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)].map(match => match[1]));
    for (let rawUrl of urls) {
      if (/^(?:[\w+.-]+:|\/\/)/.test(rawUrl)) continue;
      const cleaned = rawUrl.replace(/^<|>$/g, '');
      const hashIdx = cleaned.indexOf('#');
      const rawAnchor = hashIdx >= 0 ? cleaned.slice(hashIdx + 1) : '';
      let url = (hashIdx >= 0 ? cleaned.slice(0, hashIdx) : cleaned).split('?')[0];
      if (!url) {
        if (rawAnchor && file.endsWith('.md')) {
          let anchor = rawAnchor;
          try { anchor = decodeURIComponent(anchor); } catch {}
          if (!getSlugs(file).has(anchor.toLowerCase())) {
            errors.push(`${path.relative(root, file).replaceAll('\\', '/')}: missing heading anchor #${anchor}`);
          }
        }
        continue;
      }
      if (/[{}<>*]/.test(url) || (url.startsWith('/') && !/\.[a-z0-9]+$/i.test(url))) continue;
      try { url = decodeURIComponent(url); } catch { /* Report the original malformed path. */ }
      const target = url.startsWith('/') ? path.join(root, url.slice(1)) : path.resolve(path.dirname(file), url);
      links += 1;
      const route = '/' + path.relative(root, target).replaceAll('\\', '/');
      if (!generatedSourceExists(target) && !appPaths.has(route)) {
        const label = path.relative(root, file).replaceAll('\\', '/') + ': ' + url;
        if (!fs.existsSync(target)) errors.push(label);
        else {
          repositoryLinks.set(route.slice(1), [...(repositoryLinks.get(route.slice(1)) ?? []), label]);
          if (rawAnchor && target.endsWith('.md') && fs.statSync(target).isFile()) {
            let anchor = rawAnchor;
            try { anchor = decodeURIComponent(anchor); } catch {}
            if (!getSlugs(target).has(anchor.toLowerCase())) {
              errors.push(`${path.relative(root, file).replaceAll('\\', '/')}: broken heading anchor ${url}#${anchor}`);
            }
          }
        }
      }
    }
  }
  const redirects: unknown = JSON.parse(fs.readFileSync(path.join(root, 'docs/redirects.json'), 'utf8'));
  if (!redirects || typeof redirects !== 'object' || Array.isArray(redirects)) throw new Error('Invalid document redirects: expected an object');
  for (const [old, target] of Object.entries(redirects as Record<string, unknown>)) {
    if (!old.startsWith('/docs/') || typeof target !== 'string' || !target.startsWith('/docs/') || target.includes('..')
      || (!fs.existsSync(path.join(root, target.slice(1))) && !generatedSourceExists(path.join(root, target.slice(1))))) errors.push('Invalid document redirect: ' + old + ' -> ' + String(target));
    else if (!generatedSourceExists(path.join(root, target.slice(1)))) {
      repositoryLinks.set(target.slice(1), [...(repositoryLinks.get(target.slice(1)) ?? []), 'Document redirect: ' + old + ' -> ' + target]);
    }
  }
  if (repositoryLinks.size) {
    // Local evidence can exist here while being absent from every clean CI checkout.
    // Batch the query; tracked files remain valid even beneath an ignored directory.
    const ignored = spawnSync('git', ['check-ignore', '--stdin', '-z'], {
      cwd: root, input: [...repositoryLinks.keys()].join('\0') + '\0', encoding: 'utf8',
    });
    if (ignored.error || (ignored.status !== 0 && ignored.status !== 1)) {
      errors.push('Cannot verify portable document links: ' + (ignored.error?.message || ignored.stderr.trim()));
    } else {
      for (const target of ignored.stdout.split('\0').filter(Boolean)) {
        errors.push(...(repositoryLinks.get(target) ?? []).map(label => label + ' (ignored local file; absent from clean checkouts)'));
      }
    }
  }
  errors.push(...checkDocCommandContracts(root));
  errors.push(...checkDocCodePathContracts(root));
  errors.push(...checkDocEnvVarContracts(root));
  errors.push(...checkAgentTextBudgets(root));
  errors.push(...checkHtmlPlaceholderLinks(root));
  errors.push(...checkReleaseIndexParity(root));
  console.log(`Documentation: ${files.length} files, ${links} local links, ${Object.keys(redirects).length} redirects, ${errors.length} broken links.`);
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
}
if (import.meta.main) check();
