<template>
  <article class="chat-page room-surface" :class="{ 'room-immersive': immersive }" :data-character="activeChar" @dragover="cardImport.dragOver" @drop="dropRoomFiles">
    <h1 class="sr-only">{{ c('title') }}</h1>
    <StoryAlbumDialog v-if="storyReplayMounted" v-model:open="storyReplayOpen" :messages="currentMessages"
      :character-id="activeChar" :character-name="currentCharacter.name" :branch-id="branchId"
      :user-name="userProfile.callName || '你'" :portrait="currentCharacter.image || avatar"
      :background="roomBackground.entry.value?.enabled ? roomBackground.entry.value.image : undefined"
      :background-url="roomBackground.imageUrl.value" :cached-audio="voice.cachedAudio" />
    <input v-if="isLocalHost" ref="cardFile" type="file" accept=".json,.png" multiple hidden @change="cardImport.choose" />
    <Teleport to="body">
      <dialog ref="roomPanelDialog" class="room-tools-dialog" :aria-label="roomPanel ? cs(roomPanelLabels[roomPanel]) : undefined"
        @cancel.prevent="closeRoomPanel" @close="onRoomPanelClosed" @click="closeRoomPanelFromBackdrop">
        <!-- Keep conditional content separate from Reka's sibling portal anchors. -->
        <div class="room-panel-content">
        <AsyncPanel v-if="roomPanel && roomPanel !== 'settings'" :key="roomPanelGeneration" :loader="roomToolLoaders[roomPanel]" :label="cs(roomPanelLabels[roomPanel])">
          <template #default="{ component }">
            <component :is="component" v-if="roomPanel === 'archive'" :storage="storage" :active-char="activeChar"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel" @notice="(message: string, kind?: 'info' | 'warning' | 'error') => setError(message, kind || 'info', 4500)" />
            <component :is="component" v-else-if="roomPanel === 'profile'" :profile="userProfile" :save-profile="onUserProfileSave"
              :character-id="activeChar" :character-name="currentCharacter.name"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel" />
            <component :is="component" v-else-if="roomPanel === 'memory'" :key="`${activeChar}:${branchId}`" :items="currentMemories" :character-name="currentCharacter.name"
              :character-id="activeChar" :branch-id="branchId" :summary-context="memorySummaryContext" :auto-summary-error="lastAutoSummaryError"
              @vue:mounted="focusRoomPanel" :save-memory="updateMemory" :delete-memory="deleteMemory" @close="closeRoomPanel" />
            <component :is="component" v-else-if="roomPanel === 'cards'" :active-char="activeChar" :can-edit-cards="isLocalHost"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel"
              @select-character="switchCharacter" @import-file="cardFile?.click()"
              @notice="(message: string, kind?: 'info' | 'warning' | 'error') => setError(message, kind || 'info', 4500)" />
            <component :is="component" v-else-if="roomPanel === 'lorebooks'" :character-id="activeChar" :character-name="currentCharacter.name"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel"
              @notice="(message: string, kind?: 'info' | 'warning' | 'error') => setError(message, kind || 'info', 4500)" />
            <component :is="component" v-else-if="roomPanel === 'rp'" :rp="rpSettings" :character-id="activeChar" :branch-id="branchId"
              :character-name="currentCharacter.name" :provider="chatProvider"
              :affection="affection" :scene-state="sceneState" :room-background="roomBackground"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel"
              @notice="(message: string, kind?: 'info' | 'warning' | 'error') => setError(message, kind || 'info', 4500)" />
            <component :is="component" v-else-if="roomPanel === 'sprites'" :character="currentCharacter"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel"
              @preview-emotion="(emotion: string) => characterStageRef?.setEmotion(emotion)"
              @notice="(message: string, kind?: 'info' | 'warning' | 'error') => setError(message, kind || 'info', 4500)" />
            <component :is="component" v-else-if="roomPanel === 'voice'" :character-id="activeChar"
              :character-name="currentCharacter.name" :character-voice="currentCharacter.voice"
              @vue:mounted="focusRoomPanel" @close="closeRoomPanel" @changed="onVoiceConfigChanged" />
          </template>
          <template #feedback="{ failed, retried, retry, reload }">
            <section class="room-tool-panel room-panel-loading" aria-labelledby="roomPanelLoadingTitle">
              <header class="room-tool-heading"><h2 id="roomPanelLoadingTitle">{{ roomPanel ? cs(roomPanelLabels[roomPanel]) : '' }}</h2><button class="btn btn-quiet btn-icon" type="button" :aria-label="c('closeTools')" @click="closeRoomPanel"><ArchiveIcon name="close" /></button></header>
              <div class="room-tool-body">
                <p class="room-panel-loading-status" :role="failed ? 'alert' : 'status'"><ArchiveIcon name="chat" /><span>{{ failed ? (retried ? c('loadFailedRetry') : c('loadFailed')) : c('loading') }}</span></p>
                <button v-if="failed" class="btn btn-ghost btn-sm tw:justify-self-center" type="button" @click="retried ? reload() : retry()">{{ retried ? c('reload') : c('retry') }}</button>
              </div>
            </section>
          </template>
        </AsyncPanel>
        <section v-else-if="roomPanel === 'settings'" class="room-chat-settings chat-page room-tool-panel" aria-labelledby="roomChatSettingsTitle">
          <header class="room-tool-heading"><h2 id="roomChatSettingsTitle">{{ c('settings') }}</h2><button class="btn btn-quiet btn-icon" type="button" :aria-label="c('closeSettings')" @click="closeRoomPanel"><ArchiveIcon name="close" /></button></header>
          <div class="room-tool-body">
            <AsyncPanel :loader="loadChatModelControls" :label="c('modelSettings')" v-slot="{ component }"><component :is="component" :chat-provider="chatProvider" :busy="busy"
              :is-local-host="isLocalHost" :muse-status="museStatus" :muse-status-text="museStatusText"
              :strata-ready="strataReady" :strata-action="strataAction" :strata-status-text="strataStatusText" :strata-error="strataError"
              :strata-profile="strataProfile" :strata-profiles="strataProfiles" :strata-status="strataStatus" :strata-running-label="strataRunningLabel" :strata-switching="strataSwitching"
              @strata-action="setStrataRunning" @update:strata-profile="selectStrataProfile"
              :checking-muse="checkingMuse" @refresh-muse="refreshMuseStatus" :chat-gpt="chatGpt"
              :ollama-online="ollamaOnline" :local-status-text="localStatusText" :checking-local="checkingChatStatus"
              :models="models" :current-model="currentModel" :reasoning="reasoning" :companion-tools="companionTools" :web-search-enabled="webSearchEnabled"
              :api-settings-open="apiSettingsOpen" :use-host-config="useHostConfig" :host-api-model="hostApiModel" :host-api-base-url="hostApiBaseUrl"
              :api-configured="apiConfigured" :api-model="apiModel" :api-base-url="apiBaseUrl"
              @set-provider="setChatProvider" @refresh-local="refreshChatStatus"
              @update:current-model="currentModel = $event" @reasoning-change="onReasoningChange" @update:companion-tools="companionTools = $event" @toggle-api-settings="apiSettingsOpen = !apiSettingsOpen">
              <template #api-editor>
                <AsyncPanel v-if="chatProvider === 'api' && apiSettingsOpen" :loader="loadChatApiSettings" :label="c('apiModelSettings')" v-slot="{ component: apiComponent }"><component :is="apiComponent"
                  :vendor="apiVendor" :base-url="apiBaseUrl" :model="apiModel" :api-key="apiKey"
                  :credentials-loading="storage.credentialsLoading.value" :busy="busy" :hint="apiConfigHint"
                  :is-local-host="isLocalHost" :host-configured="hostApiConfigured" :host-model="hostApiModel"
                  @update:vendor="apiVendor = $event" @update:base-url="apiBaseUrl = $event" @update:model="apiModel = $event" @update:api-key="apiKey = $event"
                  @save="saveApiSettings" @clear-key="clearApiCredential" @save-host="saveToHost" @clear-host="clearHostConfigAndRefresh" /></AsyncPanel>
              </template>
              <template #after-provider>
                <div class="room-settings-options">
                  <ToggleSwitch v-if="supportsRoomTools(chatProvider) && isLocalHost" v-model="webSearchEnabled" :label="c('webSearch')">{{ c('webSearch') }}</ToggleSwitch>
                  <ToggleSwitch :model-value="autoVoice" :disabled="!currentCharacter.voice" :label="c('autoVoice')" @update:model-value="autoVoice = $event; onAutoVoiceChange()">
                    {{ c(currentCharacter.voice ? 'autoVoice' : 'autoVoiceUnavailable') }}
                  </ToggleSwitch>
                  <div class="room-volume"><span>{{ c('voiceVolume') }} <small>{{ volume }}%</small></span><StudioSlider class="room-volume-slider" compact :show-value="false" :model-value="volume" :min="0" :max="100" :step="1" :aria-label="c('voiceVolume')" :value-text="`${volume}%`" @update:model-value="volume = $event; onVolumeChange()" /></div>
                </div>
                <div v-if="roomBackground.entry.value" class="room-settings-bg-card">
                  <div class="room-settings-bg-head">
                    <strong>{{ c('background') }}</strong>
                    <span class="room-settings-bg-name">{{ roomBackground.entry.value.image.name }}</span>
                  </div>
                  <p v-if="roomBackground.imageMissing.value" class="room-settings-bg-warn" role="status">
                    {{ c('backgroundMissing') }}
                  </p>
                  <div class="room-settings-bg-actions">
                    <ToggleSwitch :model-value="roomBackground.entry.value.enabled" :label="c('showBackground')" @update:model-value="toggleCurrentRoomBackground($event)">
                      {{ c('backgroundToggle') }}
                    </ToggleSwitch>
                    <button class="btn btn-quiet btn-sm" type="button" @click="clearCurrentRoomBackground">{{ c('resetBackground') }}</button>
                  </div>
                </div>
                <div class="room-settings-voice">
                  <span class="room-settings-voice-summary">{{ c('voiceSummary', { engine: voiceEngineSummary, status: cs(voiceCapabilityText) }) }}</span>
                  <div class="room-settings-voice-actions">
                    <button v-if="isLocalHost" class="btn btn-ghost btn-sm" type="button" @click="openRoomPanel('voice')">{{ c('setupVoice') }}</button>
                    <RouterLink v-if="isLocalHost" class="btn btn-quiet btn-sm" to="/control?section=control-voice" @click="closeRoomPanel">{{ c('advancedVoiceControl') }}</RouterLink>
                    <AsyncPanel class="room-speech-popover-loader" :loader="loadSpeechPopover" :label="c('micSettings')" v-slot="{ component: popoverComponent }">
                    <component :is="popoverComponent" v-model:open="speechSettingsOpen" :label="c('micSettings')" side="top" prioritize-position content-class="chat-speech-settings speech-settings-popover" @open-auto-focus="focusSpeechPopover" @close-auto-focus="returnSpeechFocus">
                      <template #trigger><button class="btn btn-ghost btn-sm" type="button">{{ c('microphone') }}</button></template>
                      <AsyncPanel v-if="speechSettingsOpen" :loader="loadSpeechInputSettings" :label="c('micSettings')" v-slot="{ component: speechComponent }"><component :is="speechComponent" :data-character="activeChar" @vue:mounted="focusSpeechSettings" @save="onSpeechSettingsSaved" @close="speechSettingsOpen = false" /></AsyncPanel>
                    </component>
                    </AsyncPanel>
                    <button v-if="isLocalHost" class="btn btn-quiet btn-sm" type="button" :disabled="cardImportLocked" @click="cardFile?.click()" @dragover="cardImport.dragOver" @drop="cardImport.drop">
                      <ArchiveIcon name="character" />{{ c('importCard') }}
                    </button>
                  </div>
                </div>
              </template>
              <p v-if="supportsRoomTools(chatProvider) && isLocalHost" class="room-settings-meta-note">{{ c('thirdPartySearch') }}<a href="https://github.com/starplatium1129-stack/huiyu" target="_blank" rel="noopener noreferrer" :aria-label="c('sourceAndLicenseLink')">{{ c('sourceAndLicense') }}</a></p>
            </component></AsyncPanel>
          </div>
        </section>
        </div>
      </dialog>
    </Teleport>
    <section class="chat-layout" :class="{ 'has-room-bg': Boolean(roomBackground.imageUrl.value) }" :aria-label="c('title')">
      <div
        v-if="roomBackground.imageUrl.value"
        class="room-bg-layer"
        :style="{ backgroundImage: `url(&quot;${roomBackground.imageUrl.value}&quot;)`, '--room-bg-opacity': String(roomBackground.entry.value?.opacity ?? 0.24) }"
        aria-hidden="true"
      />
      <Suspense>
        <ChatCardPortrait v-if="activeChar.startsWith('card-')" ref="characterStageRef" :character="currentCharacter"
          :can-manage-sprites="isLocalHost" @open-sprites="openRoomPanel('sprites')" />
        <ChatCharacterStage v-else ref="characterStageRef" :active-id="activeChar" :suspended="presentationSuspended"
          :surface="immersive ? 'immersive' : 'room'" :character="currentCharacter" :speaking="isSpeaking"
          :volume="volume" :chat-status-text="cs(chatStatusText)" :status-kind="statusKind"
          :auto-load="storage.state.settings.live2dEnabled" :outfit="storage.live2dOutfit(activeChar)"
          @select="switchCharacter" @live2d-enabled="storage.setLive2dEnabled" @outfit-changed="storage.setLive2dOutfit(activeChar, $event)" />
        <template #fallback>
          <aside class="character-card room-character-stage-loading" :data-character="activeChar" :aria-label="c('preparingCharacter', { name: currentCharacter.name })" aria-busy="true">
            <RuntimeImage class="room-character-stage-loading-art" :src="avatar" alt="" />
            <p role="status"><ArchiveIcon name="character" /><span>{{ c('loadingCharacter') }}</span></p>
          </aside>
        </template>
      </Suspense>
      <section ref="conversationCard" class="conversation-card" :class="{ 'has-room-bg': Boolean(roomBackground.imageUrl.value) }" data-route-arrive v-content-motion:up="activeChar" :aria-label="immersive ? c('activeConversation') : c('fullConversation')">
        <header class="conversation-head">
          <div class="room-chat-identity">
            <RuntimeImage class="room-chat-avatar" :src="avatar" alt="" :data-chibi="Boolean(companionChatAvatars[activeChar]) || undefined" />
            <div class="room-chat-channel">
              <CompanionCharacterPicker :model-value="activeChar" @update:model-value="switchCharacter" />
              <div class="room-chat-meta-row">
                <span v-if="chatReady" class="room-chat-caption"><i aria-hidden="true" />{{ voiceActive ? c('playingVoice') : c('readyToChat') }}</span>
                <button type="button" class="room-affection-pill" :title="affectionLevel.description" @click="openRoomPanel('rp')">
                  <ArchiveIcon name="star" />
                  <span>Lv.{{ affectionLevel.level }} {{ affectionLevel.title }} · {{ affectionScore }}</span>
                  <span v-if="currentSceneState.location" class="room-scene-loc">· {{ currentSceneState.location }}</span>
                </button>
              </div>
            </div>
          </div>
          <div class="room-chat-actions">
            <AsyncPanel class="room-voice-popover-loader" :loader="loadSpeechPopover" :label="c('voiceOutput')" v-slot="{ component: popoverComponent }">
              <component :is="popoverComponent" v-model:open="voicePopoverOpen" :label="c('voiceOutput')" side="bottom" align="end" content-class="room-voice-popover">
                <template #trigger>
                  <button
                    class="btn btn-ghost room-voice-trigger"
                    :class="{ 'is-speaking': voiceActive || isSpeaking, 'is-muted': !autoVoice || voice.availability.value.engineId === 'off' }"
                    type="button"
                    :aria-label="c('voiceOutput')"
                    :title="c('voiceOutputTitle', { engine: voiceEngineSummary, status: cs(voiceCapabilityText) })"
                  >
                    <ArchiveIcon :name="autoVoice && voice.availability.value.engineId !== 'off' ? 'sound' : 'mute'" />
                  </button>
                </template>
                <div class="room-voice-quick">
                  <header class="room-voice-quick-head">
                    <strong>{{ c('voiceOutput') }}</strong>
                    <span class="room-voice-status-badge" :data-state="voiceCapabilityState">{{ cs(voiceCapabilityText) }}</span>
                  </header>
                  <p class="room-voice-quick-meta">
                    <span>{{ c('engineLabel', { engine: voiceEngineSummary }) }}</span>
                    <span>{{ c('voiceLabel', { voice: currentVoiceLabel }) }}</span>
                  </p>
                  <ToggleSwitch :model-value="autoVoice" :disabled="!currentCharacter.voice" :label="c('autoVoice')" @update:model-value="autoVoice = $event; onAutoVoiceChange()">
                    {{ c('autoVoice') }}
                  </ToggleSwitch>
                  <div class="room-voice-quick-volume">
                    <span>{{ c('volume') }} <small>{{ volume }}%</small></span>
                    <StudioSlider compact :show-value="false" :model-value="volume" :min="0" :max="100" :step="1" :aria-label="c('voiceVolume')" :value-text="`${volume}%`" @update:model-value="volume = $event; onVolumeChange()" />
                  </div>
                  <div class="room-voice-quick-actions">
                    <button v-if="voiceActive || isSpeaking" class="btn btn-ghost btn-sm" type="button" @click="voice.stop({ preserveMessageAudio: true })">{{ c('stopPlayback') }}</button>
                    <button v-else class="btn btn-quiet btn-sm" type="button" @click="refreshVoiceStatus()">{{ c('refreshStatus') }}</button>
                    <button v-if="isLocalHost" class="btn btn-primary btn-sm" type="button" @click="voicePopoverOpen = false; openRoomPanel('voice')">{{ c('engineAndVoice') }}</button>
                    <RouterLink v-if="isLocalHost" class="btn btn-quiet btn-sm" to="/control?section=control-voice" @click="voicePopoverOpen = false">{{ c('advanced') }}</RouterLink>
                  </div>
                </div>
              </component>
            </AsyncPanel>
            <AsyncPanel v-if="!compactHeader" class="room-reading-popover-loader" :loader="loadSpeechPopover" :label="c('readingTypography')" v-slot="{ component: popoverComponent }">
              <component :is="popoverComponent" v-model:open="readingPopoverOpen" :label="c('readingTypography')" side="bottom" align="end" content-class="room-reading-popover">
                <template #trigger>
                  <button
                    class="btn btn-ghost room-reading-trigger"
                    type="button"
                    :aria-label="c('readingTypography')"
                    :title="c('readingTypography')"
                  >
                    <span class="room-reading-glyph" aria-hidden="true">Aa</span>
                  </button>
                </template>
                <AsyncPanel v-if="readingPopoverOpen" :loader="loadChatReadingControls" :label="c('readingTypography')" v-slot="{ component: readingComponent }">
                  <component :is="readingComponent" />
                </AsyncPanel>
              </component>
            </AsyncPanel>
            <StudioTooltip v-if="!compactHeader" :content="c('rp')"><button class="btn btn-ghost room-rp-trigger" type="button" :aria-label="c('rp')" :aria-pressed="roomPanel === 'rp'" :data-rp-active="rpActive || undefined" @click="openRoomPanel('rp')"><ArchiveIcon name="wand" /></button></StudioTooltip>
            <StudioTooltip :content="immersive ? c('expand') : c('focus')"><button class="btn btn-ghost" type="button" :aria-label="immersive ? c('expand') : c('focus')" :aria-pressed="immersive" @click="toggleImmersive"><ArchiveIcon :name="immersive ? 'chat' : 'moon'" /></button></StudioTooltip>
            <StudioTooltip v-if="!compactHeader" :content="cs(clearLabel)"><button class="btn btn-ghost" type="button" :aria-label="cs(clearLabel)" :aria-busy="clearBusy" :disabled="busy || storyBusy || chatMutationBusy" @click="clearCharacterConversation"><ArchiveIcon name="broom" /></button></StudioTooltip>
            <StudioTooltip v-if="isLocalHost && !compactHeader" :content="c('replay')">
              <button type="button" class="btn btn-ghost" :aria-label="c('replay')" aria-haspopup="dialog"
                :disabled="busy || storyBusy || chatMutationBusy" @click="openStoryReplay"><ArchiveIcon name="book" /></button>
            </StudioTooltip>
            <StudioTooltip :content="c('settings')"><button class="btn btn-ghost chat-settings-trigger" type="button" :aria-label="c('settings')" @click="openRoomPanel('settings')"><ArchiveIcon name="gear" /></button></StudioTooltip>
            <Suspense>
              <ChatActionsMenu :compact="compactHeader" :clear-label="cs(clearLabel)" :mutation-disabled="busy || storyBusy || chatMutationBusy"
                @clear-room="clearCharacterConversation" @replay="openStoryReplay" :can-import="isLocalHost" :import-disabled="cardImportLocked" @import-card="cardFile?.click()" @clear-all="clearAllMemory" @toggle-archive="openRoomPanel('archive')" @toggle-memory="openRoomPanel('memory')" @toggle-profile="openRoomPanel('profile')" @toggle-rp="openRoomPanel('rp')" @toggle-cards="openRoomPanel('cards')" @toggle-lorebooks="openRoomPanel('lorebooks')" />
              <template #fallback><button class="btn btn-ghost" type="button" :aria-label="c('loadingActions')" aria-busy="true" disabled><ArchiveIcon name="menu" /></button></template>
            </Suspense>
          </div>
        </header>
        <div v-if="cardImport.pending.value" class="room-setup">
          <span role="status">{{ cardImport.progress.value || c('preparingImport') }}</span>
          <button class="btn btn-quiet btn-sm" type="button" @click="cardImport.cancel">{{ c('stopImport') }}</button>
        </div>
        <details v-if="cardImport.failures.value.length" class="room-card-errors">
          <summary>{{ c('importFailures', { count: cardImport.failures.value.length }) }}</summary>
          <ul><li v-for="(reason, index) in cardImport.failures.value" :key="index">{{ reason }}</li></ul>
        </details>
        <ChatStoryPicker v-if="storyBranches.length > 1" :label="c('story')" :back-label="c('backToStory')" :branch-id="branchId" :branches="storyBranches" :disabled="busy || storyBusy || chatMutationBusy || storage.writeBlocked.value"
          @select="handleStoryAction({ kind: 'switch-branch', branchId: $event })" />
        <div v-if="(!chatReady && !chatGptUsagePaused) || preparingRoom" class="room-setup">
          <strong><span class="room-setup-icon" aria-hidden="true"><ArchiveIcon name="model" /></span>{{ cs(chatProvider === 'strata' ? strataStatusText : chatProvider === 'chatgpt' && !preparingRoom ? chatGpt.statusText.value : setupTitle) }}</strong>
          <button v-if="chatProvider === 'local'" class="btn btn-primary btn-sm" type="button" :disabled="preparingRoom" @click="prepareRoom">{{ preparingRoom ? c('preparing') : c('connectModel') }}</button>
          <button v-else-if="chatProvider === 'chatgpt'" class="btn btn-primary btn-sm" type="button" @click="openRoomPanel('settings')">{{ c('chatGptSettings') }}</button>
          <button v-else-if="chatProvider === 'muse'" class="btn btn-primary btn-sm" type="button" @click="openRoomPanel('settings')">{{ c('viewMuse') }}</button>
          <button v-else-if="chatProvider === 'strata'" class="btn btn-primary btn-sm" type="button" @click="openRoomPanel('settings')">{{ c('manageQwen') }}</button>
          <button v-else class="btn btn-primary btn-sm" type="button" @click="apiSettingsOpen = true; openRoomPanel('settings')">{{ c('chooseModel') }}</button>
        </div>
        <div v-if="!immersive" class="chat-list" :class="{ 'is-following': !showLatest }" ref="chatListRef" role="log"
          tabindex="0" :aria-keyshortcuts="currentMessages.length ? 'End' : undefined" @keydown.end.exact.self="onHistoryEnd" aria-live="off" :aria-busy="busy" :aria-label="c('chatHistory')">
          <div ref="historyContent" class="room-messages">
            <div v-if="!currentMessages.length" class="chat-empty">
              <div class="room-welcome-art" aria-hidden="true"><RuntimeImage class="room-empty-avatar" :src="avatar" alt="" /></div>
              <h2 class="room-empty-title">{{ c('chatWith', { name: currentCharacter.name }) }}</h2>
              <div class="chat-empty-greeting">
                <ChatMessageText :text="selectedGreeting" :regex-rules="rpSettings.rpState.value.regexRules" />
              </div>
              <div v-if="currentGreetings.length > 1" class="room-greeting-switcher" role="group" :aria-label="c('greetingSwitcher')">
                <button type="button" class="btn btn-ghost btn-sm" :aria-label="c('previousGreeting')" @click="cycleGreeting(-1)">
                  <ArchiveIcon class="room-greeting-prev" name="chevron-down" /><span>{{ c('previous') }}</span>
                </button>
                <span class="room-greeting-count">{{ greetingIndex + 1 }} / {{ currentGreetings.length }}</span>
                <button type="button" class="btn btn-ghost btn-sm" :aria-label="c('nextGreeting')" @click="cycleGreeting(1)">
                  <span>{{ c('next') }}</span><ArchiveIcon class="room-greeting-next" name="chevron-down" />
                </button>
              </div>
              <div class="chat-starters" role="group" :aria-label="c('conversationStarters')">
                <button v-for="starter in currentCharacter.starters" :key="starter" class="room-starter" type="button" @click="chooseStarter(starter)">
                  <span class="room-starter-copy">{{ starter }}</span><ArchiveIcon class="room-starter-arrow" name="chevron-down" />
                </button>
              </div>
            </div>
            <button v-if="hasEarlier" class="btn btn-ghost btn-sm" type="button" :disabled="paging" @click="loadEarlier">{{ c('earlierMessages') }}</button>
            <ChatHistoryRows v-if="visibleMessages.length" :key="activeChar + ':' + branchId" :messages="visibleMessages" :anchor="historyAnchor" :following="!showLatest"
              v-slot="{ row, message: msg, sameSpeaker, sharedAvatar, keepDraft }">
              <component :is="row" tabindex="-1" :message="msg" :avatar="avatar" :class="{ 'same-speaker': sameSpeaker, 'shared-avatar': sharedAvatar }" @editing="keepDraft"
                role="group" :aria-label="msg.role === 'user' ? c('yourMessage') : c('characterReply', { name: currentCharacter.name })"
                :chibi="Boolean(companionChatAvatars[activeChar])" :streaming="msg.mid === streamingMid" :playing="msg.mid === playingMid"
                :arrival="arrivingMessages.has(msg.mid)" :activity="msg.mid === streamingMid ? activityText : undefined"
                :remembered="Boolean(msg.mid && messageRemembered(msg.mid))" :has-audio="voice.hasAudio"
                :can-regenerate="chatReady && canRegenerateMessage(msg.mid)"
                :can-continue="chatReady && msg.role === 'assistant' && Boolean(msg.content.trim()) && msg === lastMessage"
                :can-edit="Boolean(msg.content)" :can-illustrate="isLocalHost && (!illustrateStatus || illustratingMid === msg.mid)"
                :illustrating="illustratingMid === msg.mid" :can-delete="true" :can-truncate="true"
                :disable-bubble-split="rpSettings.activePreset.value.disableBubbleSplit"
                :regex-rules="rpSettings.rpState.value.regexRules"
                :story-disabled="busy || storyBusy || chatMutationBusy || storage.writeBlocked.value"
                @quote="quoteMessage" @copy="copyMessage" @remember="rememberMessage" @play="voice.playMessage($event)"
                @regenerate="handleStoryAction({ kind: 'regenerate', messageId: msg.mid })"
                @continue="handleStoryAction({ kind: 'continue', messageId: msg.mid })"
                @edit="(messageId, content) => handleStoryAction({ kind: 'edit', messageId, content })"
                @illustrate="illustrateMessage"
                @delete="handleStoryAction({ kind: 'delete', messageId: msg.mid })"
                @truncate="handleStoryAction({ kind: 'truncate', messageId: msg.mid })"
                @fork="handleStoryAction({ kind: 'fork', messageId: msg.mid })"
                @select-variant="handleStoryAction({ kind: 'select-variant', messageId: msg.mid, variantId: $event })" />
            </ChatHistoryRows>
            <button v-if="hasLater" class="btn btn-ghost btn-sm" type="button" :disabled="paging" @click="loadLater">{{ c('laterMessages') }}</button>
          </div>
        </div>
        <div v-if="!immersive && currentMessages.length && showLatest" class="room-jump">
          <button class="room-latest" type="button" :aria-label="hasNewReply ? c('jumpToNew') : c('jumpToLatest')" @click="jumpToLatest">
            <span v-if="hasNewReply">{{ c('newReply') }}</span><ArchiveIcon name="chevron-down" />
          </button>
        </div>
        <div v-if="immersive" class="room-current-line" role="log" aria-live="off" :aria-busy="busy" :aria-label="c('latestReply')"><p>{{ currentLine }}</p></div>
        <div v-if="activityText && (immersive || speechSessionActive || !busy || lastAssistantMessage?.content || lastAssistantMessage?.drawingBatchId || !lastAssistantMessage)" class="room-chat-activity">
          <ChatTurnIndicator :label="activityText" :animated="busy" />
          <button v-if="illustrateStatus" class="btn btn-ghost btn-sm" type="button" @click="cancelIllustration">{{ c('cancelIllustration') }}</button>
          <button v-if="speechSessionActive" class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="c('endContinuousChat')" @click="onSpeechSessionEnd"><ArchiveIcon name="close" /></button>
        </div>
        <div class="chat-composer">
          <div v-if="studioHandoff" class="room-studio-handoff" role="status">
            <img v-if="studioHandoffThumb" :src="studioHandoffThumb" :alt="studioHandoff.image.name" class="room-studio-handoff-thumb" />
            <div class="room-studio-handoff-copy">
              <strong>{{ c('newStudioWork') }}</strong>
              <span>{{ studioHandoff.sceneTitle || studioHandoff.image.name }}</span>
            </div>
            <button type="button" class="btn btn-ghost btn-sm" @click="applyStudioHandoffBackground">{{ c('setBackground') }}</button>
            <button type="button" class="btn btn-quiet btn-icon btn-sm" :aria-label="c('dismissStudioWork')" @click="clearStudioHandoff"><ArchiveIcon name="close" /></button>
          </div>
          <ConversationComposer density="room" :has-tools="speechReady">
            <template #tools>
            <StudioTooltip v-if="speechReady" anchor :content="speechError || (busy || voiceActive ? c('waitForReply') : cs(speechButtonText))">
              <button class="hold-talk-btn" type="button" :aria-label="cs(speechButtonText)" :data-state="speechState" :disabled="speechButtonDisabled"
                @keydown.space.prevent="speechHold.keyDown" @keydown.enter.prevent="speechHold.keyDown" @keyup="speechHold.keyUp"
                @blur="speechHold.cancelHeld" @pointerdown.prevent="speechHold.pointerDown" @pointerup="speechHold.pointerUp" @pointercancel="speechHold.pointerCancel" @lostpointercapture="speechHold.pointerCancel"><ArchiveIcon name="sound" /></button>
            </StudioTooltip>
            </template>
            <label class="sr-only" for="room-chat-input">{{ c('chatInput') }}</label>
            <textarea id="room-chat-input" ref="inputRef" class="chat-input" v-model="inputText" rows="1" maxlength="16000" :placeholder="c('talkTo', { name: currentCharacter.name })"
              @keydown.enter.exact="submitChatOnEnter($event, handleSend)" @input="onInputChange"></textarea>
            <template #commit><StudioTooltip anchor :content="busy || voiceActive ? c('stopReply') : chatReady ? c('sendShortcut') : chatGptUsagePaused ? c('checkUsage') : c('firstConnect')">
              <StudioSendButton id="room-chat-submit" :send-label="c('sendMessage')" :stop-label="c('stopReply')" :busy="busy || voiceActive" :disabled="chatMutationBusy || storyBusy || !chatReady || !inputText.trim() || storage.writeBlocked.value"
                :turn-id="lastUserMessage?.mid || ''" :completed="Boolean(replyAnnouncement) && !chatError && !lastAssistantMessage?.stopped"
                :context="activeChar" :message-host="chatListRef" @send="handleSend" @stop="stopEverything" />
            </StudioTooltip></template>
          </ConversationComposer>
          <div v-if="chatProvider === 'chatgpt' && chatGpt.ready.value" class="room-chatgpt-plan-bar">
            <span class="room-chatgpt-plan-label">{{ c('subscriptionUsage', { model: chatGpt.selectedModelName.value }) }}</span>
            <a class="room-chatgpt-usage-link" :href="CHATGPT_USAGE_SETTINGS_URL" target="_blank" rel="noopener noreferrer" :aria-label="c('manageUsageNewWindow')">{{ c('manageUsage') }}</a>
          </div>
          <div v-if="storage.writeBlocked.value || chatError || chatGptUsagePaused" class="chat-error" :data-kind="storage.writeBlocked.value || chatGptUsagePaused ? 'warning' : chatErrorKind">
            <span role="status">{{ storage.writeBlocked.value ? c('writeBlocked') : chatError || chatGpt.statusText.value }}</span>
            <div v-if="showChatGptUsageActions" class="chat-error-actions">
              <a class="btn btn-primary btn-sm" :href="CHATGPT_USAGE_SETTINGS_URL" target="_blank" rel="noopener noreferrer">{{ c('manageUsage') }}</a>
              <button v-if="chatGptUsagePaused" class="btn btn-ghost btn-sm" type="button" :disabled="chatGpt.acting.value" @click="resumeChatGptUsage">{{ c('resumeSending') }}</button>
            </div>
            <button v-else-if="!storage.writeBlocked.value && chatProvider === 'chatgpt' && ['CHATGPT_REAUTH_REQUIRED', 'CHATGPT_PLAN_NOT_ENABLED', 'CHATGPT_SCOPE_DENIED'].includes(chatErrorCode)" class="btn btn-primary btn-sm" type="button" @click="openRoomPanel('settings')">{{ c('openChatGptSettings') }}</button>
          </div>
          <p class="sr-only" role="status" aria-live="polite">{{ !busy ? replyAnnouncement : '' }}</p>
        </div>
      </section>
    </section>
  </article>
