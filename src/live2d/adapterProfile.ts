import type { Live2DBackendKind } from './types.ts'
import { NATSUME_RUNTIME_CONFIG, NENE_RUNTIME_CONFIG } from '../utils/emotionRuntime.ts'
import { tLive2dRuntime } from '../i18n/live2dRuntime.ts'

/**
 * Live2D 角色纯数据常量。所有事故注释都是实机实证记录，禁止改动数值与分组语义。
 */
export interface Live2DInteraction {
  group: string
  hint: string
  duration: number
}

const INTERACTION_MOTIONS: Record<string, Live2DInteraction> = {
  Hair: { group: 'TapHair', get hint() { return tLive2dRuntime('hintHair') }, duration: 5_000 },
  Head: { group: 'TapHead', get hint() { return tLive2dRuntime('hintHead') }, duration: 5_000 },
  Face: { group: 'TapFace', get hint() { return tLive2dRuntime('hintFace') }, duration: 5_000 },
  LeftChest: { group: 'TapLeftChest', get hint() { return tLive2dRuntime('hintLeftChest') }, duration: 3_500 },
  RightChest: { group: 'TapRightChest', get hint() { return tLive2dRuntime('hintRightChest') }, duration: 3_500 },
  Skirt: { group: 'TapSkirt', get hint() { return tLive2dRuntime('hintSkirt') }, duration: 9_000 },
  Body: { group: 'TapBody', get hint() { return tLive2dRuntime('hintBody') }, duration: 5_000 },
}

// 夏目模型（Live2DViewerEX 工坊解包）的互动区：头/手/胸/裙/腿/脚/外框。
// 动作分组已由 natsume-live2d-import.py 重命名为宁宁同款英文名。
const NATSUME_INTERACTIONS: Record<string, Live2DInteraction> = {
  Head: { group: 'TapHead', get hint() { return tLive2dRuntime('hintNatsumeHead') }, duration: 11_750 },
  Hand: { group: 'TapHand', get hint() { return tLive2dRuntime('hintNatsumeHand') }, duration: 6_317 },
  Chest: { group: 'TapChest', get hint() { return tLive2dRuntime('hintNatsumeChest') }, duration: 6_150 },
  Skirt: { group: 'TapSkirt', get hint() { return tLive2dRuntime('hintNatsumeSkirt') }, duration: 7_717 },
  Leg: { group: 'TapLeg', get hint() { return tLive2dRuntime('hintNatsumeLeg') }, duration: 5_333 },
  Foot: { group: 'TapFoot', get hint() { return tLive2dRuntime('hintNatsumeFoot') }, duration: 6_333 },
  Frame: { group: 'TapFrame', get hint() { return tLive2dRuntime('hintNatsumeFrame') }, duration: 5_633 },
}
// 夏目 model3.json 的 HitAreas 是中文名（解包保留），映射到互动键
const NATSUME_HIT_AREA_MAP: Record<string, string> = {
  外框: 'Frame', 摸腿: 'Leg', 摸头: 'Head', 摸手: 'Hand',
  摸胸: 'Chest', 摸脚: 'Foot', 摸裙子: 'Skirt',
}

// 夏目 model3.json 的 LipSync 组指向 ParamMouthOpenY，但 moc3 实际没有该参数；
// 说话动作（Idle_6 等）用 ParamMouthForm3（-0.5..0）驱动嘴部开合。
export const MOUTH_PARAMS: Record<string, { id: string; scale: number }> = {
  nene: { id: 'ParamMouthOpenY', scale: 1 },
  natsume: { id: 'ParamMouthForm3', scale: -0.5 },
}

// 眨眼组与 model3.json 的 Groups.EyeBlink 一致。wl-live2d 的自动眨眼在
// 循环 Idle 运动期间从不触发，且夏目各 Idle 的作者眼曲线左右眼不同步
// （ParamEyeLOpen / ParamEyeLOpen2 长时间一闭一睁）；这里统一由
// blinkScheduler 逐帧覆盖双眼参数，保证同步眨眼。
const BLINK_PARAMS: Record<string, readonly string[]> = {
  nene: ['ParamEyeLOpen', 'ParamEyeROpen'],
  natsume: ['ParamEyeLOpen', 'ParamEyeLOpen2'],
}

