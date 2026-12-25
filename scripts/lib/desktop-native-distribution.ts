import fs from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import * as safe from './delivery-paths.ts';

export type NativeRunnerId = 'sd-cpp' | 'huiyu-h3' | 'voxcpm2' | 'gsv-native';

export type PinnedDll = {
  name: string;
  bytes: number;
  sha256: string;
  archiveBytes?: number;
  archiveSha256?: string;
};

export type NativeRunnerVariant = {
  architecture: string;
  bytes: number;
  sha256: string;
  archiveBytes: number;
  archiveSha256: string;
  dlls?: PinnedDll[];
};

type EngineSpec = {
  id: NativeRunnerId;
  directory: string;
  artifact: string;
  distributionPrefix: string;
  architectures: readonly string[];
  maximumBytes: number;
  requiresSharedCuda: boolean;
  includeDlls: boolean;
  archiveName: (architecture: string, version: string) => string;
};

export const nativeRunnersManifest = 'native-runners.json';
export const sdCppStockRuntime = 'sdcpp-master-1199-6f3aac6-cuda12';
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const DLL_NAME_PATTERN = /^[A-Za-z0-9._-]+\.dll$/i;
const CUDA_MANIFEST_RELATIVE = 'tools/inference/managed-cuda-runtime.windows-x64.json';

export const NATIVE_RUNNER_SPECS: Record<NativeRunnerId, EngineSpec> = {
  'sd-cpp': {
    id: 'sd-cpp',
    directory: '_runners/sd-cpp-acceleration',
    artifact: 'stable-diffusion.dll',
    distributionPrefix: 'runtime/sdcpp-distribution',
    architectures: ['sm80', 'sm86', 'sm89', 'sm120'],
    maximumBytes: 256 * 1024 * 1024,
    requiresSharedCuda: true,
    includeDlls: false,
    archiveName: (architecture, version) => `HUIYU-sdcpp-${architecture}-${version}.dll.br`,
  },
  'huiyu-h3': {
    id: 'huiyu-h3',
    directory: '_runners/h3-native',
    artifact: 'huiyu-h3.exe',
    distributionPrefix: 'runtime/h3-distribution',
    architectures: ['sm80', 'sm86', 'sm89', 'sm90', 'sm120'],
    maximumBytes: 64 * 1024 * 1024,
    requiresSharedCuda: true,
    includeDlls: true,
    archiveName: (architecture, version) => `HUIYU-h3-${architecture}-${version}.exe.br`,
  },
  voxcpm2: {
    id: 'voxcpm2',
    directory: '_runners/voxcpm-native',
    artifact: 'huiyu-voxcpm2.exe',
    distributionPrefix: 'runtime/voxcpm-distribution',
    architectures: ['sm80', 'sm86', 'sm89', 'sm90', 'sm120'],
    maximumBytes: 64 * 1024 * 1024,
    requiresSharedCuda: true,
    includeDlls: true,
    archiveName: (architecture, version) => `HUIYU-voxcpm2-${architecture}-${version}.exe.br`,
  },
  'gsv-native': {
    id: 'gsv-native',
    directory: '_runners/gsv-native',
    artifact: 'huiyu-gsv.exe',
    distributionPrefix: 'runtime/gsv-distribution',
    architectures: ['x64'],
    maximumBytes: 80 * 1024 * 1024,
    requiresSharedCuda: false,
    includeDlls: false,
    archiveName: (architecture, version) => `HUIYU-gsv-${architecture}-${version}.exe.br`,
  },
};

export function packageVersion(root: string): string {
  const version: string = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid native runner release version');
  return version;
}

