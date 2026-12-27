import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as identity from '../lib/delivery-core.ts';
import * as safe from '../lib/delivery-paths.ts';
import { desktopBuildProfile, desktopRuntimeExecutable, desktopRuntimeReceipt, type DesktopBuildProfile } from '../lib/desktop-build-environment.ts';
import { loadNativeLicenseMaterials, readNativeMaterialFromWorktree, verifyNativeLicenseMaterial } from '../lib/native-license-materials.ts';

const SOURCES = [{ kind: 'tree', path: 'runtime-rs/src' }, { kind: 'tree', path: 'runtime-rs/crates' },
  { kind: 'file', path: 'runtime-rs/Cargo.toml' }, { kind: 'file', path: 'runtime-rs/Cargo.lock' },
  { kind: 'tree', path: 'tools/cli-anything-huiyu' },
  { kind: 'file', path: 'tools/inference/adapter-models.json' },
  { kind: 'file', path: 'tools/inference/manga-screen.json' },
  { kind: 'file', path: 'tools/inference/managed-runtime.windows-x64.json' }, { kind: 'file', path: 'tools/inference/managed-models.json' },
  { kind: 'file', path: 'tools/inference/managed-adapter-runtime.windows-x64.json' }, { kind: 'file', path: 'tools/inference/managed-adapter-models.json' },
  { kind: 'file', path: 'tools/inference/managed-sdcpp-runtime.windows-x64.json' },
  { kind: 'file', path: 'tools/inference/sdcpp-ada/stable-diffusion.sha256' },
  { kind: 'file', path: 'tools/inference/sdcpp-ada/cuda-ext/pins.json' },
  { kind: 'file', path: 'tools/inference/sdcpp-ada/sd-server-png.sha256' },
  { kind: 'file', path: 'tools/inference/managed-ort-runtime.windows-x64.json' },
  { kind: 'file', path: 'tools/inference/managed-image-resources.json' },
  { kind: 'file', path: 'tools/inference/managed-auxiliary-models.json' },
  { kind: 'file', path: 'tools/interrogate/pixai-manifest.json' },
  { kind: 'file', path: 'tools/voice/managed-irodori.json' },
  { kind: 'file', path: 'tools/voice/managed-voice-packs.json' },
  { kind: 'file', path: 'data/presets.json' },
  { kind: 'file', path: 'docs/redirects.json' },
  { kind: 'tree', path: 'tools/voice/irodori-licenses' }];