// 登场动作：夏目模型加载完成后随机播一个（Live2DViewerEX 原版行为）。
// Start 运动 1.6-4.4s，眼曲线左右眼同步（Start_4 含开场闭眼），登场期间
// 暂停覆盖式眨眼，让作者动画原样呈现。宁宁没有 Start 组，自动降级为 no-op。
const ENTRANCE_GROUP = 'Start'
export const ENTRANCE_MAX_MS = 5_200
// 告别动作：关闭 Live2D 时先播一小段 Leave（14s 的"待机最终"），再销毁。
const LEAVE_GROUP = 'Leave'
export const LEAVE_PLAY_MS = 5_000

const POINTER_FOCUS_PARAMS = ['ParamAngleX', 'ParamAngleY', 'ParamEyeBallX', 'ParamEyeBallY']

// 叠层/换装回落时长：原生端为 0.5s（OVERLAY_SETTLE_SECONDS）；浏览器端
// 回落起点比原生晚（互动定时器在动作时长+600ms 才交还所有权），取稍短
// 时长补偿总时长。
export const OVERLAY_SETTLE_MS = 450

// 夏目互动（Tap*）/登场（Start*）动作驱动、但 Idle 组完全未覆盖的参数
// （2026-08-15 从 motions/Tap*.motion3.json 与 Idle*.motion3.json 曲线差集
// 提取）：互动/登场动作把这些参数拉高（作者叠层/换装部件临时显隐），动作
// 结束后 idle 不带回默认值 → 叠层残留（"衣服重复显示/四只手"，官方 Notes on
// Pose Switching 场景）。动作结束必须显式写回隐藏态。
// 隐藏态按 moc3 默认值分组（2026-08-16 idle 采样实证）：多数叠层参数默认
// -1（隐藏），写 0 会落在"显示区间"导致叠层半透明残留（重影灰眼，用户
// 反馈）；Param18/44-51/56/57/62 默认 0。Param37/Param64 为 2026-08-16
// 补充（Tap 驱动但此前不在清单）。
// 依据：docs/guides/desktop/live2d-native-runtime.md 的模型特殊契约。
export const NATSUME_RESET_PARAMS: ReadonlyArray<{ id: string; value: number }> = [
  { id: 'Param18', value: 0 },
  { id: 'Param36', value: 0 },
  { id: 'Param44', value: 0 }, { id: 'Param45', value: 0 }, { id: 'Param46', value: 0 },
  { id: 'Param47', value: 0 }, { id: 'Param48', value: 0 }, { id: 'Param49', value: 0 },
  { id: 'Param50', value: 0 }, { id: 'Param51', value: 0 }, { id: 'Param56', value: 0 },
  { id: 'Param57', value: 0 }, { id: 'Param62', value: 0 },
  { id: 'Param37', value: -1 }, { id: 'Param38', value: -1 }, { id: 'Param39', value: -1 },
  { id: 'Param40', value: -1 }, { id: 'Param41', value: -1 }, { id: 'Param42', value: -1 },
  { id: 'Param43', value: -1 }, { id: 'Param52', value: -1 }, { id: 'Param53', value: -1 },
  { id: 'Param54', value: -1 }, { id: 'Param55', value: -1 }, { id: 'Param58', value: -1 },
  { id: 'Param59', value: -1 }, { id: 'Param60', value: -1 }, { id: 'Param61', value: -1 },
  { id: 'Param63', value: -1 }, { id: 'Param64', value: -1 },
  { id: 'ParamMouthForm5', value: 0 }, { id: 'ParamMouthForm6', value: 0 },
  { id: 'ParamMouthForm7', value: 0 }, { id: 'ParamMouthForm8', value: 0 },
  { id: 'ParamMouthForm9', value: 0 }, { id: 'ParamMouthForm10', value: 0 },
]

export type Live2DCapabilityStatus = 'detected' | 'needs-confirmation' | 'verified' | 'unsupported' | 'invalid'

interface Live2DParameterBinding {
  channel: string
  paramIds: string[]
  range?: [number, number]
  neutral?: number
  scale?: number
  reversed?: boolean
}

interface Live2DStageHitZone {
  interactionId: string
  minY: number
  maxY: number
  minX?: number
  maxX?: number
  maxXInclusive?: boolean
}