</template>

<script setup lang="ts">
import { voiceEngineLabels } from '@/application/voice/enginePolicy'
import { chatRoomText as c, chatRoomStatus as cs } from '@/i18n/chatRoom'
import { chatViewFeedbackText as feedback } from '@/i18n/chatViewFeedback'
import { drawingConversationStarter } from '@/application/chat/drawingConversationStarter'
import { supportsRoomTools } from '@/config/chatApi'
import { StudioSlider, ToggleSwitch } from '@/components/chatSettingsControls'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import ConversationComposer from '@/components/ConversationComposer.vue'
import ChatMessageText from '@/components/ChatMessageText.vue'
import ChatTurnIndicator from '@/components/ChatTurnIndicator.vue'
import {
  useChatMessageArrival, useRoomPresentation, chatMessageBubbles, submitChatOnEnter,
} from '@/composables/chat/chatWindowHelpers'
import StudioSendButton from '@/components/ui/StudioSendButton.vue'
import '@/assets/css/chat.css'
import '@/assets/css/conversation-room.css'
import { pendingDesktopFileAction, takeDesktopFiles } from '@/composables/useDesktopFileDrop'
import { getDesktopWindowRole } from '@/platform/desktop/runtime'
import { useRoute } from 'vue-router'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, provide, ref, watch } from 'vue'
import { takeStudioRoomHandoff, type StudioRoomHandoff } from '@/utils/studioLiveBridge'
import { artworkRepository } from '@/storage/artworkRepository'
import { useResizeObserver, useTextareaAutosize } from '@vueuse/core'
import { useCharacterRoomSession } from '@/composables/chat/useCharacterRoomSession'
import { useChatRpSettings, useChatSceneState } from '@/composables/chat/useChatRpSettings'
import type { CompanionChatImage } from '@/types/companion'
import { CHATGPT_USAGE_SETTINGS_URL } from '@/composables/chat/useChatGptAuth'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import { companionChatAvatars } from '@/config/companionChatAvatars'
import { characterArtEntry } from '@/platform/characterArtState'
import { getCompanionAvatar } from '@/utils/companionRegistry'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useChatSpeechInteraction } from '@/composables/chat/useChatSpeechInteraction'
import { copyText } from '@/utils/clipboard'
import { buildChatExtraPayload, useChatAutoSummary } from '@/composables/chat/useChatAutoSummary'
import {
  loadChatApiSettings,
  loadChatModelControls,
  loadChatReadingControls,
  loadSpeechInputSettings,
  loadSpeechPopover,
  roomToolLoaders,
  useChatCardImport,
  useChatHistoryWindow,
  useChatRoomBackground,
  useChatRoomPanels,
} from '@/composables/chat/useChatRoomPanels'