function validateDllPins(raw: unknown): PinnedDll[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 16) throw Error('Invalid native runner DLL pins');
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!safe.object(item) || typeof item.name !== 'string' || !DLL_NAME_PATTERN.test(item.name)
      || typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes <= 0
      || typeof item.sha256 !== 'string' || !HASH_PATTERN.test(item.sha256)) {
      throw Error('Invalid native runner DLL pin entry');
    }
    const lower = item.name.toLowerCase();
    if (seen.has(lower)) throw Error('Duplicate native runner DLL pin: ' + item.name);
    seen.add(lower);
    const hasArchive = item.archiveBytes !== undefined || item.archiveSha256 !== undefined;
    if (hasArchive) {
      if (typeof item.archiveBytes !== 'number' || !Number.isSafeInteger(item.archiveBytes) || item.archiveBytes <= 0
        || typeof item.archiveSha256 !== 'string' || !HASH_PATTERN.test(item.archiveSha256)) {
        throw Error('Invalid native runner DLL archive pin: ' + item.name);
      }
      return {
        name: item.name,
        bytes: item.bytes,
        sha256: item.sha256,
        archiveBytes: item.archiveBytes,
        archiveSha256: item.archiveSha256,
      };
    }
    return { name: item.name, bytes: item.bytes, sha256: item.sha256 };
  });
}

function sdCppCompanionArchiveName(architecture: string, version: string, dllName: string): string {
  return `HUIYU-sdcpp-${architecture}-${version}-${dllName}.br`;
}

function sharedCudaDescriptor(root: string) {
  const record = safe.readJson(root, CUDA_MANIFEST_RELATIVE);
  const doc = record.value;
  if (!safe.object(doc) || doc.schemaVersion !== 1 || typeof doc.runtimeId !== 'string' || !doc.runtimeId
    || typeof doc.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(doc.version)
    || typeof doc.directory !== 'string' || doc.directory !== '_runners/cuda-runtime') {
    throw Error('Invalid shared CUDA runtime manifest');
  }
  const dlls = validateDllPins(doc.dlls);
  if (!dlls.length) throw Error('Shared CUDA runtime manifest declares no DLLs');
  return {
    runtimeId: doc.runtimeId,
    version: doc.version,
    directory: doc.directory,
    manifestSha256: record.entry.sha256,
    dlls,
  };
}

export function collectEngineDistribution(root: string, id: NativeRunnerId) {
  const spec = NATIVE_RUNNER_SPECS[id];
  const version = packageVersion(root);
  const dir = `${spec.distributionPrefix}/${version}`;
  const variants: NativeRunnerVariant[] = [];
  const files: string[] = [];
  for (const architecture of spec.architectures) {
    const relative = `${dir}/${spec.archiveName(architecture, version)}`;
    const entry = safe.fileEntry(root, relative);
    if (entry.status === 'missing') continue;
    if (entry.status !== 'file' || !entry.bytes || entry.bytes > spec.maximumBytes) {
      throw Error(`Invalid ${id} native archive ${relative}`);
    }
    const archive = safe.resolveSafe(root, relative);
    const pin = JSON.parse(fs.readFileSync(safe.resolveSafe(root, relative + '.json'), 'utf8'));
    if (pin.archiveSha256 !== entry.sha256 || pin.archiveBytes !== entry.bytes) {
      throw Error(`${id} native bytes differ from their build pins: ${relative}`);
    }
    const raw = brotliDecompressSync(fs.readFileSync(archive), { maxOutputLength: spec.maximumBytes });
    if (raw.toString('ascii', 0, 2) !== 'MZ' || pin.bytes !== raw.length || pin.sha256 !== safe.sha256(raw)) {
      throw Error(`${id} native bytes differ from their build pins: ${relative}`);
    }
    const variant: NativeRunnerVariant = {
      architecture,
      bytes: raw.length,
      sha256: pin.sha256,
      archiveBytes: entry.bytes,
      archiveSha256: entry.sha256,
    };
    if (spec.includeDlls) {
      variant.dlls = validateDllPins(pin.dlls);
    } else if (id === 'sd-cpp' && Array.isArray(pin.dlls) && pin.dlls.length > 0) {
      const companionDlls = validateDllPins(pin.dlls);
      for (const dll of companionDlls) {
        if (!dll.archiveBytes || !dll.archiveSha256) {
          throw Error(`sd-cpp companion DLL missing archive pin: ${dll.name}`);
        }
        const compRel = `${dir}/${sdCppCompanionArchiveName(architecture, version, dll.name)}`;
        const compEntry = safe.fileEntry(root, compRel);
        if (compEntry.status !== 'file' || compEntry.bytes !== dll.archiveBytes || compEntry.sha256 !== dll.archiveSha256) {
          throw Error(`sd-cpp companion DLL bytes differ from build pins: ${compRel}`);
        }
        const compArchive = safe.resolveSafe(root, compRel);
        const compRaw = brotliDecompressSync(fs.readFileSync(compArchive), { maxOutputLength: spec.maximumBytes });
        if (compRaw.toString('ascii', 0, 2) !== 'MZ' || compRaw.length !== dll.bytes || safe.sha256(compRaw) !== dll.sha256) {
          throw Error(`sd-cpp companion DLL payload mismatch: ${compRel}`);
        }
        files.push(compArchive);
      }
      variant.dlls = companionDlls;
    }
    variants.push(variant);
    files.push(archive);
  }
  return { version, spec, variants, files };
}

