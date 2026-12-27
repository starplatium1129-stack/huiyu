import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const ALLOWED_DEPLOY_BRANCH = 'main';

const DEPLOY_SOURCE_PREFIXES = [
  'assets/',
  'css/',
  'data/',
  'desktop-tauri/',
  'public/',
  'runtime-rs/',
  'scripts/',
  'src/',
  'tools/',
  'types/',
  'vendor/',
] as const;

const DEPLOY_ROOT_FILES = new Set([
  'LICENSE',
  'companion.html',
  'control.bat',
  'deploy-desktop.bat',
  'index.html',
  'package-lock.json',
  'package.json',
  'resource-assistant.html',
  'start.ps1',
  'tray-menu.html',
  'try.html',
  'tsconfig.app.json',
  'tsconfig.browser-tools.json',
  'tsconfig.json',
  'tsconfig.node.json',
  'vite.config.ts',
]);

const DEPLOY_INCLUDED_MARKDOWN = (normalized: string) =>
  normalized.startsWith('runtime-rs/native-licenses/') || normalized === 'tools/cli-anything-huiyu/SKILL.md';

export function normalizeRepoRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

/**
 * Single source of truth for which repository paths belong to desktop build & deployment.
 * Excludes docs/, plans/, poc/, dotfiles, non-license Markdown, and untracked experimental
 * top-level workspaces (such as blood-runtime/) so branch/experiment folders never pollute
 * deployment fingerprints or trigger unnecessary rebuilds.
 */
