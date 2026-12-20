import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { stageUiOutput } from '../lib/desktop-ui-stage.ts';
import { hasPendingStaticRetirements } from '../lib/desktop-output-ownership.ts';
import { syncStaticFiles } from '../lib/desktop-direct-install.ts';

function put(root: string, name: string, data: string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
const identify = (name: string, data: string) => ({ path: name, bytes: Buffer.byteLength(data),
  sha256: createHash('sha256').update(data).digest('hex') });

test('both desktop UI products publish only differing bytes and owned orphans; failures leave the old product intact', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-ui-staging-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const output of ['dist', 'desktop-tauri/web'] as const) {
    const target = path.join(root, output);
    const stage = (entry: string, asset: string) => stageUiOutput(root, output, async candidate => {
      put(candidate, 'index.html', entry);
      put(candidate, '.vite/manifest.json', '{}');
      put(candidate, '_app/' + asset, 'asset');
    });
    const counts = ({ skipped, written, removed }: Awaited<ReturnType<typeof stage>>) => [skipped, written, removed];
    assert.deepEqual(counts(await stage('first', 'old.js')), [0, 3, 0]);
    const manifest = path.join(target, '.vite/manifest.json');
    const stable = fs.statSync(manifest, { bigint: true });
    assert.deepEqual(counts(await stage('first', 'old.js')), [3, 0, 0]);
    assert.deepEqual(counts(await stage('other', 'new.js')), [1, 2, 1]);
    const after = fs.statSync(manifest, { bigint: true });
    assert.equal(after.mtimeNs, stable.mtimeNs);
    assert.equal(after.ino, stable.ino);
    assert.equal(fs.existsSync(path.join(target, '_app/old.js')), false);

    // An unregistered extra must neither disappear nor silently enter a package.
    put(target, 'personal/keep.txt', 'private');
    await assert.rejects(stage('third', 'newer.js'), /未登记或已自行修改/);
    assert.equal(fs.readFileSync(path.join(target, 'personal/keep.txt'), 'utf8'), 'private');
    assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), 'other');
    assert.equal(fs.existsSync(path.join(target, '_app/new.js')), true);
    fs.unlinkSync(path.join(target, 'personal/keep.txt'));
    put(target, '_app/new.js', 'local');
    await assert.rejects(stage('third', 'newer.js'), /未登记或已自行修改/);
    assert.equal(fs.readFileSync(path.join(target, '_app/new.js'), 'utf8'), 'local');
    await assert.rejects(stageUiOutput(root, output, async candidate => {
      put(candidate, 'index.html', 'partial'); throw Error('build failed');
    }), /build failed/);
    assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), 'other');
  }
});

test('resource-only deploy compares bound static files, keeps startup scope narrow and does not write unlisted files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-static-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const from = path.join(root, 'desktop-tauri/src-tauri/resources'), install = path.join(root, 'install');
  const inputs = { 'Resources/docs/page.html': 'help', 'Resources/dist/index.html': 'next', 'Resources/data/seed.json': '{}', 'Engine/huiyu-runtime.exe': 'never' };
  const files = Object.entries(inputs).map(([name, bytes]) => { put(from, name, bytes); return identify(name, bytes); });
  put(install, 'Resources/dist/index.html', 'old!');
  put(install, 'System/Manifests/bundled-resource-inventory.json', JSON.stringify({ schemaVersion: 1,
    kind: 'huiyu-bundled-resources', files: [identify('Resources/dist/index.html', 'old!')] }));
  put(install, 'Resources/data/my-file.json', 'private');
  put(from, 'Resources/data/not-in-package.json', 'not shipped');
  const repair = await syncStaticFiles(root, install, files, true);
  assert.deepEqual([repair.updated, repair.skipped], [1, 0]);
  assert.equal(fs.readFileSync(path.join(install, 'Resources/dist/index.html'), 'utf8'), 'old!');
  const sync = await syncStaticFiles(root, install, files, false);
  assert.deepEqual([sync.updated, sync.skipped], [2, 1]);
  const stamp = fs.statSync(path.join(install, 'Resources/dist/index.html'), { bigint: true });
  const again = await syncStaticFiles(root, install, files, false);
  assert.deepEqual([again.updated, again.skipped], [0, 3]);
  assert.equal(fs.statSync(path.join(install, 'Resources/dist/index.html'), { bigint: true }).mtimeNs, stamp.mtimeNs);
  assert.equal(fs.readFileSync(path.join(install, 'Resources/data/my-file.json'), 'utf8'), 'private');
  assert.equal(fs.existsSync(path.join(install, 'Resources/data/not-in-package.json')), false);
  assert.equal(fs.existsSync(path.join(install, 'Engine')), false);
  put(from, 'Resources/data/my-file.json', 'new packaged bytes');
  await assert.rejects(syncStaticFiles(root, install, [...files, identify('Resources/data/my-file.json', 'new packaged bytes')], false), /同名本地文件已保留/);
  assert.equal(fs.readFileSync(path.join(install, 'Resources/data/my-file.json'), 'utf8'), 'private');
});

test('an interrupted delete-only install resumes even when the current payload has zero differences', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-old-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = 'Resources/dist/_app/previous.js', live = 'Resources/dist/index.html';
  put(root, old, 'old');
  put(root, live, 'current');
  put(root, 'System/Manifests/installed-resources.json', JSON.stringify({ schemaVersion: 1, kind: 'huiyu-bundled-resources',
    files: [identify(old, 'old'), identify(live, 'current')] }));
  assert.equal(hasPendingStaticRetirements(root, [{ path: live }]), true);
  put(root, old, 'edited');
  assert.equal(hasPendingStaticRetirements(root, [{ path: live }]), false);
  assert.equal(fs.readFileSync(path.join(root, old), 'utf8'), 'edited');
});