export function packNativeRunner(
  root: string,
  id: NativeRunnerId,
  binaryPath: string,
  architecture: string,
  dllPaths: string[] = [],
) {
  const spec = NATIVE_RUNNER_SPECS[id];
  if (!spec.architectures.includes(architecture)) {
    throw Error(`Unsupported ${id} CUDA architecture: ${architecture}`);
  }
  const version = packageVersion(root);
  const bytes = fs.statSync(binaryPath).size;
  if (!bytes || bytes > spec.maximumBytes) throw Error(`Invalid ${id} binary length`);
  const raw = fs.readFileSync(binaryPath);
  if (raw.toString('ascii', 0, 2) !== 'MZ') throw Error(`Expected a Windows PE binary for ${id}`);
  const compressed = brotliCompressSync(raw, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 9,
      [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
  const output = safe.resolveSafe(root, `${spec.distributionPrefix}/${version}`, true);
  fs.mkdirSync(output, { recursive: true });
  const dlls: PinnedDll[] = dllPaths.map((dllPath) => {
    const name = path.basename(dllPath);
    if (!DLL_NAME_PATTERN.test(name)) throw Error('Invalid DLL name: ' + name);
    const dllRaw = fs.readFileSync(dllPath);
    if (dllRaw.toString('ascii', 0, 2) !== 'MZ') throw Error('Expected a Windows DLL: ' + name);
    if (id === 'sd-cpp') {
      const dllCompressed = brotliCompressSync(dllRaw, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 9,
          [constants.BROTLI_PARAM_SIZE_HINT]: dllRaw.length,
        },
      });
      const dllArchive = path.join(output, sdCppCompanionArchiveName(architecture, version, name));
      fs.writeFileSync(dllArchive, dllCompressed);
      console.log(`[native-distribution:${id}] ${dllArchive} · ${dllRaw.length} -> ${dllCompressed.length} bytes`);
      return {
        name,
        bytes: dllRaw.length,
        sha256: safe.sha256(dllRaw),
        archiveBytes: dllCompressed.length,
        archiveSha256: safe.sha256(dllCompressed),
      };
    }
    return { name, bytes: dllRaw.length, sha256: safe.sha256(dllRaw) };
  });
  const archive = path.join(output, spec.archiveName(architecture, version));
  const includeDllField = spec.includeDlls || (id === 'sd-cpp' && dlls.length > 0);
  const pin = includeDllField
    ? {
        bytes: raw.length,
        sha256: safe.sha256(raw),
        archiveBytes: compressed.length,
        archiveSha256: safe.sha256(compressed),
        dlls,
      }
    : {
        bytes: raw.length,
        sha256: safe.sha256(raw),
        archiveBytes: compressed.length,
        archiveSha256: safe.sha256(compressed),
      };
  fs.writeFileSync(archive, compressed);
  fs.writeFileSync(archive + '.json', JSON.stringify(pin) + '\n');
  console.log(`[native-distribution:${id}] ${archive} · ${raw.length} -> ${compressed.length} bytes`);
  return archive;
}