const NATIVE_MANIFEST = 'runtime-rs/native-dependencies.windows-x64.json';
function digest(bytes: Buffer) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function nativeManifest(bytes: Buffer) {
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.schemaVersion !== 1 || manifest.platform !== 'win32-x64' || !Array.isArray(manifest.files)
    || manifest.files.length > 1 || (manifest.files.length === 1 && manifest.files[0]?.name !== 'libvips-42.dll')) {
    throw Error('Invalid Windows native manifest');
  }
  return manifest;
}
function nativeReleaseState(manifest: any) {
  const pending = Array.isArray(manifest.redistribution?.pending) ? manifest.redistribution.pending : ['Native redistribution review missing'];
  return { pending, releaseReady: manifest.status === 'redistribution-verified' && pending.length === 0
    && manifest.licenseEvidence?.publicRedistributionApproved === true && manifest.licenseEvidence?.completeLinkedLicenseClosure === true };
}
function checkedBytes(root: string, file: string, expected: { bytes: number; sha256: string }): Buffer {
  const input = safe.resolveSafe(root, file);
  if (!fs.statSync(input).isFile()) throw Error(`Expected native file: ${file}`);
  const bytes = fs.readFileSync(input);
  if (bytes.length !== expected.bytes || digest(bytes) !== expected.sha256) throw Error(`Native/build bytes mismatch: ${file}`);
  return bytes;
}
function runtimeBuild(root: string, profile: DesktopBuildProfile = 'release') {
  const executable = desktopRuntimeExecutable(profile);
  const receipt = JSON.parse(fs.readFileSync(safe.resolveSafe(root, desktopRuntimeReceipt(profile)), 'utf8'));
  if (receipt.formatVersion !== 1 || desktopBuildProfile(receipt.buildProfile) !== profile || receipt.binary?.path !== executable) throw Error(`Missing ${profile} Rust build binding`);
  identity.validateSnapshot(receipt.source);
  const current = identity.snapshot(root, SOURCES);
  if (current.status !== 'complete' || current.sha256 !== receipt.source.sha256) throw Error(`Rust source/build binding is stale; run rust:build --profile ${profile}`);
  const bytes = checkedBytes(root, executable, receipt.binary);
  return { receipt, bytes };
}
function developmentNativeEnvironment(root:string, supplied:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv {
  const env={...supplied};
  if(process.platform!=='win32'||env.AICS_VIPS_DYLIB_PATH!==undefined)return env;
  const manifest=JSON.parse(fs.readFileSync(safe.resolveSafe(root,NATIVE_MANIFEST),'utf8'));
  const entry=manifest.files?.find((file:any)=>file.name==='libvips-42.dll');
  if(!entry)return env;
  checkedBytes(root,entry.source,entry);env.AICS_VIPS_DYLIB_PATH=safe.resolveSafe(root,entry.source);
  return env;
}
function copyRustPayload(root: string, gateway: string, profile: DesktopBuildProfile, { receipt, bytes }: ReturnType<typeof runtimeBuild>) {
  fs.writeFileSync(path.join(gateway, 'huiyu-runtime.exe'), bytes);
  const manifestBytes=fs.readFileSync(safe.resolveSafe(root,NATIVE_MANIFEST));
  const manifest = nativeManifest(manifestBytes);
  let nativeMaterialCount = 0;
  if (manifest.files.length > 0) {
    fs.mkdirSync(path.join(gateway, 'native'), { recursive: true });
    for (const file of manifest.files) fs.writeFileSync(path.join(gateway, 'native', file.name), checkedBytes(root, file.source, file));
    const readMaterial = readNativeMaterialFromWorktree(root);
    const materials = loadNativeLicenseMaterials(file => file === NATIVE_MANIFEST ? manifestBytes : readMaterial(file));
    nativeMaterialCount = materials.size;
    for (const [file] of materials) {
      const content = readMaterial(file);
      verifyNativeLicenseMaterial(materials, file, content);
      const destination = safe.resolveSafe(gateway, file.slice('runtime-rs/'.length), true);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, content!);
    }
  }
  fs.writeFileSync(path.join(gateway, 'native-dependencies.windows-x64.json'),manifestBytes);
  const report = { schemaVersion: 1, buildProfile: profile, runtime: receipt.binary, source: receipt.source.sha256,
    nativeManifestSha256: digest(manifestBytes), nativeMaterialCount,
    ...nativeReleaseState(manifest) };
  fs.writeFileSync(path.join(gateway, 'rust-runtime-build.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}
/** Verify the native bytes bound to the candidate. Approval metadata remains
 * informational; an explicitly requested release does not depend on its status. */
function assertNativeReleaseIntegrity(gateway: string): void {
  const read = readNativeMaterialFromWorktree(gateway);
  const manifestBytes = read('native-dependencies.windows-x64.json'), reportBytes = read('rust-runtime-build.json');
  if (!manifestBytes || !reportBytes) throw Error('Native release manifest/build report is missing');
  const manifest = nativeManifest(manifestBytes), report = JSON.parse(reportBytes.toString('utf8'));
  if (report.schemaVersion !== 1 || report.nativeManifestSha256 !== digest(manifestBytes)) throw Error('Native release manifest differs from build binding');
  if (manifest.files.length > 0) {
    const materials = loadNativeLicenseMaterials(file => file === NATIVE_MANIFEST ? manifestBytes : read(file.slice('runtime-rs/'.length)));
    if (materials.size !== report.nativeMaterialCount) throw Error('Native release material inventory differs from build binding');
    for (const file of manifest.files) checkedBytes(gateway, `native/${file.name}`, file);
  } else if (report.nativeMaterialCount !== 0) {
    throw Error('Native release material inventory differs from build binding');
  }
  checkedBytes(gateway, 'huiyu-runtime.exe', report.runtime);
}
export { SOURCES, runtimeBuild, copyRustPayload, developmentNativeEnvironment, assertNativeReleaseIntegrity };
