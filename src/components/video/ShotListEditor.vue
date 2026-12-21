<template>
  <section ref="editorRoot" class="shot-editor">
    <p v-if="pendingScenarioCount" class="video-panel" role="status">
      {{ videoShotEditorText(scenarioImportBlocked ? 'scenarioPendingBlocked' : 'scenarioPendingReady', { count: pendingScenarioCount }) }}
      <button class="btn btn-ghost btn-sm" type="button" :disabled="scenarioImportBlocked || batchActive || submitting" @click="retryScenarioImport">{{ videoShotEditorText('scenarioImportBtn') }}</button>
    </p>
    <p v-if="batchError" class="video-panel" role="status">{{ batchError }}</p>
    <p v-if="batchReadError || batchRecoveryPending" class="video-panel" role="status">
      {{ batchReading ? videoShotEditorText('batchReading') : batchReadError || videoShotEditorText('batchOriginalPending') }}
      <template v-if="batchReadRetryable">{{ videoShotEditorText('batchReadOnlyHint') }}
        <button class="btn btn-ghost btn-sm" type="button" :disabled="batchReading || submitting || cancelling || retrying || concating" :aria-busy="batchReading" @click="retryBatchRead">{{ videoShotEditorText('batchRetryRead') }}</button>
      </template>
      <button v-if="requestPending" class="btn btn-ghost btn-sm" type="button" :disabled="cancelling || submitting || retrying" @click="cancelOriginalRequest">{{ videoShotEditorText(cancelling ? 'batchAskingCancel' : 'batchCancelOriginal') }}</button>
    </p>
    <div v-if="!h3Ready" class="video-panel shot-blocked">
      <p>{{ videoShotEditorText(nativeVideo ? 'h3NotReadyNative' : 'h3NotReadyComfy') }}</p>
    </div>

      <ShotStoryboardStrip v-if="shots.length" :shots="shots" :shot-key="shotKey" @locate="locateShot" />
      <section class="video-panel">
        <div class="video-panel-heading">
          <div>
            <span class="video-step">{{ videoShotEditorText('stepDirection') }}</span>
            <h2>{{ videoShotEditorText('stepDirectionTitle') }}</h2>
          </div>
        </div>

        <ShotBatchSettings v-model:aspect-ratio="aspectRatio" v-model:quality="quality" v-model:link-last-frame="linkLastFrame"
          v-model:steps="steps" v-model:identity-card="identityCard" :qualities="status?.qualities ?? []" :disabled="batchActive || submitting">
          <template v-if="nativeVideo" #recipe>
            <NativeH3RecipeFields v-if="h3Model && (h3Model.h3Dwd || h3Model.turboSteps?.length || nativeH3Steps === 2)" :model="h3Model" :default-steps="h3DefaultSteps" :issue="h3Issue" :disabled="batchActive || submitting"
              v-model:choice="nativeH3Steps" v-model:light-vae="h3LightVae" />
          </template>
        </ShotBatchSettings>
      </section>
      <ShotReferenceCardsPanel
        :cards="referenceCards"
        :disabled="batchActive || submitting"
        :loading-assets="loadingRefAssets"
        :loading-card-index="loadingRefCardIndex"
        :character-groups="cardCharacterGroups"
        :profile-failed="profileFailed"
        :get-char-outfits="getCharOutfits"
        :set-reference-input="setReferenceInput"
        @add-card="addReferenceCard"
        @remove-card="removeReferenceCard"
        @update-label="(cardIndex, label) => { if (referenceCards[cardIndex]) referenceCards[cardIndex].label = label }"
        @select-character="onCardCharacterSelected"
        @retry-profile="retryCardProfile"
        @switch-outfit="switchCardOutfit"
        @remove-reference="removeReference"
        @pick-reference="pickReference"
        @retry-references="retryReferences"
        @reference-picked="onReferencePicked"
      />

      <section class="video-panel">
        <div class="video-panel-heading">
          <div>
            <span class="video-step">{{ videoShotEditorText('stepShotList') }}</span>
            <h2>{{ videoShotEditorText('shotListCount', { count: shots.length }) }}</h2>
          </div>
        </div>
        <div class="shot-toolbar-shell">
          <div class="shot-toolbar shot-toolbar-primary tw:p-s-2 tw:rounded-lg">
            <button ref="addShotButton" class="btn btn-primary btn-sm" type="button" :disabled="batchActive || submitting" @click="addShot"><ArchiveIcon name="plus" />{{ videoShotEditorText('addShot') }}</button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="!shots.length || submitting || firstFrameBusy" @click="openProjectImport"><ArchiveIcon name="folder" />{{ videoShotEditorText('importToProject') }}</button>
            <StudioTooltip anchor :content="videoShotEditorText('aiScriptTooltip')">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="scriptBusy || batchActive || submitting" @click="scriptOpen = true"><ArchiveIcon name="wand" /> {{ videoShotEditorText('aiScriptBtn') }}</button>
            </StudioTooltip>
            <StudioTooltip anchor :content="videoShotEditorText('firstFrameTooltip')">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="firstFrameBusy || storyboardBusy || batchActive || shots.length === 0 || submitting" @click="generateFirstFrames(shots, aspectRatio)"><ArchiveIcon name="image" />{{ firstFrameBusy ? videoShotEditorText('firstFrameProgress', { progress: firstFrameProgress }) : videoShotEditorText('firstFrameBtn') }}</button>
            </StudioTooltip>
            <StudioTooltip anchor :content="videoShotEditorText('aiRewriteTooltip')">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="aiBusy || batchActive || !shots.length || submitting" @click="runAiRewrite"><ArchiveIcon name="spark" /> {{ videoShotEditorText('aiRewriteBtn') }}</button>
            </StudioTooltip>
            <StudioDropdownMenu :label="videoShotEditorText('arrangeMenuLabel')">
              <template #trigger>
                <button class="btn btn-ghost btn-sm shot-more-trigger" type="button" :disabled="batchActive || submitting" :aria-label="videoShotEditorText('arrangeMenuAria')">
                  <ArchiveIcon name="filter" />
                  <span>{{ videoShotEditorText('arrangeMenuTrigger') }}</span>
                </button>
              </template>
              <template #default="{ run }">
                <div class="studio-dropdown-label">{{ videoShotEditorText('arrangeMenuGroup') }}</div>
                <DropdownMenuItem
                  class="studio-dropdown-item"
                  :disabled="aiBusy || batchActive || shots.length < 2 || submitting"
                  @select.prevent="run(runAiPolish)"
                >
                  <ArchiveIcon name="filter" />
                  <span>{{ videoShotEditorText('aiPolishItem') }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  class="studio-dropdown-item"
                  :disabled="reviewBusy || batchActive || !shots.length || submitting"
                  @select.prevent="run(runAiReview)"
                >
                  <ArchiveIcon name="search" />
                  <span>{{ videoShotEditorText('aiReviewItem') }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-if="aiSnapshot"
                  class="studio-dropdown-item"
                  :disabled="aiBusy || batchActive || submitting"
                  @select.prevent="run(restoreAiSnapshot)"
                >
                  <ArchiveIcon name="refresh" />
                  <span>{{ videoShotEditorText('undoAiRewrite') }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-if="polishSnapshot"
                  class="studio-dropdown-item"
                  :disabled="aiBusy || batchActive || submitting"
                  @select.prevent="run(restorePolishSnapshot)"
                >
                  <ArchiveIcon name="refresh" />
                  <span>{{ videoShotEditorText('undoAiPolish') }}</span>
                </DropdownMenuItem>
                <div class="studio-dropdown-separator" role="separator" />
                <DropdownMenuItem
                  class="studio-dropdown-item is-danger"
                  :disabled="shots.length === 0 || batchActive || submitting"
                  @select.prevent="run(clearShots)"
                >
                  <ArchiveIcon name="close" />
                  <span>{{ videoShotEditorText('clearAllShots') }}</span>
                </DropdownMenuItem>
              </template>
            </StudioDropdownMenu>
          </div>

          <details class="shot-blueprint-drawer">
            <StudioDisclosureSummary class="shot-blueprint-summary">
              <span><ArchiveIcon name="clap" />{{ videoShotEditorText('blueprintDrawerSummary') }}</span>
            </StudioDisclosureSummary>
            <div class="shot-toolbar shot-toolbar-blueprint" data-disclosure-content>
              <StudioSelect virtualize size="sm" :label="videoShotEditorText('blueprintCharLabel')" v-model="blueprintCharacter" :options="blueprintCharacters" :disabled="storyboardBusy || batchActive || submitting" />
              <span v-if="directoryFailed" role="status">{{ videoShotEditorText('charDirectoryFailed') }} <button class="btn btn-ghost btn-sm" type="button" @click="readCharacters">{{ videoShotEditorText('retryBtn') }}</button></span>
              <span v-if="blueprintCharacter && !blueprintReady" role="status">{{ blueprintError || videoShotEditorText('blueprintLoading') }}
                <button v-if="blueprintError" class="btn btn-ghost btn-sm" type="button" @click="retryBlueprints">{{ videoShotEditorText('retryBtn') }}</button>
              </span>
              <span v-else-if="blueprintCharacter && !sceneBlueprints.length" role="status">{{ videoShotEditorText('blueprintEmpty') }}</span>
              <StudioSelect virtualize size="sm" :label="videoShotEditorText('sceneFillLabel')" v-model="sceneFillId" :options="sceneFillOptions" :disabled="!sceneBlueprints.length || batchActive || submitting" />
              <StudioSelect virtualize size="sm" :label="videoShotEditorText('storyboardBlueprintLabel')" v-model="storyboardBlueprintId" :options="storyboardOptions" :disabled="!sceneBlueprints.length || storyboardBusy || batchActive || submitting" />
              <input
                v-model="storyboardIntent"
                class="input shot-intent-input"
                type="text"
                maxlength="120"
                :disabled="storyboardBusy || batchActive || submitting"
                :placeholder="videoShotEditorText('storyboardIntentPlaceholder')"
                :aria-label="videoShotEditorText('storyboardIntentAria')"
              />
              <StudioTooltip anchor :content="videoShotEditorText('generateStoryboardTooltip')">
                <button class="btn btn-ghost btn-sm" type="button" :disabled="!storyboardBlueprintId || storyboardBusy || batchActive || submitting" @click="runStoryboard"><ArchiveIcon name="gallery" /> {{ videoShotEditorText(storyboardBusy ? 'generating' : 'generateScriptBtn') }}</button>
              </StudioTooltip>
            </div>
          </details>
        </div>
        <p v-if="aiNote" role="status" class="shot-ai-note" :data-busy="aiBusy || undefined">{{ aiNote }}</p>
        <p v-else-if="flowHint" class="shot-flow-hint">{{ flowHint }}</p>

        <ShotReviewIssues
          :issues="reviewIssues"
          :disabled="batchActive || submitting"
          @apply="applyReviewSuggestion"
        />

        <article v-for="(shot, index) in shots" :key="shotKey(shot)" class="shot-row" :data-shot-index="index" :data-cast-character="shotCastCharacter(shot.cast)" tabindex="-1" :aria-label="videoShotEditorText('shotEditAria', { index: index + 1 })" :data-issue="shotIssueCount(index) || undefined">
          <header class="shot-row-head">
            <span class="shot-slate-badge"><ArchiveIcon name="clap" />CUT {{ String(index + 1).padStart(2, '0') }}</span>
            <span class="shot-index">{{ videoShotEditorText('shotNumber', { index: index + 1 }) }}</span>
            <span v-if="shotIssueCount(index)" class="shot-issue-badge" :data-count="shotIssueCount(index)">
              {{ videoShotEditorText('shotIssueCount', { count: shotIssueCount(index) }) }}
            </span>
            <span v-if="serverShot(index)" class="shot-row-status" :data-state="serverShot(index)?.status">
              {{ shotStatusLabel(serverShot(index)?.status) }}
              <template v-if="serverShot(index)?.execution?.decoder"> · {{ serverShot(index)?.execution?.decoder }}</template>
            </span>
            <div class="shot-row-actions">
              <StudioTooltip anchor :content="videoShotEditorText('shotMoveUp')">
                <button type="button" data-shot-move="up" :disabled="index === 0 || batchActive || submitting" :aria-label="videoShotEditorText('shotMoveUp')" @click="moveShotWithFocus(index, -1)"><ArchiveIcon name="chevron-down" class="shot-move-up" /></button>
              </StudioTooltip>
              <StudioTooltip anchor :content="videoShotEditorText('shotMoveDown')">
                <button type="button" data-shot-move="down" :disabled="index === shots.length - 1 || batchActive || submitting" :aria-label="videoShotEditorText('shotMoveDown')" @click="moveShotWithFocus(index, 1)"><ArchiveIcon name="chevron-down" /></button>
              </StudioTooltip>
              <StudioTooltip anchor :content="videoShotEditorText('shotDelete')">
                <button type="button" :disabled="batchActive || submitting" :aria-label="videoShotEditorText('shotDelete')" @click="removeShotWithFocus(index)"><ArchiveIcon name="close" /></button>
              </StudioTooltip>
            </div>
          </header>

          <div class="shot-fields">
            <label class="field shot-field-prompt">
              <span class="shot-field-head">
                <span class="field-label">{{ videoShotEditorText('shotPromptLabel') }}</span>
                <span class="shot-count" :data-warning="shot.prompt.length > 900 || undefined">{{ shot.prompt.length }} / 4000</span>
              </span>
              <textarea
                v-model="shot.prompt"
                class="textarea"
                rows="3"
                maxlength="4000"
                :disabled="batchActive || submitting"
                :placeholder="videoShotEditorText('shotPromptPlaceholder')"
                spellcheck="false"
                autocorrect="off"
                autocapitalize="off"
              ></textarea>
            </label>

            <ShotPromptComposer :mode="shot.imageId || shot.imageUrl || shot.imageName ? 'image' : 'text'"
              :prompt="shot.prompt" :camera="shot.camera" :motion="shot.motion" :camera-options="cameraOptions" :motion-options="motionOptions"
              :max-length="shotPromptLimit" :disabled="batchActive || submitting || aiBusy || scriptBusy || storyboardBusy"
              @draft="setComposerDraft(shot, $event)" @apply="Object.assign(shot, $event)" />

            <label class="field shot-field-dialogue">
              <span class="field-label">{{ videoShotEditorText('shotDialogueLabel') }}</span>
              <div class="shot-dialogue-row">
                <input
                  v-model="shot.dialogue"
                  class="input"
                  maxlength="300"
                  :disabled="batchActive || submitting"
                  :placeholder="videoShotEditorText('shotDialoguePlaceholder')"
                />
                <StudioTooltip anchor :content="videoShotEditorText('aiDialogueTooltip')">
                  <button
                    class="btn btn-ghost btn-sm"
                    type="button"
                    :disabled="batchActive || dialogueBusy || submitting"
                    @click="runAiDialogue(index)"
                  ><ArchiveIcon name="chat" /> {{ videoShotEditorText('aiDialogueBtn') }}</button>
                </StudioTooltip>
              </div>
              <div v-if="dialogueIndex === index" class="shot-dialogue-options">
                <button
                  v-for="option in dialogueOptions"
                  :key="option.text"
                  class="btn btn-ghost btn-sm"
                  type="button"
                  :disabled="batchActive || submitting"
                  @click="applyDialogueOption(index, option.text)"
                >{{ videoShotEditorText('dialogueOptionItem', { label: option.label, text: option.text }) }}</button>
                <button
                  class="btn btn-ghost btn-sm"
                  type="button"
                  @click="dialogueIndex = -1"
                >{{ videoShotEditorText('collapseBtn') }}</button>
              </div>
            </label>

            <div class="shot-selects">
              <label class="field">
                <span class="field-label">{{ videoShotEditorText('shotCastLabel') }}</span>
              <StudioSelect size="sm" :label="videoShotEditorText('shotCastSelectLabel')" :hint="videoShotEditorText('shotCastSelectHint')" v-model="shot.cast" :options="castOptions" :disabled="batchActive || submitting" />
              </label>
              <label class="field">
                <span class="field-label">{{ videoShotEditorText('shotSizeLabel') }}</span>
                <StudioSelect size="sm" :label="videoShotEditorText('shotSizeLabel')" v-model="shot.shotSize" :options="shotSizeOptions" :disabled="batchActive || submitting" />
              </label>
              <label class="field">
                <span class="field-label">{{ videoShotEditorText('cameraMotionLabel') }}</span>
                <StudioSelect size="sm" :label="videoShotEditorText('cameraMotionLabel')" v-model="shot.camera" :options="cameraOptions" :disabled="batchActive || submitting" />
              </label>
              <label class="field">
                <span class="field-label">{{ videoShotEditorText('subjectMotionLabel') }}</span>
              <StudioSelect size="sm" :label="videoShotEditorText('subjectMotionLabel')" v-model="shot.motion" :options="motionOptions" :disabled="batchActive || submitting" />
              </label>
              <label class="field">
                <span class="field-label">{{ videoShotEditorText('shotDurationLabel') }}</span>
                <StudioSelect size="sm" :label="videoShotEditorText('shotDurationLabel')" v-model="shot.duration" :options="shotDurationOptions" :disabled="batchActive || submitting" />
              </label>
              <label class="field">
                <span class="field-label">Seed</span>
                <input v-model="shot.seedText" class="input input-mono" inputmode="numeric" :disabled="batchActive || submitting" :placeholder="videoShotEditorText('seedPlaceholder')" />
              </label>
            </div>

            <div class="shot-frame-row">
              <img v-if="shot.imageUrl" class="shot-frame" :src="shot.imageUrl" :alt="videoShotEditorText('shotFirstFrameAlt')" loading="lazy" decoding="async" />
              <button v-else class="btn btn-ghost" type="button" :disabled="batchActive || submitting" @click="pickFrame(index)">
                {{ videoShotEditorText('uploadFirstFrameBtn') }}
              </button>
              <!-- F4：首帧挂载失败/恢复失效的镜头有 IndexedDB 凭据但无受控名，给精确重试入口 -->
              <button v-if="!shot.imageUrl && shot.imageId" class="btn btn-ghost" type="button" :disabled="batchActive || submitting" @click="retryShotFrame(index)">
                {{ videoShotEditorText('retryFirstFrameBtn') }}
              </button>
              <span v-if="!shot.imageUrl && shot.imageId" class="shot-chain-note">{{ videoShotEditorText('firstFramePendingNote') }}</span>
              <button v-if="shot.imageUrl || shot.imageId" class="btn btn-ghost" type="button" :disabled="batchActive || submitting" @click="clearFrame(index)">
                {{ videoShotEditorText('removeFirstFrameBtn') }}
              </button>
              <span v-if="index > 0 && linkLastFrame" class="shot-chain-note">{{ videoShotEditorText('chainPrevLastFrame', { index }) }}</span>
              <input :ref="element => setFrameInput(shot, element)" type="file" accept="image/png,image/jpeg,image/webp" class="shot-frame-input" @change="onFramePicked(index, $event)" />
            </div>
          </div>

          <p v-if="serverShot(index)?.error" class="shot-error">{{ serverShot(index)?.error }}</p>
          <StudioMediaPlayer v-if="serverShot(index)?.resultUrl" :key="serverShot(index)?.resultUrl ?? undefined"
            class="shot-result" kind="video" :deferred-preview-ratio="previewRatio"
            :src="serverShot(index)?.resultUrl ?? ''" :label="videoShotEditorText('shotResultLabel')" :transcript="(serverShot(index)?.dialogue || '').trim()" />
          <div v-if="serverShot(index)?.status === 'failed' || serverShot(index)?.status === 'cancelled'" class="shot-retry">
            <button class="btn btn-primary" type="button" :disabled="batchActive || batchRecoveryPending || retrying || cancelling || concating || submitting" @click="retryShotAt(index)">{{ videoShotEditorText(retrying ? 'retrying' : 'retryShotBtn') }}</button>
          </div>
        </article>

        <p v-if="shots.length === 0" class="shot-empty">
          {{ videoShotEditorText('emptyShots') }}
        </p>
      </section>

      <ShotScriptDialog
        :open="scriptOpen"
        :busy="scriptBusy"
        :note="scriptNote"
        :story="scriptStory"
        :count="scriptCount"
        :total="scriptTotal"
        :count-options="scriptCountOptions"
        :total-options="scriptTotalOptions"
        :reference-labels="referenceCards.filter(card => card.label).map(card => card.label)"
        @close="scriptOpen = false"
        @submit="runAiScript"
        @update:story="scriptStory = $event"
        @update:count="scriptCount = $event"
        @update:total="scriptTotal = $event"
      />

      <section class="video-panel shot-submit-panel" :data-ready="canSubmit || undefined">
        <div>
          <strong>{{ submitTitle }}</strong>
          <p v-if="submitDescription">{{ submitDescription }}</p>
        </div>
        <div class="shot-submit-actions">
          <button v-if="batchActive" class="btn btn-danger" type="button" :disabled="batchSelectionPending || cancelling" @click="handleCancelBatch($event)">
            {{ videoShotEditorText(cancelling ? 'cancellingBatch' : 'cancelBatchBtn') }}
          </button>
          <template v-else>
            <button
              v-if="batch && !batch.resultDiscarded && batch.shots.some((shot) => shot.status === 'failed' || shot.status === 'cancelled')"
              class="btn btn-primary"
              type="button"
              :disabled="batchRecoveryPending || retrying || concating || cancelling || submitting"
              @click="retryAllFailed"
            >{{ videoShotEditorText(retrying ? 'retrying' : 'retryFailedShotsBtn') }}</button>
            <button
              v-if="batch && canConcat"
              class="btn btn-primary"
              type="button"
              :disabled="batchRecoveryPending || concating || retrying || cancelling || submitting"
              @click="concatBatch"
            >{{ videoShotEditorText(concating ? 'concating' : 'concatBatchBtn') }}</button>
            <button class="btn btn-primary btn-lg" type="button" :disabled="!canSubmit" @click="submitBatch">
              {{ videoShotEditorText(submitting ? 'submitting' : 'submitBatchBtn') }}
            </button>
          </template>
        </div>
      </section>

      <ShotBatchProgress v-if="batch" :status-label="batchStatusLabel" :succeeded="batch.progress.succeeded" :total="batch.progress.total" :failed="batch.progress.failed" :progress-percent="progressPercent" :link-last-frame="batch.linkLastFrame" :preview-ratio="previewRatio" :concat-url="batch.concatUrl || ''" :transcript="concatTranscript" />
  </section>
</template>

<script setup lang="ts">
import ShotBatchSettings from './ShotBatchSettings.vue'
import ShotReferenceCardsPanel from './ShotReferenceCardsPanel.vue'
import { DropdownMenuItem } from 'reka-ui'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import type { StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import { computed, nextTick, ref, watch } from 'vue'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ShotStoryboardStrip from './ShotStoryboardStrip.vue'
import ShotReviewIssues from './ShotReviewIssues.vue'
import ShotScriptDialog from './ShotScriptDialog.vue'
import ShotBatchProgress from './ShotBatchProgress.vue'
import ShotPromptComposer from './ShotPromptComposer.vue'
import NativeH3RecipeFields from './NativeH3RecipeFields.vue'
import type { ShotDraft } from './shotListTypes'
import { characterSelectGroups, durationOptions, scriptCountOptions, scriptTotalOptions, shotSizeOptions } from './shotListEditorOptions'
import { useShotWorkspace } from "@/components/video/useShotWorkspace"
import type { VideoStatusResponse } from '@/api/videoApi'
import { videoShotEditorText } from '@/i18n/videoShotEditor'
const props = defineProps<{ status: VideoStatusResponse | null }>()
const editorRoot = ref<HTMLElement | null>(null)
function locateShot(index: number) {
  const row = editorRoot.value?.querySelector<HTMLElement>(`[data-shot-index="${index}"]`)
  row?.scrollIntoView({ block:'start', behavior:'instant' })
  row?.focus({ preventScroll:true })
}
const {
 setFrameInput,openProjectImport,h3Ready, h3Model, nativeVideo, h3DefaultSteps, nativeH3Steps, h3LightVae, h3Issue, aspectRatio, quality, linkLastFrame, steps,
identityCard, loadingRefAssets, loadingRefCardIndex, referenceCards, profileFailed, retryCardProfile, pendingScenarioCount, scenarioImportBlocked, retryScenarioImport, batchActive, addReferenceCard, onCardCharacterSelected,
popularCharacters, directoryFailed, readCharacters, removeReferenceCard, getCharOutfits, switchCardOutfit, removeReference, pickReference,
        setReferenceInput, onReferencePicked, retryReferences, shots, sceneFillId, blueprintCharacter, blueprintReady, blueprintError, retryBlueprints, sceneBlueprints, addShot,
storyboardBlueprintId, storyboardIntent, storyboardBusy, runStoryboard, firstFrameBusy, generateFirstFrames,
firstFrameProgress, aiBusy, runAiRewrite, runAiPolish, scriptBusy, scriptNote, scriptOpen,
reviewBusy, runAiReview, aiSnapshot, restoreAiSnapshot, polishSnapshot, restorePolishSnapshot,
clearShots, aiNote, flowHint, reviewIssues, applyReviewSuggestion, shotIssueCount,
serverShot, shotStatusLabel, moveShot, removeShot, dialogueBusy, runAiDialogue,
dialogueIndex, dialogueOptions, applyDialogueOption, cameraOptions, motionOptions, pickFrame,
retryShotFrame, clearFrame, onFramePicked, retryShotAt, scriptStory, scriptCount,
scriptTotal, runAiScript, canSubmit, submitTitle, submitDescription, cancelling,
cancelBatch, cancelOriginalRequest, batch, retryAllFailed, canConcat, concating, concatBatch,
submitBatch, submitting, retrying, batchError, batchReadError, batchReading, batchReadRetryable, batchRecoveryPending, batchSelectionPending, requestPending, retryBatchRead, batchStatusLabel, progressPercent,
} = useShotWorkspace(props)
// The aligned canvas (e.g. 832 × 480) may differ from the nominal 16:9.
// Reserve the saved batch format, never the current editor selection.
const previewRatio = computed(() => {
  const result = batch.value
  const aspect = result?.aspectRatio || 'landscape'
  const size = props.status?.qualities.find(option => option.id === result?.quality)?.sizes[aspect]
  const [width, height] = size?.split('×').map(Number) ?? []
  if (Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0) return width / height
  return aspect === 'portrait' ? 9 / 16 : aspect === 'square' ? 1 : 16 / 9
})
const shotDurationOptions = computed(() => durationOptions.value.map(option => ({ ...option,
  disabled: nativeVideo.value && !!h3Model.value?.durations && !h3Model.value.durations.some(duration => duration === option.value),
})))

const shotPromptLimit = computed(() => {
  const identity = identityCard.value.trim()
  return identity ? Math.max(0, 3999 - identity.length) : 4000
})
// 排序和删镜只改变位置。整行与总览使用同一镜头身份，保留未应用的组装片段和撤销状态。
const shotKeys = new WeakMap<ShotDraft, symbol>()
function shotKey(shot: ShotDraft): symbol {
  let key = shotKeys.get(shot)
  if (!key) { key = Symbol(); shotKeys.set(shot, key) }
  return key
}

const composerDrafts = new WeakSet<ShotDraft>()
function setComposerDraft(shot: ShotDraft, hasDraft: boolean) {
  if (hasDraft) composerDrafts.add(shot)
  else composerDrafts.delete(shot)
}

const addShotButton = ref<HTMLButtonElement | null>(null)
async function removeShotWithFocus(index: number) {
  const shot = shots.value[index]
  if (!shot || !await removeShot(index, composerDrafts.has(shot))) return
  await nextTick()
  if (shots.value.length) locateShot(Math.min(index, shots.value.length - 1))
  else addShotButton.value?.focus()
}

async function moveShotWithFocus(index: number, delta: number) {
  moveShot(index, delta)
  await nextTick()
  const row = editorRoot.value?.querySelector<HTMLElement>(`[data-shot-index="${index + delta}"]`)
  const focusTarget = row?.querySelector<HTMLButtonElement>(`[data-shot-move="${delta < 0 ? 'up' : 'down'}"]:not(:disabled)`) ?? row
  row?.scrollIntoView({ block: 'start', behavior: 'instant' })
  focusTarget?.focus({ preventScroll: true })
}

const concatTranscript = computed(() => (batch.value?.shots ?? [])
  .map(shot => (shot.dialogue || '').trim())
  .filter(Boolean)
  .join('\n'))

// —— 原生 <select> → StudioSelect 选项构造（2026-09-22 去原生化）——
const cardCharacterGroups = computed(() => characterSelectGroups(popularCharacters.value))
const blueprintCharacters = computed(() => [{ value: '', label: videoShotEditorText('blueprintCharPlaceholder') },
  ...popularCharacters.value.map(character => ({ value: character.id, label: character.displayName }))])

const sceneFillOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: videoShotEditorText('sceneFillPlaceholder') },
  ...sceneBlueprints.value.map(b => ({ value: b.id, label: b.title })),
])

const storyboardOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: videoShotEditorText('storyboardPlaceholder') },
  ...sceneBlueprints.value.map(b => ({ value: b.id, label: b.title })),
])

