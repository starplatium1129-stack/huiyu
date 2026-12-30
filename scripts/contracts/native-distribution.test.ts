import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  desktopNativeRunnersManifest, desktopRunnerPayload, voiceBuildInputs, h3BuildInputs,
  packNativeRunner,
  releaseNativeRunners,
} from '../lib/desktop-native-distribution.ts'
import {
  desktopH3RuntimeManifest,
  packDesktopH3Engine,
  releaseH3Engines,
} from '../lib/desktop-h3-distribution.ts'
import {
  desktopAcceleratorManifest,
  packDesktopAccelerator,
  releaseAccelerators,
} from '../lib/desktop-sdcpp-distribution.ts'
import { apply as applyDirectInstall, managed as isManagedDirectFile } from '../lib/desktop-direct-install.ts'
import { REQUIRED as INSTALLER_REQUIRED } from '../lib/desktop-installer-binding.ts'
import { CATALOG_PACK } from '../lib/catalog-snapshot.ts'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function setupTempDistributionRoot() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-native-dist-')))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.4.0' }))
  const cudaManifestSrc = path.resolve(import.meta.dirname, '../../tools/inference/managed-cuda-runtime.windows-x64.json')
  const cudaManifestDst = path.join(root, 'tools/inference/managed-cuda-runtime.windows-x64.json')
  fs.mkdirSync(path.dirname(cudaManifestDst), { recursive: true })
  fs.copyFileSync(cudaManifestSrc, cudaManifestDst)
  return root
}

