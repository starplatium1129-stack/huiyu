<template>
  <section ref="panel" class="inference-setup" aria-labelledby="native-setup-title">
    <div class="setup-hero">
      <div class="setup-intro">
        <span class="setup-mark"><ArchiveIcon name="spark" /></span>
        <div class="setup-intro-copy">
          <div class="setup-title-row">
            <h3 id="native-setup-title" ref="title" tabindex="-1">{{ videoRequested || isVideo ? inferenceSetupPanelText('prepareVideo') : inferenceSetupPanelText('prepareLocal') }}</h3>
            <span class="setup-state-badge" role="status" aria-live="polite"
              :data-state="nativeEnabled ? 'ready' : plan?.supported ? 'available' : 'pending'">
              <span class="setup-state-dot" aria-hidden="true" />
              {{ nativeEnabled ? inferenceSetupPanelText('ready') : plan?.supported ? inferenceSetupPanelText('prepareNow') : inferenceSetupPanelText('needsSetup') }}
            </span>
          </div>
          <p v-if="hardwareFitCopy && !videoRequested && !workspacePending" class="setup-hero-sub">{{ hardwareFitCopy }}</p>
          <p v-else-if="plan && !workspacePending" class="setup-hero-sub">{{ deviceName }}</p>
        </div>
      </div>
      <div class="setup-hero-actions">
        <button v-if="plan && !workspacePending && (plan.supported || extensionNeeded)" class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="recheck">
          <ArchiveIcon name="refresh" />
          {{ extensionNeeded ? inferenceSetupPanelText('checkRepair') : inferenceSetupPanelText('recheck') }}
        </button>
      </div>
    </div>

    <ol v-if="!nativeEnabled" class="setup-route" :aria-label="inferenceSetupPanelText('setupSteps')">
      <li :aria-current="!workspacePending && !pendingRestart && !nativeEnabled ? 'step' : undefined"><span>1</span>{{ inferenceSetupPanelText('prepareModels') }}</li>
      <li :aria-current="pendingRestart || workspacePending ? 'step' : undefined"><span>2</span>{{ inferenceSetupPanelText('enableEngine') }}</li>
      <li :aria-current="nativeEnabled ? 'step' : undefined"><span>3</span>{{ isVideo || videoRequested ? inferenceSetupPanelText('openVideo') : inferenceSetupPanelText('openStudio') }}</li>
    </ol>

    <p v-if="workspaceError" class="setup-error" role="alert">{{ workspaceError }}</p>
    <div v-if="workspacePending" class="setup-status" role="status"><ArchiveIcon name="info" /><div><strong>{{ inferenceSetupPanelText('locationChanged') }}</strong><p>{{ inferenceSetupPanelText('restartLocation') }}</p></div></div>

    <div class="setup-bento-pair" :data-single="workspacePending || !plan">
      <div class="setup-bento-card setup-location">
        <div class="setup-card-top">
          <span class="setup-label"><ArchiveIcon name="folder" />{{ inferenceSetupPanelText('location') }}</span>
          <span v-if="!workspacePending && plan?.freeBytes !== null && plan?.freeBytes !== undefined" class="setup-free-pill">{{ inferenceSetupPanelText('available', { value: formatSetupBytes(plan.freeBytes) }) }}</span>
        </div>
        <div class="setup-location-row">
          <code class="setup-path-code">{{ displayWorkspacePath }}</code>
          <div v-if="desktop" class="setup-location-actions">
            <button ref="workspaceButton" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="openWorkspace">{{ inferenceSetupPanelText('changeLocation') }}</button>
            <button v-if="plan && !workspacePending" class="btn btn-quiet btn-sm" type="button" @click="openFolder">{{ inferenceSetupPanelText('openFolder') }}</button>
          </div>
        </div>
        <small v-if="workspaceOnCDrive && !nativeEnabled && setupRequiredBytes > 0" class="setup-warn-note">{{ inferenceSetupPanelText('systemDrive', { value: formatSetupBytes(setupRequiredBytes) }) }}</small>
      </div>

      <div v-if="!workspacePending && plan" class="setup-bento-card setup-model-choice">
        <div class="setup-card-top">
          <label for="native-model-download" class="setup-label">{{ modelLabel }}</label>
          <span v-if="modelVramRecommendation" class="setup-free-pill">{{ inferenceSetupPanelText('vramTierTag', { gb: modelVramRecommendation }) }}</span>
        </div>
        <div v-if="showModelModes" class="studio-segments studio-segments--compact setup-model-modes" role="group" :aria-label="inferenceSetupPanelText('runtimeMode')">
          <AnimatedSelection />
          <button type="button" :aria-pressed="zeroPythonMode" :disabled="locked" @click="selectModelMode(true)">{{ inferenceSetupPanelText('nativeMode') }}</button>
          <button type="button" :aria-pressed="!zeroPythonMode" :disabled="locked" @click="selectModelMode(false)">{{ inferenceSetupPanelText('pythonMode') }}</button>
        </div>
        <StudioSelect id="native-model-download" :model-value="modelId" :label="modelLabel" :options="modelOptions" :disabled="locked" @update:model-value="chooseModel" />
        <small v-if="showModelModes && !zeroPythonMode">{{ inferenceSetupPanelText('extensionUse') }}</small>
        <small v-else-if="plan.supported && selectedModel?.zeroPython">{{ inferenceSetupPanelText('runtimeSummary', { value: modelId === 'anima-base-v1.0-sdcpp' ? inferenceSetupPanelText('recommended') : '', value2: plan.runtime.installed ? inferenceSetupPanelText('runtimeReady') : inferenceSetupPanelText('runtimeDownload', { value: formatSetupBytes(plan.runtime.downloadBytes) }) }) }}</small>
        <small v-if="selectedModel?.reusesExistingWeights && !selectedModel.installed" role="status">{{ zeroPythonMode
          ? inferenceSetupPanelText('reuseZeroCopy')
          : inferenceSetupPanelText('reuseWeights') }}</small>
        <div v-if="selectedModel?.zeroPython && (!plan.runtime.installed || sdCppCore?.acceleration?.installed === false)" class="setup-actions">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!canInstallSdCppCore" :aria-describedby="coreConsentId" @click="requestInstallSdCppCore">
            {{ plan.runtime.installed && sdCppCore?.acceleration ? inferenceSetupPanelText('architecturePack', { architecture: sdCppCore.acceleration.architecture }) : sdCppCore?.outdated ? inferenceSetupPanelText('updateCore') : inferenceSetupPanelText('prepareCore') }}
          </button>
          <small :id="coreConsentId">{{ inferenceSetupPanelText('downloadConsent') }}<a v-if="runtimeLicense" :href="runtimeLicense" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('coreLicense') }}</a><span v-else>{{ inferenceSetupPanelText('coreLicense') }}</span>。</small>
        </div>
      </div>
    </div>

    <template v-if="!workspacePending && plan">
      <div v-if="!nativeEnabled" class="setup-status" :data-state="plan.supported ? 'available' : 'unavailable'" role="status">
        <ArchiveIcon :name="plan.supported ? 'success' : 'info'" />
        <div><strong>{{ plan.supported ? inferenceSetupPanelText('autoSetup') : unavailableTitle }}</strong><p>{{ deviceName }}</p><p v-if="!plan.supported && !extensionNeeded">{{ unavailableHint }}</p></div>
      </div>
      <div v-if="extensionNeeded && plan.pythonExtension" class="setup-status">
        <ArchiveIcon name="download" />
        <div>
          <p>{{ plan.pythonExtension.state === 'invalid' ? inferenceSetupPanelText('invalidExtension') : plan.pythonExtension.versionMismatch ? inferenceSetupPanelText('otherExtension') : inferenceSetupPanelText('extensionHint') }}</p>
          <code>{{ plan.pythonExtension.directory }}</code>
        </div>
        <a class="btn btn-quiet btn-sm" :href="plan.pythonExtension.downloadUrl" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('downloadExtension', { version: plan.pythonExtension.version }) }}</a>
      </div>
      <template v-if="selectedModel && (plan.supported || videoDownloadOnly && !selectedModel.installed) && !nativeEnabled && !pendingRestart">
        <p v-if="selectedModel.preparation === 'moss-checkpoint' && !selectedModel.installed && !running" class="setup-hint">{{ inferenceSetupPanelText('authorHint') }}</p>
        <details v-if="selectedModel.checkpointFilename && !selectedModel.installed && !running" class="setup-details" :open="!selectedModel.checkpointOptional">
          <StudioDisclosureSummary>{{ inferenceSetupPanelText('useDownloaded', { value: selectedModel.checkpointOptional ? inferenceSetupPanelText('optional') : '' }) }}</StudioDisclosureSummary>
          <div class="setup-field" data-disclosure-content>
          <label for="author-checkpoint-path">{{ inferenceSetupPanelText('authorWeights', { value: selectedModel.checkpointOptional ? inferenceSetupPanelText('optional') : '' }) }}</label>
          <input id="author-checkpoint-path" v-model="checkpointPath" class="input" :disabled="locked" :placeholder="inferenceSetupPanelText('checkpointExample', { checkpointFilename: selectedModel.checkpointFilename })" spellcheck="false" aria-describedby="author-checkpoint-hint" />
          <small id="author-checkpoint-hint"><a :href="selectedModel.sourceUrl" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('authorPage') }}</a> · {{ selectedModel.checkpointFilename }}</small>
          </div>
        </details>
        <div class="setup-model">
          <div class="setup-model-copy"><ArchiveIcon name="model" /><div><span class="setup-label">{{ modelLabel }}</span><strong>{{ modelName }}</strong><small>{{ modelPreparationLabel }}</small></div></div>
          <div class="setup-budget"><span>{{ inferenceSetupPanelText('maxDownload') }}<strong>{{ formatSetupBytes(videoDownloadOnly ? selectedModel.downloadBytes : downloadBytes) }}</strong></span><span>{{ inferenceSetupPanelText('spaceRequired') }}<strong>{{ formatSetupBytes(videoDownloadOnly ? modelRequiredBytes : setupRequiredBytes) }}</strong></span></div>
          <small v-if="selectedModel.family === 'anima' && !selectedModel.installed" class="setup-hint">
            {{ plan.models.some(model => model.family === 'anima' && model.installed)
              ? inferenceSetupPanelText('animaSharedReady')
              : inferenceSetupPanelText('animaShared') }}
          </small>
          <meter
            v-if="plan.freeBytes != null && plan.freeBytes > 0"
            class="setup-space-meter"
            :data-tone="!(videoDownloadOnly ? modelSpaceEnough : setupSpaceEnough) ? 'danger' : ((videoDownloadOnly ? modelRequiredBytes : setupRequiredBytes) / plan.freeBytes) > 0.75 ? 'warning' : 'ok'"
            min="0"
            :max="plan.freeBytes"
            :value="Math.min(videoDownloadOnly ? modelRequiredBytes : setupRequiredBytes, plan.freeBytes)"
            :aria-label="inferenceSetupPanelText('spaceSummary', { value: formatSetupBytes(videoDownloadOnly ? modelRequiredBytes : setupRequiredBytes), value2: formatSetupBytes(plan.freeBytes) })"
          />
        </div>
        <p v-if="!(videoDownloadOnly ? modelSpaceEnough : setupSpaceEnough)" class="setup-error" role="status">{{ inferenceSetupPanelText('spaceInsufficient') }}</p>
        <div v-if="selectedModel.requiresAccess && !selectedModel.installed && !running" class="setup-field">
          <label for="native-hf-token">{{ inferenceSetupPanelText('hfToken') }}</label>
          <input id="native-hf-token" v-model="hfToken" class="input" type="password" :disabled="locked" autocomplete="off" spellcheck="false" maxlength="512" aria-describedby="native-hf-token-hint" />
          <small id="native-hf-token-hint">{{ inferenceSetupPanelText('licenseAt') }}<a :href="selectedModel.sourceUrl" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('modelPage') }}</a>{{ inferenceSetupPanelText('tokenUsage') }}</small>
        </div>
        <p v-if="!running && selectedModel.zeroPython && !videoDownloadOnly" :id="modelConsentId" class="setup-hint">{{ inferenceSetupPanelText('enableConsent') }}<a :href="selectedModel.licenseUrl" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('modelLicense') }}</a><template v-if="!plan.runtime.installed && runtimeLicense">{{ inferenceSetupPanelText('and') }}<a :href="runtimeLicense" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('coreLicense') }}</a></template>。
        </p>
        <label v-else-if="!running" class="setup-consent"><input v-model="reviewed" type="checkbox" :disabled="locked || !currentPlan" /><span>{{ selectedModel.localVideoImport ? inferenceSetupPanelText('importConsent') : videoDownloadOnly ? inferenceSetupPanelText('modelConsent') : inferenceSetupPanelText('installConsent') }}<a :href="selectedModel.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="inferenceSetupPanelText('selectedLicense')">{{ inferenceSetupPanelText('modelLicense') }}</a></span></label>
        <small v-if="!running" class="setup-hint">{{ inferenceSetupPanelText('existingKept', { license: selectedModel.license }) }}</small>
      </template>
      <p v-if="selectedModel?.localWeights" role="status">{{ inferenceSetupPanelText('detectedLocal') }}</p>
      <p v-if="videoDownloadOnly && selectedModel?.installed" role="status">{{ inferenceSetupPanelText('videoPaths') }}<code>{{ plan.paths.modelsRoot }}</code></p>
      <p v-if="isVideo" class="setup-hint">{{ inferenceSetupPanelText('ffmpeg') }}<code>HUIYU_NATIVE_FFMPEG</code></p>
      <p v-if="isVideo && plan.supported && !plan.workspaceMatches" class="setup-hint">{{ plan.runtime.zeroPython ? inferenceSetupPanelText('isolatedNative') : inferenceSetupPanelText('sharedPython') }}</p>
      <p v-if="pendingRestart" role="status">{{ inferenceSetupPanelText('restartReady') }}</p>
    </template>
    <p v-else-if="!workspacePending" role="status">{{ checking ? inferenceSetupPanelText('checkingDevice') : inferenceSetupPanelText('configUnavailable') }}</p>
    <SetupTransferProgress v-if="running && !coreProgressShown" :title="operationTitle" :phase="operationPhase"
      :scope="operationPhase === 'converting' ? 'conversion' : 'manifest'"
      :received="operationPhase === 'converting' ? operation?.workDone : operation?.downloadedBytes"
      :total="operationPhase === 'converting' ? operation?.workTotal : operation?.totalBytes" :current-file="operation?.currentFile"
      :message="operation?.message">
      <small v-if="operation?.cancelAllowed === false">{{ operation.phase === 'activating' ? inferenceSetupPanelText('activating') : inferenceSetupPanelText('installer') }}</small>
    </SetupTransferProgress>
    <p v-if="error" class="setup-error" role="alert">{{ error }}</p>
    <p v-else-if="message && !running && !pendingRestart && !nativeEnabled" role="status">{{ message }}</p>
    <div ref="actions" class="setup-primary" tabindex="-1" role="group" :aria-label="inferenceSetupPanelText('engineActions')">
      <RouterLink v-if="nativeEnabled && selectedModel?.family === 'video' && !locked" class="btn btn-primary" :to="videoDestination"><ArchiveIcon name="spark" />{{ inferenceSetupPanelText('openVideo') }}</RouterLink>
      <RouterLink v-else-if="nativeEnabled && selectedModel && selectedModel.family !== 'video' && !locked" class="btn btn-primary" :to="firstDrawingRoute(modelId, selectedModel.family)"><ArchiveIcon name="spark" />{{ selectedModel.family === 'keyframe' ? inferenceSetupPanelText('openVideo') : inferenceSetupPanelText('firstImage') }}</RouterLink>
      <button v-else-if="desktop?.restartForSetup && (workspacePending || pendingRestart)" class="btn btn-primary" type="button" :disabled="locked" :aria-busy="restarting" @click="restart">{{ restarting ? inferenceSetupPanelText('restarting') : inferenceSetupPanelText('restartContinue') }}</button>
      <button v-else-if="plan?.supported && !workspacePending && !pendingRestart" class="btn btn-primary" type="button" :disabled="!canSetup" :aria-describedby="setupBlockerReason ? setupBlockerId : selectedModel?.zeroPython && !running ? modelConsentId : undefined" @click="requestPrepareEngine"><ArchiveIcon name="download" />{{ prepareLabel }}</button>
      <button v-else-if="videoDownloadOnly && !workspacePending && !selectedModel?.installed" class="btn btn-primary" type="button" :disabled="!canDownload" @click="requestDownloadModel"><ArchiveIcon name="download" />{{ selectedModel?.localVideoImport ? inferenceSetupPanelText('importVideo') : inferenceSetupPanelText('downloadVideoOnly') }}</button>
      <button v-else class="btn btn-primary" type="button" :disabled="locked" @click="recheck">{{ checking ? inferenceSetupPanelText('checking') : inferenceSetupPanelText('recheck') }}</button>
      <button v-if="running && !coreProgressShown" class="btn btn-quiet" type="button" :disabled="!canCancel" @click="cancel">{{ cancelling ? inferenceSetupPanelText('cancelling') : inferenceSetupPanelText('cancelSetup') }}</button>
      <template v-if="!running && !workspacePending && !nativeEnabled">
        <RouterLink v-if="!isVideo" class="btn btn-quiet" to="/control#control-remote">{{ inferenceSetupPanelText('connectOther') }}</RouterLink>
        <RouterLink v-if="plan && !plan.supported" class="btn btn-quiet" to="/control#control-comfy">{{ inferenceSetupPanelText('useComfy') }}</RouterLink>
      </template>
    </div>
    <p v-if="setupBlockerReason" :id="setupBlockerId" class="setup-hint" role="status">{{ setupBlockerReason }}</p>
    <div v-if="(plan && !workspacePending) || !videoDownloadOnly" class="setup-sub-group">
    <details v-if="plan && !workspacePending && !isVideo" id="control-image-resources" class="setup-details" :open="typeof route.query.resource === 'string' || route.hash === '#control-image-resources'">
      <StudioDisclosureSummary><span>{{ inferenceSetupPanelText('resources') }}</span><small class="setup-disclosure-hint">{{ inferenceSetupPanelText('resourceTypes') }}</small></StudioDisclosureSummary>
      <div class="setup-detail-content setup-resource-grid" data-disclosure-content>
        <div class="setup-card setup-resource-picker">
          <div class="setup-field">
            <div class="setup-card-heading">
              <label for="native-resource">{{ inferenceSetupPanelText('chooseResource') }}</label>
              <span v-if="selectedResource" class="setup-chip" :data-ready="selectedResource.present">{{ selectedResource.present ? inferenceSetupPanelText('filesReady') : inferenceSetupPanelText('needsSetup') }}</span>
            </div>
            <StudioSelect id="native-resource" v-model="resourceId" :label="inferenceSetupPanelText('resources')" :options="resourceOptions" :disabled="locked" />
          </div>
          <details v-if="selectedResource" class="setup-extra">
            <StudioDisclosureSummary>{{ inferenceSetupPanelText('resourcePaths') }}</StudioDisclosureSummary>
            <div class="setup-resource-info" data-disclosure-content>
              <p>{{ selectedResource.description }}</p>
              <code class="setup-resource-path">{{ selectedResource.path }}</code>
            </div>
          </details>
        </div>
        <div v-if="selectedResource" class="setup-card setup-resource-prep">
          <dl class="setup-resource-stats">
            <div v-if="!selectedResource.present"><dt>{{ inferenceSetupPanelText('pendingDownload') }}</dt><dd>{{ formatSetupBytes(selectedResource.downloadBytes) }} <small v-if="selectedResource.ortPending">{{ inferenceSetupPanelText('onnx') }}</small></dd></div>
            <div><dt>{{ inferenceSetupPanelText('spaceRequired') }}</dt><dd>{{ formatSetupBytes(selectedResource.requiredBytes) }}</dd></div>
            <div v-if="selectedResource.freeBytes !== null"><dt>{{ inferenceSetupPanelText('localAvailable') }}</dt><dd>{{ formatSetupBytes(selectedResource.freeBytes) }}</dd></div>
          </dl>
          <div class="setup-resource-controls">
            <label class="setup-consent"><input v-model="resourceReviewed" type="checkbox" :disabled="locked" /><span>{{ inferenceSetupPanelText('agree') }}<a :href="selectedResource.sourceUrl" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('source') }}</a>{{ inferenceSetupPanelText('and') }}<a :href="selectedResource.licenseUrl" target="_blank" rel="noopener noreferrer">{{ inferenceSetupPanelText('license') }}</a></span></label>
            <button class="btn btn-primary btn-sm" type="button" :disabled="!canDownloadResource" @click="requestDownloadResource">{{ selectedResource.present ? inferenceSetupPanelText('verifyComplete') : inferenceSetupPanelText('prepareNow') }}</button>
          </div>
          <p v-if="selectedResource.prepareError" class="setup-error" role="status">{{ selectedResource.prepareError }}</p>
          <p v-else-if="selectedResource.freeBytes !== null && selectedResource.freeBytes < selectedResource.requiredBytes" class="setup-error" role="status">{{ inferenceSetupPanelText('notEnoughSpace') }}</p>
          <small v-else>{{ inferenceSetupPanelText('resumeDownloads') }}</small>
        </div>
        <RouterLink class="btn btn-quiet btn-sm" :to="{ path: '/control', hash: '#control-interrogate' }">{{ inferenceSetupPanelText('pixai') }}</RouterLink>
        <div v-if="selectedResource?.directory === 'loras' && configured.lorasRoot !== plan.paths.lorasRoot" class="setup-resource-notice">
          <p>{{ inferenceSetupPanelText('otherLoraDir') }}</p>
          <button class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="fillResourcePaths">{{ inferenceSetupPanelText('useNativeLora') }}</button>
        </div>
        <p v-if="operation?.kind === 'download-native-resource' && !running && message" class="setup-resource-notice" role="status">{{ message }}</p>
      </div>
    </details>
    <details v-if="plan && !workspacePending" class="setup-details">
      <StudioDisclosureSummary>{{ inferenceSetupPanelText('deviceDownload') }}</StudioDisclosureSummary>
      <div class="setup-detail-content" data-disclosure-content>
        <div class="setup-detail-grid">
          <section class="setup-card">
            <h4>{{ inferenceSetupPanelText('requirements') }}</h4>
            <dl class="setup-device-facts">
              <div><dt>{{ inferenceSetupPanelText('systemGpu') }}</dt><dd>{{ runtimeHardwareRequirement }}</dd></div>
              <div><dt>{{ inferenceSetupPanelText('ram') }}</dt><dd>{{ plan.hardware.ramBytes === null ? inferenceSetupPanelText('unknown') : formatSetupBytes(plan.hardware.ramBytes) }}</dd></div>
            </dl>
            <ul v-if="plan.reasons.length || plan.warnings?.length" class="setup-device-notes">
              <li v-for="reason in plan.reasons" :key="reason">{{ reason }}</li>
              <li v-for="warning in plan.warnings" :key="warning">{{ warning }}</li>
            </ul>
          </section>
          <section class="setup-card">
            <h4>{{ inferenceSetupPanelText('downloads') }}</h4>
            <div class="setup-package">
              <strong>{{ plan.runtime.zeroPython ? inferenceSetupPanelText('nativeCore') : inferenceSetupPanelText('pythonRuntime') }}</strong>
              <span class="setup-chip" :data-ready="plan.runtime.installed">{{ plan.runtime.installed ? inferenceSetupPanelText('ready') : formatSetupBytes(plan.runtime.downloadBytes) }}</span>
              <small>{{ plan.runtime.label.replace(/^零 Python 原生核心 · /, '') }}</small>
            </div>
            <div v-if="selectedModel" class="setup-package">
              <strong>{{ modelName }}</strong>
              <span class="setup-chip" :data-ready="selectedModel.installed">{{ selectedModel.installed ? inferenceSetupPanelText('ready') : formatSetupBytes(selectedModel.downloadBytes) }}</span>
              <small>{{ selectedModel.zeroPython ? inferenceSetupPanelText('gguf') : inferenceSetupPanelText('transformer') }}</small>
            </div>
            <small v-if="!plan.supported && !videoDownloadOnly">{{ inferenceSetupPanelText('initialSize', { value: formatSetupBytes(downloadBytes), value2: formatSetupBytes(setupRequiredBytes) }) }}</small>
            <small v-if="plan.runtime.recoveryReady">{{ inferenceSetupPanelText('candidateReady') }}</small>
          </section>
        </div>
        <details class="setup-extra setup-technical-details">
          <StudioDisclosureSummary>{{ inferenceSetupPanelText('sourcesPaths') }}</StudioDisclosureSummary>
          <div class="setup-detail-grid" data-disclosure-content>
            <section class="setup-card">
              <h4>{{ inferenceSetupPanelText('sourcesLicenses') }}</h4>
              <ul class="setup-sources">
                <li v-for="source in plan.runtime.sources" :key="source.url">
                  <a :href="source.url" target="_blank" rel="noopener noreferrer" :aria-label="inferenceSetupPanelText('openSource', { label: source.label })">{{ sourceName(source.label) }}</a>
                  <a :href="source.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="inferenceSetupPanelText('openLicense', { label: source.label })">{{ inferenceSetupPanelText('license') }}</a>
                </li>
                <li v-if="selectedModel"><a :href="selectedModel.sourceUrl" target="_blank" rel="noopener noreferrer" :aria-label="inferenceSetupPanelText('openModelSource')">{{ inferenceSetupPanelText('modelSource') }}</a><a :href="selectedModel.licenseUrl" target="_blank" rel="noopener noreferrer" :aria-label="inferenceSetupPanelText('openModelLicense')">{{ inferenceSetupPanelText('license') }}</a></li>
              </ul>
              <small v-if="selectedModel">{{ inferenceSetupPanelText('modelVersion') }}<code>{{ selectedModel.revision }}</code></small>
              <small>{{ inferenceSetupPanelText('checksum') }}</small>
            </section>
            <section class="setup-card">
              <h4>{{ inferenceSetupPanelText('location') }}</h4>
              <dl class="setup-paths"><template v-for="item in resourcePaths" :key="item.label"><dt>{{ item.label }}</dt><dd><code>{{ item.value }}</code></dd></template></dl>
            </section>
          </div>
        </details>
      </div>
    </details>
    <details v-if="!videoDownloadOnly" class="setup-details">
      <StudioDisclosureSummary><span>{{ isVideo ? inferenceSetupPanelText('separateSetup') : inferenceSetupPanelText('offlineImport') }}</span></StudioDisclosureSummary>
      <div class="setup-detail-content" data-disclosure-content>
        <section v-if="plan && !workspacePending"><h4>{{ inferenceSetupPanelText('individual') }}</h4><label class="setup-consent"><input v-model="reviewed" type="checkbox" :disabled="locked || !plan.supported" /><span>{{ inferenceSetupPanelText('manifestTerms') }}</span></label><div class="setup-actions"><button class="btn btn-ghost btn-sm" type="button" :disabled="!canInstall" @click="installRuntime">{{ inferenceSetupPanelText('runtimeOnly') }}</button><button class="btn btn-ghost btn-sm" type="button" :disabled="!canDownload" @click="downloadModel">{{ inferenceSetupPanelText('modelOnly') }}</button><button class="btn btn-ghost btn-sm" type="button" :disabled="!canActivate || nativeEnabled" @click="activate">{{ inferenceSetupPanelText('engineOnly') }}</button></div></section>
        <section v-if="!isVideo"><h4>{{ inferenceSetupPanelText('offlineRuntime') }}</h4><div class="setup-fields"><div class="setup-field"><label for="native-base-python">{{ inferenceSetupPanelText('pythonFile') }}</label><input id="native-base-python" class="input" v-model="basePython" :disabled="locked" type="text" spellcheck="false" autocomplete="off" /></div><div class="setup-field"><label for="native-wheelhouse">{{ inferenceSetupPanelText('wheelhouse') }}</label><input id="native-wheelhouse" class="input" v-model="wheelhouse" :disabled="locked" type="text" spellcheck="false" autocomplete="off" /></div></div><label class="setup-consent"><input v-model="runtimeReviewed" type="checkbox" :disabled="locked" />{{ inferenceSetupPanelText('offlineTrust') }}</label><div class="setup-actions"><button class="btn btn-ghost btn-sm" type="button" :disabled="!canPrepare" @click="prepare">{{ inferenceSetupPanelText('prepareOffline') }}</button><button v-if="preparedPaths" class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="fillSettings">{{ inferenceSetupPanelText('fillAdvanced') }}</button></div></section>
        <section v-if="!isVideo"><h4>{{ inferenceSetupPanelText('existingModel') }}</h4><div class="setup-fields"><div class="setup-field"><label for="native-import-model">{{ inferenceSetupPanelText('modelVariant') }}</label><StudioSelect id="native-import-model" v-model="importModelId" :label="inferenceSetupPanelText('modelVariant')" :options="inferenceImportModels" :disabled="locked" /></div><div class="setup-field"><label for="native-import-source">{{ inferenceSetupPanelText('sourceDir') }}</label><input id="native-import-source" class="input" v-model="sourceDir" :disabled="locked" type="text" spellcheck="false" autocomplete="off" /></div></div><button class="btn btn-ghost btn-sm" type="button" :disabled="!canInspect" @click="inspect">{{ inspecting ? inferenceSetupPanelText('checking') : inferenceSetupPanelText('importPlan') }}</button><div v-if="inspection" class="setup-import"><dl class="setup-paths"><dt>{{ inferenceSetupPanelText('source') }}</dt><dd><code>{{ inspection.sourceDir }}</code></dd><dt>{{ inferenceSetupPanelText('destination') }}</dt><dd><code>{{ inspection.targetDir }}</code></dd><dt>{{ inferenceSetupPanelText('size') }}</dt><dd>{{ inferenceSetupPanelText('fileSummary', { fileCount: inspection.fileCount, value: formatSetupBytes(inspection.totalBytes) }) }}</dd></dl><label class="setup-consent"><input v-model="importReviewed" type="checkbox" :disabled="locked" />{{ inferenceSetupPanelText('importTerms') }}</label><button class="btn btn-ghost btn-sm" type="button" :disabled="!canImport" @click="importModel">{{ inferenceSetupPanelText('importModel') }}</button></div></section>
      </div>
    </details>
    </div>
    <CompanionWorkspaceSettings v-if="desktop" :open="workspaceOpen" v-model="workspaceDraft" :saving="workspaceSaving" :error="workspaceError" :return-focus-el="workspaceButton" @close="closeWorkspace" @save="saveWorkspace" />
    <SystemDriveDownloadModal
      v-if="desktop"
      v-model:open="systemDriveDialogOpen"
      :workspace-path="workspaceDraft || plan?.workspacePath || ''"
      @switch-workspace="onSwitchWorkspaceFromModal"
      @continue="onContinueOnSystemDrive"
    />
  </section>
