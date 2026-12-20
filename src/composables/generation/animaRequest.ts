import { kreaStylesFromState, kreaStyleFields } from '@/utils/kreaStyleSelection'
import type { CharKey } from '@/types/prompt'
import type { DrawSubject } from '@/utils/popularContent'
import type { ModelProfile } from '@/utils/promptPolicy'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import type { AnimaGenerationState, AnimaOption, ComfyNodeReadiness } from '@/types/anima'
import {
  type AnimaStatusResponse, type AnimaRequest, ANIMA_LORA_BY_CHARACTER,
  ANIMA_CHARACTER_BY_CHARACTER,
} from './animaSessionContract'

interface BuildAnimaRequestInput {
  subject: DrawSubject; char: CharKey; state: AnimaGenerationState
  profile: ModelProfile | null; prompt: string; negative: string
  multiCast?: boolean
}

/** Same reason in the action bar and at request admission; never swap the selected base model. */
export function popularAnimaIssue(characterId: string, state: Pick<AnimaGenerationState, 'family' | 'modelId' | 'loras'> & { models?: AnimaOption[] },
  noLora: boolean, nativeNoLora: boolean): string {
  if (!noLora) return '当前底模不支持这个角色，请另选兼容底模或采用推荐路线'
  const selected = state.models?.find(model => model.id === state.modelId)
  const binding = nativeNoLora ? null : endfieldAnimaBinding(characterId, state.family, selected ?? state.modelId)
  if (!binding && !nativeNoLora && endfieldAnimaBinding(characterId, state.family)) {
    return '当前底模不兼容这个角色的 LoRA，请另选兼容底模或采用推荐路线'
  }
  return binding && !state.loras.some(lora => lora.id === binding.loraId && lora.available !== false)
    ? '缺少角色 LoRA，请准备角色包' : ''
}

