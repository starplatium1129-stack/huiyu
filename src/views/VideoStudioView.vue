<template>
  <article class="video-studio page">
    <header class="video-header" data-route-arrive>
      <h1 class="page-title" data-screentone-furniture>{{ t('studio') }}</h1>
      <RouterLink to="/studio-projects?tool=video" class="btn btn-ghost">
        <ArchiveIcon name="clap" />{{ t('shotsLink') }}
      </RouterLink>
    </header>

    <VideoDraftNotice />

    <section class="video-mode-strip studio-segments" data-route-arrive data-fluid-glass role="group" :aria-label="t('modeGroup')"><AnimatedSelection />
      <button
        v-for="mode in modes"
        :key="mode.id"
        class="video-mode-card"
        type="button"
        :class="{ active: selectedMode === mode.id }"
        :aria-pressed="selectedMode === mode.id"
        :disabled="submitting"
        @pointerenter="mode.id === 'shots' && prewarmShots()"
        @focus="mode.id === 'shots' && prewarmShots()"
        @click="changeMode(mode.id)"
      >
        <span class="video-mode-icon studio-control-icon"><ArchiveIcon :name="mode.icon" /></span>
        <strong class="studio-control-label">{{ t(`mode-${mode.id}`) }}</strong>
      </button>
    </section>
    <div class="video-model-toolbar video-panel">
      <div v-if="selectedMode !== 'shots'" class="field video-model-field">
        <label for="video-active-model" class="field-label">{{ t('videoModel') }}</label>
        <StudioSelect id="video-active-model" :model-value="selectedModelId" :options="modelOptions" :label="t('videoModel')"
          :placeholder="t('waitingDetection')" :disabled="submitting || !modelOptions.length" @update:model-value="chooseModel(String($event))" />
      </div>
      <div v-else class="video-model-field">
        <span class="field-label">{{ t('storyboardModel') }}</span>
        <strong>{{ displayedModel?.label || 'MiniMax H3' }}</strong>
      </div>
      <div class="video-engine-state" role="status">
        <span>{{ status ? (nativeVideo ? t('nativeEngine') : 'ComfyUI') : t('engineUnconfirmed') }}</span>
        <span class="video-status-pill" :data-state="environmentState">{{ environmentLabel }}</span>
      </div>
      <div class="video-environment-actions">
        <button ref="environmentTrigger" class="btn btn-ghost" type="button" :aria-expanded="envDrawerOpen"
          :aria-controls="envDrawerOpen ? 'video-environment' : undefined" @click="envDrawerOpen ? closeEnvironment() : showEnvironment($event)">
          <ArchiveIcon name="model" />{{ t('environment') }}
        </button>
        <button ref="detectButton" class="btn btn-ghost" type="button" :aria-disabled="statusLoading" @click="!statusLoading && loadStatus()">
          <ArchiveIcon name="refresh" />{{ statusLoading ? t('checking') : nativeVideo && environmentState === 'missing' ? t('repair') : t('recheck') }}
        </button>
      </div>
      <p v-if="selectedMode === 'shots' && displayedModel && environmentState === 'missing'" class="video-toolbar-notice">
        {{ displayedModel.reason || t('storyboardNeedsWeights') }}
      </p>
      <p class="video-toolbar-notice" role="status">
        {{ modelNotice }}
        <span v-if="status?.incompatibleModelCount">{{ t('incompatibleModels', { count: status.incompatibleModelCount }) }}</span>
      </p>
    </div>
    <VideoEnvironmentDrawer
      ref="environmentPanel"
      :open="envDrawerOpen" :status="status" :active-model="displayedModel"
      :selected-model-id="displayedModel?.id ?? selectedModelId" :selected-mode="selectedMode"
      :native-video="nativeVideo" :status-error="statusError" @close="closeEnvironment"
    />
    <div class="video-workspace" data-route-arrive :class="{ 'video-workspace--shots': selectedMode === 'shots' }" v-content-motion:[modeMotionDir]="selectedMode">
      <div class="video-creation-column">
        <KeepAlive><AsyncPanel v-if="selectedMode === 'shots'" :loader="loadShotListEditor" cache-key="video:shots" :label="t('storyboardWorkbench')" v-slot="{ component }"><component :is="component" :status="status" /></AsyncPanel></KeepAlive>
        <template v-if="selectedMode !== 'shots'">
        <section v-if="selectedMode === 'image' || selectedMode === 'first-last-frame'" id="video-frames" class="video-panel video-first-frame-panel">
          <div class="video-panel-heading video-panel-heading--compact">
            <h2>{{ selectedMode === 'image' ? t('chooseFirstFrame') : t('framePair') }}</h2>
          </div>
          <div :class="{ 'video-dual-frame-grid': selectedMode === 'first-last-frame' }">
            <div v-for="frame in videoFrameSlots" :key="frame.slot" class="video-frame-slot tw:grid tw:gap-s-2 tw:content-start">
              <span v-if="selectedMode === 'first-last-frame'" class="field-label">{{ frame.label }}</span>
              <RuntimeImage v-if="frame.url" :src="frame.url" v-slot="{ image, loaded, failed }">
                <div class="video-frame-preview">
                  <img v-if="image.src && !failed" v-bind="image" class="video-first-frame" :class="{ 'is-ready': loaded }" :alt="t('framePreview', { frame: frame.label })" />
                  <span v-if="!loaded" role="status">{{ failed ? t('frameLoadFailed') : t('frameLoading', { frame: frame.label }) }}</span>
                </div>
              </RuntimeImage>
              <label v-else class="video-upload-drop" :class="{ 'video-upload-drop--single': selectedMode === 'image' }"
                tabindex="-1" :data-busy="uploadingImage || undefined">
                <input :ref="element => setFrameInput(frame.slot, element)" type="file" accept="image/*" :aria-label="t('frameInput', { frame: frame.label })"
                  :disabled="uploadingImage || submitting" @change="handleFrameFile($event, frame.slot)" />
                <span class="video-upload-icon" aria-hidden="true"><ArchiveIcon name="image" /></span>
                <strong>{{ uploadingImage ? t('preparing') : t('frameUpload', { frame: frame.label }) }}</strong>
                <span v-if="selectedMode === 'image'">{{ t('dropFrame') }}</span>
              </label>
              <button v-if="frame.present" type="button" class="btn btn-ghost btn-block" :disabled="submitting"
                @click="removeFrame($event, frame.slot)">{{ t('frameRemove', { frame: frame.label }) }}</button>
            </div>
          </div>
          <div v-if="driverKind" class="field">
            <label for="video-driving-file" class="field-label">{{ driverKind === 'audio' ? t('voiceAudio') : t('motionVideo') }}</label>
            <small id="video-driving-hint" class="field-hint">{{ driverKind === 'audio' ? t('wavHint') : t('mp4Hint') }}</small>
            <input id="video-driving-file" ref="driverInput" type="file" class="input" :accept="driverKind === 'audio' ? '.wav,audio/wav' : '.mp4,video/mp4'"
              aria-describedby="video-driving-hint" :disabled="driverBusy || submitting" @change="chooseDriver" />
            <span v-if="driverBusy || driver" role="status">{{ driverBusy ? t('uploading') : driver?.label }}</span>
            <button v-if="driver" type="button" class="btn btn-quiet btn-sm" :disabled="driverBusy || submitting" @click="clearDriver">{{ t('removeMedia') }}</button>
          </div>
        </section>

        <section v-else-if="selectedMode === 'reference'" id="video-frames" class="video-panel" aria-labelledby="video-references-title">
          <div class="video-panel-heading video-panel-heading--compact">
            <h2 id="video-references-title">{{ t('referenceImages') }}</h2>
            <span class="video-count">{{ referenceImages.length }} / {{ MAX_VIDEO_REFERENCES }}</span>
          </div>
          <VideoReferenceTools :images="referenceImages" :model-id="selectedModelId" :disabled="submitting || referenceBusy"
            :append="appendReference" />
          <ol v-if="referenceImages.length" class="video-reference-list" role="list">
            <li v-for="(reference, index) in referenceImages" :key="reference.imageId">
              <div class="video-reference-thumb">
                <VideoReferencePreview v-if="referenceActive" :image-id="reference.imageId"
                  :initial="referencePreview?.imageId === reference.imageId ? referencePreview.blob : undefined" />
                <span class="video-reference-index">{{ t('pictureIndex', { index: index + 1 }) }}</span>
              </div>
              <span class="video-reference-name">{{ reference.name }}</span>
              <div class="video-reference-actions">
                <button type="button" class="btn btn-ghost btn-sm" :aria-label="t('movePictureEarlier', { index: index + 1 })"
                  :aria-disabled="submitting || referenceBusy || index === 0" @click="moveReference($event, index, -1)">
                  <ArchiveIcon name="chevron-down" class="video-reference-up" />
                </button>
                <button type="button" class="btn btn-ghost btn-sm" :aria-label="t('movePictureLater', { index: index + 1 })"
                  :aria-disabled="submitting || referenceBusy || index === referenceImages.length - 1" @click="moveReference($event, index, 1)">
                  <ArchiveIcon name="chevron-down" />
                </button>
                <button type="button" class="btn btn-ghost btn-sm" :aria-label="t('removePicture', { index: index + 1 })"
                  :disabled="submitting || referenceBusy" @click="removeReference($event, reference.imageId, index)">
                  <ArchiveIcon name="trash" />
                </button>
              </div>
            </li>
          </ol>
          <div class="field">
            <label ref="referenceDropZone" class="video-upload-drop video-reference-drop" tabindex="-1" :data-dragover="referenceDragging || undefined"
              :data-disabled="referenceInputDisabled || undefined" @dragover="overReferences" @dragleave="leaveReferences" @drop="dropReferences">
              <input ref="referenceInput" type="file" multiple accept="image/png,image/jpeg,image/webp"
                :aria-describedby="referenceError ? 'video-reference-hint video-reference-error' : 'video-reference-hint'"
                :aria-invalid="referenceError ? true : undefined" :disabled="referenceInputDisabled" @change="references.choose" />
              <ArchiveIcon name="image" />
              <strong>{{ referenceBusy ? t('savingReferences') : referenceImages.length >= MAX_VIDEO_REFERENCES ? t('referenceLimit') : t('dropReferences') }}</strong>
            </label>
            <small id="video-reference-hint" class="field-hint">{{ t('referenceFileHint') }}</small>
            <span class="tw:sr-only" role="status">{{ referenceOrderNotice }}</span>
            <span v-if="referenceError" id="video-reference-error" class="video-inline-message error" role="alert">{{ referenceError }}</span>
          </div>
        </section>

        <section id="video-workbench" class="video-panel video-details-panel">
          <div class="video-panel-heading">
            <h2>{{ themeStyle === 'manga' ? t('writeScene') : t('shotScript') }}</h2>
          </div>

          <div id="video-brief" class="field video-brief">
            <div class="video-brief-heading">
              <label for="video-shot-description" class="field-label">{{ t('shotDescription') }}</label>
              <span class="video-count" :data-warning="prompt.length > 900 || undefined">{{ prompt.length }} / 4000</span>
            </div>
            <p v-if="driverKind" id="video-description-hint" class="field-hint">
              {{ t(`guidance-${promptMode}`) }}
            </p>
            <div v-if="selectedMode === 'reference' && referenceImages.length" class="video-picture-chips" role="group" :aria-label="t('insertRefs')">
              <span class="field-hint">{{ t('insertShort') }}</span>
              <button v-for="(reference, index) in referenceImages" :key="reference.imageId" class="btn btn-ghost btn-sm" type="button"
                :aria-label="t('insertPicture', { index: index + 1, tag: `<Picture ${index + 1}>` })" :disabled="submitting" @click="insertReference(index)">
                <code>{{ `<Picture ${index + 1}>` }}</code>
              </button>
            </div>
            <textarea id="video-shot-description" ref="descriptionInput" v-model="prompt" name="prompt" class="textarea video-prompt"
              maxlength="4000" rows="4" :aria-describedby="driverKind ? 'video-description-hint' : undefined"
              :placeholder="selectedMode === 'reference' ? t('referencePromptHint') : driverKind ? undefined : t(`guidance-${promptMode}`)"
              spellcheck="false" autocorrect="off" autocapitalize="off"></textarea>
            <small v-if="referenceInsertError && selectedMode === 'reference'" class="video-inline-message error" role="alert">{{ referenceInsertError }}</small>
          </div>

          <AsyncPanel :loader="loadPromptWorkbench" cache-key="video:prompt-workbench" :label="t('shotBlocks')" v-slot="{ component }">
            <component :is="component" :key="recipeMode" v-model="promptRecipe" :mode="promptMode"
              :supports-audio="supportsGeneratedAudio" :supports-dialogue-and-music="supportsDialogueAndMusic"
              :disabled="submitting" />
          </AsyncPanel>

          <VideoPromptPreview :request="promptPreviewRequest" :model-label="activeModel?.label ?? ''" />

          <details ref="advancedSettings" class="video-advanced">
            <StudioDisclosureSummary id="video-advanced-summary" class="video-disclosure-heading">
              <span>{{ t('advanced') }}</span>
              <span class="video-disclosure-meta">{{ advancedSummary }}</span>
            </StudioDisclosureSummary>
            <div class="video-advanced-grid" data-disclosure-content>
              <div v-if="!driverKind && selectedMode !== 'first-last-frame'" class="field">
                <label for="video-motion" class="field-label">{{ t('defaultMotion') }}</label>
                <StudioSelect id="video-motion" v-model="motion" :label="t('defaultMotion')" :options="motionSelectOptions" />
              </div>
              <ToggleSwitch
                v-if="activeModel?.id === 'minimax-h3' && !nativeVideo"
                class="video-steps-toggle"
                :model-value="steps === 4"
                :label="t('fastSteps')"
                @update:model-value="steps = $event ? 4 : 8"
              >
                <span>
                  <strong>{{ t('fastSteps') }}</strong>
                  <small>{{ t('useEight') }}</small>
                </span>
              </ToggleSwitch>
              <NativeH3RecipeFields v-if="nativeVideo && activeModel?.family === 'minimax-h3' && activeModel.turboSteps"
                :hd="quality === 'fine' && !!activeModel.h3HdCanvases"
                :model="activeModel" :default-steps="h3DefaultSteps" :issue="h3Issue" :disabled="submitting" v-model:choice="nativeH3Steps" v-model:light-vae="h3LightVae" />
              <div v-if="nativeVideo" class="field" :class="{ 'field--wide': attentionOptions.length <= 4 }">
                <label :for="attentionOptions.length > 4 ? 'video-attention' : undefined" class="field-label">{{ activeModel?.id === 'minimax-h3' ? t('h3Acceleration') : t('attention') }}</label>
                <small id="video-attention-hint" class="field-hint">{{ videoAttention === 'h3-fused' ? t('mystic') : videoAttention === 'h3-sla' ? t('fourStepWeights') : t('compatibleGpu') }}</small>
                <div v-if="attentionOptions.length <= 4" class="video-attention-segments studio-segments studio-segments--compact" role="group" :aria-label="activeModel?.id === 'minimax-h3' ? t('h3Acceleration') : t('attention')" aria-describedby="video-attention-hint">
                  <AnimatedSelection />
                  <button v-for="opt in attentionOptions" :key="opt.value" type="button" :aria-pressed="videoAttention === opt.value" :disabled="submitting" @click="chooseAttention(opt.value)">{{ opt.label }}</button>
                </div>
                <StudioSelect v-else id="video-attention" :model-value="videoAttention" :label="activeModel?.id === 'minimax-h3' ? t('h3Acceleration') : t('attention')"
                  aria-describedby="video-attention-hint" :options="attentionOptions" :disabled="submitting" @update:model-value="selectAttention" />
              </div>
              <label v-if="supportsNegative" class="field">
                <span class="field-label">{{ t('negative') }}</span>
                <textarea
                  v-model="negative"
                  class="textarea"
                  rows="3"
                  maxlength="1000"
                  :placeholder="t('negativeHint')"
                  spellcheck="false"
                  autocorrect="off"
                  autocapitalize="off"
                ></textarea>
              </label>
              <label class="field">
                <span class="field-label">{{ t('fixedSeed') }}</span>
                <input ref="seedInput" v-model="seedText" class="input input-mono" inputmode="numeric" :placeholder="t('seedHint')" spellcheck="false" autocorrect="off" />
              </label>
            </div>
          </details>
        </section>

        </template>
      </div>

      <aside class="video-side-column">
        <VideoGenerationBar v-if="selectedMode !== 'shots'" id="video-settings"
          v-model:aspect-ratio="aspectRatio" v-model:duration="duration" v-model:quality="quality"
          :aspect-options="aspectSelectOptions"
          :duration-options="durationSelectOptions"
          :quality-options="qualitySelectOptions"
          :can-generate="canGenerate" :submitting="submitting" :submit-title="submitTitle" :submit-description="submitDescription"
          :notice="[settingNotice, h3Notice].filter(Boolean).join(' ')" :error="statusError"
          @generate="submitVideo">
          <template v-if="wan" #resolution>
            <label class="video-generation-field"><span>{{ t('resolution') }}</span>
              <StudioSelect v-model="wanResolution" :options="wanResolutions" :label="t('chooseResolution')" :disabled="submitting" />
            </label>
          </template>
          <template #recovery>
            <button v-if="recoveryLabel" class="btn btn-ghost btn-sm" type="button" @click="recoverBlocker">{{ recoveryLabel }}</button>
          </template>
        </VideoGenerationBar>
        <section id="video-queue" ref="queuePanel" class="video-panel video-queue-panel video-monitor-stage" aria-labelledby="video-queue-title" tabindex="-1">
          <div class="video-panel-heading video-panel-heading--compact">
            <div>
              <h2 id="video-queue-title">{{ jobSelectionPending && job ? t('previousPreview') : t('monitor') }}</h2>
            </div>
            <span v-if="t8State" class="video-t8-badge" :data-state="t8State.available ? 'fast' : 'slow'">
              <ArchiveIcon :name="t8State.available ? 'lightning' : 'warning'" />
              <span>{{ !status?.online ? t('t8Check') : t8State.available ? t('t8Acceleration') : t('nativeSampling') }}</span>
            </span>
          </div>
          <div v-if="jobSelectionPending || selectedJobReading || selectedJobError" class="video-inline-message" :class="{ error: selectedJobError }" role="status">
            <strong>{{ selectedJobError ? t('selectedTaskUnread') : t('selectedTaskReading') }}</strong>
            <p>{{ selectedJobError || (job ? t('lastPreviewRetained') : t('resultAfterLoading')) }}</p>
            <button v-if="selectedJobError" class="btn btn-ghost" type="button" :disabled="selectedJobReading" @click="retrySelectedTask">{{ t('retrySelectedTask') }}</button>
          </div>
          <div v-if="requestPending" class="video-inline-message warning" role="status">
            <p>{{ t('originalPending') }}</p>
            <button class="btn btn-ghost" type="button" :disabled="submitting || reconnectState === 'reading'" @click="reconnectVideo">{{ t('checkRequest') }}</button>
            <button class="btn btn-ghost" type="button" :disabled="cancelling" @click="cancelOriginalRequest">{{ cancelling ? t('askingCancel') : t('cancelOriginal') }}</button>
          </div>
          <div v-if="!job && !jobSelectionPending" class="video-queue-empty">
            <CornerFrame variant="editorial" />
            <span class="video-empty-reel" aria-hidden="true"><ArchiveIcon name="play" /></span>
            <strong role="status">{{ reconnectState === 'reading' ? t('previousTaskReading') : reconnectState === 'failed' ? t('previousTaskUnconfirmed') : t('standby') }}</strong>
            <span v-if="reconnectState === 'idle'">{{ t('resultHere') }}</span>
            <button v-if="reconnectState === 'failed'" class="btn btn-ghost" type="button" @click="reconnectVideo">{{ t('reloadPreviousTask') }}</button>
            <button v-if="reconnectState !== 'idle'" class="btn btn-ghost" type="button" @click="openTaskCenter">{{ t('reviewInTasks') }}</button>
          </div>
          <template v-else-if="job">
            <div class="video-job-head">
              <span class="video-job-state" :data-state="job.needsReview ? 'review' : job.status" role="status">{{ jobStatusLabel }}</span>
              <time>{{ formatTime(job.createdAt) }}</time>
            </div>
            <div class="video-job-meta">
              <span>{{ job.width }} × {{ job.height }}</span>
              <span>{{ t('seconds', { seconds: job.duration }) }}</span>
              <span>Seed {{ job.seed }}</span>
              <template v-if="job.execution">
                <span>{{ t('device', { device: job.execution.device }) }}</span>
                <span v-if="job.execution.attention.length">{{ t('jobAttention', { attention: job.execution.attention.join(', ') }) }}</span>
                <span v-if="job.execution.decoder">{{ t('decoder', { decoder: job.execution.decoder }) }}<template v-if="job.execution.dwdDecodeMs !== undefined"> · {{ t('seconds', { seconds: (job.execution.dwdDecodeMs / 1000).toFixed(2) }) }}</template></span>
                <span>{{ t('encoder', { encoder: job.execution.encoder }) }}</span>
              </template>
            </div>
            <StudioMediaPlayer
              v-if="job.status === 'succeeded' && job.resultUrl"
              :key="job.resultUrl"
              class="video-player video-player--queue"
              kind="video"
              :src="job.resultUrl"
              :label="t('videoResult')"
            />
            <TaskMediaDownload v-if="job.status === 'succeeded' && job.resultUrl" class="btn btn-ghost btn-block" :src="job.resultUrl">{{ t('downloadMp4') }}</TaskMediaDownload>
            <template v-if="job.status === 'succeeded' && job.resultUrl && nativeVideo">
              <button v-if="seedVr2Ready" class="btn btn-quiet btn-block" type="button" :disabled="seedVr2Busy || submitting" :aria-busy="seedVr2Busy" @click="runSeedVr2VideoUpscale">
                <ArchiveIcon name="spark" />{{ seedVr2Busy ? t('seedVr2Upscaling') : t('seedVr2Upscale') }}
              </button>
              <RouterLink v-else-if="seedVr2CapsLoaded" class="btn btn-quiet btn-block" :to="{ path: '/control', query: { resource: 'seedvr2-7b-int8' }, hash: '#control-image-resources' }">
                <ArchiveIcon name="download" />{{ t('seedVr2Setup') }}
              </RouterLink>
              <p v-if="seedVr2Error" class="video-inline-message error" role="alert">{{ seedVr2Error }}</p>
              <template v-if="seedVr2ResultUrl">
                <StudioMediaPlayer :key="seedVr2ResultUrl" class="video-player video-player--queue" kind="video" :src="seedVr2ResultUrl" :label="t('seedVr2ResultLabel')" />
                <TaskMediaDownload class="btn btn-ghost btn-block" :src="seedVr2ResultUrl">{{ t('seedVr2Download') }}</TaskMediaDownload>
              </template>
            </template>
            <p v-if="job.needsReview" class="video-inline-message warning" role="status">{{ job.error || t('reviewTask') }}</p>
            <p v-else-if="job.status === 'cancelled'" class="video-install-note">{{ t('stopped') }}</p>
            <p v-else-if="cancelling || job.status === 'cancelling'" class="video-install-note" role="status">{{ cancelling ? t('sendingStop') : t('stopWaiting') }}</p>
            <p v-else-if="job.status === 'queued'" class="video-install-note">{{ t('queuedHint') }}</p>
            <div v-if="!job.needsReview && !cancelling && (job.status === 'queued' || job.status === 'running')" class="video-progress" :data-indeterminate="progressPercent === null || undefined" role="progressbar" :aria-label="t('progress')" :aria-valuenow="progressPercent ?? undefined" :aria-valuetext="progressPercent === null ? jobStatusLabel : undefined" aria-valuemin="0" aria-valuemax="100">
              <i :style="progressPercent === null ? undefined : { '--progress': progressPercent + '%' }"></i>
            </div>
            <p v-if="!job.needsReview && !cancelling && job.status === 'running'" class="video-job-eta">
              <span v-if="progressPercent !== null">{{ progressPercent }}% · </span>{{ t('elapsed', { time: formatSeconds(job.elapsedSeconds) }) }}<span v-if="job.estimatedSeconds">{{ t('estimated', { time: formatSeconds(job.estimatedSeconds) }) }}</span>
            </p>
            <p v-if="progressWarning && !cancelling" class="video-inline-message" :class="progressWarning.level === 'danger' ? 'error' : 'warning'">
              {{ progressWarning.text }}
            </p>
            <div v-if="jobErrorReport" class="video-inline-message error" role="alert">
              <p>{{ jobErrorReport.title }}：{{ jobErrorReport.message }}</p>
              <details v-if="jobErrorReport.details" class="video-error-detail">
                <StudioDisclosureSummary class="video-disclosure-heading">{{ t('technicalDetails') }}</StudioDisclosureSummary>
                <code>{{ jobErrorReport.details }}</code>
              </details>
            </div>
            <button
              v-if="!job.needsReview && (job.status === 'queued' || job.status === 'running' || job.status === 'cancelling')"
              class="btn btn-block" :class="job.status === 'cancelling' ? 'btn-ghost' : 'btn-danger'"
              type="button"
              :aria-disabled="cancelling || jobSelectionPending || selectedJobReading || job.status === 'cancelling' && jobReading || undefined"
              :aria-busy="cancelling || job.status === 'cancelling' && jobReading || undefined"
              @click="handleJobStopClick($event)"
            >{{ cancelling ? t('requestingStop') : job.status === 'cancelling' ? t('checkStop') : t('stopTask') }}</button>
            <button v-if="job.needsReview" class="btn btn-ghost btn-block" type="button" :disabled="jobReading || jobSelectionPending || selectedJobReading" @click="refreshJob">{{ jobReading ? t('readingState') : t('reloadState') }}</button>
            <button class="btn btn-ghost btn-block" type="button" @click="openTaskCenter">{{ job.needsReview ? t('reviewInTasks') : t('viewInTasks') }}</button>
          </template>
          <details v-if="t8State" class="video-advanced">
            <StudioDisclosureSummary class="video-disclosure-heading">{{ t('speedDetails') }}</StudioDisclosureSummary>
            <p class="video-t8-bar" :data-state="t8State.available ? 'fast' : 'slow'">{{ t8State.reason }}</p>
          </details>
        </section>
      </aside>
    </div>

  </article>