</template>

<script setup lang="ts">
import { inferenceSetupPanelText } from '@/i18n/inferenceSetupPanel'

import { engineSpec } from '../../types/engine-manifest.mts'
import { computed, nextTick, onBeforeUpdate, onUpdated, ref, useId, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { animaUpscaleResourceId } from '@/config/animaHires'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SetupTransferProgress from '@/components/control/SetupTransferProgress.vue'
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import {
  setupTransferPhase, formatSetupBytes, isDefaultSystemAiWorkspace, videoReturnLocation, firstDrawingRoute,
} from '@/utils/localSetupPreparation'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import CompanionWorkspaceSettings from './CompanionWorkspaceSettings.vue'
import type { useInferenceSetup } from '@/composables/control/useInferenceSetup'
import { inferenceImportModels, type PreparedInferencePaths } from '@/api/inferenceSetupApi'
import type { InferenceSettings } from '@/types/generation'
const props = defineProps<{ configured: InferenceSettings; setup: ReturnType<typeof useInferenceSetup>; coreProgressAtTop: boolean }>()
const emit = defineEmits<{ prepared: [paths: PreparedInferencePaths] }>()
const route = useRoute()
const videoRequested = computed(() => route.query.videoSetup === '1')
const modelLabel = computed(() => videoRequested.value ? inferenceSetupPanelText('videoModel') : inferenceSetupPanelText('localModel'))
const { resourceId, resourceReviewed, selectedResource, canDownloadResource, downloadResource, checkpointPath, hfToken, selectModel, selectModelMode, desktop, plan, selectedModel, currentPlan, nativeEnabled, reviewed, setupRequiredBytes, setupSpaceEnough, modelRequiredBytes, modelSpaceEnough, canSetup, canInstall, canDownload, canActivate,
  basePython, wheelhouse, runtimeReviewed, modelId, importModelId, sourceDir, importReviewed, inspection, inspecting, preparedPaths,
  operation, busy, checking, activating, restarting, locked, canPrepare, canInspect, canImport, canCancel, message, error, cancelling, sdCppCore, coreOperation, canInstallSdCppCore, installSdCppCore,
  workspaceOpen, workspaceDraft, workspaceSaving, workspacePending, workspaceButton, workspaceError,
  recheck, prepareEngine, installRuntime, downloadModel, activate, prepare, inspect, importModel, cancel,
  openWorkspace, closeWorkspace, saveWorkspace, openFolder, restart } = props.setup
const workspaceOnCDrive = computed(() => /^c:[\\/]/i.test((workspaceDraft.value || plan.value?.workspacePath || '').replace(/^\\\\\?\\/, '').trim()))
const displayWorkspacePath = computed(() => {
  const raw = workspaceDraft.value || plan.value?.workspacePath || ''
  return raw ? raw.replace(/^\\\\\?\\/, '') : inferenceSetupPanelText('reading')
})
const systemDriveDialogOpen = ref(false)
const systemDriveConfirmedPath = ref('')
const pendingSystemDriveAction = ref<'prepare' | 'download' | 'core' | 'resource' | null>(null)
function shouldWarnSystemDrive(needsDownload: boolean): boolean {
  const path = (workspaceDraft.value || plan.value?.workspacePath || '').trim()
  return Boolean(desktop && needsDownload && isDefaultSystemAiWorkspace(path) && systemDriveConfirmedPath.value !== path)
}
function requestPrepareEngine() {
  if (shouldWarnSystemDrive(downloadBytes.value > 0)) {
    pendingSystemDriveAction.value = 'prepare'
    systemDriveDialogOpen.value = true
    return
  }
  void prepareEngine()
}
function requestDownloadModel() {
  if (shouldWarnSystemDrive((selectedModel.value?.downloadBytes ?? 0) > 0)) {
    pendingSystemDriveAction.value = 'download'
    systemDriveDialogOpen.value = true
    return
  }
  void downloadModel()
}
function requestInstallSdCppCore() {
  if (shouldWarnSystemDrive(true)) {
    pendingSystemDriveAction.value = 'core'
    systemDriveDialogOpen.value = true
    return
  }
  void installSdCppCore()
}
function requestDownloadResource() {
  if (shouldWarnSystemDrive((selectedResource.value?.downloadBytes ?? 0) > 0)) {
    pendingSystemDriveAction.value = 'resource'
    systemDriveDialogOpen.value = true
    return
  }
  void downloadResource()
}
function onSwitchWorkspaceFromModal() {
  pendingSystemDriveAction.value = null
  void openWorkspace()
}
function onContinueOnSystemDrive() {
  systemDriveConfirmedPath.value = (workspaceDraft.value || plan.value?.workspacePath || '').trim()
  const action = pendingSystemDriveAction.value
  pendingSystemDriveAction.value = null
  if (action === 'prepare') void prepareEngine()
  else if (action === 'download') void downloadModel()
  else if (action === 'core') void installSdCppCore()
  else if (action === 'resource') void downloadResource()
}
const setupBlockerId = useId(), coreConsentId = useId(), modelConsentId = useId()
const runtimeLicense = computed(() => plan.value?.runtime.sources.find(source => source.licenseUrl)?.licenseUrl)
const coreProgressShown = computed(() => props.coreProgressAtTop && !!coreOperation.value)
const setupBlockerReason = computed(() => {
  if (!plan.value?.supported || workspacePending.value || pendingRestart.value || nativeEnabled.value || canSetup.value || running.value) return ''
  if (locked.value) return inferenceSetupPanelText('otherOperation')
  if (selectedModel.value?.requiresAccess && !selectedModel.value?.installed && !hfToken.value.trim()) return inferenceSetupPanelText('tokenNeeded')
  if (!(videoDownloadOnly.value ? modelSpaceEnough.value : setupSpaceEnough.value)) return inferenceSetupPanelText('diskFull')
  if (!reviewed.value && !selectedModel.value?.zeroPython) return inferenceSetupPanelText('termsNeeded')
  return inferenceSetupPanelText('checkSettings')
})
const isVideo = computed(() => selectedModel.value?.family === 'video')
const videoDownloadOnly = computed(() => isVideo.value && !!plan.value && !plan.value.supported && plan.value.freeBytes !== null)
const videoDestination = computed(() => {
  const target = videoReturnLocation(route.query)
  return { ...target, query: { ...target.query, preparedModel: modelId.value } }
})
const zeroPythonMode = computed(() => !!selectedModel.value?.zeroPython)
const showModelModes = computed(() => !videoRequested.value && plan.value?.models.some(model => model.zeroPython)
  && plan.value.models.some(model => !model.zeroPython))
const modelOptions = computed(() => {
  const rank = (model: { installed: boolean; reusesExistingWeights?: boolean }) =>
    model.installed ? 0 : model.reusesExistingWeights ? 1 : 2
  const filtered = plan.value?.models.filter(model => videoRequested.value ? model.family === 'video'
    : !showModelModes.value || !!model.zeroPython === zeroPythonMode.value) ?? []
  return [...filtered]
    .sort((a, b) => rank(a) - rank(b))
    .map(model => {
      const state = model.installed ? inferenceSetupPanelText('weightsReady') : model.reusesExistingWeights ? inferenceSetupPanelText('reuseExisting') : inferenceSetupPanelText('needsSetup')
      const vramGb = engineSpec(model.id)?.vram.recommendedGiB
      const vramTag = vramGb ? ` · ${inferenceSetupPanelText('vramTierTag', { gb: vramGb })}` : ''
      return { value: model.id, label: `${model.label}${vramTag} · ${state}` }
    })
})
const hardwareFitCopy = computed(() => {
  const gpu = plan.value?.hardware.devices[0]
  if (!gpu || !selectedModel.value) return ''
  const vramGb = gpu.vramBytes ? (gpu.vramBytes / (1024 ** 3)).toFixed(1) : null
  if (vramGb) return inferenceSetupPanelText('hardwareFitSummary', { gpu: gpu.name, vram: vramGb, model: modelName.value })
  return inferenceSetupPanelText('hardwareFitNoVram', { gpu: gpu.name, model: modelName.value })
})
const resourceOptions = computed(() => plan.value?.resources.map(value => ({ value: value.id, label: value.label })) ?? [])
function fillResourcePaths() {
  if (plan.value && !locked.value) emit('prepared', { python: props.configured.python, worker: props.configured.worker,
    modelsRoot: props.configured.modelsRoot, lorasRoot: plan.value.paths.lorasRoot })
}
const modelVramRecommendation = computed(() => engineSpec(modelId.value)?.vram.recommendedGiB)
const modelName = computed(() => selectedModel.value?.label.split(' · ')[0] ?? 'Anima')
const runtimeHardwareRequirement = computed(() => {
  if (plan.value?.runtime.backend === 'vulkan') return inferenceSetupPanelText('vulkanHardware')
  if (plan.value?.runtime.backend === 'cuda') return inferenceSetupPanelText('cudaHardware')
  return inferenceSetupPanelText('extensionHardware')
})
const modelPreparationLabel = computed(() => {
  if (selectedModel.value?.preparation === 'sd-cpp-native') return selectedModel.value.family === 'qwen-image'
    ? inferenceSetupPanelText('qwenReuse') : inferenceSetupPanelText('sharedReuse')
  if (selectedModel.value?.localVideoImport) return selectedModel.value.downloadBytes
    ? inferenceSetupPanelText('comfyReuse') : inferenceSetupPanelText('comfyConvert')
  return selectedModel.value?.preparation === 'checkpoint-conversion' ? inferenceSetupPanelText('convertWeights') : inferenceSetupPanelText('completeModel')
})
const running = computed(() => operation.value?.status === 'running')
const pendingRestart = computed(() => plan.value?.supported && plan.value.workspaceMatches && plan.value.configuredEngine === 'native' && plan.value.restartRequired && plan.value.runtime.installed && selectedModel.value?.installed)
const deviceName = computed(() => [...(plan.value?.hardware.devices ?? []), ...(plan.value?.hardware.otherDevices ?? [])].map(device => device.name).join('、') || inferenceSetupPanelText('noGpu'))
const extensionNeeded = computed(() => plan.value?.runtime.backend === 'python' && !!plan.value.pythonExtension && plan.value.pythonExtension.state !== 'ready')
const unavailableTitle = computed(() => extensionNeeded.value ? inferenceSetupPanelText('requiresExtension') : plan.value?.freeBytes === null ? inferenceSetupPanelText('selectLocation') : inferenceSetupPanelText('autoUnavailable'))
const unavailableHint = computed(() => {
  if (plan.value?.freeBytes === null) return inferenceSetupPanelText('writableLocation')
  if (selectedModel.value?.id === 'longcat-avatar-1.6') return plan.value?.reasons[0]
  if (videoDownloadOnly.value) return selectedModel.value?.localVideoImport ? inferenceSetupPanelText('importThenChoose') : inferenceSetupPanelText('videoThenPython')
  if (!zeroPythonMode.value && /AMD|Intel|Radeon/i.test(deviceName.value) && !plan.value?.hardware.devices.length) return inferenceSetupPanelText('autoHardware')
  return plan.value?.reasons[0] ?? inferenceSetupPanelText('reviewHardware')
})
const downloadBytes = computed(() => (plan.value?.runtime.installed ? 0 : plan.value?.runtime.downloadBytes ?? 0) + (selectedModel.value?.installed ? 0 : selectedModel.value?.downloadBytes ?? 0))
const operationTitle = computed(() => operation.value?.flowStep === 'activate' || activating.value ? inferenceSetupPanelText('verifyEnable') : operation.value?.flowStep === 'model' ? inferenceSetupPanelText('prepareModels') : operation.value?.flowStep === 'runtime' ? inferenceSetupPanelText('prepareRuntime') : operation.value?.stages[operation.value.stageIndex] ?? inferenceSetupPanelText('preparingState'))
const operationPhase = computed(() => setupTransferPhase(operation.value))
const prepareLabel = computed(() => {
  if (busy.value) return inferenceSetupPanelText('preparing')
  if (plan.value?.runtime.installed && selectedModel.value?.installed) return isVideo.value ? inferenceSetupPanelText('enableVideo') : inferenceSetupPanelText('enableDrawing')
  return operation.value?.status === 'failed' ? inferenceSetupPanelText('continueEnable') : inferenceSetupPanelText('prepareEnable')
})
const resourcePaths = computed(() => plan.value ? [
  { label: inferenceSetupPanelText('runtime'), value: plan.value.paths.runtimeRoot }, { label: inferenceSetupPanelText('baseModel'), value: plan.value.paths.modelsRoot },
  { label: 'LoRA', value: plan.value.paths.lorasRoot }, { label: inferenceSetupPanelText('cache'), value: plan.value.paths.cacheRoot }, { label: inferenceSetupPanelText('temp'), value: plan.value.paths.tempRoot },
] : [])
function sourceName(label: string) { return label.startsWith('stable-diffusion.cpp') ? 'stable-diffusion.cpp' : label.startsWith('Python') ? 'Python.org' : label.startsWith('PyTorch') ? 'PyTorch' : label.startsWith('PyPI') ? 'PyPI' : label.startsWith('Microsoft') ? 'Microsoft VC++' : label.startsWith('NVIDIA') ? 'NVIDIA CUDA' : label }
function fillSettings() { if (preparedPaths.value && !locked.value) emit('prepared', { ...preparedPaths.value }) }
let appliedResourceQuery: string | null = null
watch([() => route.query.resource, locked], ([value, isLocked]) => {
  if (typeof value !== 'string') { appliedResourceQuery = null; return }
  if (!isLocked && value !== appliedResourceQuery) {
    resourceId.value = value === 'manga-line-extraction' ? 'manga-line-extraction-onnx' : animaUpscaleResourceId(value)
    appliedResourceQuery = value
  }
}, { immediate: true })
let revealedResourceLink = ''
watch([() => route.fullPath, () => !!plan.value], async () => {
  const resourceLink = route.path === '/control' && (route.hash === '#control-image-resources'
    || typeof route.query.resource === 'string' && ['', '#control-setup', '#control-inference'].includes(route.hash))
  if (!resourceLink) { revealedResourceLink = ''; return }
  if (!plan.value || revealedResourceLink === route.fullPath) return
  const location = route.fullPath
  await nextTick()
  const details = document.getElementById('control-image-resources')
  if (location !== route.fullPath || !(details instanceof HTMLDetailsElement) || !details.getClientRects().length) return
  revealedResourceLink = location
  details.open = true
  details.scrollIntoView({ block: 'start', behavior: 'instant' })
}, { immediate: true })
const panel = ref<HTMLElement | null>(null), title = ref<HTMLElement | null>(null), actions = ref<HTMLElement | null>(null)
let focusOrigin: HTMLButtonElement | null = null
let focusHost: HTMLElement | null = null
function visible(element: HTMLElement | null) {
  if (!element?.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]') || getComputedStyle(element).visibility === 'hidden') return false
  const bounds = element.getBoundingClientRect()
  return bounds.width > 0 && bounds.height > 0 && bounds.bottom > 0 && bounds.top < innerHeight
}
async function chooseModel(value: string | number) {
  const active = document.activeElement
  const ownsFocus = active instanceof HTMLElement && (active.id === 'native-model-download' || !!active.closest('[role="listbox"]'))
  await selectModel(String(value))
  await nextTick()
  if (!ownsFocus || locked.value || route.path !== '/control' || !document.hasFocus() || document.activeElement !== document.body || !visible(panel.value)) return
  ;[document.getElementById('native-model-download'), actions.value, title.value].find(visible)?.focus({ preventScroll: true })
}
onBeforeUpdate(() => {
  const active = document.activeElement
  focusOrigin = active instanceof HTMLButtonElement && panel.value?.contains(active) && visible(active) ? active : null
  focusHost = focusOrigin?.closest<HTMLElement>('.setup-primary') ?? title.value
})
onUpdated(() => {
  const origin = focusOrigin, host = focusHost
  focusOrigin = null; focusHost = null
  if (!origin || origin.isConnected && !origin.disabled || route.path !== '/control' || !document.hasFocus() || !visible(panel.value)) return
  if (document.activeElement !== document.body && document.activeElement !== origin) return
  if ([...document.querySelectorAll<HTMLElement>('dialog:modal, [aria-modal="true"]')].some(element =>
    element.getClientRects().length && !element.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(element).visibility !== 'hidden')) return
  ;[host, actions.value, title.value].find(visible)?.focus({ preventScroll: true })
})
</script>

<style scoped>
.inference-setup { display:grid; gap:var(--s-3); margin-top:0; min-inline-size:0; }
.setup-hero {
  display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-3);
  padding:var(--s-3) var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md);
  background:var(--bg-surface);
}
.setup-intro { display:flex; align-items:center; gap:var(--s-3); min-width:0; flex:1 1 18rem; }
.setup-intro-copy { display:grid; gap:var(--s-1); min-width:0; flex:1; }
.setup-title-row { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); min-width:0; }
.setup-hero-sub { font-size:var(--fs-label-xs); color:var(--text-secondary); }
.setup-hero-actions { display:flex; align-items:center; gap:var(--s-2); flex-shrink:0; }
.setup-state-badge { display:inline-flex; align-items:center; gap:var(--s-1); min-height:24px; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); color:var(--text-secondary); font-size:var(--fs-label-xs); font-weight:600; white-space:nowrap; }
.setup-state-dot { width:6px; height:6px; border-radius:var(--r-pill); background:currentColor; flex-shrink:0; }
.setup-state-badge[data-state='ready'] { border-color:color-mix(in srgb,var(--success-text) 40%,transparent); color:var(--success-text); }
.setup-state-badge[data-state='available'] { border-color:color-mix(in srgb,var(--accent) 40%,transparent); color:var(--accent); }
.setup-state-badge[data-state='pending'] { border-color:color-mix(in srgb,var(--warning-text) 40%,transparent); color:var(--warning-text); }
.setup-mark { display:grid; place-items:center; width:36px; height:36px; flex-shrink:0; border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); color:var(--accent); }
.setup-mark .archive-icon { width:18px; height:18px; }
.inference-setup h3, .inference-setup h4, .inference-setup p { margin:0; }
.inference-setup h3 { font-size:var(--fs-title-sm); }
.inference-setup p, .inference-setup li, .inference-setup small { color:var(--text-secondary); line-height:var(--lh-body); overflow-wrap:anywhere; }
.setup-label { display:inline-flex; align-items:center; gap:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-sm); font-weight:600; }
.setup-label .archive-icon { width:1rem; height:1rem; color:var(--text-muted); }
.setup-route { display:flex; flex-wrap:wrap; gap:var(--s-4); padding:0; margin:0; list-style:none; }
.setup-route li { display:flex; align-items:center; gap:var(--s-2); font-size:var(--fs-label-sm); color:var(--text-secondary); }
.setup-route li > span { display:grid; place-items:center; width:22px; height:22px; border:1px solid var(--border-soft); border-radius:var(--r-pill); color:var(--text-secondary); font-size:var(--fs-label-xs); font-variant-numeric:tabular-nums; }
.setup-route li[aria-current='step'] { color:var(--text-primary); font-weight:600; }
.setup-route li[aria-current='step'] > span { border-color:var(--accent); background:var(--accent); color:var(--text-inverse); }
.setup-bento-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--s-3); min-inline-size:0; }
.setup-bento-pair[data-single='true'] { grid-template-columns:minmax(0,1fr); }
.setup-bento-card {
  display:grid; align-content:start; gap:var(--s-2); min-inline-size:0;
  padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md);
  background:var(--bg-surface);
}
.setup-location-row { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); min-inline-size:0; }
.setup-location-row .setup-path-code { flex:1 1 9rem; min-inline-size:0; }
.setup-location-actions { display:flex; align-items:center; gap:var(--s-1); flex-shrink:0; }
.setup-card-top { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); min-inline-size:0; }
.setup-free-pill {
  padding:2px var(--s-2); border-radius:var(--r-pill); border:1px solid var(--border-soft);
  background:var(--bg-elevated); color:var(--text-secondary); font-size:var(--fs-label-xs);
  font-variant-numeric:tabular-nums; white-space:nowrap;
}
.setup-path-code {
  display:block; padding:var(--s-2) var(--s-3); border-radius:var(--r-sm);
  background:var(--bg-elevated); border:1px solid var(--border-soft);
  color:var(--text-primary); font-family:var(--font-mono); font-size:var(--fs-label-xs); overflow-wrap:anywhere;
}
.setup-warn-note { color:var(--warning-text); }
.setup-model-modes.studio-segments[role] { justify-self:start; max-inline-size:100%; flex-wrap:wrap; }
.setup-disclosure-hint { margin-inline-start:auto; color:var(--text-muted); font-size:var(--fs-label-xs); font-weight:400; }
.setup-disclosure-hint + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
code { color:var(--text-primary); font-size:var(--fs-label-sm); overflow-wrap:anywhere; }
.setup-actions, .setup-primary { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-3); }
.setup-status { display:flex; align-items:flex-start; gap:var(--s-3); padding:var(--s-4); border-radius:var(--r-lg); background:var(--bg-elevated); }
.setup-status > .archive-icon { color:var(--text-secondary); flex-shrink:0; }
.setup-status[data-state="ready"] > .archive-icon, .setup-status[data-state="available"] > .archive-icon { color:var(--success-text); }
.setup-status > div { display:grid; gap:var(--s-1); flex:1; min-width:0; }
.setup-status strong, .setup-model strong { color:var(--text-primary); }
.setup-model { display:flex; align-items:center; gap:var(--s-4); flex-wrap:wrap; padding:var(--s-4) 0; border-block:1px solid var(--border-soft); }
.setup-model-copy { display:flex; align-items:center; gap:var(--s-3); flex:1; }
.setup-model-copy > div { display:grid; gap:var(--s-1); }
.setup-model-copy .archive-icon { color:var(--text-secondary); }
.setup-budget { display:flex; gap:var(--s-5); }
.setup-budget > span { display:grid; gap:var(--s-1); color:var(--text-secondary); font-size:var(--fs-label-sm); }
.setup-budget strong { color:var(--text-primary); font-size:var(--fs-body); font-variant-numeric:tabular-nums; }
.setup-space-meter { flex:1 0 100%; block-size:6px; appearance:none; border:0 solid; border-radius:var(--r-pill); overflow:clip; background:var(--bg-surface); --meter-fill:var(--accent); }
.setup-space-meter[data-tone='warning'] { --meter-fill:var(--warning-text); }
.setup-space-meter[data-tone='danger'] { --meter-fill:var(--danger-text); }
.setup-space-meter::-webkit-meter-bar { background:transparent; border:0; }
.setup-space-meter::-webkit-meter-optimum-value { background:var(--meter-fill); border-radius:var(--r-pill); }
.setup-space-meter::-moz-meter-bar { background:var(--meter-fill); border-radius:var(--r-pill); }
.setup-consent { display:flex; align-items:flex-start; gap:var(--s-2); color:var(--text-primary); line-height:var(--lh-body); }
.setup-consent input { flex-shrink:0; margin-top:var(--s-1); }
.setup-hint { margin-top:calc(-1 * var(--s-2)); }
.setup-primary { min-height:var(--control-height-sm); padding-bottom:0; }
.setup-primary > .btn-primary { min-width:148px; }
.setup-sub-group {
  margin-inline-start:var(--s-2);
  border:1px solid var(--border-soft);
  border-radius:var(--r-md);
  background:var(--bg-surface);
  overflow:clip;
}
.setup-details { border-top:1px solid var(--border-soft); padding-top:var(--s-2); }
.setup-details > :deep(summary) { padding-inline:0; }
.setup-sub-group > .setup-details { padding-top:0; border-top:1px solid var(--border-soft); }
.setup-sub-group > .setup-details:first-child { border-top:0; }
.setup-sub-group > .setup-details > :deep(summary) {
  min-height:var(--control-height-sm);
  padding:var(--s-2) var(--s-3);
  font-size:var(--fs-label-sm);
  font-weight:500;
  color:var(--text-secondary);
}
.setup-sub-group > .setup-details[open] > :deep(summary) { color:var(--text-primary); }
.setup-detail-content, .setup-detail-content section, .setup-import { display:grid; gap:var(--s-3); }
.setup-detail-content { padding-block:var(--s-3); }
.setup-sub-group > .setup-details > .setup-detail-content {
  padding:var(--s-3);
  border-top:1px solid var(--border-soft);
  background:var(--bg-base);
}
.setup-detail-content > section + section { border-top:1px solid var(--border-soft); padding-top:var(--s-4); }
.setup-detail-grid, .setup-resource-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--s-3); }
.setup-card { display:grid; align-content:start; gap:var(--s-3); min-inline-size:0; padding:var(--s-4); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); }
.setup-card h4 { font-size:var(--fs-label-sm); }
.setup-resource-grid { grid-template-columns:minmax(0,3fr) minmax(0,2fr); }
.setup-resource-picker:only-child, .setup-resource-notice { grid-column:1 / -1; }
.setup-card-heading, .setup-resource-controls, .setup-resource-notice { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.setup-chip { width:max-content; padding:var(--s-1) var(--s-2); border-radius:var(--r-pill); background:var(--bg-elevated); color:var(--text-secondary); font-size:var(--fs-label-xs); font-variant-numeric:tabular-nums; align-self:start; }
.setup-chip[data-ready='true'] { color:var(--success-text); }
.setup-resource-info, .setup-device-notes, .setup-resource-notice { font-size:var(--fs-label-sm); }
.setup-resource-stats { display:flex; flex-wrap:wrap; gap:var(--s-2) var(--s-5); margin:0; }
.setup-resource-stats dt, .setup-device-facts dt { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.setup-resource-stats dd, .setup-device-facts dd { margin:0; min-inline-size:0; overflow-wrap:anywhere; }
.setup-resource-stats dd { margin-block-start:var(--s-1); font-size:var(--fs-body); font-weight:600; font-variant-numeric:tabular-nums; }
.setup-resource-controls { border-block-start:1px solid var(--border-soft); padding-block-start:var(--s-3); }
.setup-resource-controls .setup-consent { font-size:var(--fs-label-sm); }
.setup-extra { border-block-start:1px solid var(--border-soft); padding-block-start:var(--s-1); }
.setup-extra > :deep(summary) { color:var(--text-secondary); font-size:var(--fs-label-sm); }
.setup-resource-info { display:grid; gap:var(--s-2); padding-block-start:var(--s-2); }
.setup-technical-details > .setup-detail-grid { padding-block-start:var(--s-2); }
.setup-device-facts { display:grid; gap:var(--s-2); margin:0; }
.setup-device-facts > div { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:var(--s-2) var(--s-3); align-items:baseline; }
.setup-device-notes { margin:0; padding-inline-start:var(--s-4); }
.setup-device-notes li + li { margin-block-start:var(--s-1); }
.setup-package { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:var(--s-1) var(--s-3); }
.setup-package + .setup-package { border-block-start:1px solid var(--border-soft); padding-block-start:var(--s-2); }
.setup-package strong { overflow-wrap:anywhere; }
.setup-package small { grid-column:1 / -1; }
.setup-sources { list-style:none; display:grid; gap:var(--s-2); padding:0; margin:0; }
.setup-sources li { display:flex; justify-content:space-between; gap:var(--s-3); }
.setup-paths { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:var(--s-2) var(--s-4); margin:0; }
.setup-paths dt { color:var(--text-secondary); }
.setup-paths dd { margin:0; min-width:0; }
.setup-fields { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--s-4); }
.setup-field { display:grid; gap:var(--s-2); min-width:0; }
.setup-field input { width:100%; min-width:0; }
.inference-setup .setup-error { color:var(--danger-text); }
.inference-setup :is(input,button):disabled { color:var(--text-disabled); }
.inference-setup :is(input,button,summary,a,#native-setup-title,.setup-primary):focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.inference-setup a:not(.btn) { color:var(--accent); text-decoration:underline; text-underline-offset:3px; }
@media(forced-colors:active) { .inference-setup :is(#native-setup-title,.setup-primary):focus-visible { outline:2px solid Highlight; outline-offset:2px; } }
@media(max-width:768px) { .setup-bento-pair, .setup-fields, .setup-paths { grid-template-columns:minmax(0,1fr); } .setup-status { flex-wrap:wrap; } .setup-budget { width:100%; } }
@container(max-width:640px) {
  .setup-bento-pair, .setup-fields, .setup-resource-grid, .setup-detail-grid { grid-template-columns:minmax(0,1fr); }
  .setup-disclosure-hint { display:none; }
  .setup-disclosure-hint + :deep(.studio-disclosure-chevron) { margin-inline-start:auto; }
}
</style>