const CompanionCharacterPicker = defineAsyncComponent(() => import('@/components/CompanionCharacterPicker.vue'))
const ChatCardPortrait = defineAsyncComponent(() => import('@/components/ChatCardPortrait.vue'))
const StoryAlbumDialog = defineAsyncComponent(() => import('@/components/story/StoryAlbumDialog.vue'))
const ChatStoryPicker = defineAsyncComponent(() => import('@/components/ChatStoryPicker.vue'))
const ChatHistoryRows = defineAsyncComponent(() => import('@/components/ChatHistoryRows.vue'))
const ChatCharacterStage = defineAsyncComponent(() => import('@/components/ChatCharacterStage.vue'))
const ChatActionsMenu = defineAsyncComponent(() => import('@/components/ChatActionsMenu.vue'))
// App's TaskCenter already loads this boundary before tools can open; keep its
// low-frequency use outside the room's static dependency closure.
const AsyncPanel = defineAsyncComponent(() => import('@/components/ui/AsyncPanel.vue'))

const route = useRoute()
const rpSettings = useChatRpSettings()
const sceneState = useChatSceneState()

const {
  chatListRef, characterStageRef, activeChar, busy, voiceActive, voiceStatusText,
  chatError, chatErrorKind, chatErrorCode, voiceCapabilityState, voiceCapabilityText, refreshVoiceStatus,
  playingMid, isSpeaking, autoVoice, volume, preparingRoom, storage,
  branchId, storyBranches, storyBusy, handleStoryAction, canRegenerateMessage,
  ollamaOnline, localStatusText, checkingChatStatus, refreshChatStatus,
  strataReady, strataAction, strataStatusText, strataError, setStrataRunning,
  strataProfile, strataProfiles, strataStatus, strataRunningLabel, strataSwitching, selectStrataProfile,
  museStatus, museStatusText, checkingMuse, refreshMuseStatus, chatGpt,
  models, currentModel, chatProvider, apiBaseUrl, hostApiBaseUrl, apiModel, apiKey, apiVendor,
  apiSettingsOpen, apiConfigHint, chatStatusText, statusKind, hostApiConfigured, hostApiModel,
  useHostConfig, apiConfigured, chatReady, isLocalHost, currentCharacter, affection,
  greetingIndex, currentGreetings, selectedGreeting, currentMessages,
  toolActivity, thinkingActivity, reasoning, userProfile, updateUserProfile,
  currentMemories, rememberMessage, updateMemory, deleteMemory, messageRemembered,
  onReasoningChange, webSearchEnabled, companionTools, setupTitle, inputText, streamingMid,
  replyAnnouncement, voice, setError, saveToHost, clearHostConfigAndRefresh,
  setChatProvider, saveApiSettings, clearApiCredential, onVolumeChange,
  handleSend, useStarter, onInputChange, prepareRoom, stopEverything,
  switchCharacter, clearCharacterConversation, clearBusy, clearLabel, chatMutationBusy,
  clearAllMemory, onAutoVoiceChange,
} = useCharacterRoomSession(
  { latest: () => { void latest() }, nearBottom: () => !showLatest.value },
  undefined,
  {
    rpState: rpSettings.rpState,
    sceneState,
    getExtraPayload: buildChatExtraPayload,
    onTurnCompleted(charId, activeBranchId) {
      void maybeAutoSummarize(charId, activeBranchId)
    },
  },
)

