import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  checkDesktopDeployPolicy,
  evaluateDesktopDeployPolicy,
  isDesktopDeploySourcePath,
  parseGitPorcelainZ,
} from '../lib/desktop-deploy-policy.ts';
import { sourceSelection } from '../lib/desktop-build-binding.ts';

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function write(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

test('desktop deploy source path filter includes packaged code/assets and excludes branches/experiments/docs', () => {
  assert.equal(isDesktopDeploySourcePath('src/App.vue'), true);
  assert.equal(isDesktopDeploySourcePath('runtime-rs/crates/huiyu-inference/src/lib.rs'), true);
  assert.equal(isDesktopDeploySourcePath('runtime-rs/native-licenses/NOTICE.md'), true);
  assert.equal(isDesktopDeploySourcePath('tools/cli-anything-huiyu/SKILL.md'), true);
  assert.equal(isDesktopDeploySourcePath('desktop-tauri/src-tauri/src/main.rs'), true);
  assert.equal(isDesktopDeploySourcePath('package.json'), true);

  assert.equal(isDesktopDeploySourcePath('.gitignore'), false);
  assert.equal(isDesktopDeploySourcePath('README.md'), false);
  assert.equal(isDesktopDeploySourcePath('docs/guides/desktop.md'), false);
  assert.equal(isDesktopDeploySourcePath('plans/001.md'), false);
  assert.equal(isDesktopDeploySourcePath('poc/anima-rocm/test.py'), false);
  assert.equal(isDesktopDeploySourcePath('blood-runtime/src/main.blood'), false);
  assert.equal(isDesktopDeploySourcePath('scratch-branch-experiment/foo.rs'), false);
});

test('desktop deploy policy rejects non-main branches and detached HEAD by default', () => {
  const branchRes = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'exp/blood-migration',
    head: '186d9c545',
    statusEntries: [],
  });
  assert.equal(branchRes.allowed, false);
  assert.equal(branchRes.code, 'NON_MAIN_BRANCH');

  const detachedRes = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: null,
    head: '186d9c545',
    statusEntries: [],
  });
  assert.equal(detachedRes.allowed, false);
  assert.equal(detachedRes.code, 'NON_MAIN_BRANCH');

  const overrideRes = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'exp/blood-migration',
    head: '186d9c545',
    statusEntries: [],
    allowBranchDeploy: true,
  });
  assert.equal(overrideRes.allowed, true);
  assert.equal(overrideRes.code, 'OK');

  const installerRes = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'exp/blood-migration',
    head: '186d9c545',
    statusEntries: [{ status: ' M', path: 'src/App.vue' }],
    skipSourcePolicy: true,
  });
  assert.equal(installerRes.allowed, true);
  assert.equal(installerRes.code, 'SKIPPED');
});

test('desktop deploy policy rejects dirty deploy sources on main while ignoring non-deploy experiments', () => {
  const onlyNonDeploy = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'main',
    head: '186d9c545',
    statusEntries: [
      { status: ' M', path: '.gitignore' },
      { status: '??', path: 'blood-runtime/Cargo.toml' },
      { status: ' M', path: 'poc/test/run.py' },
      { status: ' M', path: 'docs/benchmarks.md' },
    ],
  });
  assert.equal(onlyNonDeploy.allowed, true);
  assert.equal(onlyNonDeploy.code, 'OK');
  assert.deepEqual(onlyNonDeploy.dirtyDeployFiles, []);
  assert.equal(onlyNonDeploy.ignoredNonDeployFiles.length, 4);

  const dirtyDeploy = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'main',
    head: '186d9c545',
    statusEntries: [
      { status: ' M', path: '.gitignore' },
      { status: ' M', path: 'runtime-rs/crates/huiyu-inference/src/generation/native/manga_screen_rs.rs' },
      { status: '??', path: 'blood-runtime/main.rs' },
    ],
  });
  assert.equal(dirtyDeploy.allowed, false);
  assert.equal(dirtyDeploy.code, 'DIRTY_DEPLOY_SOURCES');
  assert.deepEqual(dirtyDeploy.dirtyDeployFiles, [
    'runtime-rs/crates/huiyu-inference/src/generation/native/manga_screen_rs.rs',
  ]);

  const overrideDirty = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'main',
    head: '186d9c545',
    statusEntries: [{ status: ' M', path: 'src/App.vue' }],
    allowDirtyDeploy: true,
  });
  assert.equal(overrideDirty.allowed, true);
});

test('parseGitPorcelainZ handles renames across deploy boundaries', () => {
  const parsed = parseGitPorcelainZ('R  src/new.ts\0docs/old.md\0?? blood-runtime/a.txt\0');
  assert.deepEqual(parsed, [
    { status: 'R ', path: 'src/new.ts', originalPath: 'docs/old.md' },
    { status: '??', path: 'blood-runtime/a.txt' },
  ]);
  const verdict = evaluateDesktopDeployPolicy({
    inGitRepo: true,
    branch: 'main',
    head: 'abc1234',
    statusEntries: parsed,
  });
  assert.equal(verdict.allowed, false);
  assert.deepEqual(verdict.dirtyDeployFiles, ['src/new.ts']);
  assert.deepEqual(verdict.ignoredNonDeployFiles, ['blood-runtime/a.txt', 'docs/old.md']);
});

test('real git repo integration: checkDesktopDeployPolicy and sourceSelection exclude non-deploy directories', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-deploy-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  write(root, 'src/main.ts', 'export const x = 1;\n');
  write(root, 'docs/guide.md', '# Guide\n');
  write(root, '.gitignore', 'node_modules/\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);

  // Untracked experimental workspace and .gitignore edit stay out of deploy fingerprint and pass policy.
  write(root, 'blood-runtime/exp.txt', 'experiment');
  write(root, '.gitignore', 'node_modules/\nblood-runtime/target/\n');
  const onMain = checkDesktopDeployPolicy(root);
  assert.equal(onMain.allowed, true);
  assert.equal(onMain.branch, 'main');
  const selectedPaths = sourceSelection(root).map(item => item.path);
  assert.deepEqual(selectedPaths, ['src/main.ts']);

  // Editing a deploy file blocks deployment on main.
  write(root, 'src/main.ts', 'export const x = 2;\n');
  const dirtyMain = checkDesktopDeployPolicy(root);
  assert.equal(dirtyMain.allowed, false);
  assert.equal(dirtyMain.code, 'DIRTY_DEPLOY_SOURCES');

  // Switching to a feature branch blocks deployment even when clean.
  git(root, ['checkout', '--', 'src/main.ts']);
  git(root, ['checkout', '-b', 'exp/test-branch']);
  const onFeature = checkDesktopDeployPolicy(root);
  assert.equal(onFeature.allowed, false);
  assert.equal(onFeature.code, 'NON_MAIN_BRANCH');
});
