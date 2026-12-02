import path from 'node:path';
import fs from 'node:fs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * G11：内容契约校验统一数据根。
 *
 * 维护保存与 scene-store/popular-store 等库已采用 AICS_DATA_ROOT || AICS_APP_ROOT
 * || 仓库根；validate-content-contracts 此前固定仓库根，隔离夹具与替代部署形态
 * 无法校验自己的数据。该根表示完整项目布局根（含 data/assets/src/stores）：
 * 调用方必须自备全套布局文件，缺文件按缺失报错，不允许回退读取生产数据。
 * 校验规则代码（src/utils、src/config 的 TS 模块）仍按代码仓库解析，与此根无关。
 */
function resolveContentRoot(env?: NodeJS.ProcessEnv) {
  env = env || process.env;
  return path.resolve(env.AICS_DATA_ROOT || env.AICS_APP_ROOT || REPO_ROOT);
}

// Resolve configured external media for explicit maintenance tools. No gateway initialization.
function resolveSceneShowcaseDir(rootDir: string, configured?: unknown, workspaceRoot?: string) {
  // Accept either a published collection or its parent library folder.
  const roots: string[] = [];
  if (typeof configured === 'string' && configured.trim()) roots.push(path.resolve(configured));
  if (workspaceRoot) roots.push(path.join(workspaceRoot, 'SceneShowcase'));
  roots.push(path.resolve(rootDir, '..', 'AI', 'SceneShowcase'));
  for (const root of [...new Set(roots)]) {
    if (fs.existsSync(path.join(root, 'manifest.json'))) return root;
    try {
      const collections = fs.readdirSync(root, { withFileTypes:true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')
          && fs.existsSync(path.join(root, entry.name, 'manifest.json')))
        .map(entry => path.join(root, entry.name))
        .sort((a, b) => path.basename(b).localeCompare(path.basename(a), 'zh-CN'));
      if (collections.length) return collections[0];
    } catch { /* A disconnected disk must not prevent the gateway from starting. */ }
  }
  return '';
}

function resolveCharRefRoot(appRoot: string, env: NodeJS.ProcessEnv, workspaceRoot?: string) {
  function isDirectory(candidate: string) {
    try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
  }
  if (env.AICS_CHARACTER_REF_ROOT) {
    const explicit = path.resolve(env.AICS_CHARACTER_REF_ROOT);
    if (isDirectory(explicit)) return explicit;
    return ''; // 显式配置失效时不静默切换到另一份素材。
  }
  const bases = workspaceRoot
    ? [workspaceRoot, path.resolve(appRoot, '..', 'AI')]
    : [path.resolve(appRoot, '..', 'AI')];
  for (const base of bases) {
    const candidate = path.join(base, 'CharacterReferences');
    if (isDirectory(candidate)) return candidate;
  }
  const legacy = path.join(path.resolve(env.AICS_ASSETS_ROOT || path.join(appRoot, 'assets')), 'character-references');
  if (isDirectory(legacy)) return legacy;
  return '';
}

export { resolveContentRoot, resolveSceneShowcaseDir, resolveCharRefRoot };