const currentSceneState = computed(() => sceneState.getSceneState(activeChar.value, branchId.value))
const {
  memorySummaryContext,
  lastAutoSummaryError,
  maybeAutoSummarize,
  illustratingMid,
  illustrateStatus,
  cancelIllustration,
  illustrateMessage,
} = useChatAutoSummary({
  activeChar, branchId, chatProvider, busy, storyBusy, isLocalHost, storage, rpSettings,
  currentCharacter, currentMessages, currentSceneState, useHostConfig, currentModel,
  apiBaseUrl, apiModel, apiKey, strataProfile,
  chatGptSelectedModel: chatGpt.selectedModel,
  chatGptClientId: chatGpt.activeClientId,
  userProfile,
  setError,
})

const chatGptUsagePaused = computed(() => chatProvider.value === 'chatgpt' && chatGpt.usagePaused.value)
const showChatGptUsageActions = computed(() => !storage.writeBlocked.value && chatProvider.value === 'chatgpt'
  && (chatGptUsagePaused.value || chatErrorCode.value === 'CHATGPT_USAGE_LIMIT'))

async function resumeChatGptUsage() {
  if (await chatGpt.resumeUsage()) setError('')
  else if (chatGpt.errorText.value) setError(chatGpt.errorText.value)
}
const cardFile = ref<HTMLInputElement>()
const allowCardImport = () => isLocalHost.value && !busy.value && !storyBusy.value && !chatMutationBusy.value && !storage.writeBlocked.value
const cardImport = useChatCardImport(allowCardImport, () => activeChar.value, switchCharacter, setError)
const cardImportLocked = computed(() => !allowCardImport() || cardImport.pending.value)
const dropRoute = useRoute()
function dropRoomFiles(event: DragEvent) {
  if (!event.defaultPrevented && getDesktopWindowRole() !== 'atelier') cardImport.drop(event)
}
watch([pendingDesktopFileAction, cardImportLocked, () => dropRoute.path], ([action, locked, path]) => {
  if (action === 'card' && !locked && path === '/chat' && getDesktopWindowRole() === 'atelier') {
    void cardImport.importFiles(takeDesktopFiles(action))
  }
}, { immediate: true, flush: 'post' })
const lastUserMessage = computed(() => currentMessages.value.findLast(message => message.role === 'user'))
const lastAssistantMessage = computed(() => currentMessages.value.findLast(message => message.role === 'assistant'))
const lastMessage = computed(() => currentMessages.value.at(-1))
const rpActive = computed(() => {
  const note = rpSettings.getAuthorNote(activeChar.value)
  return rpSettings.rpState.value.activePresetId !== 'default'
    || rpSettings.rpState.value.statusBarEnabled
    || Boolean(note.enabled && note.text.trim())
})
const affectionScore = computed(() => Math.round(affection.getScore(activeChar.value)))
const affectionLevel = computed(() => affection.getLevelInfo(activeChar.value))
const roomBackground = useChatRoomBackground(activeChar)
const storyReplayMounted = ref(false), storyReplayOpen = ref(false)
function openStoryReplay() {
  if (!isLocalHost || busy.value || storyBusy.value || chatMutationBusy.value) return
  voice.stop({ preserveMessageAudio: true, silent: true, preservePreparation: true })
  storyReplayMounted.value = true
  storyReplayOpen.value = true
}
watch([activeChar, branchId], () => { storyReplayOpen.value = false })
const voicePopoverOpen = ref(false)
const readingPopoverOpen = ref(false)
const voiceEngineSummary = computed(() => {
  const id = voice.availability.value.engineId
  if (id === 'off') return c('voiceOff')
  if (id === 'system') return c('systemVoice')
  if (id === 'openai-tts') return c('cloudVoice')
  if (id === 'gpt-sovits-native') return c('localGptSovits')
  if (id === 'irodori-tts') return c('localIrodori')
  return id ? voiceEngineLabels[id] : voice.availability.value.engine || c('notDetected')
})
const currentVoiceLabel = computed(() => {
  const voiceId = currentCharacter.value.voice
  if (!voiceId) return c('noVoice')
  return voice.availability.value.voiceLabels?.[voiceId] || `${currentCharacter.value.name}（${voiceId}）`
})
function onVoiceConfigChanged() {
  void refreshVoiceStatus()
}

