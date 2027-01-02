<template>
  <article
    class="pb journal-workspace atelier-workspace"
    :data-character="pb.subject.kind === 'popular' ? pb.subject.characterId : pb.char"
    :style="[currentCharacterThemeStyle, { '--drawing-action-height': actionBarHeight + 'px' }]"
    :data-materials-collapsed="directorLayout.collapsed.value.materials || undefined"
    :data-inspector-collapsed="directorLayout.collapsed.value.inspector || undefined"
    :data-resizing="directorLayout.dragging.value || undefined"
    :data-subject="pb.subject.kind"
    :data-director-mode="pb.directorMode"
    :data-compact-workspace="directorLayout.compact.value || undefined"
    :class="{
      'focus-mode': pb.focusMode,
      'has-result': Boolean(displayResultUrl),
    }"
  >

    <div class="pb-topline">
      <div class="pb-header">
        <div class="pb-heading-row">
          <h1 class="pb-title">{{ t('studio') }}</h1>
          <span class="pb-character-cue">
            <i class="pb-character-dot" aria-hidden="true" />
            <span class="pb-character-subtitle">{{ pb.isUnbound ? t('noCharacter') : currentCharacterLabel }}<template v-if="currentSceneTitle"> · {{ currentSceneTitle }}</template></span>
          </span>
          <div class="api-status">
            <StudioTooltip :content="`${engineStatusText}；${workspace.engineNeedsPreparation.value ? t('engineCheckAndRepair') : t('engineRecheck')}`">
              <button class="badge" :class="engineOnline && engineConnected ? 'badge-online' : 'badge-offline'" type="button"
                @click="recheckEngineConnection">
                <ArchiveIcon :name="engineOnline && engineConnected ? 'success' : 'warning'" />
                <span>{{ drawEngineLabel }} {{ workspace.engineChecking.value ? t('engineChecking') : native.prewarming.value ? t('engineWarming') : engineOnline ? engineConnected ? t('engineConnected') : t('engineStandby') : workspace.engineNeedsPreparation.value ? localModelIssue(engineStatusText) : t('engineDisconnected') }}</span>
              </button>
            </StudioTooltip>
            <RouterLink v-if="!workspace.engineChecking.value && (!engineOnline || workspace.preparedModelPending.value)" class="api-recovery-link" :to="drawingSetupRoute">{{ t('setup') }}</RouterLink>
          </div>
        </div>
        <div class="pb-header-meta"><PromptDraftNotice :get-blueprint="getBlueprint" :link-error="deepLinkError" :link-retrying="retryingDeepLink" :generation-busy="generationBusy" @retry-link="retryDeepLink" /></div>
      </div>
      <div class="pb-top-actions">
        <div class="pb-mode-actions">
          <button v-if="descriptionInHeader"
            class="btn btn-ghost btn-sm" type="button" @click="editDescription">
            <ArchiveIcon name="spark" />{{ t('editDescriptionShort') }}
          </button>
          <ToggleGroupRoot type="single" :model-value="pb.directorMode" orientation="horizontal"
            class="studio-segments studio-segments--compact" data-fluid-glass data-segment-keyboard="managed" :aria-label="t('workspaceMode')" @update:model-value="onSelectDirectorMode">
            <AnimatedSelection />
            <ToggleGroupItem value="basic" data-spring-button><span class="studio-control-label">{{ t('sceneMode') }}</span></ToggleGroupItem>
            <ToggleGroupItem value="pro" data-spring-button><span class="studio-control-label">{{ t('expertMode') }}</span></ToggleGroupItem>
          </ToggleGroupRoot>
          <DirectorLayoutControls v-if="!pb.focusMode" :collapsed="directorLayout.collapsed.value" @toggle="toggleLayout" />
          <button class="focus-mode-btn" type="button" data-spring-button
            :aria-label="pb.focusMode ? t('exitFocusAria') : t('enterFocusAria')"
            :aria-pressed="pb.focusMode"
            @click="focusTransition.toggle()">
            <span class="focus-mode-icon" data-press-content aria-hidden="true">
              <ArchiveIcon name="expand" /><ArchiveIcon name="compress" />
            </span>
            <span class="focus-mode-label studio-control-label">{{ pb.focusMode ? t('exitFocus') : t('focusMode') }}</span>
          </button>
        </div>
        <div class="pb-utility-actions">
          <HistoryRestoreNotice v-if="pb.historyRestoreReport" :context="workspace.recipePreviewContext" :mode="pb.directorMode" @expert="setDirectorMode('pro')" />
          <RandomInspirationButton :moss-negative="drawEngine === 'moss' ? native.session.value?.form.negative ?? '' : undefined"
            :blocked="generationBusy || !workspace.draftReady.value"
            @applied="handleInspirationApplied" />
          <StudioDropdownMenu :label="t('utilityHeading')">
            <template #trigger>
              <button
                id="director-utility-menu-trigger"
                class="btn btn-ghost btn-sm pb-tools-trigger"
                type="button"
                data-control-motion
                :aria-label="t('utilityMenu')"
              >
                <ArchiveIcon name="gear" />
                <span class="studio-control-label">{{ t('tools') }}</span>
              </button>
            </template>
            <template #default="{ run }">
              <DropdownMenuItem
                class="studio-dropdown-item"
                :disabled="dataToolsLoading"
                @select.prevent="run(openDataTools)"
              >
                <ArchiveIcon name="download" />
                <span>{{ t('dataBackup') }}</span>
              </DropdownMenuItem>
              <div class="studio-dropdown-separator" role="separator" />
              <div class="studio-dropdown-label">{{ t('maintenance') }}</div>
              <DropdownMenuItem
                class="studio-dropdown-item"
                @select.prevent="run(resetLayout)"
              >
                <ArchiveIcon name="refresh" />
                <span>{{ t('resetLayout') }}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                class="studio-dropdown-item"
                @select.prevent="run(recheckEngineConnection)"
              >
                <ArchiveIcon name="health" />
                <span>{{ t('recheckDrawing') }}</span>
              </DropdownMenuItem>
            </template>
          </StudioDropdownMenu>
          <component
            v-if="dataToolsComp"
            :is="dataToolsComp"
            v-model:open="dataToolsOpen"
            dialog-mode
            :launcher-label="t('dataTools')"
            :get-blueprint="getBlueprint"
            @flash="pb.flash"
            @load-blueprint="handleLoadBlueprint"
          />
        </div>
      </div>
    </div>

    <section v-if="route.query.firstDraw === '1' && !displayResultUrl && !pb.focusMode" class="first-drawing" aria-labelledby="first-drawing-title">
      <div>
        <h2 id="first-drawing-title">{{ t('firstDrawing') }}</h2>
        <p role="status">{{ firstDrawingHint }}</p>
      </div>
      <div class="first-drawing-actions">
        <template v-if="!generationBusy && workspace.draftReady.value">
          <RouterLink v-if="!engineOnline && !workspace.engineChecking.value" class="btn btn-primary btn-sm" :to="{ path: '/control', query: { section: 'control-setup', engine: 'native' } }">{{ t('prepareDrawingNow') }}</RouterLink>
          <button v-if="workspace.preparedModelPending.value && !native.mode.value" class="btn btn-ghost btn-sm" type="button" @click="materialBindings.retryInitialization()">{{ t('reselectModel') }}</button>
          <button v-if="canFillExample" class="btn btn-primary btn-sm" type="button" @click="fillExample">{{ t('fillExample') }}</button>
          <button v-if="engineOnline && !workspace.preparedModelPending.value" ref="exampleEditButton" class="btn btn-ghost btn-sm" type="button" @click="editDescription">{{ t('editDescription') }}</button>
        </template>
      </div>
    </section>

    <nav v-if="pb.directorMode !== 'pro'" class="drawing-jump-links tw:w-fit tw:rounded-pill tw:p-s-1" data-fluid-glass="clear" v-glass-optics :aria-label="t('jumpNav')">
      <RouterLink :to="{ query: route.query, hash: '#drawing-materials' }">{{ t('materialsShort') }}</RouterLink><RouterLink :to="{ query: route.query, hash: '#drawing-canvas' }">{{ t('canvasShort') }}</RouterLink><RouterLink :to="{ query: route.query, hash: '#stepResult' }" @click="inspector?.selectSection('render')">{{ t('settingsShort') }}</RouterLink>
    </nav>
    <div ref="layoutRoot" class="director-workspace">
      <!-- One action bar: inspector on wide screens, workspace-wide sticky row on narrow screens. -->
      <Teleport to="#drawing-inspector-actions" :disabled="!actionBarDocked" defer>
        <GenerationActionBar
          :engine="drawEngine"
          :busy="generationBusy"
          :presentation="generationPresentation"
          :online="engineOnline"
          :checking-model="workspace.engineChecking.value"
          :connected="engineOnline && engineConnected"
          :provider="native.mode.value ? 'native' : animaState.provider" :readiness-text="engineStatusText"
          :setup-model="!engineOnline && (native.mode.value ? (workspace.engineNeedsPreparation.value ? native.session.value?.form.modelId : undefined) : animaState.provider === 'native' ? animaState.modelId : undefined) || undefined"
          :size="genBarSize"
          :anima-sizes="animaBarSizes"
          :custom-size="animaSizeLimits"
          :show-size="!actionBarDocked" :docked="actionBarDocked"
          :blocked-reason="generateBlockReason"
          :has-result="Boolean(displayResultUrl)"
          :error="generationError"
          :stopped="generationStopped"
          @update:size="setCanvasSize"
          @resize="actionBarHeight = $event"
          @generate="callGenerate(interrogateAssist)"
          @cancel="cancelGeneration"
        />
      </Teleport>
      <DirectorResizeHandle v-for="side in resizeSides" :key="side" :side="side" :width="side === 'materials' ? directorLayout.materialsWidth.value : directorLayout.inspectorWidth.value"
        @start="directorLayout.start(side, $event)" @move="directorLayout.move" @finish="directorLayout.finish" @click="directorLayout.click" @key="directorLayout.key(side, $event)" @reset="directorLayout.reset" />

      <!-- ─── 中栏：监视器 ────────────────────────────────── -->
      <div class="director-col col-center" id="drawing-canvas">

        <Suspense><DirectorStagePanel
          ref="stagePanel"
          :canvas-size="genBarSize"
          :display-result-url="displayResultUrl"
          :scene-title="currentSceneTitle"
          :result-reveal-url="resultRevealUrl"
          :generation-busy="generationBusy"
          :generation-error="generationError"
          :generation-stopped="generationStopped"
          :generation="generationPresentation"
          :draw-engine="drawEngine"
          :inpaint-original-url="inpaintOriginalUrl"
          :inpaint-compare-active="inpaintCompareActive"
          :has-prev-result="!!prevResult"
          :result-archived="resultArchived"
          :saving-result="savingResult"
          :capturing-scene="capturingScene"
          :can-save-scene="!native.mode.value"
          :result-temporary="resultTemporary"
          :has-stashed-result="hasStashedResult"
          @generate="callGenerate(interrogateAssist)"
          @openRecovery="openRecovery"
          @exploreScenes="openMaterials('scenes')"
          @editDescription="editDescription"
          @saveResult="saveResult"
          @clearResult="clearCanvasResult"
          @saveScene="captureScene"
          @openCompare="compareOpen = true"
          @restoreStashed="onRestoreStashed"
          :capture-interrogate-target="captureInterrogateTarget"
          :interrogate-mode="interrogateMode"
          :interrogate-assist="interrogateAssist"
          :interrogate-subject-mode="interrogateSubjectMode"
          :interrogate-layout="interrogateLayout"
          @interrogateError="handleInterrogateError"
        /><template #fallback>
          <section class="stage-slot" :aria-label="t('canvas')" aria-busy="true">
            <div class="canvas-heading"><div><ArchiveIcon name="image" /><strong>{{ displayResultUrl ? t('result') : currentSceneTitle || t('canvasShort') }}</strong><span v-if="currentSceneTitle && !displayResultUrl">{{ t('sceneReferenceOnly') }}</span></div><button v-if="currentSceneTitle || displayResultUrl" class="btn btn-quiet btn-sm" type="button" disabled><ArchiveIcon name="scene" />{{ t('changeScene') }}</button></div>
            <div class="stage-viewport director-canvas-loading"><AtelierEmptyArt :character="activeCharacterId" /><p role="status">{{ t('canvasLoading') }}</p></div>
          </section>
        </template></Suspense>

      </div>
      <!-- ─── 左栏：剧本 ──────────────────────────────────── -->
      <div class="director-col col-left" id="drawing-materials" @keydown.esc="closeCompactMaterials">
        <DirectorMaterialDrawer ref="materialDrawer" :expert="pb.directorMode === 'pro'" :visible="materialsVisible" :compact="directorLayout.compact.value" :scene-context="String(route.query.scene || route.query.blueprint || '')" @back="closeCompactMaterials" @prefetch="prewarmMaterialTab">
        <template #story>

        <AsyncPanel :loader="loadStoryPanel" skeleton="form" :label="t('storyDescription')" v-slot="{ component }"><component :is="component" @ready="focusDescription" /></AsyncPanel>

        </template>
        <template #character>
        <AsyncPanel :loader="loadCharacterPanel" cache-key="director:character" skeleton="cards" :label="t('characterMaterials')" v-slot="{ component }">
          <component :is="component" :current-traits="currentTraits" :engine="drawEngine" :canvas-size="genBarSize"
            :size-manually-set="canvasSizeManuallySet" :custom-moss-layout="customMossLayout"
            :popular-source-state="popularSourceState"
            @selectSource="selectCharacterSource" @selectCharacter="selectPopularCharacter" @selectOutfit="selectPopularOutfit" />
        </AsyncPanel>
        <section class="material-current-scene">
          <div><h3>{{ t('thisScene') }}</h3><button class="btn btn-quiet btn-sm" type="button" @click="openMaterials('scenes')">{{ t('changeScene') }}<ArchiveIcon name="chevron-down" /></button></div>
          <strong>{{ currentSceneTitle || t('currentIdea') }}</strong>
          <p>{{ pb.story || t('chooseOrWrite') }}</p>
          <button class="btn btn-ghost btn-sm" type="button" @click="editDescription"><ArchiveIcon name="spark" />{{ t('editDescription') }}</button>
        </section>

        </template>
        <template #scenes>
          <AsyncPanel :loader="loadMaterialScenes" skeleton="cards" :label="t('scenesMaterials')" v-slot="{ component }"><component :is="component" :bindings="materialBindings" /></AsyncPanel>
        </template>
        <template #history="{ active }">
        <AsyncPanel :loader="loadHistoryPanel" skeleton="list" :label="t('historyPanel')" v-slot="{ component }"><component :is="component" class="advanced-decision"
          :open-qwen="drawingNavigation.openRecentQwen"
          :can-open-editor="canvasReady() && !reuseRequest && !reuseBusy && !reuseLoading && !drawingNavigation.importing.value && !drawingNavigation.openingEditor.value"
          :history="pb.history" :active="active" :transfer-busy="transferBusy" :loading="pb.historyLoading" :error="pb.historyError" @retry="pb.loadHistory()"
          @resume="resumeHistory"
          @duplicate="duplicateHistory"
          @delete="deleteHistory"
          @to-shots="handleHistoryToShots"
          @to-shots-batch="handleHistoryToShotsBatch"
        /></AsyncPanel>
        </template>
        <template #footer><button class="btn btn-quiet btn-sm" type="button" @click="resetLayout"><ArchiveIcon name="refresh" />{{ t('resetLayout') }}</button></template>
        </DirectorMaterialDrawer>
      </div>

      <DirectorInspector ref="inspector" v-content-motion:fade="pb.directorMode" :visible="inspectorVisible" :busy="generationBusy && !generationPresentation.needsReview" @prefetch="prewarmInspectorTab">
        <template #render>
          <div id="stepResult">
          <DrawingEngineSelect :model-value="drawEngine" :disabled="generationBusy || !!native.session.value?.saving.value"
            :anima-disabled="!pb.isPopular && pb.char === 'triad' && !renderBindings.supportsDualCharacter('anima')"
            :krea-disabled="!pb.isPopular && pb.char === 'triad' && !renderBindings.supportsDualCharacter('krea2')"
            :before-switch="native.mode.value ? native.saveBeforeSwitch : undefined" @select-native="renderBindings.setDrawEngine" />
          <AsyncPanel v-if="native.mode.value" :loader="loadNativeControls" skeleton="inspector" :label="t('renderSettings')" v-slot="{ component }"><component :is="component" :drawing="native" :busy="generationBusy" @size-touched="canvasSizeManuallySet = true">
            <template #style><PromptInspectorStyle :bindings="styleBindings" engine="moss" /></template>
          </component></AsyncPanel>
          <AsyncPanel v-else :loader="loadInspectorRender" cache-key="director:render" skeleton="inspector" :label="t('renderSettings')" v-slot="{ component }"><component :is="component" :bindings="renderBindings">
            <template #size><GenerationSizePicker :engine="drawEngine" :size="genBarSize" :anima-sizes="animaBarSizes" :custom-size="animaSizeLimits" :busy="generationBusy && generationPresentation.phase !== 'cancelling'" @update:size="setCanvasSize" /></template>
            <template #style><PromptInspectorStyle :bindings="styleBindings" /></template>
          </component></AsyncPanel>
          <OutfitOverrideNotice v-if="outfitOverridden && !native.mode.value" />
          </div>
        </template>
        <template #image>
              <AsyncPanel v-if="stagePanel" :loader="loadImageTools" skeleton="form" :label="t('imageTools')" v-slot="{ component }"><component :is="component"
                :composition="workspace.compositionBindings"
                :generation-busy="generationBusy"
                :interrogate-busy="stagePanel.interrogateBusy"
                :interrogate-mode="interrogateMode"
                :interrogate-assist="interrogateAssist"
                :interrogate-error="stagePanel.interrogateError"
                :interrogate-review="stagePanel.interrogateReview"
                :interrogate-cache-hit="stagePanel.interrogateCacheHit"
                :interrogate-can-reanalyze="stagePanel.interrogateCanReanalyze"
                :display-result-url="displayResultUrl"
                :character-id="activeCharacterId"
                :draw-engine="drawEngine"
                :result-upscalers="resultUpscalers"
                :native-ultra-sharp="animaState.provider === 'native' && !!resultModel?.zeroPython"
                :inpaint-original-url="inpaintOriginalUrl"
                :inpaint-compare-active="inpaintCompareActive"
                :shots-pending="shotsPending"
                :transfer-busy="transferBusy"
                @interrogateCurrent="stagePanel.interrogateCurrentImage()"
                @interrogateUpload="stagePanel.triggerInterrogatePick()"
                @interrogateClipboard="stagePanel.interrogateClipboardImage()"
                @interrogatePaste="stagePanel.onInterrogatePaste($event)"
                @interrogateReanalyze="stagePanel.reinterrogateLast()"
                @interrogateCancel="stagePanel.cancelInterrogate()"
                @update:interrogateAssist="setInterrogateAssist"
                @openInpaint="inpaintOpen = true"
                @update:inpaintCompareActive="inpaintCompareActive = $event"
                @upscale="upscaleCurrentResult"
                @goVideo="goToVideo"
                @addToShots="addToShots"
                @goShots="goToShots"
                @setRoomBackground="transferToRoom('background')"
                @goChatWithResult="transferToRoom('chat')"
              /></AsyncPanel>
              <p v-else role="status">{{ t('imageToolsPending') }}</p>
        </template>
        <template #prompt>
          <AsyncPanel v-if="native.mode.value" :loader="loadNativePrompt" skeleton="form" :label="t('promptPreview')" v-slot="{ component }"><component :is="component" :drawing="native" /></AsyncPanel>
          <AsyncPanel v-else :loader="loadInspectorPrompt" skeleton="form" :label="t('promptTools')" v-slot="{ component }"><component :is="component" :bindings="healthBindings" /></AsyncPanel>
        </template>
        <template #delivery>
          <AsyncPanel :loader="loadInspectorDelivery" skeleton="list" :label="t('taskAndVoice')" v-slot="{ component }"><component :is="component" :bindings="deliveryBindings" /></AsyncPanel>
        </template>
        <template #actions><div id="drawing-inspector-actions" class="inspector-actions" /></template>
      </DirectorInspector>
    </div>

    <!-- Toast 已于 2026-08-29 UX 收编退役，统一走全局 useToast（AppToast）；空壳 Transition 一并清除 -->

    <DeferredDialogHost v-if="reuseRequest" :key="String(reuseRequest.record.id)" :loader="loadHistoryReuseDialog" :title="t('reuseRecipe')" icon="gallery" @close="cancelReuse" v-slot="{ component }">
      <component v-if="reuseRequest" :is="component" :record="reuseRequest.record" :busy="reuseBusy" :loading="reuseLoading" :error="reuseError" @apply="applyReuse" @cancel="cancelReuse" @retry="retryReuse" />
    </DeferredDialogHost>
    <DeferredDialogHost v-if="capturedScene" :loader="loadGeneratedSceneDialog" :title="t('saveAsScene')" icon="image" @close="closeSceneCapture" v-slot="{ component }">
      <component :is="component" :source="capturedScene" @close="closeSceneCapture" />
    </DeferredDialogHost>
    <DeferredPanel :active="compareOpen || inpaintOpen">
      <PromptResultDialogs :bindings="dialogBindings" />
    </DeferredPanel>
  </article>
