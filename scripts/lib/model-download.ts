import imageResources from '../../tools/inference/managed-image-resources.json' with { type: 'json' };
import setupModels from '../../runtime-rs/src/control/setup-models.json' with { type: 'json' };
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

/** Publisher metadata checked on 2026-09-30; no model weights were downloaded.
 * Revisions and digests describe the app's exact workflow, not each upstream's latest model.
 * Sources: https://huggingface.co/api/models/<repo>?blobs=true (CSV hashed separately).
 */
export interface ModelFile {
  path: string
  repo: string
  revision: string
  remotePath: string
  bytes: number
  sha256: string
  sourceUrl?: string
}

function file(repo: string, revision: string, relative: string, bytes: number, sha256: string, remotePath = relative): ModelFile {
  return { path: relative, repo, revision, remotePath, bytes, sha256 }
}

const WD_REPO = 'SmilingWolf/wd-v1-4-moat-tagger-v2'
const WD_REVISION = '8452cddf280b952281b6e102411c50e981cb2908'
export const WD14_FILES: readonly ModelFile[] = [
  file(WD_REPO, WD_REVISION, 'wd-v1-4-moat-tagger-v2.csv', 253906,
    '8c8750600db36233a1b274ac88bd46289e588b338218c2e4c62bbc9f2b516368', 'selected_tags.csv'),
  file(WD_REPO, WD_REVISION, 'wd-v1-4-moat-tagger-v2.onnx', 326197340,
    'b8cef913be4c9e8d93f9f903e74271416502ce0b4b04df0ff1e2f00df488aa03', 'model.onnx'),
]

const H3_REPO = 'Comfy-Org/MiniMax-H3'
const H3_REVISION = 'e5eb578a89295337b8ff433a035929ce0279e0b6'
export const H3_DWD_FILE = file('Lakonik/pi-H3', '4a864589b0fac3d14768f932c930c4dcf1a17b56',
  'loras/pi_h3_2step_dwd_adapter_int8_convrot.safetensors', 2192176240,
  'ef98527409eee4eaec8183265f4ee22d265680524237fae7149dbc203e11e739', 'pi_h3_2step_dwd_adapter_int8_convrot.safetensors')
export const H3_FILES: readonly ModelFile[] = [
  file(H3_REPO, H3_REVISION, 'diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors', 20970379616,
    'e889202c41dafb67b10d67b97f0d8541508036a6090af23425a5c2615d03c47a'),
  file(H3_REPO, H3_REVISION, 'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 15687142551,
    '35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6'),
  file(H3_REPO, H3_REVISION, 'vae/minimax_h3_video_vae_int8_convrot.safetensors', 2811065184,
    '52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e'),
  file(H3_REPO, H3_REVISION, 'vae/minimax_h3_audio_vae_fp32.safetensors', 605254808,
    '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48'),
  file(H3_REPO, H3_REVISION, 'loras/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors', 1956193000,
    '2339acdf19bfe123f46b971ea35d367a84adb85de43627e1eceafa5a5b2b111e'),
  file(H3_REPO, H3_REVISION, 'loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors', 1956192992,
    'c396a9a06f58399e9df9754b18299818d84a2ddd371724ba48fe4a41221437dc'),
]
export const H3_REF2VA_FILES: readonly ModelFile[] = [
  file(H3_REPO, 'a2ace76bc68463b68f688b73a746d02e86f90eb4',
    'diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors', 20970379616,
    '9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779'),
  ...H3_FILES.filter(entry => entry.path.startsWith('text_encoders/') || entry.path.startsWith('vae/')),
]

const ANIMA_REPO = 'circlestone-labs/Anima'
const ANIMA_REVISION = 'f973fc41ec7545364ac9776c2440285f43ff2a30'
const ANIMA_FILES: readonly ModelFile[] = [
  file(ANIMA_REPO, ANIMA_REVISION, 'diffusion_models/anima-base-v1.0.safetensors', 4182218328,
    'bd43b7cffe1ed1153d9c41e7beb2f18cb1273eafbaa3af3edd6a173dc90a006e', 'split_files/diffusion_models/anima-base-v1.0.safetensors'),
  ...setupModels.files.filter(entry => entry.id === 'anima-aesthetic-v1.1' || entry.id === 'qwen-encoder' || entry.id === 'qwen-vae')
    .map(entry => ({ ...entry, repo: ANIMA_REPO, revision: ANIMA_REVISION, remotePath: 'split_files/' + entry.path })),
]