async function applyCurrentRoomBackground(image: CompanionChatImage, successKey: 'backgroundApplied' | 'newArtBackground' = 'backgroundApplied') {
  const ok = await roomBackground.setBackground(image, activeChar.value)
  setError(ok ? feedback(successKey) : feedback('backgroundSaveFailed'), ok ? 'info' : 'warning', ok ? 3500 : 6000)
}
async function toggleCurrentRoomBackground(enabled: boolean) {
  const ok = await roomBackground.setEnabled(enabled, activeChar.value)
  if (!ok) setError(feedback('backgroundVisibilityFailed'), 'warning', 5000)
}
async function clearCurrentRoomBackground() {
  const ok = await roomBackground.clearBackground(activeChar.value)
  setError(ok ? feedback('defaultRestored') : feedback('defaultRestoreFailed'), ok ? 'info' : 'warning', ok ? 3000 : 6000)
}

provide('huiyu-set-room-bg', (image: CompanionChatImage) => {
  void applyCurrentRoomBackground(image)
})
provide('huiyu-room-bg-controls', {
  isCurrent: (image: CompanionChatImage | null | undefined) => roomBackground.isCurrentBackground(image, activeChar.value),
  set: (image: CompanionChatImage) => { void applyCurrentRoomBackground(image) },
  clear: () => { void clearCurrentRoomBackground() },
})