// The standalone CUDA builds are machine-local executables, not published
// architecture variants. Never infer sm89, or advertise them as release assets.
const localVoiceBinary = 'runtime/tmp/voxcpm-native/huiyu-voxcpm2.exe';
const localH3Binary = 'runtime/tmp/h3-native/huiyu-h3.exe';
const localGsvBinary = 'runtime/tmp/gsv-native/huiyu-gsv.exe';
const localGsvArtifact = 'huiyu-gsv.exe';
const localGsvMaxBytes = 80 * 1024 * 1024;

function engineBuildInputs(root: string, id: 'voxcpm2' | 'huiyu-h3' | 'gsv-native', localBinary: string) {
  const spec = NATIVE_RUNNER_SPECS[id];
  const present = (name: string) => fs.existsSync(safe.resolveSafe(root, name, true));
  const inputs = present(localBinary) ? [localBinary] : [];
  if (!present(spec.distributionPrefix)) return inputs;
  const version = packageVersion(root);
  for (const arch of spec.architectures) {
    const archive = `${spec.distributionPrefix}/${version}/${spec.archiveName(arch, version)}`;
    if (present(archive)) inputs.push(archive, archive + '.json');
  }
  return inputs;
}

export function voiceBuildInputs(root: string) {
  return [
    ...engineBuildInputs(root, 'voxcpm2', localVoiceBinary),
    ...engineBuildInputs(root, 'gsv-native', localGsvBinary),
  ];
}

export function h3BuildInputs(root: string) {
  return engineBuildInputs(root, 'huiyu-h3', localH3Binary);
}

function localExecutablePin(root: string, relative: string, artifact: string, maximumBytes: number, label: string) {
  const entry = safe.fileEntry(root, relative);
  if (entry.status === 'missing') return;
  if (entry.status !== 'file' || !entry.bytes || entry.bytes > maximumBytes) {
    throw Error(`本机 ${label} 执行器无效，请重新构建：${relative}`);
  }
  const raw = fs.readFileSync(safe.resolveSafe(root, relative));
  const pe = raw.length >= 64 ? raw.readUInt32LE(60) : 0;
  if (raw.toString('ascii', 0, 2) !== 'MZ' || pe < 64 || pe + 6 > raw.length
    || raw.readUInt32LE(pe) !== 0x4550 || raw.readUInt16LE(pe + 4) !== 0x8664 || safe.sha256(raw) !== entry.sha256) {
    throw Error(`本机 ${label} 必须是可核验的 Windows x64 执行器：${relative}`);
  }
  return { name: artifact, bytes: entry.bytes, sha256: entry.sha256 };
}

function localBinaryPin(root: string, relative: string, id: 'voxcpm2' | 'huiyu-h3', label: string) {
  const spec = NATIVE_RUNNER_SPECS[id];
  return localExecutablePin(root, relative, spec.artifact, spec.maximumBytes, label);
}

