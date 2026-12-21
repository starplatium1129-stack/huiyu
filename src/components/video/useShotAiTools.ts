import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue'
import {
  fetchVideoAiStatus,
  generateVideoScript,
  polishVideoShots,
  reviewVideoShots,
  rewriteVideoShot,
  suggestDialogue,
  type VideoAiIssue,
  type VideoAiScriptShot,
  type VideoAiStatusResponse,
} from '@/api/videoAiApi'
import { isVideoShotSize, isVideoCamera, isVideoMotion } from '@/api/videoRequests'
import type { ShotDraft } from './shotListTypes'
import type { ReferenceCard } from './useReferenceCards'
import { videoWorkspaceLogicText as t } from '@/i18n/videoWorkspaceLogic'

interface ShotAiToolsDeps {
  shots: Ref<ShotDraft[]>
  identityCard: Ref<string>
  /** 整批生成进行中禁用全部 AI 动作（useShotBatchMachine.batchActive）。 */
  batchActive: ComputedRef<boolean>
  /** 参考卡（AI 脚本生成的 <Picture N> 角色名注入）。 */
  referenceCards: Ref<ReferenceCard[]>
}

/**
 * 分镜编辑器·AI 整理链路（2026-08-22 自 ShotListEditor 下沉）。
 *
 * 五条 AI 流水线共用一份状态面板（aiNote + aiFlowStep 引导）：
 * ① 逐镜整理（并发 2 改写描述，整批快照可撤销）
 * ② 整批编排（全局视角只调构图字段，独立快照与 ① 的撤销互不干扰）
 * ③ 脚本生成（故事梗概 → 整表替换镜头清单）
 * ④ 单镜台词备选
 * ⑤ 整批质量检查（问题标红 + 按字段应用建议）。
 * 复用聊天 LLM 配置（服务端自动选：站主 API → 本地 Ollama）。
 */