const studioHandoff = ref<StudioRoomHandoff | null>(null)
const studioHandoffThumb = ref('')
let studioHandoffObjectUrl = ''
function clearStudioHandoff() {
  studioHandoff.value = null
  studioHandoffThumb.value = ''
  if (studioHandoffObjectUrl) {
    URL.revokeObjectURL(studioHandoffObjectUrl)
    studioHandoffObjectUrl = ''
  }
}
function applyStudioHandoffBackground() {
  const item = studioHandoff.value
  if (!item) return
  void applyCurrentRoomBackground(item.image, 'newArtBackground')
}
async function resolveStudioHandoffThumb(item: StudioRoomHandoff) {
  const id = item.image.imageId || (/^(?:image-|img_|task-)/.test(item.image.path) ? item.image.path : '')
  if (!id) return
  try {
    const thumb = await artworkRepository.getThumbnail(id)
    if (studioHandoff.value?.at === item.at && thumb?.startsWith('data:image/')) {
      studioHandoffThumb.value = thumb
      return
    }
    const blob = await artworkRepository.getImage(id)
    if (studioHandoff.value?.at === item.at && blob && blob.size && blob.type.startsWith('image/')) {
      const nextUrl = URL.createObjectURL(blob)
      if (studioHandoffObjectUrl) URL.revokeObjectURL(studioHandoffObjectUrl)
      studioHandoffObjectUrl = nextUrl
      studioHandoffThumb.value = nextUrl
    }
  } catch { /* keep text-only card */ }
}
watch(() => [route.query.from, activeChar.value], ([from, char]) => {
  if (from !== 'studio' || typeof char !== 'string') return
  const item = takeStudioRoomHandoff(char)
  if (!item) return
  clearStudioHandoff()
  studioHandoff.value = item
  if (!inputText.value.trim()) {
    inputText.value = drawingConversationStarter(item.sceneTitle)
  }
  void resolveStudioHandoffThumb(item)
}, { immediate: true })
onBeforeUnmount(clearStudioHandoff)