const KREA_FILES: readonly ModelFile[] = [
  file('Comfy-Org/Krea-2', 'eb1eddd3983a54678545a9b2c178c5853b30f7be', 'diffusion_models/krea2_turbo_fp8_scaled.safetensors', 13141730784,
    'eb4dd8c612cfd10f64f25b057e6e6bbcb5737c94a7372177e456dbf7579502f1'),
  file('DreamFast/Qwen3-VL-4b-Heretic-ComfyUI', 'c5bd34e940564e4b5b64286694d72f47f429c126', 'text_encoders/qwen3-vl-4b-heretic_fp8_e4m3fn.safetensors', 4831492476,
    '7443c2b8df026a3271b3095d5d1dc07800dc5cf460b6e3586692253c7a7bc17c', 'qwen3-vl-4b-heretic_fp8_e4m3fn.safetensors'),
  ANIMA_FILES[3]!,
]

const WAN_REPO = 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged'
const WAN_REVISION = 'ee6f4a40737a995bf5818954cfce6d59443b0f04'
const WAN_FILES: readonly ModelFile[] = [
  file(WAN_REPO, WAN_REVISION, 'diffusion_models/wan2.2_ti2v_5B_fp16.safetensors', 9999658848,
    '456f901338bd9eadbded3828b819109a9b68e8a525ca5cf8d0049a69fcfeca1e', 'split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors'),
  file(WAN_REPO, WAN_REVISION, 'text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors', 6735906897,
    'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68', 'split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors'),
  file(WAN_REPO, WAN_REVISION, 'vae/wan2.2_vae.safetensors', 1409400960,
    'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156', 'split_files/vae/wan2.2_vae.safetensors'),
]

// Civitai fixes identity by model-version and file IDs; some downloads require an account.
const COMMUNITY_ANIMA_FILES: readonly ModelFile[] = [
  { ...file('', '3020110', 'diffusion_models/miaomiaoHarem_anima12.safetensors', 4182218328,
    '127f4ad350dfe011a7cce2f5042d194e4228a4f855cdb774eba1f0cc86ac893e'), sourceUrl: 'https://civitai.com/api/download/models/3020110?fileId=2925299' },
  { ...file('', '3248362', 'diffusion_models/miaomiaoHarem_anima16.safetensors', 4182218328,
    '6bbb6b6785b4eb0df467658ce47f5f52f1d11fe992b1375b3c67ff02becf193b'), sourceUrl: 'https://civitai.com/api/download/models/3248362?fileId=3131298' },
  { ...file('', '3065644', 'diffusion_models/AnimaYume_v10_final_base.safetensors', 4182219230,
    '5d2a1a1f8488cb2ce6f3647859ac4c6ff1f4a81c84d147100898fc3c2847fb88', 'animayume_v10BaseFinal.safetensors'), sourceUrl: 'https://civitai.com/api/download/models/3065644?fileId=2944325' },
  ...setupModels.files.filter(entry => ['anima-miaomiao-2.9b-beta1.1', 'anima-miaomiao-realskin-2.9b-v1.0'].includes(entry.id))
    .map(entry => ({ ...entry, repo: '', remotePath: entry.path })),
]

const KREA_STYLE_FILES: readonly ModelFile[] = imageResources.files

const WAI_FILE: ModelFile = { ...file('', '2883731', 'checkpoints/waiIllustriousSDXL_v170.safetensors', 6938040682,
  'f116b0c78ff441467b0cdc8f1936e1ed18ea31e9997c7b132b1b8db533f0bd04'), sourceUrl: 'https://civitai.com/api/download/models/2883731?fileId=2763986' }

export const COMFY_KNOWN_FILES = [...ANIMA_FILES, ...COMMUNITY_ANIMA_FILES, ...KREA_FILES, ...KREA_STYLE_FILES, ...WAN_FILES, ...H3_FILES, H3_REF2VA_FILES[0]!, H3_DWD_FILE, WAI_FILE]
export function officialUrl(entry: ModelFile): string {
  if (entry.sourceUrl) return entry.sourceUrl
  return `https://huggingface.co/${entry.repo}/resolve/${entry.revision}/${entry.remotePath}`
}

interface DownloadOptions {
  signal?: AbortSignal
  timeoutMs?: number
  totalTimeoutMs?: number
  onProgress?: (received: number, total: number) => void
}

export async function matchesModel(file: string, expected: Pick<ModelFile, 'bytes' | 'sha256'>, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size !== expected.bytes) return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const hash = createHash('sha256')
  const input = fs.createReadStream(file, { signal })
  for await (const chunk of input) hash.update(chunk)
  return hash.digest('hex') === expected.sha256
}