export function useShotAiTools(deps: ShotAiToolsDeps) {
  const { shots, identityCard, batchActive, referenceCards } = deps

  let controller = new AbortController()
  function stopAi() {
    const wasBusy = aiBusy.value || scriptBusy.value || dialogueBusy.value || reviewBusy.value
    controller.abort()
    aiBusy.value = scriptBusy.value = dialogueBusy.value = reviewBusy.value = false
    scriptOpen.value = false
    dialogueIndex.value = -1; dialogueOptions.value = []; dialogueTarget = null
    if (wasBusy) aiNote.value = t('aiStopped')
  }
  onDeactivated(stopAi)
  onActivated(() => { if (controller.signal.aborted) controller = new AbortController() })
  onScopeDispose(stopAi)
  const aiBusy = ref(false)
  const aiProgress = ref(0)
  const aiTotal = ref(0)
  const aiSnapshot = ref<ShotDraft[] | null>(null)
  const aiNote = ref('')
  let rewriteTargets: ShotDraft[] = []
  let polishTargets: ShotDraft[] = []
  let reviewTargets: ShotDraft[] = []
  let dialogueTarget: ShotDraft | null = null
  const textFields = ['prompt', 'dialogue', 'shotSize', 'camera', 'motion'] as const
  const unchanged = (target: ShotDraft, snapshot: ShotDraft) => textFields.every(key => target[key] === snapshot[key])
  function restoreText(snapshot: ShotDraft[], targets: ShotDraft[]) {
    targets.forEach((target, index) => {
      if (shots.value.includes(target) && snapshot[index]) Object.assign(target, Object.fromEntries(textFields.map(key => [key, snapshot[index][key]])))
    })
  }
  const anyAiBusy = () => controller.signal.aborted || aiBusy.value || scriptBusy.value || dialogueBusy.value || reviewBusy.value || batchActive.value
  /** 整批编排的独立快照：撤销编排只回编排前，不影响「AI 整理」的撤销。 */
  const polishSnapshot = ref<ShotDraft[] | null>(null)

  // ── AI 流程引导：推荐顺序 ① 逐镜整理 → ② 整批编排 → 生成 ──────────────
  // aiFlowStep：0=未整理 1=已整理 2=已编排；导入新镜头时由宿主重置。
  const aiFlowStep = ref(0)
  const flowHint = computed(() => {
    if (!shots.value.length) return ''
    if (aiFlowStep.value === 0) return t('aiFlowStep0')
    if (aiFlowStep.value === 1) return t('aiFlowStep1')
    return t('aiFlowStep2')
  })

  // ── 「AI 整理分镜」：逐镜把静态绘图提示词改写成视频分镜描述 ──────────────
  // 复用聊天 LLM 配置；并发 2 逐镜改写（Ollama 有进程内串行队列，API 也不
  // 压上游）；失败单镜保留原内容，可再点一次重试；应用前整批快照，随时
  // 「撤销整理」恢复。
  async function runAiRewrite() {
    if (anyAiBusy() || !shots.value.length) return
    const { signal } = controller
    aiBusy.value = true
    aiNote.value = ''
    let status: VideoAiStatusResponse
    try {
      status = await fetchVideoAiStatus(signal)
      if (signal.aborted) return
    } catch (error) {
      if (signal.aborted) return
      aiBusy.value = false
      aiNote.value = t('aiStatusReadFailed', { error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (!status.available) {
      aiBusy.value = false
      aiNote.value = status.reason || t('aiRewriteUnavailable')
      return
    }
    const total = shots.value.length
    aiSnapshot.value = shots.value.map((shot) => ({ ...shot }))
    rewriteTargets = shots.value.slice()
    const originals = aiSnapshot.value
    aiTotal.value = total
    aiProgress.value = 0
    aiBusy.value = true
    aiNote.value = t('aiRewriteProgress', { current: 0, total, label: status.label })
    let failed = 0
    let cursor = 0
    const worker = async () => {
      while (!signal.aborted && cursor < total) {
        const index = cursor
        cursor += 1
        try {
          const response = await rewriteVideoShot({
            identity: identityCard.value.trim() || undefined,
            prompt: originals[index].prompt,
            shotSize: originals[index].shotSize || undefined,
            camera: originals[index].camera,
            motion: originals[index].motion,
            dialogue: originals[index].dialogue || undefined,
          }, signal)
          if (signal.aborted) return
          const shot = rewriteTargets[index]
          if (!shots.value.includes(shot) || !unchanged(shot, originals[index])) throw new Error(t('aiShotEditedKept'))
          if (response.shot.prompt) shot.prompt = response.shot.prompt
          if (response.shot.shotSize) shot.shotSize = response.shot.shotSize
          shot.camera = response.shot.camera
          shot.motion = response.shot.motion
          shot.dialogue = response.shot.dialogue
        } catch {
          if (signal.aborted) return
          failed += 1
        } finally {
          if (!signal.aborted && signal === controller.signal) {
            aiProgress.value += 1
            aiNote.value = t('aiRewriteProgress', { current: aiProgress.value, total, label: status.label })
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, total) }, worker))
    if (signal.aborted) return
    aiBusy.value = false
    if (failed < total) aiFlowStep.value = Math.max(aiFlowStep.value, 1)
    aiNote.value = failed
      ? t('aiRewritePartial', { succeeded: total - failed, total, failed })
      : t('aiRewriteDone', { total })
  }

  function restoreAiSnapshot() {
    if (!aiSnapshot.value || anyAiBusy()) return
    restoreText(aiSnapshot.value, rewriteTargets)
    aiSnapshot.value = null
    aiFlowStep.value = 0
    aiNote.value = t('aiRewriteUndone')
  }

  // ── 「AI 整批编排」：全局视角审整批镜头，只调构图字段（不动描述）──────
  // 一次 LLM 调用返回整批建议（index 对齐，null = 保持）；应用前独立快照，
  // 「撤销编排」只回编排前状态，与「AI 整理」的撤销互不干扰。
  async function runAiPolish() {
    if (anyAiBusy() || shots.value.length < 2) return
    const { signal } = controller
    aiBusy.value = true
    aiNote.value = ''
    let status: VideoAiStatusResponse
    try {
      status = await fetchVideoAiStatus(signal)
      if (signal.aborted) return
    } catch (error) {
      if (signal.aborted) return
      aiBusy.value = false
      aiNote.value = t('aiStatusReadFailed', { error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (!status.available) {
      aiBusy.value = false
      aiNote.value = status.reason || t('aiPolishUnavailable')
      return
    }
    polishSnapshot.value = shots.value.map((shot) => ({ ...shot }))
    polishTargets = shots.value.slice()
    const originals = polishSnapshot.value
    aiBusy.value = true
    aiNote.value = t('aiPolishProgress', { label: status.label })
    try {
      const response = await polishVideoShots({
        identity: identityCard.value.trim() || undefined,
        shots: shots.value.map((shot) => ({
          prompt: shot.prompt,
          shotSize: shot.shotSize || undefined,
          camera: shot.camera,
          motion: shot.motion,
          dialogue: shot.dialogue || undefined,
        })),
      }, signal)
      if (signal.aborted) return
      let changed = 0
      response.shots.forEach((suggestion, index) => {
        const shot = polishTargets[index]
        if (!shot || !shots.value.includes(shot) || !unchanged(shot, originals[index])) return
        if (suggestion.shotSize && suggestion.shotSize !== shot.shotSize) {
          shot.shotSize = suggestion.shotSize
          changed += 1
        }
        if (suggestion.camera && suggestion.camera !== shot.camera) {
          shot.camera = suggestion.camera
          changed += 1
        }
        if (suggestion.motion && suggestion.motion !== shot.motion) {
          shot.motion = suggestion.motion
          changed += 1
        }
        if (suggestion.dialogue !== null && suggestion.dialogue !== shot.dialogue) {
          shot.dialogue = suggestion.dialogue
          changed += 1
        }
      })
      aiNote.value = changed
        ? t('aiPolishDoneChanged', { changed })
        : t('aiPolishDoneBalanced')
      aiFlowStep.value = 2
    } catch (error) {
      if (signal.aborted) return
      polishSnapshot.value = null
      aiNote.value = t('aiPolishFailed', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (!signal.aborted && signal === controller.signal) aiBusy.value = false
    }
  }

  function restorePolishSnapshot() {
    if (!polishSnapshot.value || anyAiBusy()) return
    restoreText(polishSnapshot.value, polishTargets)
    polishSnapshot.value = null
    aiFlowStep.value = Math.min(aiFlowStep.value, 1)
    aiNote.value = t('aiPolishUndone')
  }

  // ── 「✎ AI 生成脚本」：故事梗概 → 完整分镜表（T2VA 可直接生成）─────────
  const scriptOpen = ref(false)
  const scriptStory = ref('')
  const scriptCount = ref<number | null>(null)
  const scriptTotal = ref<number | null>(null)
  const scriptBusy = ref(false)
  const scriptNote = ref('')
  watch(scriptOpen, open => { if (open && !scriptBusy.value) scriptNote.value = '' }, { flush: 'sync' })
  function setScriptNote(note: string) { aiNote.value = scriptNote.value = note }

  async function runAiScript() {
    if (anyAiBusy() || !scriptStory.value.trim()) return
    const { signal } = controller
    const input = {
      story: scriptStory.value, count: scriptCount.value, total: scriptTotal.value,
      identity: identityCard.value, labels: referenceCards.value.map(card => card.label),
    }
    scriptBusy.value = true
    const originalShots = shots.value.slice()
    const originalText = JSON.stringify(shots.value)
    setScriptNote(t('aiScriptGenerating'))
    try {
      const cardLabels = input.labels.map(label => label.trim()).filter(Boolean)
      const response = await generateVideoScript({
        identity: input.identity.trim() || undefined,
        story: input.story.trim(),
        shotCount: input.count ?? undefined,
        totalSeconds: input.total ?? undefined,
        characterLabels: cardLabels.length ? cardLabels : undefined,
      }, signal)
      if (signal.aborted) return
      if (scriptStory.value !== input.story || scriptCount.value !== input.count || scriptTotal.value !== input.total ||
        identityCard.value !== input.identity || referenceCards.value.length !== input.labels.length ||
        referenceCards.value.some((card, index) => card.label !== input.labels[index])) {
        setScriptNote(t('aiScriptSettingsChanged'))
        return
      }
      if (!response.shots.length) {
        setScriptNote(t('aiScriptEmpty'))
        return
      }
      if (JSON.stringify(shots.value) !== originalText || shots.value.some((shot, index) => shot !== originalShots[index])) {
        setScriptNote(t('aiScriptShotsEdited'))
        return
      }
      aiSnapshot.value = null
      polishSnapshot.value = null
      reviewIssues.value = []
      // 替换现有镜头清单（保留参考卡与整批方向）。
      shots.value.forEach((shot) => {
        if (shot.imageUrl) URL.revokeObjectURL(shot.imageUrl)
      })
      shots.value = response.shots.map((shot: VideoAiScriptShot) => ({
        prompt: shot.prompt,
        dialogue: shot.dialogue,
        shotSize: shot.shotSize ?? '',
        camera: shot.camera,
        motion: shot.motion,
        duration: shot.duration,
        seedText: '',
        imageName: '',
        imageUrl: '',
        cast: '',
      }))
      aiFlowStep.value = 1
      scriptOpen.value = false
      scriptStory.value = ''
      setScriptNote(t('aiScriptDone', { count: shots.value.length }))
    } catch (error) {
      if (signal.aborted) return
      setScriptNote(t('aiScriptFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      if (!signal.aborted && signal === controller.signal) scriptBusy.value = false
    }
  }

  // ── 「✦ AI 台词」：3 条备选 / 润色 ──────────────────────────────────────
  /** 台词润色：当前弹出选项的镜头 index（-1 关闭）。 */
  const dialogueIndex = ref(-1)
  const dialogueOptions = ref<Array<{ text: string; label: string }>>([])
  const dialogueBusy = ref(false)

  async function runAiDialogue(index: number) {
    const shot = shots.value[index]
    if (!shot || anyAiBusy()) return
    const { signal } = controller
    dialogueTarget = shot
    dialogueBusy.value = true
    dialogueIndex.value = index
    dialogueOptions.value = []
    try {
      const response = await suggestDialogue({
        identity: identityCard.value.trim() || undefined,
        prompt: shot.prompt,
        currentDialogue: shot.dialogue.trim() || undefined,
      }, signal)
      if (signal.aborted) return
      if (dialogueTarget !== shot || dialogueIndex.value !== index || shots.value[index] !== shot) { dialogueIndex.value = -1; return }
      dialogueOptions.value = response.options
      if (!response.options.length) {
        dialogueIndex.value = -1
        aiNote.value = t('aiDialogueEmpty')
      }
    } catch (error) {
      if (signal.aborted) return
      dialogueIndex.value = -1
      aiNote.value = t('aiDialogueFailed', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (!signal.aborted && signal === controller.signal) dialogueBusy.value = false
    }
  }

  function applyDialogueOption(index: number, text: string) {
    const shot = shots.value[index]
    if (!shot || shot !== dialogueTarget || anyAiBusy()) return
    shot.dialogue = text
    dialogueIndex.value = -1
    dialogueOptions.value = []
  }

  // ── 「◉ 质量检查」：整批审查 → 标红 + 建议应用 ──────────────────────────
  /** 质量检查结果（index 对齐 shots）。 */
  const reviewIssues = ref<VideoAiIssue[]>([])
  const reviewBusy = ref(false)
  const reviewOrderMatches = () => shots.value.length === reviewTargets.length
    && shots.value.every((shot, index) => shot === reviewTargets[index])
  // Watch row identity/order only; editing text must not discard visible results.
  watch(() => shots.value.slice(), () => {
    if (dialogueIndex.value >= 0 && shots.value[dialogueIndex.value] !== dialogueTarget) {
      dialogueIndex.value = -1
      dialogueOptions.value = []
      dialogueTarget = null
    }
    if ((reviewBusy.value || reviewIssues.value.length) && !reviewOrderMatches()) {
      reviewIssues.value = []
      aiNote.value = t('aiReviewOrderChanged')
    }
  })

  async function runAiReview() {
    if (anyAiBusy() || !shots.value.length) return
    const { signal } = controller
    reviewBusy.value = true
    aiNote.value = t('aiReviewProgress')
    reviewIssues.value = []
    reviewTargets = shots.value.slice()
    try {
      const response = await reviewVideoShots(shots.value.map(shot => ({
        prompt: shot.prompt,
        shotSize: shot.shotSize || undefined,
        camera: shot.camera,
        motion: shot.motion,
        dialogue: shot.dialogue || undefined,
      })), signal)
      if (signal.aborted) return
      if (!reviewOrderMatches()) { aiNote.value = t('aiReviewOrderChanged'); return }
      reviewIssues.value = response.issues
      aiNote.value = response.issues.length
        ? t('aiReviewFound', { count: response.issues.length, required: response.issues.filter(i => i.severity === 'error').length })
        : t('aiReviewClean')
    } catch (error) {
      if (signal.aborted) return
      aiNote.value = t('aiReviewFailed', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (!signal.aborted && signal === controller.signal) reviewBusy.value = false
    }
  }

  /** 应用质量检查建议（按字段回写镜头）。 */
  function applyReviewSuggestion(issue: VideoAiIssue) {
    const shot = shots.value[issue.index]
    if (!shot || shot !== reviewTargets[issue.index] || !issue.suggestion || anyAiBusy()) return
    if (issue.field === 'shotSize' && isVideoShotSize(issue.suggestion)) {
      shot.shotSize = issue.suggestion
    } else if (issue.field === 'camera' && isVideoCamera(issue.suggestion)) {
      shot.camera = issue.suggestion
    } else if (issue.field === 'motion' && isVideoMotion(issue.suggestion)) {
      shot.motion = issue.suggestion
    } else if (issue.field === 'dialogue') {
      shot.dialogue = issue.suggestion.slice(0, 300)
    } else if (issue.field === 'prompt') {
      shot.prompt = issue.suggestion.slice(0, 4000)
    } else return
    reviewIssues.value = reviewIssues.value.filter(item => item !== issue)
    aiNote.value = t('aiSuggestionApplied', { suggestion: issue.suggestion })
  }

  const issueCounts = computed(() => {
    const counts = new Map<number, number>()
    for (const issue of reviewIssues.value) counts.set(issue.index, (counts.get(issue.index) ?? 0) + 1)
    return counts
  })
  function shotIssueCount(index: number): number { return issueCounts.value.get(index) ?? 0 }

  return {
    aiBusy,
    aiNote,
    aiSnapshot,
    polishSnapshot,
    aiFlowStep,
    flowHint,
    scriptOpen,
    scriptStory,
    scriptCount,
    scriptTotal,
    scriptBusy,
    scriptNote,
    runAiRewrite,
    restoreAiSnapshot,
    runAiPolish,
    restorePolishSnapshot,
    runAiScript,
    dialogueIndex,
    dialogueOptions,
    dialogueBusy,
    runAiDialogue,
    applyDialogueOption,
    reviewIssues,
    reviewBusy,
    runAiReview,
    applyReviewSuggestion,
    shotIssueCount,
  }
}