</template>

<script setup lang="ts">
import { videoText as t } from '@/i18n/video'
import { computed, nextTick, ref, onDeactivated, watch } from 'vue'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CornerFrame from '@/components/visual/CornerFrame.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
import { prefetchAsyncPanel } from '@/utils/asyncPanelCache'
const { themeStyle } = useDesktopPreferences()
const loadShotListEditor = () => import('@/components/video/ShotListEditor.vue')
function prewarmShots() { prefetchAsyncPanel(loadShotListEditor, 'video:shots') }
import VideoDraftNotice from '@/components/video/VideoDraftNotice.vue'
import VideoEnvironmentDrawer from '@/components/video/VideoEnvironmentDrawer.vue'
import VideoGenerationBar from '@/components/video/VideoGenerationBar.vue'
const loadPromptWorkbench = () => import('@/components/video/VideoPromptWorkbench.vue')
import VideoPromptPreview from '@/components/video/VideoPromptPreview.vue'
import VideoReferenceTools from '@/components/video/VideoReferenceTools.vue'
import VideoReferencePreview from '@/components/video/VideoReferencePreview.vue'
import { MAX_VIDEO_REFERENCES } from '@/components/video/useVideoReferences'
import NativeH3RecipeFields from '@/components/video/NativeH3RecipeFields.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import TaskMediaDownload from '@/components/tasks/TaskMediaDownload.vue'
import { useTaskCenter } from '@/composables/useTaskCenter'
import { localModelIssue } from '@/application/engines/localModelIssue'
import { fetchSeedVr2Capabilities, upscaleVideoJobWithSeedVr2 } from '@/api/videoApi'
import { useVideoWorkspace } from "@/composables/video/useVideoWorkspace"
function openTaskCenter() { useTaskCenter().opened.value = true }
const queuePanel = ref<HTMLElement | null>(null)
const environmentPanel = ref<InstanceType<typeof VideoEnvironmentDrawer> | null>(null)
const environmentTrigger = ref<HTMLButtonElement | null>(null)
const detectButton = ref<HTMLButtonElement | null>(null)
const envDrawerOpen = ref(false)
let environmentReturn: HTMLElement | null = null
async function showEnvironment(event: MouseEvent) {
  environmentReturn = event.currentTarget as HTMLElement
  envDrawerOpen.value = true
  await nextTick()
  environmentPanel.value?.focusPanel()
}
function closeEnvironment() {
  envDrawerOpen.value = false
  const target = environmentReturn?.isConnected ? environmentReturn : environmentTrigger.value
  environmentReturn = null
  target?.focus()
}
function retrySelectedTask() { queuePanel.value?.focus({ preventScroll: true }); void retrySelectedJob() }
type FrameSlot = 'first' | 'last'
const frameInputs: Partial<Record<FrameSlot, HTMLInputElement>> = {}
function setFrameInput(slot: FrameSlot, element: unknown) {
  frameInputs[slot] = element instanceof HTMLInputElement ? element : undefined
}
const referenceInput = ref<HTMLInputElement | null>(null)
const referenceDropZone = ref<HTMLElement | null>(null)
const driverInput = ref<HTMLInputElement | null>(null)
const descriptionInput = ref<HTMLTextAreaElement | null>(null)
const advancedSettings = ref<HTMLDetailsElement | null>(null)
const seedInput = ref<HTMLInputElement | null>(null)
const referenceDragging = ref(false)
const referenceOrderNotice = ref('')
const referenceInsertError = ref('')
onDeactivated(() => { referenceDragging.value = false; environmentReturn = null })

