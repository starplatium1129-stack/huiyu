import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { type ModelFile, matchesModel, officialUrl, downloadPlan, runModelDownloads } from '../lib/model-download.ts';
import manifest from '../../tools/interrogate/pixai-manifest.json' with { type: 'json' };
import { createHash, randomUUID } from 'node:crypto';
import { errorMessage } from '../lib/runtime-errors.ts';

const PIXAI_MANIFEST = manifest
const PIXAI_FILES: readonly ModelFile[] = manifest.files.map(entry => ({
  ...entry, repo: manifest.repo, revision: manifest.revision, remotePath: entry.path,
}))
const TIMM_FILE: ModelFile = {
  path: manifest.timm.path, repo: '', revision: manifest.timm.version,
  remotePath: manifest.timm.path, bytes: manifest.timm.bytes, sha256: manifest.timm.sha256,
  sourceUrl: manifest.timm.url,
}

async function adoptCandidate(source: string, target: string): Promise<void> {
  const files = [
    ...PIXAI_FILES.map(file => ({ ...file, path: path.join('model', file.path) })),
    { ...TIMM_FILE, path: path.join('wheels', TIMM_FILE.path) },
  ]
  for (const file of files) {
    const destination = path.join(target, file.path)
    if (await matchesModel(destination, file)) continue
    if (fs.existsSync(destination)) throw Error(`Existing PixAI target differs from pinned bytes: ${file.path}`)
    const origin = path.join(source, file.path)
    if (!await matchesModel(origin, file)) throw Error(`Candidate differs from pinned bytes: ${file.path}`)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    if (file.path.endsWith('model.safetensors')) {
      try { fs.linkSync(origin, destination); continue } catch (error) {
        if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP'].includes(String((error as NodeJS.ErrnoException).code))) throw error
      }
    }
    fs.copyFileSync(origin, destination, fs.constants.COPYFILE_EXCL)
  }
}

async function pythonJson(python: string, code: string, args: string[] = []): Promise<Record<string, unknown>> {
  const child = spawn(python, ['-B', '-c', code, ...args], { windowsHide: true, shell: false,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  let stopped: Error | undefined
  const stop = (reason: Error, cancelled = false) => {
    if (stopped) return
    stopped = reason
    if (cancelled) process.exitCode = 130
    child.kill()
  }
  const timeout = setTimeout(() => stop(Error('PixAI Python preparation timed out after 30 seconds')), 30_000)
  const cancel = () => stop(Error('PixAI Python preparation cancelled'), true)
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel)
  try {
    return await new Promise((resolve, reject) => {
      child.stdout.on('data', (data: Buffer) => {
        if (stopped) return
        stdout += data.toString('utf8')
        if (stdout.length > 64 * 1024) stop(Error('Python preparation response exceeds 64 KiB'))
      })
      child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString('utf8')).slice(-64 * 1024) })
      child.once('error', error => reject(stopped || error))
      child.once('close', code => {
        if (stopped) reject(stopped)
        else if (code !== 0) reject(Error(`PixAI Python environment is unavailable: ${stderr.trim() || code}`))
        else {
          try {
            const value: unknown = JSON.parse(stdout.trim())
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an object')
            resolve(value as Record<string, unknown>)
          } catch { reject(Error('Python environment returned invalid JSON')) }
        }
      })
    })
  } finally {
    clearTimeout(timeout); process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel)
  }
}

async function resolvePython(python: string, torchSite?: string): Promise<{ python: string; pythonVersion: string; torchSitePackages: string }> {
  const info = await pythonJson(python, [
    'import sys,sysconfig,json',
    'assert sys.version_info >= (3, 11), f"PixAI requires Python 3.11 or newer; selected {sys.version.split()[0]}"',
    'print(json.dumps({"python":getattr(sys,"_base_executable",sys.executable),"pythonVersion":sys.version.split()[0],"site":sysconfig.get_path("purelib")}))',
  ].join('\n'))
  if (typeof info.python !== 'string' || typeof info.site !== 'string' || typeof info.pythonVersion !== 'string') throw Error('Python environment returned invalid paths or version')
  return { python: path.resolve(info.python), pythonVersion: info.pythonVersion, torchSitePackages: path.resolve(torchSite || info.site) }
}