function cycleGreeting(delta: number) {
  const count = currentGreetings.value.length
  if (count <= 1) return
  greetingIndex.value = (greetingIndex.value + delta + count) % count
}

const {
  roomPanel, roomPanelGeneration, roomPanelLabels, roomPanelDialog, focusRoomPanel,
  openRoomPanel, closeRoomPanel, onRoomPanelClosed, closeRoomPanelFromBackdrop,
  onUserProfileSave, focusSpeechPopover, returnSpeechFocus, focusSpeechSettings,
  bindSpeechSettingsOpen,
} = useChatRoomPanels({
  apiSettingsOpen,
  cardImportPending: computed(() => cardImport.pending.value),
  updateUserProfile,
})
const immersive = ref(false)
const presentationSuspended = useRoomPresentation('room')
const conversationCard = ref<HTMLElement>()
const compactHeader = ref(false)
useResizeObserver(conversationCard, ([entry]) => { compactHeader.value = entry.contentRect.width < 560 })
const {
  visibleMessages, hasEarlier, hasLater, paging, showLatest, latest, loadEarlier, loadLater, historyContent, historyAnchor, hasNewReply, jumpToLatest,
} = useChatHistoryWindow(chatListRef, currentMessages, computed(() => `${activeChar.value}:${branchId.value}`), streamingMid)
const arrivingMessages = useChatMessageArrival(() => currentMessages.value, () => `${activeChar.value}:${branchId.value}`, () => busy.value)
const currentLine = computed(() => {
  const reply = lastAssistantMessage.value
  return (reply && chatMessageBubbles(reply, rpSettings.activePreset.value.disableBubbleSplit).at(-1)) || selectedGreeting.value
})
function chooseStarter(text: string) { useStarter(text); void nextTick(() => inputRef.value?.focus()) }
function toggleImmersive() { immersive.value = !immersive.value; if (!immersive.value) void latest() }
function onHistoryEnd(event: KeyboardEvent) {
  if (!currentMessages.value.length) return
  event.preventDefault()
  jumpToLatest()
}
function quoteMessage(text: string) {
  const input = inputRef.value
  if (!input) return
  if (!text) { setError(feedback('noQuoteBody'), 'info'); return }
  const chars = Array.from(text)
  const excerpt = chars.length > 140 ? chars.slice(0, 140).join('') + '…' : text
  const next = `> ${excerpt}\n\n${inputText.value}`
  if (next.length > input.maxLength) { setError(feedback('quoteLimit'), 'info'); return }
  inputText.value = next
  onInputChange()
  void nextTick(() => {
    if (!input.isConnected || inputText.value !== next) return
    input.focus({ preventScroll: true })
    input.setSelectionRange(next.length, next.length)
  })
}
async function copyMessage(content: string) {
  if (await copyText(content)) setError(feedback('copied'), 'info', 1800)
  else setError(feedback('copyFailed'), 'warning')
}