</template>

<script setup lang="ts">
import { drawingCanvasActionsText as panelText } from '@/i18n/drawingCanvasActions'
import { drawingText as t } from '@/i18n/drawing'
import { localModelIssue } from '@/application/engines/localModelIssue'
import '@/assets/css/director.css'
import '@/assets/css/director/components/DirectorStagePanel.css'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { ANIMA_PIXEL_UPSCALERS } from '@/config/animaHires'
import { publishStudioLiveEvent, stageStudioRoomHandoff } from '@/utils/studioLiveBridge'
import { setConfirmedChatRoomBackground } from '@/storage/chatPreferences'
import { artworkRepository } from '@/storage/artworkRepository'
import { parseCompanionChatImage } from '@/utils/chatStorageSchema'
import { useRouter } from 'vue-router'
import { DropdownMenuItem, ToggleGroupItem, ToggleGroupRoot, type AcceptableValue } from 'reka-ui'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import {
  loadDirectorCharacterPanel,
  loadDirectorInspectorRender,
  loadDirectorStagePanel,
  loadPromptDraftNotice,
  loadPromptInspectorStyle,
} from '@/router/routeFeatures'
import { peekAsyncPanel, prefetchAsyncPanel, scheduleIdlePrewarm } from '@/utils/asyncPanelCache'
import StudioDropdownMenu from '@/components/ui/StudioDropdownMenu.vue'
import { useDirectorLayout, useDrawingWorkspaceControls } from '@/composables/prompt/useDirectorLayout'
import { useCanvasLayoutFlip, useDirectorFocusTransition, usePanelMotion } from '@/composables/usePanelMotion'
import DirectorResizeHandle from '@/components/director/DirectorResizeHandle.vue'
import DirectorLayoutControls from '@/components/director/DirectorLayoutControls.vue'
import DeferredDialogHost from '@/components/director/DeferredDialogHost.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import DeferredPanel from '@/components/director/DeferredPanel.vue'
import DirectorMaterialDrawer from '@/components/director/DirectorMaterialDrawer.vue'
import DirectorInspector from '@/components/director/DirectorInspector.vue'
import DrawingEngineSelect from '@/components/director/DrawingEngineSelect.vue'
import RandomInspirationButton from '@/components/RandomInspirationButton.vue'
import AtelierEmptyArt from '@/components/visual/AtelierEmptyArt.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import GenerationActionBar from '@/components/director/GenerationActionBar.vue'
import GenerationSizePicker from '@/components/director/GenerationSizePicker.vue'
import { usePromptWorkspace } from '@/composables/prompt/usePromptWorkspace'
import { useDrawingNavigation } from '@/composables/prompt/promptPanelBindings'
import { useDrawingCanvas } from '@/composables/prompt/useNativeDrawing'