export function isDesktopDeploySourcePath(relativePath: string): boolean {
  const normalized = normalizeRepoRelativePath(relativePath);
  if (!normalized) return false;
  if (/^(?:docs|plans|poc)\//i.test(normalized)) return false;
  if (/\.md$/i.test(normalized) && !DEPLOY_INCLUDED_MARKDOWN(normalized)) return false;
  if (DEPLOY_ROOT_FILES.has(normalized)) return true;
  return DEPLOY_SOURCE_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

export interface GitStatusEntry {
  status: string;
  path: string;
  originalPath?: string;
}

export function parseGitPorcelainZ(stdout: string): GitStatusEntry[] {
  const records = stdout.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    if (!raw || raw.length < 4) continue;
    const status = raw.slice(0, 2);
    const filePath = normalizeRepoRelativePath(raw.slice(3));
    if (status[0] === 'R' || status[0] === 'C') {
      const originalPath = normalizeRepoRelativePath(records[i + 1] || '');
      i++;
      entries.push({ status, path: filePath, originalPath: originalPath || undefined });
    } else {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export interface DesktopDeployPolicyInput {
  inGitRepo: boolean;
  branch: string | null;
  head: string | null;
  statusEntries: readonly GitStatusEntry[];
  allowBranchDeploy?: boolean;
  allowDirtyDeploy?: boolean;
  skipSourcePolicy?: boolean;
}

export type DesktopDeployPolicyCode = 'OK' | 'NON_GIT_REPO' | 'SKIPPED' | 'NON_MAIN_BRANCH' | 'DIRTY_DEPLOY_SOURCES';

export interface DesktopDeployPolicyResult {
  allowed: boolean;
  code: DesktopDeployPolicyCode;
  branch: string | null;
  head: string | null;
  dirtyDeployFiles: string[];
  ignoredNonDeployFiles: string[];
  reason: string;
  hints: string[];
}

export function evaluateDesktopDeployPolicy(input: DesktopDeployPolicyInput): DesktopDeployPolicyResult {
  const dirtyDeploySet = new Set<string>();
  const ignoredSet = new Set<string>();
  for (const entry of input.statusEntries) {
    const paths = entry.originalPath ? [entry.path, entry.originalPath] : [entry.path];
    for (const filePath of paths) {
      if (!filePath) continue;
      if (isDesktopDeploySourcePath(filePath)) dirtyDeploySet.add(filePath);
      else ignoredSet.add(filePath);
    }
  }
  const dirtyDeployFiles = [...dirtyDeploySet].sort();
  const ignoredNonDeployFiles = [...ignoredSet].sort();

  if (input.skipSourcePolicy) {
    return {
      allowed: true,
      code: 'SKIPPED',
      branch: input.branch,
      head: input.head,
      dirtyDeployFiles,
      ignoredNonDeployFiles,
      reason: '当前为固定安装包/维护修复模式，不从分支源码构建。',
      hints: [],
    };
  }
  if (!input.inGitRepo) {
    return {
      allowed: true,
      code: 'NON_GIT_REPO',
      branch: null,
      head: null,
      dirtyDeployFiles,
      ignoredNonDeployFiles,
      reason: '未检测到 Git 工作区元数据，按当前目录继续检查。',
      hints: [],
    };
  }
  if (input.branch !== ALLOWED_DEPLOY_BRANCH && !input.allowBranchDeploy) {
    const label = input.branch ? `分支 ${input.branch}` : '分离头指针（detached HEAD）';
    return {
      allowed: false,
      code: 'NON_MAIN_BRANCH',
      branch: input.branch,
      head: input.head,
      dirtyDeployFiles,
      ignoredNonDeployFiles,
      reason: `当前位于 ${label}，非 ${ALLOWED_DEPLOY_BRANCH} 分支不纳入桌面部署范围。`,
      hints: [
        `请先切换到 ${ALLOWED_DEPLOY_BRANCH} 分支并合入确认发布的提交后再部署。`,
        '若确需本机临时验证当前分支，请显式附加 -AllowBranchDeploy 参数。',
      ],
    };
  }
  if (dirtyDeployFiles.length > 0 && !input.allowDirtyDeploy) {
    const preview = dirtyDeployFiles.slice(0, 8).join(', ');
    const more = dirtyDeployFiles.length > 8 ? ` 等共 ${dirtyDeployFiles.length} 项` : '';
    return {
      allowed: false,
      code: 'DIRTY_DEPLOY_SOURCES',
      branch: input.branch,
      head: input.head,
      dirtyDeployFiles,
      ignoredNonDeployFiles,
      reason: `部署范围内的源码存在未提交改动，已阻止将其纳入正式桌面部署：${preview}${more}`,
      hints: [
        `请将确认发布的改动提交到 ${ALLOWED_DEPLOY_BRANCH}，并将测试中的改动移出或暂存到其他分支 / worktree。`,
        '非部署路径（如 docs/、poc/、.gitignore 及未追踪实验目录）会自动排除，不会阻断部署。',
        '若确需本机临时部署未提交改动，请显式附加 -AllowDirtyDeploy 参数。',
      ],
    };
  }
  const suffix = ignoredNonDeployFiles.length > 0
    ? `（已自动排除 ${ignoredNonDeployFiles.length} 项非部署路径）`
    : '';
  return {
    allowed: true,
    code: 'OK',
    branch: input.branch,
    head: input.head,
    dirtyDeployFiles,
    ignoredNonDeployFiles,
    reason: `部署源校验通过：${input.branch || 'detached'}${input.head ? ` @ ${input.head}` : ''}${suffix}`,
    hints: [],
  };
}

function runGit(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

export function checkDesktopDeployPolicy(
  root: string,
  options: { allowBranchDeploy?: boolean; allowDirtyDeploy?: boolean; skipSourcePolicy?: boolean } = {},
): DesktopDeployPolicyResult {
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside?.trim() !== 'true') {
    return evaluateDesktopDeployPolicy({
      inGitRepo: false,
      branch: null,
      head: null,
      statusEntries: [],
      ...options,
    });
  }
  const branchRaw = runGit(root, ['branch', '--show-current']);
  const headRaw = runGit(root, ['rev-parse', '--short', 'HEAD']);
  const statusRaw = runGit(root, ['status', '--porcelain=v1', '-z', '-uall']);
  const branch = branchRaw?.trim() || null;
  const head = headRaw?.trim() || null;
  const statusEntries = statusRaw ? parseGitPorcelainZ(statusRaw) : [];
  return evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch,
    head,
    statusEntries,
    ...options,
  });
}

function main() {
  const args = process.argv.slice(2);
  const checkIndex = args.indexOf('--check');
  const rootArg = checkIndex >= 0 ? args[checkIndex + 1] : args[0];
  if (!rootArg || rootArg.startsWith('-')) {
    throw new Error('usage: node scripts/lib/desktop-deploy-policy.ts --check <root> [--allow-branch] [--allow-dirty] [--skip-source-policy]');
  }
  const result = checkDesktopDeployPolicy(path.resolve(rootArg), {
    allowBranchDeploy: args.includes('--allow-branch'),
    allowDirtyDeploy: args.includes('--allow-dirty'),
    skipSourcePolicy: args.includes('--skip-source-policy'),
  });
  console.log(JSON.stringify(result));
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