async function checkPython(python: string, site: string, deps: string) {
  const info = await pythonJson(python, [
    'import sys,json,importlib.metadata as m',
    'assert sys.version_info >= (3, 11), f"PixAI requires Python 3.11 or newer; selected {sys.version.split()[0]}"',
    'sys.path[:0]=[sys.argv[1],sys.argv[2]]',
    'import torch,torchvision,timm,numpy,PIL,safetensors',
    'from timm.layers import DropPath,trunc_normal_',
    'from transformers import BaseImageProcessor,Pipeline,PretrainedConfig,PreTrainedModel,TensorType',
    'assert m.version("timm")=="1.0.30","PixAI requires the pinned timm 1.0.30 target"',
    'assert torch.version.cuda is not None,"PyTorch has no CUDA build"',
    'assert torch.cuda.is_available(),"CUDA GPU is unavailable"',
    'print(json.dumps({"pythonVersion":sys.version.split()[0],"versions":{n:m.version(n) for n in ["torch","torchvision","transformers","timm","numpy","Pillow","safetensors"]},"cuda":torch.version.cuda,"gpuAvailable":True}))',
  ].join('\n'), [deps, site])
  const versions = info.versions
  if (typeof info.pythonVersion !== 'string' || typeof info.cuda !== 'string' || info.gpuAvailable !== true
    || !versions || typeof versions !== 'object' || Array.isArray(versions)
    || !Object.values(versions).every((version: unknown) => typeof version === 'string')
    || !['torch', 'torchvision', 'transformers', 'timm', 'numpy', 'Pillow', 'safetensors'].every(name => typeof (versions as Record<string, unknown>)[name] === 'string')) {
    throw Error('Python environment returned invalid dependency metadata')
  }
  return { ...info, pythonVersion: info.pythonVersion, versions: versions as Record<string, string>, cuda: info.cuda, gpuAvailable: info.gpuAvailable }
}

async function installTimm(python: string, root: string): Promise<void> {
  const deps = path.join(root, 'deps')
  const existing = path.join(deps, `timm-${manifest.timm.version}.dist-info`, 'METADATA')
  if (fs.existsSync(existing) && fs.existsSync(path.join(deps, 'timm', '__init__.py'))) return
  if (fs.existsSync(path.join(deps, 'timm'))) throw Error('Existing PixAI timm target is incomplete or a different version; choose a separate target directory')
  await pythonJson(python, [
    'import runpy,sys,json,contextlib',
    'target,wheel=sys.argv[1:3]',
    'sys.argv=["pip","install","--disable-pip-version-check","--no-index","--no-deps","--no-compile","--target",target,wheel]',
    'try:',
    ' with contextlib.redirect_stdout(sys.stderr):runpy.run_module("pip",run_name="__main__")',
    'except SystemExit as error:',
    ' if error.code:raise',
    'print(json.dumps({"installed":"timm","version":"1.0.30"}))',
  ].join('\n'), [deps, path.join(root, 'wheels', TIMM_FILE.path)])
}