const loadGeneratedSceneDialog = () => import('@/components/maintenance/GeneratedSceneDialog.vue')
const loadInspectorRender = loadDirectorInspectorRender
const loadInspectorPrompt = () => import('@/components/director/PromptInspectorPrompt.vue')
const loadInspectorDelivery = () => import('@/components/director/PromptInspectorDelivery.vue')
const loadHistoryReuseDialog = () => import('@/components/director/HistoryReuseDialog.vue')
const loadHistoryPanel = () => import('@/components/HistoryPanel.vue')
const loadStoryPanel = () => import('@/components/director/DirectorStoryPanel.vue')
const loadCharacterPanel = loadDirectorCharacterPanel
const loadMaterialScenes = () => import('@/components/director/PromptMaterialScenes.vue')
const loadImageTools = () => import('@/components/director/DirectorImageTools.vue')
const loadNativeControls = () => import('@/components/director/NativeDrawingControls.vue')
const loadNativePrompt = () => import('@/components/director/NativeDrawingPrompt.vue')

function prewarmMaterialTab(section: string) {
  if (section === 'scenes') prefetchAsyncPanel(loadMaterialScenes)
  else if (section === 'story') prefetchAsyncPanel(loadStoryPanel)
  else if (section === 'character') prefetchAsyncPanel(loadCharacterPanel)
  else if (section === 'history') prefetchAsyncPanel(loadHistoryPanel)
}
function prewarmInspectorTab(section: string) {
  if (section === 'image') prefetchAsyncPanel(loadImageTools)
  else if (section === 'prompt') prefetchAsyncPanel(native.mode.value ? loadNativePrompt : loadInspectorPrompt)
  else if (section === 'delivery') prefetchAsyncPanel(loadInspectorDelivery)
  else if (section === 'render') prefetchAsyncPanel(native.mode.value ? loadNativeControls : loadInspectorRender)
}

