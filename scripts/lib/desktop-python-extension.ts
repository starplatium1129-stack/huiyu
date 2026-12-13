import fs from 'node:fs';
import path from 'node:path';
import * as safe from './delivery-paths.ts';
import { writeStoreZip } from '../maintenance/pack-media-packs.ts';

// These small, app-owned entry points ship with every gateway. The Python
// interpreter, libraries and models remain in the user's AI workspace.
export const bundledVoiceFiles = [
  'scripts/lib/managed-voice.ps1',
  'tools/voice/native_gpt_sovits.py',
] as const;

// Keep the existing extension inventory stable for users of optional inference.
const files = [
  'scripts/lib/install-native-runtime.py',
  'scripts/lib/managed-voice.ps1',
  'scripts/lib/prepare-native-runtime.ps1',
  'scripts/maintenance/prepare-inference.py',
  'tools/inference/ANIMA_CONVERSION_LICENSE.txt',
  'tools/inference/MASK_PROCESSING_LICENSE.txt',
  'tools/inference/MOSS-LICENSE',
  'tools/inference/RCAS_LICENSE.txt',
  'tools/inference/REMACRI_LICENSE.txt',
  'tools/inference/SPECTRUM-LICENSE',
  'tools/inference/TEACACHE_LICENSE.txt',
  'tools/inference/adapter-models.json',
  'tools/inference/adapter_contract.py',
  'tools/inference/adapter_identity.py',
  'tools/inference/adapter_loading.py',
  'tools/inference/adapter_media.py',
  'tools/inference/adapter_video.py',
  'tools/inference/adapter_worker.py',
  'tools/inference/anima_tiling.py',
  'tools/inference/anima_vae.py',
  'tools/inference/import_krea_int8.py',
  'tools/inference/import_wan.py',
  'tools/inference/inference_metrics.py',
  'tools/inference/krea_adapter.py',
  'tools/inference/krea_fp8.py',
  'tools/inference/krea_int8.py',
  'tools/inference/krea_style.py',
  'tools/inference/krea_transport.py',
  'tools/inference/locked_identity.py',
  'tools/inference/longcat_avatar.py',
  'tools/inference/managed-adapter-models.json',
  'tools/inference/managed-adapter-runtime.windows-x64.json',
  'tools/inference/managed-models.json',
  'tools/inference/managed-runtime.windows-x64.json',
  'tools/inference/mapped_residency.py',
  'tools/inference/mapped_weights.py',
  'tools/inference/moss_int8.py',
  'tools/inference/musetalk_ink.py',
  'tools/inference/musetalk_native.py',
  'tools/inference/native_attention.py',
  'tools/inference/native_hash.py',
  'tools/inference/native_memory.py',
  'tools/inference/native_upload.py',
  'tools/inference/prepare_musetalk.py',
  'tools/inference/qwen_manga_encoder.py',
  'tools/inference/qwen_manga_euler.py',
  'tools/inference/qwen_manga_int8.py',
  'tools/inference/qwen_manga_vae.py',
  'tools/inference/qwen_prefix_cache.py',
  'tools/inference/qwen_tokenizer.py',
  'tools/inference/requirements-adapters.txt',
  'tools/inference/requirements-longcat-avatar.txt',
  'tools/inference/requirements.txt',
  'tools/inference/resident_adapters.py',
  'tools/inference/runtime-manifest.json',
  'tools/inference/studio_export.py',
  'tools/inference/studio_export_assets.py',
  'tools/inference/video_acceleration.py',
  'tools/inference/video_memory.py',
  'tools/inference/wan22-import.json',
  'tools/inference/wan_motion.py',
  'tools/inference/wan_pipeline.py',
  'tools/inference/wddm_budget.py',
  'tools/inference/worker_lifecycle.py',
  'tools/voice/native_gpt_sovits.py',
];

function inventory(root: string) {
  const version: string = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid desktop extension version');
  const scan = safe.pathScan(root);
  const entries = files.map(name => {
    const entry = safe.fileEntry(root, name, scan);
    if (entry.status !== 'file' || !entry.bytes) throw Error('Missing Python extension input: ' + name);
    return { path: name, bytes: entry.bytes, sha256: entry.sha256 };
  });
  const directory = 'python-' + safe.sha256(JSON.stringify(entries)).slice(0, 24);
  return { schemaVersion: 1, version, directory, files: entries };
}

export function pythonExtensionManifest(root: string) {
  return JSON.stringify(inventory(root)) + '\n';
}

export function voiceInstallPath(name: string) {
  return name.startsWith('tools/') ? 'Tools/' + name.slice(6) : 'Resources/' + name;
}

export function assertNativeDesktopFiles(paths: string[]) {
  const voicePaths = new Set<string>(bundledVoiceFiles.map(voiceInstallPath));
  for (const name of voicePaths) {
    if (!paths.includes(name)) throw Error('Missing bundled desktop voice file: ' + name);
  }
  const pythonFile = paths.find(name => !voicePaths.has(name) && /(?:\.(?:py[cdow]?|whl)(?:\.(?:br|gz))?$|(?:^|\/)(?:python[^/]*\.(?:exe|dll|zip)|(?:lib)?torch[^/]*\.dll)$)/i.test(name));
  if (pythonFile) throw Error('Python payload in the default desktop installer: ' + pythonFile);
}

export async function packPythonExtension(root: string, output: string, stagedManifest?: string) {
  const manifest = inventory(root);
  const snapshot = JSON.stringify(manifest) + '\n';
  if (stagedManifest && snapshot !== fs.readFileSync(stagedManifest, 'utf8')) {
    throw Error('Python extension sources differ from the desktop installer manifest');
  }
  fs.mkdirSync(output, { recursive: true });
  const archive = path.join(output, `HUIYU-Python-${manifest.version}.zip`);
  const written = await writeStoreZip(manifest.files.map(file => ({
    source: safe.resolveSafe(root, file.path),
    archivePath: `${manifest.directory}/${file.path}`,
    bytes: file.bytes,
  })), archive);
  if (pythonExtensionManifest(root) !== snapshot) throw Error('Python extension inputs changed during packaging');
  const checksum = archive + '.sha256';
  fs.writeFileSync(checksum, `${written.sha256}  ${path.basename(archive)}\n`);
  console.log(`[python-extension] ${archive} · ${manifest.files.length} files · ${written.bytes} bytes`);
  return [archive, checksum];
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '../..');
  const output = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'runtime', 'desktop-updates');
  await packPythonExtension(root, output);
}