test('unified native distribution packs sd.cpp, H3, and VoxCPM2 with shared CUDA and rejects tampering', () => {
  const root = setupTempDistributionRoot()
  try {
    const binDir = path.join(root, 'tmp-bins')
    fs.mkdirSync(binDir, { recursive: true })
    const sdDll = path.join(binDir, 'stable-diffusion.dll')
    const h3Exe = path.join(binDir, 'huiyu-h3.exe')
    const voxExe = path.join(binDir, 'huiyu-voxcpm2.exe')
    const gsvExe = path.join(binDir, 'huiyu-gsv.exe')
    const badBin = path.join(binDir, 'not-pe.exe')
    fs.writeFileSync(sdDll, Buffer.from('MZ-sdcpp-sm89-fixture'))
    fs.writeFileSync(h3Exe, Buffer.from('MZ-h3-sm89-fixture'))
    fs.writeFileSync(voxExe, Buffer.from('MZ-voxcpm2-sm89-fixture'))
    fs.writeFileSync(gsvExe, Buffer.from('MZ-gsv-x64-fixture'))
    fs.writeFileSync(badBin, Buffer.from('ELF-not-windows-pe'))

    assert.throws(() => packNativeRunner(root, 'voxcpm2', badBin, 'sm89'), /PE binary/)
    assert.throws(() => packNativeRunner(root, 'voxcpm2', voxExe, 'sm75'), /Unsupported/)
    assert.throws(() => packNativeRunner(root, 'gsv-native', gsvExe, 'sm89'), /Unsupported/)

    const sdArchive = packDesktopAccelerator(root, sdDll, 'sm89')
    const h3Archive = packDesktopH3Engine(root, h3Exe, 'sm89')
    const voxArchive = packNativeRunner(root, 'voxcpm2', voxExe, 'sm89')
    const gsvArchive = packNativeRunner(root, 'gsv-native', gsvExe, 'x64')

    const unifiedRaw = desktopNativeRunnersManifest(root)
    const unified = JSON.parse(unifiedRaw)
    assert.equal(unified.schemaVersion, 1)
    assert.equal(unified.version, '1.4.0')
    assert.equal(unified.sharedCudaRuntime.runtimeId, 'cuda-12.8-win-x64-shared')
    assert.equal(unified.sharedCudaRuntime.dlls.length, 3)
    assert.equal(unified.engines['sd-cpp'].variants.length, 1)
    assert.equal(unified.engines['huiyu-h3'].variants.length, 1)
    assert.equal(unified.engines.voxcpm2.variants.length, 1)
    assert.equal(unified.engines['gsv-native'].variants.length, 1)
    assert.equal(unified.engines['gsv-native'].requiresSharedCuda, false)

    const rawVoice = 'runtime/tmp/voxcpm-native/huiyu-voxcpm2.exe'
    const rawGsv = 'runtime/tmp/gsv-native/huiyu-gsv.exe'
    const rawH3 = 'runtime/tmp/h3-native/huiyu-h3.exe'
    const machine = path.join(root, rawVoice)
    const machineGsv = path.join(root, rawGsv)
    const machineH3 = path.join(root, rawH3)
    fs.mkdirSync(path.dirname(machine), { recursive: true })
    fs.mkdirSync(path.dirname(machineGsv), { recursive: true })
    fs.mkdirSync(path.dirname(machineH3), { recursive: true })
    const pe = Buffer.alloc(128)
    pe.write('MZ')
    pe.writeUInt32LE(64, 60)
    pe.writeUInt32LE(0x4550, 64)
    pe.writeUInt16LE(0x8664, 68)
    fs.writeFileSync(machine, pe)
    fs.writeFileSync(machineGsv, pe)
    fs.writeFileSync(machineH3, pe)
    const local = desktopRunnerPayload(root, true)
    assert.deepEqual(JSON.parse(local.manifest).localVox, { name: 'huiyu-voxcpm2.exe', bytes: pe.length, sha256: sha256(pe) })
    assert.deepEqual(JSON.parse(local.manifest).localGsv, { name: 'huiyu-gsv.exe', bytes: pe.length, sha256: sha256(pe) })
    assert.deepEqual(JSON.parse(local.manifest).localH3, { name: 'huiyu-h3.exe', bytes: pe.length, sha256: sha256(pe) })
    assert.equal(desktopNativeRunnersManifest(root), unifiedRaw) // Never publish an unclassified local EXE.
    assert.deepEqual(local.voiceFiles.map(entry => entry.path), [
      'Tools/voice/runners/' + path.basename(voxArchive),
      'Tools/voice/runners/' + path.basename(gsvArchive),
      'Tools/voice/native/huiyu-voxcpm2.exe',
      'Tools/voice/native/huiyu-gsv.exe',
    ])
    assert.deepEqual(local.h3Files.map(entry => entry.path), ['Tools/h3/native/huiyu-h3.exe'])
    assert.ok([...local.voiceFiles, ...local.h3Files].every(entry => isManagedDirectFile(entry.path)))
    assert.deepEqual(voiceBuildInputs(root), [
      rawVoice,
      ...[voxArchive, voxArchive + '.json'].map(file => path.relative(root, file).split(path.sep).join('/')),
      rawGsv,
      ...[gsvArchive, gsvArchive + '.json'].map(file => path.relative(root, file).split(path.sep).join('/')),
    ])
    assert.deepEqual(h3BuildInputs(root), [rawH3, ...[h3Archive, h3Archive + '.json'].map(file => path.relative(root, file).split(path.sep).join('/'))])
    pe.writeUInt16LE(0x14c, 68)
    fs.writeFileSync(machine, pe)
    assert.throws(() => desktopRunnerPayload(root, true), /Windows x64/)

    // Legacy manifests stay aligned with the unified distribution.
    const legacyH3 = JSON.parse(desktopH3RuntimeManifest(root))
    const legacySd = JSON.parse(desktopAcceleratorManifest(root))
    assert.deepEqual(legacyH3.variants, unified.engines['huiyu-h3'].variants)
    assert.deepEqual(legacySd.variants, unified.engines['sd-cpp'].variants)

    const stagedUnified = path.join(root, 'staged-native-runners.json')
    const stagedH3 = path.join(root, 'staged-h3.json')
    const stagedSd = path.join(root, 'staged-sd.json')
    fs.writeFileSync(stagedUnified, unifiedRaw)
    fs.writeFileSync(stagedH3, desktopH3RuntimeManifest(root))
    fs.writeFileSync(stagedSd, desktopAcceleratorManifest(root))
    assert.deepEqual(new Set(releaseNativeRunners(root, stagedUnified)), new Set([sdArchive, h3Archive, voxArchive, gsvArchive]))
    assert.deepEqual(releaseH3Engines(root, stagedH3), [h3Archive])
    assert.deepEqual(releaseAccelerators(root, stagedSd), [sdArchive])

    // Tampering with packed bytes must fail manifest generation and release checks.
    const bytes = fs.readFileSync(voxArchive)
    bytes[bytes.length - 1] ^= 0xff
    fs.writeFileSync(voxArchive, bytes)
    assert.throws(() => desktopNativeRunnersManifest(root), /differ from their build pins/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('desktop direct-install accepts unified runner manifests and rolls back on tampered manifest or failure', async () => {
  assert.equal(isManagedDirectFile('Extensions/native-runners.json'), true)
  assert.equal(isManagedDirectFile('Extensions/h3-native-runtime.json'), true)
  assert.throws(() => isManagedDirectFile('../Extensions/native-runners.json'), /不安全/)

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-direct-worktree-')))
  const installDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-direct-install-')))
  try {
    const stageRoot = path.join(root, 'desktop-tauri/src-tauri/resources')
    const iconFile = path.join(root, 'desktop-tauri/src-tauri/icons/icon.ico')
    const hostFile = path.join(root, 'desktop-tauri/src-tauri/target/desktop-local/ai-cg-studio-desktop.exe')
    fs.mkdirSync(path.dirname(iconFile), { recursive: true })
    fs.mkdirSync(path.dirname(hostFile), { recursive: true })
    const iconBytes = Buffer.from('ICO-fixture')
    const hostBytes = Buffer.from('MZ-host-__TAURI_BUNDLE_TYPE_VAR_UNK-tail')
    const installedHost = Buffer.from('MZ-host-__TAURI_BUNDLE_TYPE_VAR_NSS-tail')
    fs.writeFileSync(iconFile, iconBytes)
    fs.writeFileSync(hostFile, hostBytes)

    const validManifest = JSON.stringify({
      schemaVersion: 1,
      version: '1.4.0',
      sharedCudaRuntime: {
        runtimeId: 'cuda-12.8-win-x64-shared',
        version: '12.8.4',
        directory: '_runners/cuda-runtime',
        manifestSha256: 'a'.repeat(64),
        dlls: [{ name: 'cublas64_12.dll', bytes: 100, sha256: 'a'.repeat(64) }],
      },
      engines: {
        'sd-cpp': { directory: '_runners/sd-cpp-acceleration', artifact: 'stable-diffusion.dll', variants: [] },
        'huiyu-h3': { directory: '_runners/h3-native', artifact: 'huiyu-h3.exe', variants: [] },
        voxcpm2: { directory: '_runners/voxcpm-native', artifact: 'huiyu-voxcpm2.exe', variants: [] },
      },
    })

    const baseFiles = [
      ...INSTALLER_REQUIRED.filter(p => p !== 'Huiyu.exe'),
      `Resources/${CATALOG_PACK}`,
      'Extensions/native-runners.json',
      'Extensions/h3-native-runtime.json',
      'Tools/voice/native/huiyu-voxcpm2.exe',
    ]
    const writeFile = (base: string, rel: string, data: Buffer) => {
      const full = path.join(base, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, data)
    }

    const planFiles: Array<{ path: string; bytes: number; sha256: string }> = [
      { path: 'Huiyu.exe', bytes: installedHost.length, sha256: sha256(installedHost) },
      { path: 'System/Icons/Huiyu.ico', bytes: iconBytes.length, sha256: sha256(iconBytes) },
    ]
    writeFile(installDir, 'Huiyu.exe', installedHost)
    writeFile(installDir, 'System/Icons/Huiyu.ico', iconBytes)

    for (const rel of baseFiles) {
      const stagedData = rel === 'Extensions/native-runners.json'
        ? Buffer.from(validManifest)
        : rel === 'Extensions/h3-native-runtime.json'
          ? Buffer.from(JSON.stringify({ schemaVersion: 1, version: '1.4.0', variants: [] }))
          : Buffer.from(`content:${rel}`)
      writeFile(stageRoot, rel, stagedData)
      // Pre-populate installDir with older runner manifests so we can verify atomic upgrade & rollback.
      const priorData = rel.startsWith('Tools/voice/native/') ? Buffer.from('previous-exe') : rel.startsWith('Extensions/') ? Buffer.from('{"schemaVersion":1,"version":"1.3.9"}') : stagedData
      writeFile(installDir, rel, priorData)
      planFiles.push({ path: rel, bytes: stagedData.length, sha256: sha256(stagedData) })
    }

    const writePlan = (id: string, files: typeof planFiles, changed: string[]) => {
      const plan = {
        schemaVersion: 1,
        installDir,
        host: {
          path: 'desktop-tauri/src-tauri/target/desktop-local/ai-cg-studio-desktop.exe',
          status: 'file',
          bytes: hostBytes.length,
          sha256: sha256(hostBytes),
        },
        files,
        changed,
      }
      const planDir = path.join(root, 'runtime/desktop-deploy-packages', id)
      fs.mkdirSync(planDir, { recursive: true })
      const bytes = JSON.stringify(plan)
      fs.writeFileSync(path.join(planDir, 'local-plan.json'), bytes)
      return sha256(bytes)
    }

    // 1. Apply valid upgrade of unified runner manifests.
    const idOk = '0123456789abcdef0123456789abcdef'
    const voicePath = 'Tools/voice/native/huiyu-voxcpm2.exe'
    const custom = 'AI/Voice/models/custom/lora_weights.safetensors'
    writeFile(installDir, custom, Buffer.from('user weights'))
    const hashOk = writePlan(idOk, planFiles, ['Extensions/native-runners.json', 'Extensions/h3-native-runtime.json', voicePath])
    const applied = await applyDirectInstall(root, installDir, idOk, hashOk)
    assert.equal(applied.changed, 3)
    assert.equal(fs.readFileSync(path.join(installDir, voicePath), 'utf8'), 'content:' + voicePath)
    assert.equal(fs.readFileSync(path.join(installDir, custom), 'utf8'), 'user weights')
    assert.equal(fs.readFileSync(path.join(installDir, 'Extensions/native-runners.json'), 'utf8'), validManifest)

    // 2. Corrupted native-runners.json fails validation and leaves previous installed manifest intact.
    const badManifest = Buffer.from(JSON.stringify({ schemaVersion: 1, version: '1.4.1', sharedCudaRuntime: {}, engines: {} }))
    writeFile(stageRoot, 'Extensions/native-runners.json', badManifest)
    const badFiles = planFiles.map(f => f.path === 'Extensions/native-runners.json'
      ? { ...f, bytes: badManifest.length, sha256: sha256(badManifest) }
      : f)
    const idBad = 'fedcba9876543210fedcba9876543210'
    const hashBad = writePlan(idBad, badFiles, ['Extensions/native-runners.json'])
    await assert.rejects(() => applyDirectInstall(root, installDir, idBad, hashBad), /统一原生推理器清单/)
    assert.equal(fs.readFileSync(path.join(installDir, 'Extensions/native-runners.json'), 'utf8'), validManifest)

    // 3. Digest mismatch between plan and staged file is rejected without touching installDir.
    const idMismatch = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    writeFile(stageRoot, 'Extensions/native-runners.json', Buffer.from(validManifest))
    const mismatchFiles = planFiles.map(f => f.path === 'Extensions/native-runners.json'
      ? { ...f, sha256: '0'.repeat(64) }
      : f)
    const hashMismatch = writePlan(idMismatch, mismatchFiles, ['Extensions/native-runners.json'])
    await assert.rejects(() => applyDirectInstall(root, installDir, idMismatch, hashMismatch), /与本机部署清单不一致/)
    assert.equal(fs.readFileSync(path.join(installDir, 'Extensions/native-runners.json'), 'utf8'), validManifest)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(installDir, { recursive: true, force: true })
  }
})

test('Blood Endgame A desktop packaging stays zero-Tauri/zero-Rust with strict capability boundaries', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../..')
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  assert.equal(pkg.devDependencies?.['@tauri-apps/cli'], undefined, 'Endgame A removes @tauri-apps/cli')
  assert.ok(pkg.scripts?.['build:blood'] && pkg.scripts?.['package:blood'], 'Blood packaging scripts must be declared')

  const pureBloodCrates = [
    'huiyu-contracts',
    'huiyu-control',
    'huiyu-media-core',
    'huiyu-chat',
    'huiyu-cli',
    'huiyu-desktop-protocol',
    'huiyu-resources-core',
    'huiyu-workspace-core',
  ]
  for (const crate of pureBloodCrates) {
    const manifest = path.join(repoRoot, 'blood-runtime/crates', crate, 'package.blood')
    assert.ok(fs.existsSync(manifest), `Missing Blood crate manifest: ${manifest}`)
    const text = fs.readFileSync(manifest, 'utf8')
    assert.match(text, /caps:\s*\[\s*\]/, `${crate} must remain pure logic with caps: []`)
    assert.ok(!/^\s*ffi\s*:/m.test(text), `${crate} must never declare ffi`)
  }
  const httpManifest = fs.readFileSync(path.join(repoRoot, 'blood-runtime/crates/huiyu-http-slice/package.blood'), 'utf8')
  assert.ok(!/^\s*ffi\s*:/m.test(httpManifest), 'huiyu-http-slice must never declare ffi directly')

  // Modularity & single-source VRAM policy guards (prevent monolith regression)
  const checkBlood = pkg.scripts?.['check:blood'] ?? ''
  assert.match(checkBlood, /blood lint;[\s\S]*blood test;/, 'check:blood must run backend blood test')

  for (const [rel, maxLines] of [
    ['blood-runtime/crates/huiyu-sqlite-ffi/src/workspace_db.blood', 1000],
    ['blood-runtime/crates/huiyu-http-slice/src/sd_routes.blood', 1000],
    ['blood-runtime/crates/huiyu-http-slice/src/compat_image_routes.blood', 1000],
    ['blood-runtime/crates/huiyu-http-slice/src/main_parity_routes.blood', 1000],
    ['blood-runtime/crates/huiyu-http-slice/src/remote_relay.blood', 1000],
    ['blood-runtime/crates/huiyu-http-slice/src/daily_compat_routes.blood', 1000],
  ] as const) {
    const lines = fs.readFileSync(path.join(repoRoot, rel), 'utf8').split(/\r?\n/).length
    assert.ok(lines <= maxLines, `${rel} must remain decomposed (<= ${maxLines} lines, got ${lines})`)
  }

  const vramPolicyPath = path.join(repoRoot, 'blood-runtime/crates/huiyu-control/src/sd_vram_policy.blood')
  assert.ok(fs.existsSync(vramPolicyPath), 'pure VRAM policy must live in huiyu-control/src/sd_vram_policy.blood')
  const httpSrcDir = path.join(repoRoot, 'blood-runtime/crates/huiyu-http-slice/src')
  const httpSources = fs.readdirSync(httpSrcDir).filter((f) => f.endsWith('.blood')).map((f) =>
    fs.readFileSync(path.join(httpSrcDir, f), 'utf8'),
  ).join('\n')
  assert.doesNotMatch(httpSources, /priv fn (anima_minimum_vram_bytes|compute_safe_disk_budget_gib)\b/, 'VRAM budget formulas must not be duplicated in huiyu-http-slice')

  for (const route of [
    '/api/sd/generate',
    '/api/sd/upscale',
    '/api/anima/jobs',
    '/api/ort/manga-line',
    '/api/ort/pixai-tag',
    '/api/tts-stream',
    '/api/voice/prepare',
    '/api/voice/irodori/probe',
    '/api/voice/test-api',
    '/api/video/last-frame',
    '/api/video/jobs/{id}/upscale',
  ]) {
    const esc = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(
      httpSources,
      new RegExp(`"${esc}"[^\\n]*http\\.BodyPlan\\.Worker`),
      `heavy route ${route} must remain offloaded on http.BodyPlan.Worker`,
    )
  }
})

test('Phase D1 Blood native UI workspace is decoupled from b0-lab and locked to Blood 0.0.27 official packages', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../..')
  const uiWorkspacePath = path.join(repoRoot, 'blood-runtime/ui/workspace.blood')
  const uiLockPath = path.join(repoRoot, 'blood-runtime/ui/package.lock')
  assert.ok(fs.existsSync(uiWorkspacePath), 'blood-runtime/ui/workspace.blood must exist')
  assert.ok(fs.existsSync(uiLockPath), 'blood-runtime/ui/package.lock must exist')

  const uiWorkspace = fs.readFileSync(uiWorkspacePath, 'utf8')
  assert.match(uiWorkspace, /toolchain:\s*"0\.0\.27"/, 'UI workspace must pin Blood 0.0.27')
  assert.match(uiWorkspace, /members:\s*\[\s*"crates\/\*"\s*\]/, 'UI workspace must include crates/*')

  const uiLock = fs.readFileSync(uiLockPath, 'utf8')
  for (const dep of ['ui', 'ui.app', 'ui.tokens', 'abi', 'color', 'gpu', 'motion']) {
    assert.match(uiLock, new RegExp(`name:\\s*"${dep.replace('.', '\\.')}"`), `UI package.lock must lock official ${dep}`)
  }
  assert.match(uiLock, /ref:\s*"refs\/tags\/v0\.0\.27"/, 'UI package.lock must pin refs/tags/v0.0.27')

  for (const rel of ['scripts/build-blood-ui.ps1', 'scripts/build-blood-installer.ps1']) {
    const scriptText = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
    assert.doesNotMatch(scriptText, /b0-lab|BLOOD_UI_UPSTREAM|UpstreamDir/, `${rel} must not depend on runtime/tmp/b0-lab/upstream`)
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  const checkBlood = pkg.scripts?.['check:blood'] ?? ''
  assert.match(checkBlood, /blood check --frozen/, 'check:blood must run frozen UI check')
  assert.match(checkBlood, /blood lint --frozen/, 'check:blood must run frozen UI lint')
  assert.match(checkBlood, /blood test --frozen/, 'check:blood must run frozen UI tests')
})

test('sd-cpp distribution packs companion CUDA extension and DirectStorage DLLs and rejects tampering', () => {
  const root = setupTempDistributionRoot()
  try {
    const binDir = path.join(root, 'tmp-sd')
    fs.mkdirSync(binDir, { recursive: true })
    const sdDll = path.join(binDir, 'stable-diffusion.dll')
    const extDll = path.join(binDir, 'huiyu-cuda-ext.dll')
    const dsDll = path.join(binDir, 'dstorage.dll')
    fs.writeFileSync(sdDll, Buffer.from('MZ-sdcpp-host'))
    fs.writeFileSync(extDll, Buffer.from('MZ-cuda-ext-kernels'))
    fs.writeFileSync(dsDll, Buffer.from('MZ-directstorage-dll'))

    const mainArchive = packDesktopAccelerator(root, sdDll, 'sm89', [extDll, dsDll])
    const unifiedRaw = desktopNativeRunnersManifest(root)
    const unified = JSON.parse(unifiedRaw)
    const variant = unified.engines['sd-cpp'].variants[0]
    assert.equal(variant.architecture, 'sm89')
    assert.deepEqual(variant.dlls.map((d: { name: string }) => d.name), ['huiyu-cuda-ext.dll', 'dstorage.dll'])
    assert.ok(variant.dlls.every((d: { archiveBytes: number; archiveSha256: string }) => d.archiveBytes > 0 && d.archiveSha256.length === 64))

    const staged = path.join(root, 'staged-unified.json')
    fs.writeFileSync(staged, unifiedRaw)
    const releaseFiles = releaseNativeRunners(root, staged)
    assert.equal(releaseFiles.length, 3)
    assert.ok(releaseFiles.includes(mainArchive))
    assert.ok(releaseFiles.some(f => f.endsWith('HUIYU-sdcpp-sm89-1.4.0-huiyu-cuda-ext.dll.br')))
    assert.ok(releaseFiles.some(f => f.endsWith('HUIYU-sdcpp-sm89-1.4.0-dstorage.dll.br')))

    const extArchive = releaseFiles.find(f => f.endsWith('huiyu-cuda-ext.dll.br'))!
    const bytes = fs.readFileSync(extArchive)
    bytes[bytes.length - 1] ^= 0xff
    fs.writeFileSync(extArchive, bytes)
    assert.throws(() => desktopNativeRunnersManifest(root), /companion DLL bytes differ/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