const OutfitOverrideNotice = defineAsyncComponent(() => import('@/components/director/OutfitOverrideNotice.vue'))
const PromptResultDialogs = defineAsyncComponent(() => import('@/components/director/PromptResultDialogs.vue'))
const PromptInspectorStyle = peekAsyncPanel(loadPromptInspectorStyle, 'director:style') ?? defineAsyncComponent(loadPromptInspectorStyle)
const PromptDraftNotice = peekAsyncPanel(loadPromptDraftNotice, 'director:draft-notice') ?? defineAsyncComponent(loadPromptDraftNotice)
const HistoryRestoreNotice = defineAsyncComponent(() => import('@/components/director/HistoryRestoreNotice.vue'))
const DirectorStagePanel = peekAsyncPanel(loadDirectorStagePanel, 'director:stage') ?? defineAsyncComponent(loadDirectorStagePanel)

let stopDirectorIdlePrewarm = () => {}
onMounted(() => {
  stopDirectorIdlePrewarm = scheduleIdlePrewarm([
    () => prefetchAsyncPanel(loadMaterialScenes),
    () => prefetchAsyncPanel(loadStoryPanel),
    () => prefetchAsyncPanel(loadImageTools),
    () => prefetchAsyncPanel(loadInspectorPrompt),
    () => prefetchAsyncPanel(loadInspectorDelivery),
    () => prefetchAsyncPanel(loadHistoryPanel),
  ], 650, 120)
})
onUnmounted(() => stopDirectorIdlePrewarm())