async function response(url: URL, signal: AbortSignal, timeoutMs: number, redirects = 0): Promise<http.IncomingMessage> {
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !loopback) || url.username || url.password) throw Error('Model downloads require HTTPS')
  if (redirects > 5) throw Error('Too many model download redirects')
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      signal, agent: false, headers: { 'user-agent': 'huiyu-model-downloader', 'accept-encoding': 'identity' },
    }, incoming => {
      incoming.on('error', () => {})
      if (incoming.statusCode && incoming.statusCode >= 300 && incoming.statusCode < 400 && incoming.headers.location) {
        const next = new URL(incoming.headers.location, url)
        incoming.resume()
        if (url.protocol === 'https:' && next.protocol !== 'https:') {
          reject(Error('Model redirect downgraded HTTPS')); return
        }
        response(next, signal, timeoutMs, redirects + 1).then(resolve, reject)
      } else if (incoming.statusCode !== 200) {
        incoming.destroy(); reject(Error(`Model source returned HTTP ${incoming.statusCode}`))
      } else if (incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity') {
        incoming.destroy(); reject(Error('Compressed model response cannot be checked'))
      } else resolve(incoming)
    })
    request.setTimeout(timeoutMs, () => request.destroy(Error('Model download idle timeout')))
    request.on('error', reject)
  })
}

/** Only verified temporary bytes become the final weight; failed downloads leave existing files intact. */
async function downloadModel(url: string, target: string, entry: ModelFile, options: DownloadOptions = {}): Promise<'downloaded' | 'verified-existing'> {
  const signal = options.signal ?? new AbortController().signal
  if (await matchesModel(target, entry, signal)) return 'verified-existing'
  const cancelled = new AbortController()
  const stop = () => cancelled.abort(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  const timer = setTimeout(() => cancelled.abort(Error('Model download total timeout')), options.totalTimeoutMs ?? 24 * 60 * 60 * 1000)
  const partial = `${target}.${randomUUID()}.part`
  let incoming: http.IncomingMessage | undefined
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const capacity = fs.statfsSync(path.dirname(target))
    if (capacity.bavail * capacity.bsize < entry.bytes + 65536) throw Error('Insufficient disk space for verified model download')
    incoming = await response(new URL(url), cancelled.signal, options.timeoutMs ?? 60000)
    const length = incoming.headers['content-length']
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) !== entry.bytes)) throw Error('Model Content-Length differs from pinned metadata')
    let received = 0
    const hash = createHash('sha256')
    const meter = new Transform({ transform(chunk: Buffer, _encoding, next) {
      received += chunk.length
      if (received > entry.bytes) { next(Error('Model response exceeds expected bytes')); return }
      hash.update(chunk)
      options.onProgress?.(received, entry.bytes)
      next(null, chunk)
    } })
    await pipeline(incoming, meter, fs.createWriteStream(partial, { flags: 'wx' }), { signal: cancelled.signal })
    if (received !== entry.bytes || hash.digest('hex') !== entry.sha256) throw Error('Model byte count or SHA-256 differs from pinned metadata')
    cancelled.signal.throwIfAborted()
    fs.renameSync(partial, target)
    return 'downloaded'
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    incoming?.destroy()
    if (fs.existsSync(partial)) fs.unlinkSync(partial)
  }
}

export async function runModelDownloads(root: string, files: readonly ModelFile[], url: (entry: ModelFile) => string): Promise<void> {
  fs.mkdirSync(root, { recursive: true })
  const lock = path.join(root, '.huiyu-model-download.lock')
  let fd: number
  try { fd = fs.openSync(lock, 'wx') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('A model download lock exists; finish the running downloader first. After a crash, confirm it stopped before removing this lock.')
    throw error
  }
  const cancel = new AbortController()
  const stop = () => cancel.abort(Error('Model download cancelled'))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }))
    for (const entry of files) {
      cancel.signal.throwIfAborted()
      console.log(`[文件] ${entry.path}`)
      let lastPercent = -1
      const result = await downloadModel(url(entry), path.join(root, entry.path), entry, { signal: cancel.signal,
        onProgress(received, total) {
          const percent = Math.floor(received / total * 100)
          if (percent !== lastPercent) { lastPercent = percent; process.stdout.write(`\r  ${percent}% (${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MiB)`) }
        },
      })
      console.log(`\n  [字节与 SHA-256 已核对] ${result}`)
    }
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    fs.closeSync(fd)
    fs.unlinkSync(lock)
    if (cancel.signal.aborted) process.exitCode = 130
  }
}

export function downloadPlan(root: string, files: readonly ModelFile[], url: (entry: ModelFile) => string): object {
  return { checkedAt: '2026-09-30', target: root, totalBytes: files.reduce((sum, entry) => sum + entry.bytes, 0),
    files: files.map(entry => ({ ...entry, url: url(entry) })),
    verification: 'exact bytes and SHA-256; inference and device performance are unverified',
    retry: 'verified files reused; interrupted file restarts from zero; existing files retained until replacement verifies' }
}
