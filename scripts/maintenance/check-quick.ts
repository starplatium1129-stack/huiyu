#!/usr/bin/env node

/**
 * 秒级手动快检入口（默认只检查 git 改动命中的域；--all 运行全量静态检查）。
 * 严禁挂入 pre-commit 自动阻塞提交，仅作手动按需自检。
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { desktopBuildEnvironment } from '../lib/desktop-build-environment.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

interface CheckTask {
  name: string;
  cmd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

interface CheckResult {
  name: string;
  ok: boolean;
  ms: number;
  output: string;
}

function parseGitChanges(): string[] {
  const res = spawnSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    const reason = res.error?.message || res.stderr?.trim() || `git exited with ${res.signal ?? res.status}`;
    throw new Error(`Unable to read git status: ${reason}`);
  }
  const entries = res.stdout.split('\0').filter(Boolean);
  const paths = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (item.length < 4) continue;
    const status = item.slice(0, 2);
    const file = item.slice(3).replaceAll('\\', '/');
    paths.add(file);
    if (status[0] === 'R' || status[0] === 'C') i++;
  }
  return [...paths];
}

function isGeneratedScriptOutput(rel: string): boolean {
  if (!/^(?:scripts|tools)\/.+\.(?:[cm]?js)$/.test(rel)) return false;
  const src = rel.replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts').replace(/\.js$/, '.ts');
  return src !== rel && fs.existsSync(path.join(ROOT, src));
}

function runTask(task: CheckTask): Promise<CheckResult> {
  const started = Date.now();
  return new Promise(resolve => {
    const child = spawn(task.cmd, task.args, {
      cwd: ROOT,
      env: task.env || process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', err => {
      resolve({ name: task.name, ok: false, ms: Date.now() - started, output: err.message });
    });
    child.on('close', code => {
      resolve({
        name: task.name,
        ok: code === 0,
        ms: Date.now() - started,
        output: Buffer.concat(chunks).toString('utf8').trim(),
      });
    });
  });
}

function runSequence(name: string, steps: CheckTask[]): Promise<CheckResult> {
  const started = Date.now();
  return (async () => {
    const outputs: string[] = [];
    for (const step of steps) {
      const res = await runTask(step);
      if (res.output) outputs.push(res.output);
      if (!res.ok) {
        return { name, ok: false, ms: Date.now() - started, output: outputs.join('\n') };
      }
    }
    return { name, ok: true, ms: Date.now() - started, output: outputs.join('\n') };
  })();
}

interface TaskEntry {
  name: string;
  run: () => Promise<CheckResult>;
}

function resolveRustWorkspacePackages(changed: string[]): string[] | null {
  const rsChanges = changed.filter(f => f.startsWith('runtime-rs/'));
  if (!rsChanges.length) return null;
  // Manifest/lockfile/build-script changes affect the entire workspace.
  if (rsChanges.some(f => /^runtime-rs\/(?:Cargo\.(?:toml|lock)|src\/build\.rs|crates\/[^/]+\/(?:Cargo\.toml|build\.rs))$/.test(f))) {
    return null;
  }
  const cratesDir = path.join(ROOT, 'runtime-rs', 'crates');
  const members: Array<{ name: string; manifest: string }> = [
    { name: 'huiyu-runtime', manifest: path.join(ROOT, 'runtime-rs', 'Cargo.toml') },
  ];
  try {
    for (const entry of fs.readdirSync(cratesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(cratesDir, entry.name, 'Cargo.toml');
      if (!fs.existsSync(manifest)) continue;
      const text = fs.readFileSync(manifest, 'utf8');
      const match = text.match(/^\s*name\s*=\s*"([^"]+)"/m);
      if (match) members.push({ name: match[1], manifest });
    }
  } catch {
    return null;
  }
  const knownNames = new Set(members.map(m => m.name));
  const reverseDeps = new Map<string, Set<string>>();
  for (const name of knownNames) reverseDeps.set(name, new Set());
  for (const member of members) {
    let text: string;
    try { text = fs.readFileSync(member.manifest, 'utf8'); } catch { return null; }
    for (const dep of knownNames) {
      if (dep === member.name) continue;
      const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`^\\s*${escaped}\\s*=`, 'm').test(text)) {
        reverseDeps.get(dep)!.add(member.name);
      }
    }
  }
  const dirToName = new Map<string, string>();
  for (const member of members) {
    if (member.name !== 'huiyu-runtime') {
      dirToName.set(path.basename(path.dirname(member.manifest)), member.name);
    }
  }
  const seeds = new Set<string>();
  for (const file of rsChanges) {
    const crateMatch = file.match(/^runtime-rs\/crates\/([^/]+)\//);
    if (crateMatch) {
      const name = dirToName.get(crateMatch[1]);
      if (!name) return null;
      seeds.add(name);
    } else if (file.startsWith('runtime-rs/src/')) {
      seeds.add('huiyu-runtime');
    } else {
      return null;
    }
  }
  const affected = new Set<string>(seeds);
  const queue = [...seeds];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const dependent of reverseDeps.get(cur) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
  // If more than half the workspace is affected, running --workspace is simpler and avoids arg bloat.
  if (affected.size === 0 || affected.size * 2 >= members.length) return null;
  return [...affected].sort();
}

function single(task: CheckTask): TaskEntry {
  return { name: task.name, run: () => runTask(task) };
}

function buildTasks(all: boolean): { tasks: TaskEntry[]; scopeNote: string } {
  const node = process.execPath;
  const env = desktopBuildEnvironment(ROOT);
  // Rust catalog tests compare paths against their full Windows names.
  if (process.platform === 'win32') env.TMP = env.TEMP = fs.realpathSync.native(tmpdir());
  const eslintBin = path.join(ROOT, 'node_modules/eslint/bin/eslint.js');
  const eslintCache = ['--cache', '--cache-location', path.join(ROOT, '.cache/eslint')];
  const verifiedTypecheckBin = path.join(ROOT, 'scripts/lib/verified-typecheck.ts');
  const contractTests = single({ name: 'test:contracts', cmd: node, args: ['--test', 'scripts/contracts/*.test.ts'] });
  const rustClippyArgs = ['clippy', '--manifest-path', 'runtime-rs/Cargo.toml', '--workspace', '--all-targets', '--', '-A', 'warnings', '-D', 'clippy::correctness'];
  const rustTestArgs = ['test', '--manifest-path', 'runtime-rs/Cargo.toml', '--workspace', '-q'];
  const checkContracts = single({ name: 'check:rust-contracts', cmd: node,
    args: [path.join(ROOT, 'scripts/maintenance/run-rust-runtime.ts'), 'contracts', '--check'] });
  const rustRuntimeTask: TaskEntry = {
    name: 'rust:runtime-rs',
    run: () => runSequence('rust:runtime-rs', [
      { name: 'clippy:runtime-rs', cmd: 'cargo', args: rustClippyArgs, env },
      { name: 'test:runtime-rs', cmd: 'cargo', args: rustTestArgs, env },
    ]),
  };
  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';

  const hasRustRuntime = fs.existsSync(path.join(ROOT, 'runtime-rs/Cargo.toml'));
  const hasBloodRuntime = fs.existsSync(path.join(ROOT, 'blood-runtime/workspace.blood'));
  const hasBloodUi = fs.existsSync(path.join(ROOT, 'blood-runtime/ui/workspace.blood'));
  const bloodCmd = process.platform === 'win32' ? 'powershell' : 'sh';
  const bloodArgs = process.platform === 'win32'
    ? ['-NoProfile', '-Command', 'Set-Location blood-runtime; blood check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; blood lint']
    : ['-c', 'cd blood-runtime && blood check && blood lint'];
  const bloodRuntimeTask = single({ name: 'blood:runtime', cmd: bloodCmd, args: bloodArgs });
  const bloodUiArgs = process.platform === 'win32'
    ? ['-NoProfile', '-Command', 'Set-Location blood-runtime/ui; blood check --frozen; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; blood lint --frozen; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; blood test --frozen']
    : ['-c', 'cd blood-runtime/ui && blood check --frozen && blood lint --frozen && blood test --frozen'];
  const bloodUiTask = single({ name: 'blood:ui', cmd: bloodCmd, args: bloodUiArgs });

  const i18nAudit = single({ name: 'i18n:audit', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/i18n-audit.mts'), '--check', '--all'] });
  const i18nAuditChanged = single({ name: 'i18n:audit', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/i18n-audit.mts'), '--check', '--changed'] });
  const dataL10nCheck = single({ name: 'data-l10n:check', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/build-data-l10n.ts'), '--check'] });
  if (all) {
    return {
      scopeNote: '全量静态检查 (--all)',
      tasks: [
        single({ name: 'typecheck:app', cmd: node, args: [verifiedTypecheckBin, '--project', 'app', '--quiet'] }),
        single({ name: 'typecheck:node', cmd: node, args: [verifiedTypecheckBin, '--project', 'node', '--quiet'] }),
        single({ name: 'typecheck:browser', cmd: node, args: [path.join(ROOT, 'scripts/build-node.mts'), '--project', 'browser', '--check'] }),
        single({ name: 'lint:js', cmd: node, args: [eslintBin, '-c', 'eslint.config.mts', ...eslintCache, 'src', 'scripts', 'tools'] }),
        single({ name: 'lint:python', cmd: pythonBin, args: ['-I', '-B', path.join(ROOT, 'scripts/maintenance/check-python.py')] }),
        single({ name: 'lint:contrast', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/check-contrast.ts'), '--check'] }),
        single({ name: 'lint:animations', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/lint-animations.ts'), '--check'] }),
        single({ name: 'lint:colors', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/lint-colors.ts'), '--check'] }),
        single({ name: 'lint:ui-contracts', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/lint-ui-contracts.ts')] }),
        single({ name: 'audit:dead-code', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/audit-dead-code.ts'), '--check'] }),
        single({ name: 'scenes:pin', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/pin-scene-prompts.ts'), '--check'] }),
        single({ name: 'tags:check', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/build-tags.ts'), '--check'] }),
        dataL10nCheck,
        i18nAudit,
        contractTests,
        single({ name: 'docs:check', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/check-doc-links.ts')] }),
        single({ name: 'models:check', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/check-model-manifests.ts')] }),
        single({ name: 'audit:workflows', cmd: node, args: [path.join(ROOT, 'scripts/workflow.ts'), 'audit:workflows', '--json'] }),
        single({ name: 'audit:orphans', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/detect-orphan-scripts.ts'), '--check'] }),
        ...(hasBloodRuntime ? [bloodRuntimeTask] : []),
        ...(hasBloodUi ? [bloodUiTask] : []),
        ...(hasRustRuntime ? [checkContracts, rustRuntimeTask] : []),
        ...(fs.existsSync(path.join(ROOT, 'desktop-tauri/src-tauri/Cargo.toml')) && fs.existsSync(path.join(ROOT, 'desktop-tauri/src-tauri/resources/Engine'))
          ? [single({ name: 'cargo:desktop-tauri', cmd: 'cargo', args: ['check', '--manifest-path', 'desktop-tauri/src-tauri/Cargo.toml'], env })]
          : []),
      ],
    };
  }

  const changed = parseGitChanges();
  if (!changed.length) {
    return { tasks: [], scopeNote: '工作区无未提交改动' };
  }

  const tasks: TaskEntry[] = [];
  const srcTyped = changed.some(f => /^src\/.+\.(?:[cm]?ts|vue)$/.test(f));
  const srcStyled = changed.some(f => /^src\/.+\.(?:css|vue)$/.test(f));
  const scriptsChanged = changed.some(f => /^(?:scripts\/(?!archive\/)|eslint\.config\.mts$|tsconfig\.(?:node|browser-tools)\.json$)/.test(f));
  const browserToolsChanged = changed.some(f => /^(?:tools\/|assets\/theme-bootstrap\.ts$|docs\/guides\/prompts\/|tsconfig\.browser-tools\.json$)/.test(f));
  const docsChanged = changed.some(f => /^(?:docs\/|runtime-rs\/docs\/|tools\/.*\/README\.md$|desktop-tauri\/src-tauri\/installer\/vendor\/README\.md$|\.(?:cursorrules|cursor\/rules\/|claude\/CLAUDE\.md|gemini\/GEMINI\.md)|(?:README|README_zh|README_ja|DESIGN|AGENTS|AGENT_INSTALL|STARTUP|CLAUDE|GEMINI)\.md$)/.test(f));
  const manifestsChanged = changed.some(f => /^(?:contracts\/.*\.json$|runtime-rs\/src\/(?:control\/(?:setup-models|first-run-tiers)|images\/(?:catalog|endfield-lora))\.json$|tools\/(?:inference|interrogate|voice)\/.*\.json$|scripts\/maintenance\/check-model-manifests\.ts$)/.test(f));
  const bloodUiChanged = changed.some(f => f.startsWith('blood-runtime/ui/'));
  const bloodBackendChanged = changed.some(f => f.startsWith('blood-runtime/') && !f.startsWith('blood-runtime/ui/'));
  const runtimeRsChanged = hasRustRuntime && changed.some(f => f.startsWith('runtime-rs/'));
  const tauriChanged = fs.existsSync(path.join(ROOT, 'desktop-tauri/src-tauri/Cargo.toml')) && changed.some(f => f.startsWith('desktop-tauri/'));
  const lintFiles = changed.filter(f =>
    /^(?:src|scripts|tools)\/.+\.(?:[cm]?[jt]s|vue)$/.test(f)
    && !f.startsWith('scripts/archive/')
    && !isGeneratedScriptOutput(f)
    && fs.existsSync(path.join(ROOT, f))
  );
  const pyFiles = changed.filter(f =>
    /^(?:tools\/inference|scripts\/maintenance)\/.+\.py$/.test(f)
    && fs.existsSync(path.join(ROOT, f))
  );

  if (srcTyped) {
    tasks.push(single({ name: 'typecheck:app', cmd: node, args: [verifiedTypecheckBin, '--project', 'app', '--quiet'] }));
    tasks.push(single({ name: 'audit:dead-code', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/audit-dead-code.ts'), '--check'] }));
  }
  if (lintFiles.length) tasks.push(single({ name: `eslint(${lintFiles.length})`, cmd: node, args: [eslintBin, '-c', 'eslint.config.mts', ...eslintCache, ...lintFiles] }));
  if (pyFiles.length) tasks.push(single({ name: `python(${pyFiles.length})`, cmd: pythonBin, args: ['-I', '-B', path.join(ROOT, 'scripts/maintenance/check-python.py'), ...pyFiles] }));
  if (changed.some(f => /^src\/.+\.(?:vue|[cm]?tsx?)$|^scripts\/(?:lib\/i18n\/|maintenance\/i18n-audit\.)/.test(f))) tasks.push(i18nAuditChanged);
  if (changed.some(f => /^data\/|^scripts\/maintenance\/build-data-l10n\.ts$|^src\/i18n\/dataDisplay\.ts$/.test(f))) tasks.push(dataL10nCheck);
  if (srcStyled) {
    tasks.push(single({ name: 'lint:contrast', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/check-contrast.ts'), '--check'] }));
    tasks.push(single({ name: 'lint:animations', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/lint-animations.ts'), '--check'] }));
    tasks.push(single({ name: 'lint:colors', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/lint-colors.ts'), '--check'] }));
    tasks.push(single({ name: 'lint:ui-contracts', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/lint-ui-contracts.ts')] }));
  }
  if (scriptsChanged) {
    tasks.push(single({ name: 'typecheck:node', cmd: node, args: [verifiedTypecheckBin, '--project', 'node', '--quiet'] }));
    tasks.push(single({ name: 'audit:workflows', cmd: node, args: [path.join(ROOT, 'scripts/workflow.ts'), 'audit:workflows', '--json'] }));
    tasks.push(single({ name: 'audit:orphans', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/detect-orphan-scripts.ts'), '--check'] }));
    tasks.push(contractTests);
  }
  if (browserToolsChanged) {
    tasks.push(single({ name: 'typecheck:browser', cmd: node, args: [path.join(ROOT, 'scripts/build-node.mts'), '--project', 'browser', '--check'] }));
  }
  if (docsChanged) {
    tasks.push(single({ name: 'docs:check', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/check-doc-links.ts')] }));
  }
  if (manifestsChanged) {
    tasks.push(single({ name: 'models:check', cmd: node, args: [path.join(ROOT, 'scripts/maintenance/check-model-manifests.ts')] }));
  }
  if (hasBloodRuntime && bloodBackendChanged) tasks.push(bloodRuntimeTask);
  if (hasBloodUi && bloodUiChanged) tasks.push(bloodUiTask);
  if (hasRustRuntime && (runtimeRsChanged || tauriChanged || changed.includes('types/runtime.generated.ts'))) tasks.push(checkContracts);
  if (runtimeRsChanged) {
    const scopedPackages = resolveRustWorkspacePackages(changed);
    if (scopedPackages) {
      const pkgFlags = scopedPackages.flatMap(pkg => ['-p', pkg]);
      const scopedLabel = `rust:runtime-rs(${scopedPackages.length})`;
      tasks.push({
        name: scopedLabel,
        run: () => runSequence(scopedLabel, [
          {
            name: 'clippy:runtime-rs',
            cmd: 'cargo',
            args: ['clippy', '--manifest-path', 'runtime-rs/Cargo.toml', ...pkgFlags, '--all-targets', '--', '-A', 'warnings', '-D', 'clippy::correctness'],
            env,
          },
          {
            name: 'test:runtime-rs',
            cmd: 'cargo',
            args: ['test', '--manifest-path', 'runtime-rs/Cargo.toml', ...pkgFlags, '-q'],
            env,
          },
        ]),
      });
    } else {
      tasks.push(rustRuntimeTask);
    }
  }
  if (tauriChanged) {
    tasks.push(single({ name: 'cargo:desktop-tauri', cmd: 'cargo', args: ['check', '--manifest-path', 'desktop-tauri/src-tauri/Cargo.toml'], env }));
  }

  return { tasks, scopeNote: `按改动范围命中 ${tasks.length} 项（改动文件 ${changed.length} 个）` };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: npm run wf -- check [--all] [--json]\n默认仅按 git 改动范围秒级并行检查；--all 运行全量静态检查（含 Rust cargo check）。');
    return;
  }
  const all = args.includes('--all');
  const asJson = args.includes('--json');
  const { tasks, scopeNote } = buildTasks(all);
  if (!tasks.length) {
    if (asJson) {
      console.log(JSON.stringify({ ok: true, scopeNote, results: [] }, null, 2));
    } else {
      console.log(`[check] ${scopeNote}；如需全量体检请运行：npm run wf -- check --all`);
    }
    return;
  }

  const started = Date.now();
  const results = await Promise.all(tasks.map(t => t.run()));
  const wallMs = Date.now() - started;
  const failed = results.filter(r => !r.ok);

  if (asJson) {
    console.log(JSON.stringify({ ok: failed.length === 0, scopeNote, wallMs, results }, null, 2));
    if (failed.length) process.exitCode = 1;
    return;
  }

  console.log(`[check] ${scopeNote}（并发总耗时 ${wallMs} ms）`);
  for (const r of results) {
    const tag = r.ok ? 'PASS' : 'FAIL';
    console.log(`  ${tag.padEnd(4)}  ${r.name.padEnd(20)}  ${String(r.ms).padStart(5)} ms`);
  }
  if (failed.length) {
    console.error(`\n失败项详情（${failed.length}/${results.length}）：`);
    for (const r of failed) {
      console.error(`\n--- ${r.name} ---\n${r.output || '(无输出)'}`);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  void main();
}