const drawingNavigation = useDrawingNavigation()
const workspace = useDrawingCanvas(usePromptWorkspace())
const { native, engineConnected } = workspace
const canvasReady = () => workspace.draftReady.value && workspace.pb.dataReady && !workspace.generationBusy.value
  && (!native.mode.value || !native.locked.value) && !workspace.preparedModelPending.value
const { reuseRequest, reuseBusy, reuseLoading, reuseError, retryReuse, applyReuse, cancelReuse } = workspace.historyReuse
const stagePanel = ref<InstanceType<typeof DirectorStagePanel> | null>(null)
const actionBarHeight = ref(0)
const layoutRoot = ref<HTMLElement | null>(null)
const directorLayout = useDirectorLayout(layoutRoot)
const {
  capturedScene, capturingScene, captureScene, closeSceneCapture,
  deepLinkError, retryingDeepLink, retryDeepLink, pb,
  displayResultUrl, resultRevealUrl, currentCharacterThemeStyle,
  setDirectorMode, engineOnline, engineStatusText, recheckEngineConnection,
  drawEngineLabel, handleLoadBlueprint, route, currentTraits,
  selectPopularCharacter, selectPopularOutfit,
  resumeHistory, duplicateHistory, deleteHistory,
  handleHistoryToShots, handleHistoryToShotsBatch,
  generationBusy, generationError, generationStopped, generationPresentation,
  animaState, drawEngine, inpaintOriginalUrl, inpaintCompareActive,
  shotsPending, prevResult, resultArchived, savingResult,
  resultTemporary, hasStashedResult, callGenerate, inpaintOpen,
  inspector, materialDrawer, upscaleCurrentResult, goToVideo, transferBusy,
  addToShots, goToShots, saveResult, compareOpen, onRestoreStashed,
  handleInterrogateError, genBarSize, animaBarSizes,
  generateBlockReason, cancelGeneration, outfitOverridden,
  materialBindings, renderBindings, styleBindings, healthBindings,
  deliveryBindings, dialogBindings,
} = workspace

