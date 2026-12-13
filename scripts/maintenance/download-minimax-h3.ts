import path from 'node:path'
import adapterModels from '../../tools/inference/adapter-models.json' with { type: 'json' }
import {
  H3_DWD_FILE, H3_FILES, H3_REF2VA_FILES, officialUrl, type ModelFile, downloadPlan, runModelDownloads,
} from '../lib/model-download.ts';
import { errorMessage } from '../lib/runtime-errors.ts'

function h3Url(entry: ModelFile, source: 'official' | 'mirror' | 'modelscope'): string {
  if (source === 'mirror') return officialUrl(entry).replace('https://huggingface.co/', 'https://hf-mirror.com/')
  if (source === 'modelscope') return `https://www.modelscope.cn/models/${entry.repo}/resolve/master/${entry.remotePath}`
  return officialUrl(entry)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('--help')) {
    console.log('Use --dwd to download only the optional pi-H3 2-step DWD adapter into loras/.')
    console.log('Use --ref2va for the separate reference-image transformer and shared H3 encoders/VAEs.')
    console.log('Use --ref2va-turbo for the optional native Ref2VA 4/8-step adapters. Import with import_h3.py --model-id minimax-h3-ref2va --accelerators <ComfyUI/models/loras>.')
    console.log('Use --ref2va-hd alone for the 768p Ref2VA 4-step adapter. Import it with the same command and --apply.')
    console.log('models:download-h3 --models-root <ComfyUI/models> [--modelscope|--mirror] [--plan]\nSix exact workflow files, ~43.99 GB / 40.97 GiB. Default: pinned Comfy-Org Hugging Face source.\nRequires compatible ComfyUI, PyTorch cu130 and verified nodes/hardware. --plan performs no network/write.\nCtrl+C cancels; only verified bytes become final weights. Interrupted file restarts from zero.')
    return
  }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--models-root') {
      if (!args[index + 1] || args[index + 1]!.startsWith('--')) throw Error('--models-root requires a path')
      index++
    } else if (!['--modelscope', '--mirror', '--plan', '--dwd', '--ref2va', '--ref2va-turbo', '--ref2va-hd'].includes(args[index]!)) throw Error(`Unknown argument: ${args[index]}`)
  }
  if (args.includes('--modelscope') && args.includes('--mirror')) throw Error('Choose one model source')
  const index = args.indexOf('--models-root')
  if (index < 0) throw Error('--models-root is required; select the actual ComfyUI/models directory')
  const root = path.resolve(args[index + 1]!)
  const source = args.includes('--mirror') ? 'mirror' : args.includes('--modelscope') ? 'modelscope' : 'official'
  const url = (entry: ModelFile) => h3Url(entry, source)
  const dwd = args.includes('--dwd')
  const hd = args.includes('--ref2va-hd')
  const refTurbo = hd || args.includes('--ref2va-turbo')
  if ((dwd || refTurbo) && source === 'modelscope') throw Error('These optional adapters use pinned Hugging Face releases; choose the official source or --mirror')
  const reference = args.includes('--ref2va')
  if (dwd && (reference || refTurbo)) throw Error('Choose either --dwd or the Ref2VA assets')
  const refPack = adapterModels.models['minimax-h3-ref2va'].localPack.accelerators
  const turboFiles = [
    ...(args.includes('--ref2va-turbo') ? [refPack['turbo-4'][0]!, refPack['turbo-8'][0]!] : []),
    ...(hd ? [refPack['turbo-4-768p'][0]!] : []),
  ].map(asset => {
    const [owner, repository, , revision, remotePath] = new URL(asset.url).pathname.slice(1).split('/')
    return { repo: `${owner}/${repository}`, revision: revision!, remotePath: remotePath!,
      path: `loras/${remotePath}`, bytes: asset.bytes, sha256: asset.sha256 }
  })
  const files = refTurbo ? [...(reference ? H3_REF2VA_FILES : []), ...turboFiles]
    : reference ? H3_REF2VA_FILES : dwd ? [H3_DWD_FILE] : H3_FILES
  if (args.includes('--plan')) { console.log(JSON.stringify(downloadPlan(root, files, url), null, 2)); return }
  console.log(`H3 source: ${source}; target: ${root}`)
  await runModelDownloads(root, files, url)
  console.log(`H3 已按发布清单验证 ${files.length} 个文件。`)
}

if (import.meta.main) void main().catch(error => {
  console.error(errorMessage(error)); if (process.exitCode !== 130) process.exitCode = 1
})