function remapPictureTags(previous: readonly { imageId: string }[]) {
  const order = new Map(referenceImages.value.map((item, index) => [item.imageId, index + 1]))
  prompt.value = prompt.value.replace(/<Picture ([1-9])>/gi, (tag, number: string) => {
    const original = previous[Number(number) - 1]
    if (!original) return tag
    const next = order.get(original.imageId)
    return next === undefined ? '' : `<Picture ${next}>`
  })
}
function focusReferenceUpload(keyboard: boolean, fromCard = false) {
  const input = referenceInput.value, zone = referenceDropZone.value
  if (!input?.isConnected || !zone) return
  if (!input.disabled) input.focus({ preventScroll: true })
  // Target the visible label, not its 1px input. A fast Enter can otherwise
  // leave a smooth focus scroll running toward the removed card.
  if (keyboard) zone.scrollIntoView({ block: fromCard || input.disabled ? 'center' : 'nearest', behavior: 'instant' })
}
async function removeReference(event: MouseEvent, id: string, index: number) {
  const button = event.currentTarget as HTMLButtonElement
  const previous = referenceImages.value
  references.remove(id)
  remapPictureTags(previous)
  referenceOrderNotice.value = t('referenceRemoved', { index: index + 1, count: referenceImages.value.length })
  referenceInsertError.value = ''
  await nextTick()
  if (!button.isConnected && document.activeElement === document.body) focusReferenceUpload(event.detail === 0, true)
}
function moveReference(event: MouseEvent, index: number, by: -1 | 1) {
  const button = event.currentTarget as HTMLButtonElement
  const hadFocus = document.activeElement === button
  const previous = referenceImages.value
  if (submitting.value || !references.move(index, by)) return
  remapPictureTags(previous)
  referenceOrderNotice.value = t('referenceMoved', { index: index + 1, position: index + by + 1 })
  void nextTick(() => {
    if (hadFocus && document.activeElement === document.body) button.focus({ preventScroll: true })
  })
}
function overReferences(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  event.dataTransfer.dropEffect = referenceInputDisabled.value ? 'none' : 'copy'
  referenceDragging.value = !referenceInputDisabled.value
}
function leaveReferences(event: DragEvent) {
  if (event.relatedTarget instanceof Node && referenceDropZone.value?.contains(event.relatedTarget)) return
  referenceDragging.value = false
}
function dropReferences(event: DragEvent) {
  event.preventDefault()
  referenceDragging.value = false
  if (!referenceInputDisabled.value) void references.add(Array.from(event.dataTransfer?.files ?? []))
}
async function insertReference(index: number) {
  const field = descriptionInput.value
  if (!field || submitting.value) return
  const left = prompt.value.slice(0, field.selectionStart)
  const right = prompt.value.slice(field.selectionEnd)
  const before = left && !/\s$/.test(left) ? ' ' : ''
  const after = !right || !/^\s/.test(right) ? ' ' : ''
  const insertion = `${before}<Picture ${index + 1}>${after}`
  const updated = left + insertion + right
  if (updated.length > field.maxLength) {
    referenceInsertError.value = t('insertOverLimit')
    field.focus()
    return
  }
  referenceInsertError.value = ''
  prompt.value = updated
  await nextTick()
  field.focus()
  field.setSelectionRange(left.length + insertion.length, left.length + insertion.length)
}
async function removeFrame(event: MouseEvent, slot: FrameSlot) {
  const button = event.currentTarget as HTMLElement, ownedFocus = document.activeElement === button, mode = selectedMode.value
  if (slot === 'first') clearFirstFrame(); else clearLastFrame()
  await nextTick()
  const input = frameInputs[slot]
  const target = input?.disabled ? input.parentElement : input
  if (ownedFocus && !button.isConnected && document.activeElement === document.body && selectedMode.value === mode && target?.isConnected && target.getClientRects().length) target.focus({ preventScroll: true })
}
const {
chooseModel, changeMode, displayedModel, modelNotice, settingNotice, readyAlternative, blocker,
driverKind, driver, driverBusy, chooseDriver, clearDriver,
nativeVideo,
statusLoading,
loadStatus,
modes,
selectedMode,
t8State,
status,
videoImageUrl,
hasFirstFrame,
hasLastFrame,
clearFirstFrame,
uploadingImage,
handleFrameFile,
lastFrameUrl,
clearLastFrame,
referenceImages, references, appendReference, referencePreview,
prompt,
promptMode,
recipeMode,
promptRecipe,
promptPreviewRequest,
supportsGeneratedAudio,
supportsDialogueAndMusic,
supportsNegative,
aspectOptions,
aspectRatio,
aspectSize,
motion,
motionOptions,
quality,
qualities,
wan, wanResolution,
durationOptions,
duration,
activeModel,
steps, h3DefaultSteps, h3Summary, nativeH3Steps, h3Issue, h3Notice,
videoAttention, chooseAttention,
h3LightVae,
negative,
seedText,
canGenerate,
submitTitle,
submitDescription,
submitVideo,
submitting,
environmentState,
environmentLabel,
statusError,
selectedModelId,
job,
jobStatusLabel,
formatTime,
progressPercent,
formatSeconds,
progressWarning,
jobErrorReport,
cancelling,
cancelJob, cancelOriginalRequest,
reconnectState, reconnectVideo, requestPending,
jobReading, refreshJob,
jobSelectionPending, selectedJobReading, selectedJobError, retrySelectedJob,
} = useVideoWorkspace()
const modeMotionDir = ref<'left' | 'right'>('right')
watch(selectedMode, (next, prev) => {
  const nextIdx = modes.findIndex(m => m.id === next)
  const prevIdx = modes.findIndex(m => m.id === prev)
  if (nextIdx >= 0 && prevIdx >= 0 && nextIdx !== prevIdx) {
    modeMotionDir.value = nextIdx > prevIdx ? 'right' : 'left'
  }
}, { flush: 'sync' })
const videoFrameSlots = computed(() => {
  const slots: Array<{ slot: FrameSlot; label: string; present: boolean; url: string }> = [
    { slot: 'first', label: t('firstFrame'), present: hasFirstFrame.value, url: videoImageUrl.value },
  ]
  if (selectedMode.value === 'first-last-frame') {
    slots.push({ slot: 'last', label: t('lastFrame'), present: hasLastFrame.value, url: lastFrameUrl.value })
  }
  return slots
})
const { active: referenceActive, busy: referenceBusy, error: referenceError } = references
watch(referenceBusy, async busy => {
  const input = referenceInput.value, zone = referenceDropZone.value
  if (!referenceActive.value || !input || !zone) return
  // A disabled file input drops focus. Park it on the visible upload field
  // only while it still owns focus, never over a later edit or route change.
  if (busy) {
    if (document.activeElement === input) zone.focus({ preventScroll: true })
    return
  }
  await nextTick()
  if (document.activeElement === zone) focusReferenceUpload(zone.matches(':focus-visible'))
})
const referenceInputDisabled = computed(() => submitting.value || referenceBusy.value || referenceImages.value.length >= MAX_VIDEO_REFERENCES)
const modelOptions = computed(() => (status.value?.models ?? []).filter(model => model.executable)
  .map(model => ({ value: model.id, label: model.available ? model.label : `${model.label}（${localModelIssue(model.reason)}）` })))