// A canvas may outlive its media session. Bind each object URL when published,
// including hidden engines and the previous picture held during a retry.
const canvasSessions = new Map<string, string>()
const canvasUrls = [
  () => animaState.value.result?.url,
  () => workspace.animaSession.stashedResult.value?.result.url,
  () => native.session.value?.resultUrl.value,
]
watch(canvasUrls, urls => {
  for (const url of urls) if (url && !canvasSessions.has(url)) canvasSessions.set(url, imageMediaSession())
}, { immediate: true, flush: 'sync' })
// Retire after a synchronous stash/restore transfer, never between its two writes.
watch(canvasUrls, urls => {
  for (const url of canvasSessions.keys()) if (!urls.includes(url)) canvasSessions.delete(url)
})
function captureInterrogateTarget(url?: string) {
  if (url && (displayResultUrl.value !== url || canvasSessions.get(url) !== imageMediaSession())) {
    throw new Error(panelText('sourceChanged'))
  }
  return workspace.captureInterrogateTarget()
}

const resultModel = computed(() => {
  const state = animaState.value
  return state.models.find(entry => entry.id === state.result?.metadata.modelId)
})
const resultUpscalers = computed(() => {
  const state = animaState.value
  const result = state.result
  if (drawEngine.value !== 'anima' || !result || displayResultUrl.value !== result.url) return null
  if (state.provider !== 'native') return Object.keys(ANIMA_PIXEL_UPSCALERS)
  const model = resultModel.value
  const capabilities = model?.capabilities
  if (!capabilities?.hires || (model?.zeroPython && !capabilities.hiresOnly)) return null
  return capabilities.hiresUpscalers ?? []
})

