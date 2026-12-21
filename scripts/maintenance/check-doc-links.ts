import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '../..');

function documents(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? documents(file) : /\.(md|html)$/.test(entry.name) ? [file] : [];
  });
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

  const mdFiles = [
    ...(fs.existsSync(path.join(rootDir, 'docs')) ? documents(path.join(rootDir, 'docs')) : []),
    ...['README.md', 'README_zh.md', 'README_ja.md', 'AGENTS.md', 'STARTUP.md'].map(file => path.join(rootDir, file)).filter(file => fs.existsSync(file)),
  ].filter(file => file.endsWith('.md') && !file.replaceAll('\\', '/').includes('/docs/releases/'));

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
  const files = [...documents(path.join(root, 'docs')),
    ...['README.md', 'README_zh.md', 'README_ja.md', 'DESIGN.md', 'AGENTS.md', 'STARTUP.md'].map(file => path.join(root, file)).filter(file => fs.existsSync(file))];
  const errors: string[] = [];
  const repositoryLinks = new Map<string, string[]>();
  const appPaths = new Set([...fs.readFileSync(path.join(root, 'src/router/index.ts'), 'utf8').matchAll(/path:\s*['"]([^'"]*)['"]/g)].map(match => '/' + match[1].replace(/^\//, '')));
  let links = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
    const urls = [...text.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1]);
    urls.push(...[...text.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)].map(match => match[1]));
    for (let url of urls) {
      if (/^(?:[\w+.-]+:|\/\/|#)/.test(url)) continue;
      url = url.replace(/^<|>$/g, '').split(/[?#]/)[0];
      if (!url || /[{}<>*]/.test(url) || (url.startsWith('/') && !/\.[a-z0-9]+$/i.test(url))) continue;
      try { url = decodeURIComponent(url); } catch { /* Report the original malformed path. */ }
      const target = url.startsWith('/') ? path.join(root, url.slice(1)) : path.resolve(path.dirname(file), url);
      links += 1;
      const route = '/' + path.relative(root, target).replaceAll('\\', '/');
      if (!generatedSourceExists(target) && !appPaths.has(route)) {
        const label = path.relative(root, file).replaceAll('\\', '/') + ': ' + url;
        if (!fs.existsSync(target)) errors.push(label);
        else repositoryLinks.set(route.slice(1), [...(repositoryLinks.get(route.slice(1)) ?? []), label]);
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
  errors.push(...checkHtmlPlaceholderLinks(root));
  errors.push(...checkReleaseIndexParity(root));
  console.log(`Documentation: ${files.length} files, ${links} local links, ${Object.keys(redirects).length} redirects, ${errors.length} broken links.`);
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
}
if (import.meta.main) check();