const recoveryLabel = computed(() => {
  switch (blocker.value?.action) {
    case 'environment': return t('openDiagnostics')
    case 'detect': return t('recheck')
    case 'model': return t('switchToModel', { model: readyAlternative.value?.label ?? t('availableModel') })
    case 'first': return t('uploadFirst')
    case 'last': return t('uploadLast')
    case 'reference': return t('addReference')
    case 'driver': return t('chooseFile')
    case 'prompt': return t('fillShot')
    case 'seed': return t('editSeed')
    case 'task-center': return t('openTaskCenter')
    case 'monitor': return t('viewProgress')
    case 'selected-task': return t('reloadTask')
    case 'original': return t('checkRequest')
    case 'recipe': return t('autoRecipe')
    default: return ''
  }
})
function recoverBlocker(event: MouseEvent) {
  switch (blocker.value?.action) {
    case 'environment': void showEnvironment(event); break
    case 'detect': detectButton.value?.focus(); void loadStatus(); break
    case 'model':
      if (readyAlternative.value) chooseModel(readyAlternative.value.id)
      document.getElementById('video-active-model')?.focus()
      break
    case 'first': case 'last': pickFile(frameInputs[blocker.value.action]); break
    case 'reference': pickFile(referenceInput.value); break
    case 'driver': pickFile(driverInput.value); break
    case 'prompt': descriptionInput.value?.focus(); break
    case 'seed':
      if (advancedSettings.value) advancedSettings.value.open = true
      seedInput.value?.focus()
      break
    case 'task-center': openTaskCenter(); break
    case 'monitor': queuePanel.value?.focus(); break
    case 'selected-task': retrySelectedTask(); break
    case 'original': queuePanel.value?.focus(); void reconnectVideo(); break
    case 'recipe':
      chooseAttention('auto'); nativeH3Steps.value = 'auto'
      document.getElementById('video-advanced-summary')?.focus()
      break
  }
}
function pickFile(input?: HTMLInputElement | null) {
  input?.focus()
  input?.click()
}
const wanResolutions = [{ value: 480, label: '480p' }, { value: 720, label: '720p' }]
const aspectSelectOptions = computed(() => aspectOptions.value.map(item => {
  const size = item.id === 'original' ? t('fitOriginal') : aspectSize.value(item.id)
  return { value: item.id, label: `${t(`aspect-${item.id}`)}${size ? ` · ${size}` : ''}` }
}))
const durationSelectOptions = computed(() => durationOptions.value.map(seconds => ({ value: seconds, label: t('seconds', { seconds }) })))
const qualitySelectOptions = computed(() => qualities.value.map(item => ({ value: item.id,
  label: wan.value ? item.id === 'fine' ? t('fine8') : t('fast4') : item.label,
})))
const attentionOptions = computed(() => ([
  { value: 'auto', label: t('autoSelect') },
  { value: 'sdpa', label: 'PyTorch SDPA' },
  { value: 'sage', label: 'SageAttention' },
  { value: 'flash2', label: 'FlashAttention 2' },
  { value: 'h3-sol', label: t('sol') },
  { value: 'h3-sla', label: t('sla') },
  { value: 'h3-fused', label: t('fused') },
] as const).filter(option => option.value === videoAttention.value ||
  (activeModel.value?.attentionModes?.some(mode => mode === option.value) ?? !option.value.startsWith('h3-'))))