export function desktopRunnerPayload(root: string, local = false) {
  const version = packageVersion(root);
  const sharedCudaRuntime = sharedCudaDescriptor(root);
  const sdCpp = collectEngineDistribution(root, 'sd-cpp');
  const huiyuH3 = collectEngineDistribution(root, 'huiyu-h3');
  const voxcpm2 = collectEngineDistribution(root, 'voxcpm2');
  const gsvNative = collectEngineDistribution(root, 'gsv-native');
  const localVox = local ? localBinaryPin(root, localVoiceBinary, 'voxcpm2', 'VoxCPM2') : undefined;
  const localH3 = local ? localBinaryPin(root, localH3Binary, 'huiyu-h3', 'H3') : undefined;
  const localGsv = local ? localExecutablePin(root, localGsvBinary, localGsvArtifact, localGsvMaxBytes, 'GPT-SoVITS 原生') : undefined;
  const manifest = JSON.stringify({
    schemaVersion: 1,
    ...(localVox ? { localVox } : {}),
    ...(localH3 ? { localH3 } : {}),
    ...(localGsv ? { localGsv } : {}),
    version,
    sharedCudaRuntime,
    engines: {
      'sd-cpp': {
        directory: sdCpp.spec.directory,
        artifact: sdCpp.spec.artifact,
        stockRuntime: sdCppStockRuntime,
        requiresSharedCuda: sdCpp.spec.requiresSharedCuda,
        variants: sdCpp.variants,
      },
      'huiyu-h3': {
        directory: huiyuH3.spec.directory,
        artifact: huiyuH3.spec.artifact,
        requiresSharedCuda: huiyuH3.spec.requiresSharedCuda,
        variants: huiyuH3.variants,
      },
      voxcpm2: {
        directory: voxcpm2.spec.directory,
        artifact: voxcpm2.spec.artifact,
        requiresSharedCuda: voxcpm2.spec.requiresSharedCuda,
        variants: voxcpm2.variants,
      },
      'gsv-native': {
        directory: gsvNative.spec.directory,
        artifact: gsvNative.spec.artifact,
        requiresSharedCuda: gsvNative.spec.requiresSharedCuda,
        variants: gsvNative.variants,
      },
    },
  }) + '\n';
  const files = [...new Set([...sdCpp.files, ...huiyuH3.files, ...voxcpm2.files, ...gsvNative.files])];
  // Local deployments may predate publication of /releases/download/v… .
  // Bind repair archives to this same manifest; never trust a user-selected EXE.
  const voiceFiles = [...voxcpm2.files, ...gsvNative.files].map(source => ({
    source,
    path: 'Tools/voice/runners/' + path.basename(source),
  }));
  if (localVox) voiceFiles.push({ source: safe.resolveSafe(root, localVoiceBinary), path: 'Tools/voice/native/' + localVox.name });
  if (localGsv) voiceFiles.push({ source: safe.resolveSafe(root, localGsvBinary), path: 'Tools/voice/native/' + localGsv.name });
  const h3Files = localH3
    ? [{ source: safe.resolveSafe(root, localH3Binary), path: 'Tools/h3/native/' + localH3.name }]
    : [];
  return { manifest, files, voiceFiles, h3Files };
}

export function desktopNativeRunnersManifest(root: string) {
  return desktopRunnerPayload(root).manifest;
}

export function releaseNativeRunners(root: string, stagedManifest: string) {
  const { manifest, files } = desktopRunnerPayload(root);
  if (manifest !== fs.readFileSync(stagedManifest, 'utf8')) {
    throw Error('Native runner artifacts differ from the desktop installer manifest');
  }
  return files;
}

if (import.meta.main) {
  const [engineArg, binaryPath, architecture, ...dllPaths] = process.argv.slice(2);
  if (engineArg !== 'sd-cpp' && engineArg !== 'huiyu-h3' && engineArg !== 'voxcpm2' && engineArg !== 'gsv-native') {
    throw Error('Pass engine id (sd-cpp | huiyu-h3 | voxcpm2 | gsv-native), binary path, and architecture such as sm89 or x64');
  }
  if (!binaryPath || !architecture) {
    throw Error('Pass a built binary path and a CUDA architecture such as sm89');
  }
  packNativeRunner(path.resolve(import.meta.dirname, '../..'), engineArg, binaryPath, architecture, dllPaths);
}