/** Workbench and companion share model/profile/character admission; chat never supplies these bindings. */
export function buildAnimaRequest(input: BuildAnimaRequestInput): AnimaRequest {
  const { subject, char, state, profile } = input
  if (!profile || profile.engine !== state.family || profile.model_id !== state.modelId) throw new Error('当前底模没有匹配的模型 profile，已拒绝生成')
  const selected = state.models.find(model => model.id === state.modelId)
  const capabilities = resolveDrawCapabilities(state.family, profile, selected?.capabilities ?? null)
  const popular = subject.kind === 'popular'
  if (!popular && char === 'triad' && !capabilities.dualCharacter) throw new Error('当前绘图路径暂不支持旧双角色配置，请重新选择单个角色')
  const settings = {
    prompt: input.prompt, negative: input.negative, profileId: profile.id || '', modelId: state.modelId,
    width: state.width, height: state.height, steps: state.steps, cfg: state.cfg,
    ...(state.family === 'anima' ? { sampler: state.sampler, scheduler: state.scheduler } : {}),
    ...(state.seed == null ? {} : { seed: state.seed }),
    ...(state.family === 'krea2' ? kreaStyleFields(kreaStylesFromState(state)) : {}),
    hiresFix: Boolean(state.hiresFix), hiresScale: state.hiresScale, hiresDenoise: state.hiresDenoise, hiresUpscaler: state.hiresUpscaler,
    hiresSteps: state.hiresSteps, hiresCfg: state.hiresCfg,
    ...(capabilities.teaCache ? {
      teaCache: state.provider === 'native' ? state.teaCache : state.teaCache !== false, teaCacheThresh: state.teaCacheThresh,
    } : {}),
  }
  if (input.multiCast && state.family === 'anima') {
    if (!capabilities.noLora) throw new Error('同框创作需要支持无角色 LoRA 的 Anima 底模')
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  if (!popular && char === 'none') {
    if (!capabilities.noLora) throw new Error('当前底模不支持无角色创作，请选择支持无 LoRA 的底模')
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  const nativeNoLora = isNoLoraNativeAnimaModel(selected ?? { id: state.modelId, capabilities })
  if (popular) {
    const issue = popularAnimaIssue(subject.characterId, state, capabilities.noLora, nativeNoLora)
    if (issue) throw new Error(issue)
    const binding = nativeNoLora ? null : endfieldAnimaBinding(subject.characterId, state.family, selected ?? state.modelId)
    return { ...settings, loraId: binding?.loraId ?? null, loraStrength: binding ? state.loraStrength : null, character: binding?.character ?? null }
  }
  const charKey = char === 'nene' || char === 'natsume' ? char : null
  if (charKey && (state.characterLoraEnabled === false || nativeNoLora)) {
    if (!capabilities.noLora) throw new Error('当前底模不支持无角色 LoRA，请更换底模或启用角色 LoRA')
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  const expected = charKey ? ANIMA_LORA_BY_CHARACTER[charKey] : ''
  if (capabilities.lora && capabilities.characterIdentity && charKey
    && (state.loraId !== expected || !state.loras.some(lora => lora.id === expected && lora.available !== false))) throw new Error('角色 LoRA 尚未从服务端白名单发现，请先准备模型文件')
  return { ...settings, loraId: capabilities.lora ? state.loraId : null, loraStrength: capabilities.lora ? state.loraStrength : null,
    character: capabilities.characterIdentity && charKey ? ANIMA_CHARACTER_BY_CHARACTER[charKey] : null }
}

/** Built-in strategy ships with the worker; no per-recipe files to prepare. */
function nativeTeaCacheReady(model: AnimaOption | null | undefined): boolean {
  return model?.capabilities?.teaCache === true && model.teaCacheProfile?.readiness === 'builtin'
}

export function nativeAnimaRequestBlocker(models: AnimaOption[], request: Partial<AnimaRequest>): string | null {
  const model = models.find(model => model.id === request.modelId)
  const composition = request.sketchControl || request.regions?.length
  if (request.sketchControl && model?.capabilities?.sketchControl !== true) return model?.capabilities?.sketchControlStatus?.reason || '当前模型尚未准备草图控制，请检查指定的 Sketch 权重和 native 加速模式。'
  if (request.regions?.length && model?.capabilities?.regionalPrompting !== true) return '当前模型或加速模式暂不支持区域提示词，请选择原生 Anima 和 native 加速模式。'
  if (composition && request.hiresFix) return '构图控制暂不支持高清修复，请先关闭高清。'
  if (composition && request.teaCache !== false) return '构图控制需要完整采样，请关闭特征缓存加速。'
  if (request.hiresFix && model?.capabilities?.hires !== true) return '所选原生模型暂不支持高清修复，请先在生成参数中关闭此选项。'
  if (request.hiresOnly && model?.zeroPython && model.capabilities?.hiresOnly !== true) {
    return '当前原生运行时暂不支持成片放大，请更新运行时。'
  }
  if (request.hiresFix && request.hiresUpscaler === 'Remacri' && !model?.capabilities?.hiresUpscalers?.includes('Remacri')) {
    return 'Remacri 文件未就绪，请先准备独立模型文件，或明确选择 Auto / Latent。'
  }
  if (request.hiresFix && request.hiresUpscaler === '4x-UltraSharp' && !model?.capabilities?.hiresUpscalers?.includes('4x-UltraSharp')) {
    return '4x-UltraSharp 文件未就绪，请先在控制室准备高清放大模型。'
  }
  if (request.teaCache && !nativeTeaCacheReady(model)) {
    return '当前原生运行时尚未提供内置 TeaCache，请更新运行时，或暂时关闭特征缓存加速。'
  }
  return null
}

const OPTIONAL_SETUP_NOTE = '当前一键准备包不包含此扩展，也没有已登记的固定安装来源。请到控制面板核对环境与准备范围。'
export function automaticMaskBlocker(state: Pick<AnimaGenerationState, 'provider' | 'automaticMaskAvailable' | 'automaticMaskStatus' | 'managedStartAvailable'>): string | null {
  if (state.automaticMaskAvailable === true) return null
  if (state.provider === 'native') return '自动识别需要完整的本地 CLIPSeg，可在控制室的「辅助模型与 LoRA」一键准备；也可选择手绘遮罩，或明确选择整图重绘（人物与背景均可能变化）。'
  const nodes = state.automaticMaskStatus
  if (state.provider === 'comfy' && state.managedStartAvailable === true && nodes?.state === 'unknown') return null
  return nodes?.state === 'missing'
    ? `文字自动蒙版缺少 ComfyUI 节点：${nodes.missing.join('、')}。${OPTIONAL_SETUP_NOTE}手绘遮罩仍可使用。`
    : '文字自动蒙版节点尚未确认，请启动所用 ComfyUI 后在控制面板重新检查；手绘遮罩仍可使用。'
}

function kreaNodeMessage(nodes: ComfyNodeReadiness | undefined, managed: boolean): string | null {
  if (!nodes || nodes.state === 'ready') return null
  return nodes.state === 'missing'
    ? `Krea 2 缺少 ComfyUI 节点：${nodes.missing.join('、')}。${OPTIONAL_SETUP_NOTE}`
    : `Krea 2 节点尚未确认。${managed ? '生成时将启动受管服务并检查节点，通过后才提交。' : '请到控制面板启动所用服务后重新检查。'}当前一键准备包不包含 Krea 扩展。`
}

/** File presence, a running server and optional-node registration are distinct evidence. */
export function backendReadiness(data: AnimaStatusResponse, model: AnimaOption | undefined, family: 'anima' | 'krea2', modelCount: number, loraCount: number): Partial<AnimaGenerationState> {
  const provider = data.provider === 'native' ? 'native' : 'comfy'
  const nodes: ComfyNodeReadiness | undefined = provider === 'comfy' && family === 'krea2'
    ? model?.nodeReadiness ?? { state: 'unknown', required: ['ConditioningKrea2Rebalance', 'ComfyUI-Krea2T-Enhancer'], missing: [] } : undefined
  const online = data.online === true && model?.available === true && (!nodes || nodes.state === 'ready')
  const managedStartAvailable = provider === 'comfy' && data.managedStartAvailable === true && model?.available === true && nodes?.state !== 'missing' && (data.online !== true || !nodes || nodes.state === 'ready')
  const familyLabel = family === 'krea2' ? 'Krea 2' : 'Anima'
  const automaticMaskStatus = provider === 'comfy' ? data.capabilities?.automaticMaskStatus : undefined
  const automaticMaskAvailable = family === 'anima' && (model?.capabilities?.automaticMask ?? data.capabilities?.automaticMask) === true
  const superRes = data.hires?.superResModel
  const autoHiresModel = superRes === null ? null : typeof superRes === 'string' && superRes.trim() ? superRes : undefined
  const nativeDetails = provider !== 'native' ? '' : family === 'anima'
    ? ` · 原生局部重绘（实验性）${automaticMaskAvailable ? ' · 本地自动识别文件就绪' : ' · 自动识别缺少本地 CLIPSeg 文件'} · TeaCache ${nativeTeaCacheReady(model) ? '内置策略就绪' : '当前运行时未提供内置策略'} · ${model?.capabilities?.hires ? '支持高清放大' : '不支持高清修复'}`
    : ' · 原生文生图 · 支持官方风格 LoRA · 不支持角色 LoRA、局部重绘或高清修复 · 成图效果待设备验证'
  const checkMsg = kreaNodeMessage(nodes, managedStartAvailable) ?? (online
    ? `${familyLabel} ${provider === 'native' ? '文件就绪' : '在线'} · ${modelCount} 个底模 · ${loraCount} 个 LoRA${nativeDetails}`
    : managedStartAvailable ? `${familyLabel} 已准备 · 生成时自动启动受管 ComfyUI` : model?.unavailableReason || `${familyLabel} 不可用（请检查${provider === 'native' ? '原生推理服务' : 'ComfyUI'}与当前模型文件）`)
  return { online, managedStartAvailable, provider, automaticMaskAvailable, automaticMaskStatus, autoHiresModel: family === 'anima' ? autoHiresModel : null, checkMsg }
}