const {
  speechSettingsOpen, speechNotice, speechState, speechError, speechAutoListening,
  speechReady, speechButtonDisabled, speechButtonText, speechSessionActive,
  speechHold, onSpeechSettingsSaved, onSpeechSessionEnd,
} = useChatSpeechInteraction({
  currentCharacter,
  chatReady,
  busy: computed(() => busy.value || storyBusy.value || chatMutationBusy.value || voiceActive.value || roomPanel.value === 'settings'),
  inputText,
  onInputChange,
  handleSend: accepted => handleSend(undefined, undefined, accepted),
})
bindSpeechSettingsOpen(speechSettingsOpen)
const avatar = computed(() => companionChatAvatars[activeChar.value] || characterArtEntry(activeChar.value)?.thumbnailUrl || getCompanionAvatar(activeChar.value)?.thumbnailUrl || currentCharacter.value.image)
const activityText = computed(() => illustrateStatus.value || toolActivity.value || (thinkingActivity.value ? c('thinking') : '')
  || (speechState.value === 'error' ? speechError.value : '')
  || (voiceActive.value ? voiceStatusText.value : '') || (isSpeaking.value ? c('speaking') : '') || (busy.value ? c('responding') : '')
  || (['acquiring', 'capturing', 'recognizing'].includes(speechState.value) ? speechButtonText.value : '')
  || speechNotice.value || (speechSessionActive.value ? c('continuousChat') : speechAutoListening.value ? c('waitingWake') : ''))
const inputRef = ref<HTMLTextAreaElement>()
watch(branchId, () => { void nextTick(() => inputRef.value?.focus({ preventScroll: true })) })
useTextareaAutosize({ element: inputRef, input: inputText, maxHeight: 120 })
</script>

<style scoped>
.room-studio-handoff { display:flex; align-items:center; gap:var(--s-2); margin-bottom:var(--s-2); padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-elevated); }
.room-studio-handoff-thumb { width:40px; height:40px; flex:none; border-radius:var(--r-sm); object-fit:cover; }
.room-studio-handoff-copy { display:grid; min-width:0; margin-inline-end:auto; gap:2px; }
.room-studio-handoff-copy strong { color:var(--text-primary); font-size:var(--fs-label-xs); font-weight:600; }
.room-studio-handoff-copy span { color:var(--text-secondary); font-size:var(--fs-label-xs); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
</style>