export interface Live2DAdapterProfile {
  schemaVersion: 1
  profileId: string
  profileVersion: string
  avatarId: string
  backendCompatibility: readonly Live2DBackendKind[]
  parameterBindings: {
    mouth?: { id: string; scale: number; range?: [number, number]; closed?: number; open?: number }
    blink?: readonly string[]
    blinkCalibration?: Record<string, { closed: number; open: number; range: [number, number] }>
    focus?: readonly string[]
    custom?: Record<string, Live2DParameterBinding>
  }
  hitAreaMap?: Record<string, string>
  hitAreaFallbacks?: readonly string[]
  interactions?: Record<string, Live2DInteraction>
  defaultInteractionId?: string
  stageHitZones?: readonly Live2DStageHitZone[]
  interactionHint?: string
  emotionParams?: Record<string, Record<string, number>>
  overlaySettle?: {
    settleMs: number
    resetDefaults: Record<string, number>
  }
  layout?: {
    entranceGroup?: string
    leaveGroup?: string
    bubbleAnchor?: { x: number; y: number }
    scale?: number
  }
  verification: {
    status: Live2DCapabilityStatus
    reason?: string
    lastVerifiedAt?: string
  }
}

export interface Live2DAdapterCapabilityItem {
  id: 'mouth' | 'blink' | 'focus' | 'emotions' | 'interactions' | 'hit-areas' | 'overlay-reset'
  status: Live2DCapabilityStatus
  reason: string
}

export interface Live2DAdapterCapabilityReport {
  profileId: string
  avatarId: string
  backend: Live2DBackendKind
  status: Live2DCapabilityStatus
  items: Live2DAdapterCapabilityItem[]
  errors: string[]
}

export interface CompiledLive2DAdapter {
  profileId: string
  profileVersion: string
  avatarId: string
  backend: Live2DBackendKind
  mouth?: Live2DAdapterProfile['parameterBindings']['mouth']
  blink: readonly string[]
  blinkCalibration?: Live2DAdapterProfile['parameterBindings']['blinkCalibration']
  focus: readonly string[]
  interactions: Readonly<Record<string, Live2DInteraction>>
  hitAreaMap: Readonly<Record<string, string>>
  hitAreaFallbacks: readonly string[]
  stageHitZones: readonly Live2DStageHitZone[]
  defaultInteractionId?: string
  interactionHint: string
  emotionParams: Readonly<Record<string, Record<string, number>>>
  overlaySettle?: Live2DAdapterProfile['overlaySettle']
  entranceGroup?: string
  leaveGroup?: string
  report: Live2DAdapterCapabilityReport
}

/** Builtin profile migrated from the existing Nene runtime constants. */
export const NENE_BUILTIN_PROFILE: Live2DAdapterProfile = Object.freeze({
  schemaVersion: 1,
  profileId: 'profile-nene-v1',
  profileVersion: '1.0.0',
  avatarId: 'avatar-nene-default',
  backendCompatibility: ['browser', 'native'] as const,
  parameterBindings: {
    mouth: { id: MOUTH_PARAMS.nene.id, scale: MOUTH_PARAMS.nene.scale },
    blink: BLINK_PARAMS.nene,
    focus: POINTER_FOCUS_PARAMS,
  },
  interactions: INTERACTION_MOTIONS,
  defaultInteractionId: 'Head',
  stageHitZones: [
    { interactionId: 'Hair', minY: 0, maxY: 0.12 },
    { interactionId: 'Head', minY: 0.12, maxY: 0.19 },
    { interactionId: 'Face', minY: 0.19, maxY: 0.29 },
    { interactionId: 'LeftChest', minX: 0.40, maxX: 0.50, minY: 0.29, maxY: 0.42 },
    { interactionId: 'RightChest', minX: 0.50, maxX: 0.60, maxXInclusive: true, minY: 0.29, maxY: 0.42 },
    { interactionId: 'Body', minY: 0.29, maxY: 0.42 },
    { interactionId: 'Skirt', minY: 0.42, maxY: 0.57 },
    { interactionId: 'Body', minY: 0.57, maxY: 1 },
  ],
  get interactionHint() { return tLive2dRuntime('neneStageHint') },
  emotionParams: NENE_RUNTIME_CONFIG.emotionParams,
  layout: {
    leaveGroup: LEAVE_GROUP,
    bubbleAnchor: { x: 0.5, y: 0.2 },
    scale: 1.0,
  },
  verification: {
    status: 'needs-confirmation' as const,
    reason: 'Migrated from the existing browser/native runtime constants; paired C7 visual evidence is still required.',
  },
})