const castOptions = computed<StudioSelectOption[]>(() => {
  const options: StudioSelectOption[] = [{ value: '', label: videoShotEditorText('castNone') }]
  referenceCards.value.forEach((card, cardIdx) => {
    options.push({
      value: String(cardIdx + 1),
      label: card.label
        ? videoShotEditorText('castRoleNamed', { index: cardIdx + 1, label: card.label })
        : videoShotEditorText('castRole', { index: cardIdx + 1 }),
    })
  })
  if (referenceCards.value.length >= 2) options.push({ value: '12', label: videoShotEditorText('castDuo') })
  if (referenceCards.value.length >= 3) options.push({ value: '123', label: videoShotEditorText('castTrio') })
  options.push({ value: 'all', label: videoShotEditorText('castAll') })
  return options
})

function shotCastCharacter(cast: string): string {
  const firstIndex = cast === 'all' ? 0 : (Number(cast?.[0]) || 1) - 1
  const card = referenceCards.value[firstIndex] || referenceCards.value[0]
  const id = (card?.characterId || '').toLowerCase()
  const label = (card?.label || '').toLowerCase()
  if (id === 'nene' || label.includes('宁宁') || label.includes('nene')) return 'nene'
  if (id === 'natsume' || label.includes('夏目') || label.includes('natsume')) return 'natsume'
  return ''
}

let batchActiveSince = 0
watch(batchActive, (active, prev) => {
  if (active && !prev) batchActiveSince = Date.now()
  else if (!active) batchActiveSince = 0
}, { immediate: true })
function handleCancelBatch(event: MouseEvent) {
  if (batchActiveSince > 0 && suppressAccidentalStop(event.detail, Date.now() - batchActiveSince)) return
  void cancelBatch()
}
</script>

<style scoped src="@/assets/css/shot-list-editor.css"></style>
