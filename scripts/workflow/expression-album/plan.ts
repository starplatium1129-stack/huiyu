import { createHash } from 'node:crypto'
import path from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'

export type Row = Record<string, unknown>
export const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
export const array = (v: unknown): unknown[] => Array.isArray(v) ? v : []
export const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
export class Fault extends Error {
  readonly code: string
  readonly requestKey?: string
  readonly status?: number
  constructor(code: string, message: string, key?: string, status?: number) {
    super(message); this.code = code; this.requestKey = key; this.status = status
  }
}
export function check(ok: unknown, code: string, msg: string): asserts ok { if (!ok) throw new Fault(code, msg) }
export type Call = (args: string[], stdin?: string) => Row
export function nativeCli(exe: string): Call {
  return (args, input) => {
    const p = spawnSync(exe, ['--json', ...args], { input, encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 490_000 })
    if (p.error) throw new Fault('CLI_UNAVAILABLE', p.error.message)
    let receipt: Row
    try { receipt = row(JSON.parse((p.status === 0 ? p.stdout : p.stderr.trim().split('\n').at(-1)) || '')) }
    catch { throw new Fault('CLI_RESPONSE_INVALID', 'CLI 没有返回完整 JSON 回执。') }
    if (p.status !== 0 || receipt.ok === false) throw new Fault(String(receipt.code || 'CLI_FAILED'), String(receipt.message || 'CLI failed'), undefined, Number(receipt.httpStatus))
    return receipt
  }
}

const id = /^[a-z0-9][a-z0-9_-]{0,63}$/
function str(v: unknown, n: number, label: string): string {
  check(typeof v === 'string' && v.trim() && [...v].length <= n && !/[\p{Cc}]/u.test(v), 'INVALID_RECIPE', label)
  return v.trim()
}
export const defaultRecipe = { character:'nene', modelId:'anima-miaomiao-8step-v1.0-sdcpp', seed:825,
  prompt:'solo, portrait, facing viewer, white shirt, warm window light, plain background',
  expressions:['gentle smile', 'surprised expression'], line:'おかえりなさい。' }
export function parseRecipe(v: unknown) {
  const r = row(v)
  check(Object.keys(r).every(k => ['character','modelId','loraId','seed','prompt','expressions','line'].includes(k)), 'INVALID_RECIPE', '存在未知字段。')
  const character = str(r.character, 64, 'character'), modelId = str(r.modelId, 96, 'modelId')
  const loraId = r.loraId == null ? null : str(r.loraId, 96, 'loraId')
  check(id.test(character) && /^[\w.-]+$/.test(modelId) && (!loraId || /^[\w.-]+$/.test(loraId)), 'INVALID_RECIPE', '角色、模型或 LoRA 标识无效。')
  check(typeof r.seed === 'number' && Number.isInteger(r.seed) && r.seed >= 0 && r.seed <= 2147483647, 'INVALID_RECIPE', 'seed 超出范围。')
  const expressions = array(r.expressions).map(e => str(e, 160, 'expression'))
  check(expressions.length >= 2 && expressions.length <= 4 && new Set(expressions).size === expressions.length, 'INVALID_RECIPE', '需要 2–4 个不同表情。')
  return { character, modelId, loraId, seed:r.seed, prompt:str(r.prompt, 1000, 'prompt'), expressions, line:str(r.line, 500, '日语台词（1–500 字）') }
}
export type Recipe = ReturnType<typeof parseRecipe>
export function context(run: string, e: NodeJS.ProcessEnv = process.env) {
  check(id.test(run), 'INVALID_RUN_ID', 'run 须为小写 ASCII ID（1–64 字）。')
  check(!e.HUIYU_CLI_SCOPE, 'DRAWING_SCOPE_DENIED', '复合创作仅限机主本机。')
  const url = new URL(e.HUIYU_CLI_URL || 'http://127.0.0.1:' + (e.HUIYU_CLI_PORT || '3211'))
  check(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname) && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash, 'LOCAL_ONLY', '只允许已有本机 Muse 直连，不切换目标。')
  const key = e.HUIYU_CLI_TOKEN
  check(typeof key === 'string' && /^[a-fA-F0-9]{64}$/.test(key), 'CLI_TOKEN_INVALID', '需要已配置的本机 Muse 连接密钥。')
  const agent = e.HUIYU_CLI_AGENT || ''
  check(!agent || /^[a-zA-Z0-9][a-zA-Z0-9-]{0,31}$/.test(agent), 'INVALID_AGENT', 'CLI agent 名无效。')
  const dir = path.join(path.resolve(e.HUIYU_WORKFLOW_HOME || path.join(homedir(), '.huiyu', 'creative-workflows')), 'album-' + run)
  // Bind approval to the local principal without storing credentials in the archive or checkpoint.
  return { run, dir, endpoint:url.origin, principal:hash(['expression-v1',url.origin,agent,key].join('\n')) }
}
export type Context = ReturnType<typeof context>
export function preview(c: Context, recipe: Recipe, call: Call) {
  const {character,modelId} = recipe
  const models = call(['models','--model',modelId,'--character',character])
  check(array(models.models).some(x => row(x).id === modelId && row(x).family === 'anima' && row(x).available === true), 'MODEL_UNAVAILABLE', '需要已安装且可用的 Anima 模型；MOSS 不复用角色 LoRA。')
  const binding = row(models.characterDefaultLora)
  const lora = recipe.loraId || (binding.character === character && binding.loraId)
  check(typeof lora === 'string' && array(models.loras).some(x => {
    const l = row(x)
    return l.id === lora && l.available === true && array(l.compatibleModels).includes(modelId) && (l.character === character || array(l.characters).includes(character))
  }), 'LORA_UNAVAILABLE', '没有与角色及模型相符的已安装 LoRA。')
  const voices = call(['voice','status'])
  const voice = row(row(voices.engines)['irodori-tts'])
  check(voice.engineId === 'irodori-tts' && voice.available === true && row(voice.voices)[character] === true, 'VOICE_UNAVAILABLE', '请先启用该角色获授权的 Irodori 日语声线。不会下载、改引擎或借用其他声线。')
  const drawings = recipe.expressions.map(expression => {
    const input = {kind:'prompt', prompt:recipe.prompt + ', ' + expression, modelId, character, loraId:lora, seed:recipe.seed, variants:1}
    const compiled = call(['draw','--file','-','--dry-run'], JSON.stringify(input))
    check(compiled.preview === true && compiled.family === 'anima' && compiled.modelId === modelId && compiled.loraId === lora && compiled.seed === recipe.seed && compiled.variants === 1, 'PREVIEW_MISMATCH', '网关预览与选定模型、LoRA、种子或单图数量不匹配。')
    return { input, compiled }
  })
  const data = {version:1, workflow:'expression-album', run:c.run, directory:c.dir, target:c.endpoint, recipe, drawings,
    voice:{engine:'irodori-tts',voice:character,language:'ja',format:'wav',text:recipe.line},
    archive:'local-files', serial:true}
  return { ...data, approval:hash(JSON.stringify([c.principal,data])) }
}
export type Plan = ReturnType<typeof preview>