/** Builtin profile migrated from the existing Natsume mouth, blink and overlay contracts. */
export const NATSUME_BUILTIN_PROFILE: Live2DAdapterProfile = Object.freeze({
  schemaVersion: 1,
  profileId: 'profile-natsume-v1',
  profileVersion: '1.0.0',
  avatarId: 'avatar-natsume-default',
  backendCompatibility: ['browser', 'native'] as const,
  parameterBindings: {
    mouth: { id: MOUTH_PARAMS.natsume.id, scale: MOUTH_PARAMS.natsume.scale },
    blink: BLINK_PARAMS.natsume,
    focus: POINTER_FOCUS_PARAMS,
  },
  hitAreaMap: NATSUME_HIT_AREA_MAP,
  // i18n-ignore: raw Natsume model3.json HitArea name matched against hitTest results
  hitAreaFallbacks: ['外框'],
  interactions: NATSUME_INTERACTIONS,
  defaultInteractionId: 'Head',
  stageHitZones: [
    { interactionId: 'Head', minY: 0, maxY: 0.14 },
    { interactionId: 'Hand', minY: 0.14, maxY: 0.26 },
    { interactionId: 'Chest', minY: 0.26, maxY: 0.38 },
    { interactionId: 'Skirt', minY: 0.38, maxY: 0.55 },
    { interactionId: 'Leg', minY: 0.55, maxY: 0.72 },
    { interactionId: 'Foot', minY: 0.72, maxY: 1 },
  ],
  get interactionHint() { return tLive2dRuntime('natsumeStageHint') },
  emotionParams: NATSUME_RUNTIME_CONFIG.emotionParams,
  overlaySettle: {
    settleMs: OVERLAY_SETTLE_MS,
    resetDefaults: Object.fromEntries(NATSUME_RESET_PARAMS.map(p => [p.id, p.value])),
  },
  layout: {
    entranceGroup: ENTRANCE_GROUP,
    leaveGroup: LEAVE_GROUP,
    bubbleAnchor: { x: 0.5, y: 0.18 },
    scale: 1.0,
  },
  verification: {
    status: 'needs-confirmation' as const,
    reason: 'ParamMouthForm3, dual-eye blink and overlay defaults come from the existing runtime; paired C7 backend evidence is still required.',
  },
})

export function validateAdapterProfile(candidate: unknown): { valid: boolean; errors: string[] } {
  try { return validateProfileFields(candidate) }
  catch { return { valid: false, errors: ['Profile contains malformed fields'] } }
}