const {
  canvasSizeManuallySet, setCanvasSize, customMossLayout, animaSizeLimits,
  getBlueprint, resizeSides, materialsVisible, inspectorVisible, actionBarDocked,
  popularSourceState, selectCharacterSource, descriptionInHeader, exampleEditButton, drawingSetupRoute,
  interrogateMode, interrogateSubjectMode, interrogateAssist, interrogateLayout,
  setInterrogateAssist, canFillExample, firstDrawingHint, fillExample,
  currentSceneTitle, activeCharacterId, currentCharacterLabel,
  dataToolsComp, dataToolsOpen, dataToolsLoading, openDataTools,
  openMaterials, openRecovery, toggleLayout, closeCompactMaterials,
  resetLayout, editDescription, focusDescription, clearCanvasResult,
} = useDrawingWorkspaceControls({ workspace, layoutRoot, stagePanel, directorLayout })
const stageHost = () => layoutRoot.value?.querySelector<HTMLElement>('#drawing-canvas') ?? null
const canvasFlip = useCanvasLayoutFlip({
  stageRoot: stageHost,
  source: () => [materialsVisible.value, inspectorVisible.value] as const,
  enabled: () => animateRails() && !directorLayout.compact.value,
  beforeMeasure: () => stagePanel.value?.flattenTilt?.(),
})
const focusTransition = useDirectorFocusTransition({
  stageRoot: stageHost,
  focusMode: () => pb.focusMode,
  setFocusMode: value => { pb.focusMode = value },
  dragging: () => Boolean(directorLayout.dragging.value),
  beforeMeasure: () => {
    canvasFlip.settle()
    stagePanel.value?.flattenTilt?.()
  },
  fallbackFlip: canvasFlip.runManualFlip,
  restoreFocus: () => {
    layoutRoot.value?.closest('.pb')?.querySelector<HTMLButtonElement>('.focus-mode-btn')?.focus({ preventScroll: true })
  },
})
const animateRails = () => directorLayout.desktop.value && !pb.focusMode && !directorLayout.dragging.value && !focusTransition.transitioning.value
usePanelMotion(
  () => layoutRoot.value?.querySelector<HTMLElement>('#drawing-materials') ?? null,
  () => materialsVisible.value,
  () => !animateRails() ? null : directorLayout.compact.value ? 'compact' : directorLayout.materialsWidth.value,
  'left',
)
usePanelMotion(
  () => layoutRoot.value?.querySelector<HTMLElement>('#drawing-inspector') ?? null,
  () => inspectorVisible.value,
  () => animateRails() ? directorLayout.inspectorWidth.value : null,
  'right',
)
watch(() => directorLayout.dragging.value, dragging => {
  if (dragging) {
    canvasFlip.settle()
    focusTransition.cancel()
  }
}, { flush: 'sync' })
function onSelectDirectorMode(value: AcceptableValue | AcceptableValue[]) {
  if (value === 'basic' || value === 'pro') setDirectorMode(value)
}
watch(resultRevealUrl, (next, previous) => {
  if (!next || next === previous) return
  publishStudioLiveEvent({
    kind: 'drawing-completed',
    character: activeCharacterId.value,
    sceneTitle: currentSceneTitle.value || undefined,
    refined: Boolean(inpaintOriginalUrl.value),
  })
})
function handleInspirationApplied() {
  publishStudioLiveEvent({
    kind: 'inspiration-rolled',
    character: activeCharacterId.value,
  })
  if (drawEngine.value !== 'moss') return
  const form = native.session.value?.form
  if (!form) return
  if (form.mossUseTaskPrompt || form.mossLayout) {
    form.mossUseTaskPrompt = false
    form.mossLayout = ''
    form.mossLayoutContext = undefined
  }
}
const router = useRouter()
async function transferToRoom(kind: 'chat' | 'background') {
  if (generationBusy.value || transferBusy.value || !displayResultUrl.value) return
  if (savingResult.value) { pb.flash(panelText('saving')); return }
  const target = activeCharacterId.value
  if (kind === 'background' && target !== 'nene' && target !== 'natsume') return
  const character = target === 'natsume' ? target : 'nene'
  const owner = workspace.getRestoreOwner(), repository = artworkRepository
  if (!owner.current() || canvasSessions.get(displayResultUrl.value) !== imageMediaSession()) {
    pb.flash(panelText('sourceChanged'))
    return
  }

  const selection = new AbortController()
  const stop = watch([displayResultUrl, drawEngine, activeCharacterId, generationBusy, native.session],
    () => selection.abort(), { flush: 'sync' })
  const signal = AbortSignal.any([owner.signal, selection.signal])
  const current = () => !signal.aborted && owner.current() && repository === artworkRepository
  transferBusy.value = true
  let failure = panelText('notSaved')
  try {
    if (!resultArchived.value) await saveResult()
    if (!current()) return
    const historyId = workspace.displayedResultHistoryId.value
    // The ordinary canvas already reports its specific save error (e.g. an
    // unresolved earlier receipt). Do not cover it with a generic second toast.
    if (!resultArchived.value) { if (native.mode.value) pb.flash(failure); return }
    if (historyId == null) { pb.flash(failure); return }
    // Artwork keys (including numeric legacy ids) are not media aliases. A copied
    // task may use a different alias even when its artwork id starts with "task-".
    failure = panelText('checkRecord')
    const entry = await repository.readArtwork(historyId, signal)
    if (!current() || workspace.displayedResultHistoryId.value !== historyId) return
    const sceneTitle = typeof entry?.sceneTitle === 'string' ? entry.sceneTitle.trim() || undefined : undefined
    const name = (sceneTitle || panelText('studioArtworkName', { character: currentCharacterLabel.value })).slice(0, 240)
    const image = parseCompanionChatImage({ path: entry?.image_id, imageId: entry?.image_id, name })
    if (!entry || String(entry.id) !== String(historyId) || !image?.imageId) { pb.flash(failure); return }

    if (kind === 'background') {
      failure = panelText('backgroundFailed')
      const confirmed = await setConfirmedChatRoomBackground(character, image)
      if (current()) pb.flash(confirmed ? panelText('backgroundSet', { value1: character === 'nene' ? panelText('neneShort') : panelText('natsumeShort') }) : failure)
      return
    }
    failure = panelText('roomFailed')
    const rollback = stageStudioRoomHandoff({ character, image, sceneTitle })
    if (!rollback) { pb.flash(failure); return }
    try {
      const rejected = await router.push({ path: '/chat', query: { character, from: 'studio' } })
      if (!rejected && route.path === '/chat' && route.query.from === 'studio') return
    } catch { /* Cancelled navigation must not leave an image for the next visit. */ }
    rollback()
    if (current()) pb.flash(failure)
  } catch {
    if (current()) pb.flash(failure)
  } finally {
    stop()
    transferBusy.value = false
  }
}
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";

.pb {
  --pb-active: var(--mood-love);
  @apply tw:relative tw:isolate;
}
.first-drawing { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-3); margin-block-end:var(--s-4); padding:var(--s-3) var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-elevated); }
.first-drawing :is(h2,p) { margin:0; }
.first-drawing h2 { color:var(--text-primary); font-size:var(--fs-label); }
.first-drawing p { color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); }
.first-drawing-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
</style>