function nativePython(appRoot: string, aiRoot: string): string | undefined {
  for (const [manifest, requirements] of [['managed-runtime.windows-x64.json', 'requirements.txt'],
    ['managed-adapter-runtime.windows-x64.json', 'requirements-adapters.txt']]) {
    const bundle = JSON.parse(fs.readFileSync(path.join(appRoot, 'tools/inference', manifest!), 'utf8'))
    const root = path.resolve(aiRoot, 'inference', bundle.runtimeId)
    const receipt = path.join(root, 'runtime-config.json')
    if (!fs.existsSync(receipt) || fs.statSync(receipt).size > 65536) continue
    let value
    try { value = JSON.parse(fs.readFileSync(receipt, 'utf8')) }
    catch { continue }
    const python = path.join(root, process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python')
    const requirementsHash = createHash('sha256').update(fs.readFileSync(path.join(appRoot, 'tools/inference', requirements!))).digest('hex')
    if (value?.schemaVersion === 1 && value.engine === 'native' && value.environment?.cudaAvailable === true
      && value.requirementsSha256 === requirementsHash && value.managedRuntimeId === bundle.runtimeId
      && value.root === root && value.python === python && fs.existsSync(python)) return python
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!
    if (['--help', '--plan', '--check'].includes(argument)) flags.add(argument)
    else if (['--target-dir', '--python', '--torch-site-packages', '--reuse-from'].includes(argument)) {
      const value = args[++index]
      if (!value || value.startsWith('--') || values.has(argument)) throw Error(`${argument} requires one path`)
      values.set(argument, value)
    } else throw Error(`Unknown PixAI preparation argument: ${argument}`)
  }
  if (flags.has('--help')) {
    console.log('models:prepare-pixai [--target-dir <writable runtime root>] [--python <existing Python/venv>] [--torch-site-packages <existing torch site>] [--reuse-from <existing candidate root>] [--plan|--check]\nRequires Python 3.11 or newer; checked before downloads or dependency installation.\nFixed official PixAI v1.0 model (~1.81 GiB) and timm 1.0.30. Reuses verified files; installs timm only in target/deps.\n--plan: no network/writes/process. --check: local integrity/dependency checks, no install/inference; reuses Python/Torch paths from the target receipt unless CLI/environment paths override them. Production Python/Comfy settings are not changed.')
    return
  }
  if (flags.has('--plan') && flags.has('--check')) throw Error('Choose --plan or --check')
  const appRoot = path.resolve(import.meta.dirname, '../..')
  const root = path.resolve(values.get('--target-dir') || path.join(process.env.AICS_RUNTIME_ROOT || path.join(appRoot, 'runtime'), 'pixai'))
  const modelDir = path.join(root, 'model'), depsDir = path.join(root, 'deps')
  const aiRoot = process.env.AI_WORKSPACE_ROOT || path.resolve(appRoot, '../AI')
  const defaultPython = () => process.env.HUIYU_INFERENCE_PYTHON || process.env.HUIYU_NATIVE_ADAPTER_PYTHON || nativePython(appRoot, aiRoot)
  let requestedPython = values.get('--python') || process.env.AICS_PIXAI_PYTHON
  let requestedSite = values.get('--torch-site-packages') || process.env.AICS_PIXAI_TORCH_SITE_PACKAGES
  if (flags.has('--plan')) {
    console.log(JSON.stringify({ ...downloadPlan(modelDir, PIXAI_FILES, officialUrl), checkedAt: PIXAI_MANIFEST.checkedAt,
      dependency: TIMM_FILE, depsDir, requestedPython: requestedPython || defaultPython() || 'Prepare a native runtime or pass --python', reuseFrom: values.get('--reuse-from') || null, requestedSite: requestedSite || 'discovered from existing Python',
      scope: 'fixed files and isolated timm target; no production environment install',
      receipt: path.join(root, 'runtime-config.json'), inference: 'unverified by preparation; offline CUDA BF16, 3 GiB torch allocator' }, null, 2))
    return
  }
  if (flags.has('--check')) {
    const savedPath = path.join(root, 'runtime-config.json')
    if (fs.existsSync(savedPath)) {
      let saved: { schemaVersion?: number; python?: string; torchSitePackages?: string }
      try { saved = JSON.parse(fs.readFileSync(savedPath, 'utf8')) }
      catch (error) { throw Error(`Cannot read PixAI saved configuration: ${savedPath}`, { cause: error }) }
      if (saved?.schemaVersion !== 1 || typeof saved.python !== 'string' || !path.isAbsolute(saved.python)
        || typeof saved.torchSitePackages !== 'string' || !path.isAbsolute(saved.torchSitePackages)) {
        throw Error(`Invalid PixAI saved configuration: ${savedPath}`)
      }
      requestedPython ||= saved.python
      requestedSite ||= saved.torchSitePackages
    }
  }
  const selectedPython = requestedPython || defaultPython()
  if (!selectedPython) throw Error('Prepare the native Anima/Krea/Qwen runtime first, or pass --python for an existing independent Python. ComfyUI is not required.')
  const python = await resolvePython(selectedPython, requestedSite)
  if (flags.has('--check')) {
    for (const file of PIXAI_FILES) {
      if (!await matchesModel(path.join(modelDir, file.path), file)) throw Error(`PixAI file missing or differs from fixed metadata: ${file.path}`)
    }
    if (!await matchesModel(path.join(root, 'wheels', TIMM_FILE.path), TIMM_FILE)) throw Error('PixAI timm wheel is missing or differs from fixed metadata')
  } else {
    if (values.has('--reuse-from')) await adoptCandidate(path.resolve(values.get('--reuse-from')!), root)
    await runModelDownloads(modelDir, PIXAI_FILES, officialUrl)
    await runModelDownloads(path.join(root, 'wheels'), [TIMM_FILE], officialUrl)
    await installTimm(python.python, root)
  }
  const environment = await checkPython(python.python, python.torchSitePackages, depsDir)
  const receipt = { schemaVersion: 1, engine: 'pixai', model: 'pixai-tagger-v1.0', revision: PIXAI_MANIFEST.revision,
    modelSha256: PIXAI_FILES.find(file => file.path === 'model.safetensors')!.sha256,
    ...python, modelDir, depsDir, workerScript: path.join(appRoot, 'tools/interrogate/pixai_worker.py'),
    files: PIXAI_FILES, dependency: { ...TIMM_FILE, installedTo: depsDir }, environment }
  if (flags.has('--check')) { console.log(JSON.stringify({ ok: true, checkedOnly: true, ...receipt }, null, 2)); return }
  const target = path.join(root, 'runtime-config.json'), temporary = `${target}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
    fs.renameSync(temporary, target)
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  console.log(JSON.stringify({ ok: true, config: target, ...receipt }, null, 2))
  console.log('PixAI 本机文件与依赖已核验。GPU 模型按 runtime 生命周期保持，准备命令没有执行推理。')
}

if (import.meta.main) void main().catch(error => {
  console.error(errorMessage(error)); if (process.exitCode !== 130) process.exitCode = 1
})