function validateProfileFields(candidate: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = []
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, errors: ['Profile must be an object'] }
  }
  const p = candidate as Partial<Live2DAdapterProfile>
  if (p.schemaVersion !== 1) errors.push('schemaVersion must be 1')
  if (!validIdentifier(p.profileId, 160)) errors.push('profileId is required')
  if (!p.profileVersion || typeof p.profileVersion !== 'string' || p.profileVersion.length > 80) errors.push('profileVersion is required')
  if (!validIdentifier(p.avatarId, 160)) errors.push('avatarId is required')
  if (!Array.isArray(p.backendCompatibility) || !p.backendCompatibility.length
    || p.backendCompatibility.some(backend => backend !== 'browser' && backend !== 'native')) {
    errors.push('backendCompatibility must contain browser or native')
  }
  if (!p.parameterBindings || typeof p.parameterBindings !== 'object' || Array.isArray(p.parameterBindings)) {
    errors.push('parameterBindings is required')
  } else {
    const mouth = p.parameterBindings.mouth
    if (mouth) {
      if (!validParameterId(mouth.id)) errors.push('mouth parameter id must be a non-empty string')
      if (!Number.isFinite(mouth.scale)) errors.push('mouth scale must be finite')
      if (mouth.range && (!validRange(mouth.range))) errors.push('mouth range must be finite and ordered')
      if (mouth.closed !== undefined || mouth.open !== undefined) {
        if (!validEndpoints(mouth)) errors.push('mouth endpoints must be finite and inside its range')
        if (p.backendCompatibility?.includes('native')) errors.push('calibrated endpoints currently require browser backend')
      }
    }
    const blink = p.parameterBindings.blink
    if (blink && (!Array.isArray(blink) || blink.some(id => !validParameterId(id)))) {
      errors.push('blink parameters must contain non-empty strings')
    }
    if (p.parameterBindings.blinkCalibration) {
      if (typeof p.parameterBindings.blinkCalibration !== 'object' || Array.isArray(p.parameterBindings.blinkCalibration)) errors.push('blink calibration must be an object')
      if (p.backendCompatibility?.includes('native')) errors.push('calibrated blink currently requires browser backend')
      for (const [id, binding] of Object.entries(p.parameterBindings.blinkCalibration)) {
        if (!Array.isArray(blink) || !blink.includes(id) || !validEndpoints(binding)) errors.push('blink calibration must bind existing blink IDs with valid endpoints')
      }
    }
    const focus = p.parameterBindings.focus
    if (focus && (!Array.isArray(focus) || focus.some(id => !validParameterId(id)))) {
      errors.push('focus parameters must contain non-empty strings')
    }
  }
  if (!p.verification?.status || !CAPABILITY_STATUSES.has(p.verification.status)) {
    errors.push('verification status is required')
  }
  if (p.overlaySettle) {
    if (!Number.isFinite(p.overlaySettle.settleMs) || p.overlaySettle.settleMs <= 0) errors.push('overlay settleMs must be positive')
    if (!p.overlaySettle.resetDefaults || Object.entries(p.overlaySettle.resetDefaults)
      .some(([id, value]) => !validParameterId(id) || !Number.isFinite(value))) errors.push('overlay reset defaults must be finite')
  }
  if (p.interactions && Object.entries(p.interactions).some(([id, interaction]) =>
    !id.trim() || !interaction?.group || !interaction.hint || !Number.isFinite(interaction.duration) || interaction.duration <= 0)) {
    errors.push('interactions must contain a group, hint, and positive duration')
  }
  if (p.stageHitZones && p.stageHitZones.some(zone => !validStageHitZone(zone, p.interactions))) {
    errors.push('stage hit zones must be ordered, normalized, and reference an interaction')
  }
  if (p.defaultInteractionId && !p.interactions?.[p.defaultInteractionId]) {
    errors.push('defaultInteractionId must reference an interaction')
  }
  if (p.hitAreaFallbacks && (!Array.isArray(p.hitAreaFallbacks)
    || p.hitAreaFallbacks.some(id => typeof id !== 'string' || !id.trim()))) {
    errors.push('hitAreaFallbacks must contain non-empty strings')
  }
  if (p.hitAreaMap && Object.entries(p.hitAreaMap).some(([source, target]) =>
    !source.trim() || !target.trim() || !p.interactions?.[target])) {
    errors.push('hitAreaMap must reference configured interactions')
  }
  if (p.emotionParams && Object.entries(p.emotionParams).some(([emotion, params]) =>
    !emotion.trim() || !params || Object.entries(params).some(([id, value]) => !validParameterId(id) || !Number.isFinite(value)))) {
    errors.push('emotion parameters must use non-empty IDs and finite values')
  }
  return { valid: errors.length === 0, errors }
}

const CAPABILITY_STATUSES = new Set<Live2DCapabilityStatus>([
  'detected', 'needs-confirmation', 'verified', 'unsupported', 'invalid',
])

function validIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) && value.length <= maxLength
}

function validParameterId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

function validRange(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2
    && value.every(item => Number.isFinite(item)) && value[0] <= value[1]
}

function validEndpoints(value: { closed?: number; open?: number; range?: [number, number] }): boolean {
  return Boolean(value && validRange(value.range) && Number.isFinite(value.closed) && Number.isFinite(value.open)
    && value.closed! >= value.range![0] && value.closed! <= value.range![1]
    && value.open! >= value.range![0] && value.open! <= value.range![1] && value.closed !== value.open)
}

function validStageHitZone(
  zone: Live2DStageHitZone,
  interactions?: Record<string, Live2DInteraction>,
): boolean {
  const values = [zone.minY, zone.maxY, zone.minX ?? 0, zone.maxX ?? 1]
  return Boolean(zone.interactionId && interactions?.[zone.interactionId])
    && values.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
    && zone.minY < zone.maxY && (zone.minX ?? 0) < (zone.maxX ?? 1)
}