function selectAttention(value: string | number) {
  const option = attentionOptions.value.find(item => item.value === value)
  if (option) chooseAttention(option.value)
}
const motionSelectOptions = computed(() => motionOptions.map(item => ({ value: item.id, label: t(`motion-${item.id}`) })))
const advancedSummary = computed(() => {
  const parts: string[] = []
  if (nativeVideo.value) {
    if (h3Summary.value) parts.push(h3Summary.value)
    const activeAtt = attentionOptions.value.find(option => option.value === videoAttention.value)
    if (activeAtt && (!h3Summary.value || videoAttention.value !== 'auto')) parts.push(activeAtt.label.split(' · ')[0] || activeAtt.label)
  } else if (activeModel.value?.id === 'minimax-h3') {
    parts.push(t('steps', { steps: steps.value }))
  }
  parts.push(seedText.value.trim() ? t('fixedSeed') : t('randomSeed'))
  return parts.join(' · ')
})
let jobActiveSince = 0
watch(() => job.value?.status, (status, prev) => {
  const active = status === 'queued' || status === 'running'
  const wasActive = prev === 'queued' || prev === 'running'
  if (active && !wasActive) jobActiveSince = Date.now()
  else if (!active) jobActiveSince = 0
}, { immediate: true })
function handleJobStopClick(event: MouseEvent) {
  if (cancelling.value || jobSelectionPending.value || selectedJobReading.value) return
  if (job.value?.status === 'cancelling') {
    void refreshJob()
    return
  }
  if (jobActiveSince > 0 && suppressAccidentalStop(event.detail, Date.now() - jobActiveSince)) return
  void cancelJob()
}
const seedVr2CapsLoaded = ref(false)
const seedVr2Ready = ref(false)
const seedVr2Busy = ref(false)
const seedVr2Error = ref('')
const seedVr2ResultUrl = ref('')
let seedVr2Abort: AbortController | null = null
watch(() => [job.value?.id, job.value?.status, nativeVideo.value] as const, async ([id, st, isNative], prev) => {
  const prevId = prev?.[0]
  if (id !== prevId) {
    seedVr2Abort?.abort()
    seedVr2Abort = null
    seedVr2Busy.value = false
    seedVr2Error.value = ''
    seedVr2ResultUrl.value = ''
  }
  if (isNative && st === 'succeeded' && !seedVr2CapsLoaded.value) {
    const caps = await fetchSeedVr2Capabilities()
    seedVr2CapsLoaded.value = true
    seedVr2Ready.value = Boolean(caps?.installed && caps?.vaeInstalled)
  }
}, { immediate: true })
onDeactivated(() => { seedVr2Abort?.abort(); seedVr2Abort = null })
async function runSeedVr2VideoUpscale() {
  const current = job.value
  if (!current || seedVr2Busy.value || !seedVr2Ready.value) return
  seedVr2Busy.value = true
  seedVr2Error.value = ''
  seedVr2ResultUrl.value = ''
  const ctrl = new AbortController()
  seedVr2Abort = ctrl
  try {
    const res = await upscaleVideoJobWithSeedVr2(current.id, { scale: 2, windowSize: 1, fps: 24 }, ctrl.signal)
    if (!ctrl.signal.aborted && job.value?.id === current.id) {
      seedVr2ResultUrl.value = res.resultUrl
    }
  } catch (err) {
    if (!ctrl.signal.aborted) {
      seedVr2Error.value = err instanceof Error ? err.message : t('seedVr2Failed')
    }
  } finally {
    if (seedVr2Abort === ctrl) seedVr2Abort = null
    seedVr2Busy.value = false
  }
}
</script>

<style scoped src="@/assets/css/video-studio-view.css"></style>