function adapterCapabilityReport(
  profile: Live2DAdapterProfile,
  backend: Live2DBackendKind,
): Live2DAdapterCapabilityReport {
  const validation = validateAdapterProfile(profile)
  const compatible = profile.backendCompatibility.includes(backend)
  const mapped = (present: boolean): Live2DAdapterCapabilityItem['status'] => {
    if (!compatible || !present) return 'unsupported'
    if (profile.verification.status === 'verified') return 'verified'
    if (profile.verification.status === 'detected') return 'detected'
    return 'needs-confirmation'
  }
  const mouth = profile.parameterBindings.mouth
  const blink = profile.parameterBindings.blink || []
  const items: Live2DAdapterCapabilityItem[] = [
    { id: 'mouth', status: mapped(Boolean(mouth?.id)), reason: mouth?.id || tLive2dRuntime('capNoMouth') },
    { id: 'blink', status: mapped(blink.length > 0), reason: blink.join(', ') || tLive2dRuntime('capNoBlink') },
    { id: 'focus', status: mapped(Boolean(profile.parameterBindings.focus?.length)), reason: profile.parameterBindings.focus?.join(', ') || tLive2dRuntime('capNoFocus') },
    { id: 'emotions', status: mapped(Boolean(profile.emotionParams && Object.keys(profile.emotionParams).length)), reason: profile.emotionParams ? tLive2dRuntime('capEmotionsCount', { count: Object.keys(profile.emotionParams).length }) : tLive2dRuntime('capNoEmotions') },
    { id: 'interactions', status: mapped(Boolean(profile.interactions && Object.keys(profile.interactions).length)), reason: profile.interactions ? tLive2dRuntime('capInteractionsCount', { count: Object.keys(profile.interactions).length }) : tLive2dRuntime('capNoInteractions') },
    { id: 'hit-areas', status: mapped(Boolean((profile.hitAreaMap && Object.keys(profile.hitAreaMap).length) || profile.stageHitZones?.length)), reason: profile.hitAreaMap && Object.keys(profile.hitAreaMap).length ? tLive2dRuntime('capHitAreasCount', { count: Object.keys(profile.hitAreaMap).length }) : profile.stageHitZones?.length ? tLive2dRuntime('capStageZonesCount', { count: profile.stageHitZones.length }) : tLive2dRuntime('capNoHitAreas') },
    { id: 'overlay-reset', status: mapped(Boolean(profile.overlaySettle && Object.keys(profile.overlaySettle.resetDefaults).length)), reason: profile.overlaySettle ? tLive2dRuntime('capOverlayCount', { count: Object.keys(profile.overlaySettle.resetDefaults).length }) : tLive2dRuntime('capNoOverlay') },
  ]
  const errors = [...validation.errors]
  return {
    profileId: profile.profileId,
    avatarId: profile.avatarId,
    backend,
    status: errors.length ? 'invalid' : compatible ? profile.verification.status : 'unsupported',
    items: errors.length ? items.map(item => ({ ...item, status: 'invalid' as const })) : items,
    errors,
  }
}

export function compileAdapterProfile(
  profile: Live2DAdapterProfile,
  backend: Live2DBackendKind,
): { ok: true; adapter: CompiledLive2DAdapter } | { ok: false; report: Live2DAdapterCapabilityReport } {
  const report = adapterCapabilityReport(profile, backend)
  if (report.status === 'invalid' || report.status === 'unsupported') return { ok: false, report }
  return {
    ok: true,
    adapter: {
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      avatarId: profile.avatarId,
      backend,
      mouth: profile.parameterBindings.mouth,
      blink: profile.parameterBindings.blink || [],
      blinkCalibration: profile.parameterBindings.blinkCalibration,
      focus: profile.parameterBindings.focus || [],
      interactions: profile.interactions || {},
      hitAreaMap: profile.hitAreaMap || {},
      hitAreaFallbacks: profile.hitAreaFallbacks || [],
      stageHitZones: profile.stageHitZones || [],
      defaultInteractionId: profile.defaultInteractionId,
      interactionHint: profile.interactionHint || tLive2dRuntime('defaultStageHint'),
      emotionParams: profile.emotionParams || {},
      overlaySettle: profile.overlaySettle,
      entranceGroup: profile.layout?.entranceGroup,
      leaveGroup: profile.layout?.leaveGroup,
      report,
    },
  }
}
