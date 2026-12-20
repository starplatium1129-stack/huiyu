<template>
  <section id="control-companion-channels" class="panel-card qq-settings" aria-labelledby="qq-settings-title">
    <header class="qq-heading">
      <h2 id="qq-settings-title" class="panel-heading"><ArchiveIcon name="chat" />{{ companionQqPanelText('title') }}</h2>
      <div class="qq-heading-meta">
        <span v-if="loaded" class="qq-status" role="status">{{ summaryLabel }}</span>
        <button
          v-if="loaded && bots.length > 0 && !creating"
          class="btn btn-ghost btn-sm"
          type="button"
          :disabled="busy || bots.length >= 16"
          @click="startCreate"
        >
          <ArchiveIcon name="plus" />{{ companionQqPanelText('add') }}</button>
      </div>
    </header>
    <p v-if="!workspace" class="field-help">{{ companionQqPanelText('workspace') }}</p>
    <template v-else>
      <div v-if="qqExtension && qqExtension.state !== 'ready'" class="qq-pair" role="status">
        <p class="field-help">
          {{ qqExtension.state === 'invalid' ? companionQqPanelText('invalidExtension') : companionQqPanelText('installExtension') }}
        </p>
        <code>{{ qqExtension.directory }}</code>
        <div class="qq-actions">
          <a class="btn btn-primary btn-sm" :href="qqExtension.downloadUrl" target="_blank" rel="noopener noreferrer">{{ companionQqPanelText('download', { version: qqExtension.version }) }}</a>
          <StudioCopyButton class="btn btn-ghost btn-sm" :label="companionQqPanelText('copyFolder')" :content-key="qqExtension.directory" :action="() => showCopyResult(copyText(qqExtension!.directory))" />
        </div>
      </div>
      <div v-if="bots.length > 0" class="qq-bot-list" role="group" :aria-label="companionQqPanelText('configuredBots')">
        <button
          v-for="bot in bots"
          :key="bot.id"
          type="button"
          class="qq-bot-chip"
          :data-selected="(!creating && selectedId === bot.id) || undefined"
          :aria-pressed="!creating && selectedId === bot.id"
          :disabled="busy"
          @click="selectBot(bot.id)"
        >
          <span class="qq-bot-chip-title">{{ botTitle(bot) }}</span>
          <span class="qq-bot-chip-meta">{{ phaseLabel(bot) }}</span>
          <ArchiveIcon name="success" class="qq-bot-chip-check" />
        </button>
      </div>

      <form v-if="loaded" class="qq-form" aria-labelledby="qq-settings-title" novalidate @submit.prevent="save">
        <section class="qq-form-section" aria-labelledby="qq-connection-title">
          <header class="qq-heading">
            <h3 id="qq-connection-title">{{ creating ? companionQqPanelText('newBot') : companionQqPanelText('connection') }}</h3>
            <div class="qq-actions">
              <ToggleSwitch v-model="enabled" :disabled="busy || !loaded">{{ companionQqPanelText('enable') }}</ToggleSwitch>
              <button v-if="creating && bots.length" class="btn btn-quiet btn-sm" type="button" :disabled="busy" @click="cancelCreate">{{ companionQqPanelText('cancelNew') }}</button>
            </div>
          </header>
          <div class="qq-fields">
            <div class="qq-field">
              <label class="field-label" for="qq-character">{{ companionQqPanelText('bindCard') }}</label>
              <StudioSelect
                id="qq-character"
                v-model="character"
                :label="companionQqPanelText('bindCard')"
                :groups="characterGroups"
                searchable
                :search-placeholder="companionQqPanelText('search')"
                :empty-text="companionQqPanelText('noCards')"
              >
                <template #value>{{ selectedCharacterName }}</template>
              </StudioSelect>
            </div>
            <div class="qq-field">
              <label class="field-label" for="qq-bot-name">{{ companionQqPanelText('botNote') }}</label>
              <input id="qq-bot-name" v-model.trim="botName" name="qq-bot-name" class="input"
                maxlength="40" autocomplete="off" :placeholder="companionQqPanelText('defaultName')" />
            </div>
          </div>
          <details class="qq-disclosure" :open="!activeBot || undefined">
            <StudioDisclosureSummary>
              <span>{{ companionQqPanelText('credentials') }}</span>
              <small v-if="savedSecret" class="qq-disclosure-value">{{ companionQqPanelText('saved') }}</small>
            </StudioDisclosureSummary>
            <div class="qq-fields qq-disclosure-body" data-disclosure-content>
              <div class="qq-field">
                <label class="field-label" for="qq-app-id">AppID</label>
                <input
                  id="qq-app-id"
                  ref="idField"
                  v-model.trim="appId"
                  name="qq-app-id"
                  class="input input-mono"
                  inputmode="numeric"
                  maxlength="24"
                  required
                  autocomplete="off"
                  :aria-invalid="Boolean(idError)"
                  :aria-describedby="idError ? 'qq-id-error' : undefined"
                />
                <p v-if="idError" id="qq-id-error" class="qq-error field-help">{{ idError }}</p>
              </div>
              <div class="qq-field">
                <label class="field-label" for="qq-app-secret">AppSecret</label>
                <input
                  id="qq-app-secret"
                  ref="secretField"
                  v-model.trim="secret"
                  name="qq-app-secret"
                  class="input input-mono"
                  type="password"
                  maxlength="512"
                  autocomplete="off"
                  :required="!savedSecret"
                  :aria-invalid="Boolean(secretError)"
                  :aria-describedby="secretError ? 'qq-secret-error' : savedSecret ? 'qq-secret-help' : undefined"
                />
                <p v-if="secretError" id="qq-secret-error" class="qq-error field-help">{{ secretError }}</p>
                <p v-else-if="savedSecret" id="qq-secret-help" class="field-help">{{ companionQqPanelText('keepSecret') }}</p>
              </div>
            </div>
          </details>

          <details class="qq-disclosure">
            <StudioDisclosureSummary>
              <span>{{ companionQqPanelText('relationship') }}</span>
              <small class="qq-disclosure-value">{{ ownerBondOptions.find(option => option.value === ownerBond)?.label }}</small>
            </StudioDisclosureSummary>
            <div class="qq-disclosure-body" data-disclosure-content>
              <fieldset class="qq-field" :aria-describedby="ownerBond !== 'default' ? 'qq-owner-bond-help' : undefined">
                <legend class="sr-only">{{ companionQqPanelText('bond') }}</legend>
                <div class="qq-radio-group studio-segments studio-segments--compact">
                  <AnimatedSelection target=":scope > .qq-radio-option:has(> input:checked)" />
                  <label v-for="option in ownerBondOptions" :key="option.value" class="qq-radio-option" :for="`qq-bond-${option.value}`">
                    <input
                      :id="`qq-bond-${option.value}`"
                      v-model="ownerBond"
                      class="sr-only"
                      type="radio"
                      name="qq-owner-bond"
                      :value="option.value"
                      :disabled="busy || !loaded"
                    />
                    <span>{{ option.label }}</span>
                  </label>
                </div>
                <template v-if="ownerBond !== 'default'">
                  <p id="qq-owner-bond-help" class="field-help">{{ companionQqPanelText('ownerOnly') }}</p>
                  <div class="qq-fields">
                    <div class="qq-field">
                      <label class="field-label" for="qq-owner-call-name">{{ companionQqPanelText('callName') }}</label>
                      <input
                        id="qq-owner-call-name"
                        v-model.trim="ownerCallName"
                        name="qq-owner-call-name"
                        class="input"
                        maxlength="40"
                        autocomplete="off"
                        :placeholder="companionQqPanelText('letCharacterDecide')"
                      />
                    </div>
                    <div class="qq-field">
                      <label class="field-label" for="qq-owner-note">{{ companionQqPanelText('relationNote') }}</label>
                      <input
                        id="qq-owner-note"
                        v-model.trim="ownerNote"
                        name="qq-owner-note"
                        class="input"
                        maxlength="200"
                        autocomplete="off"
                        :placeholder="companionQqPanelText('example')"
                      />
                    </div>
                  </div>
                </template>
              </fieldset>
            </div>
          </details>
        </section>

        <section class="qq-form-section" aria-labelledby="qq-reply-title">
          <h3 id="qq-reply-title">{{ companionQqPanelText('tools') }}</h3>
          <fieldset class="qq-field" :aria-describedby="chatProviderHelp ? 'qq-chat-provider-help' : undefined">
            <legend class="field-label">{{ companionQqPanelText('chatModel') }}</legend>
            <div class="qq-radio-group studio-segments studio-segments--compact">
              <AnimatedSelection target=":scope > .qq-radio-option:has(> input:checked)" />
              <label v-for="option in chatProviderOptions" :key="option.value" class="qq-radio-option" :for="`qq-provider-${option.value}`">
                <input
                  :id="`qq-provider-${option.value}`"
                  v-model="chatProvider"
                  class="sr-only"
                  type="radio"
                  name="qq-chat-provider"
                  :value="option.value"
                  :disabled="busy || !loaded"
                />
                <span>{{ option.label }}</span>
              </label>
            </div>
            <div v-if="chatProviderHelp || (usesChatGpt && chatGptNotice)" class="qq-field-notes">
              <div v-if="usesChatGpt && chatGptNotice" class="qq-service-status" :class="{ 'qq-error': chatGptNeedsAttention }" role="status">
                <ArchiveIcon :name="chatGptNeedsAttention ? 'warning' : 'success'" />
                <span>{{ chatGptNotice }}</span>
                <RouterLink v-if="chatGptNeedsAttention" class="qq-inline-link" to="/chat">{{ companionQqPanelText('openRoom') }}</RouterLink>
              </div>
              <p v-if="chatProviderHelp" id="qq-chat-provider-help" class="field-help">{{ chatProviderHelp }}</p>
            </div>
          </fieldset>

          <div class="qq-fields qq-form-row">
            <fieldset class="qq-field" :aria-describedby="drawing || groupDrawing ? 'qq-drawing-help' : undefined">
              <legend class="field-label">{{ companionQqPanelText('localDrawing') }}</legend>
              <div class="qq-actions">
                <ToggleSwitch v-model="drawing" :label="companionQqPanelText('privateDrawing')" :disabled="busy || !loaded">{{ companionQqPanelText('privateChat') }}</ToggleSwitch>
                <ToggleSwitch v-model="groupDrawing" :label="companionQqPanelText('groupDrawing')" :disabled="busy || !loaded">{{ companionQqPanelText('pairedGroup') }}</ToggleSwitch>
              </div>
              <p v-if="drawing || groupDrawing" id="qq-drawing-help" class="field-help">{{ drawingHelp }}</p>
            </fieldset>
            <fieldset v-if="!groupMuse" class="qq-field">
              <legend class="field-label">{{ companionQqPanelText('groupInteractions') }}</legend>
              <ToggleSwitch v-model="groupNaturalReplies" :disabled="busy || !loaded" aria-describedby="qq-natural-replies-help">{{ companionQqPanelText('naturalReplies') }}</ToggleSwitch>
              <p id="qq-natural-replies-help" class="field-help">{{ companionQqPanelText('requiresGroupOwner') }}</p>
            </fieldset>
          </div>

          <fieldset class="qq-field" :aria-describedby="voiceMode !== 'off' ? 'qq-voice-help' : undefined">
            <legend class="field-label">{{ companionQqPanelText('voiceReplies') }}</legend>
            <div class="qq-radio-group studio-segments studio-segments--compact">
              <AnimatedSelection target=":scope > .qq-radio-option:has(> input:checked)" />
              <label v-for="option in voiceModeOptions" :key="option.value" class="qq-radio-option" :for="`qq-voice-${option.value}`">
                <input
                  :id="`qq-voice-${option.value}`"
                  v-model="voiceMode"
                  class="sr-only"
                  type="radio"
                  name="qq-voice-mode"
                  :value="option.value"
                  :disabled="busy || !loaded"
                />
                <span>{{ option.label }}</span>
              </label>
            </div>
            <div v-if="voiceMode !== 'off'" class="qq-fields qq-voice-extras">
              <div class="qq-field">
                <label class="field-label" for="qq-voice-profile">{{ companionQqPanelText('voice') }}</label>
                <StudioSelect
                  id="qq-voice-profile"
                  v-model="voiceProfile"
                  :label="companionQqPanelText('voice')"
                  :options="voiceProfileOptions"
                />
              </div>
              <ToggleSwitch v-model="groupVoice" :disabled="busy || !loaded">{{ companionQqPanelText('groupVoice') }}</ToggleSwitch>
            </div>
            <div v-if="voiceMode !== 'off'" class="qq-field-notes">
              <div v-if="voiceNotice" class="qq-service-status" :class="{ 'qq-error': voiceNeedsAttention }" role="status">
                <ArchiveIcon :name="voiceNeedsAttention ? 'warning' : 'success'" />
                <span>{{ voiceNotice }}</span>
                <RouterLink v-if="voiceNeedsAttention" class="qq-inline-link" to="/control?section=control-voice">{{ companionQqPanelText('openVoice') }}</RouterLink>
              </div>
              <p id="qq-voice-help" class="field-help">{{ companionQqPanelText('voiceCommandPrefix') }}<code>{{ companionChatCommands.requestVoice }}</code>{{ companionQqPanelText('voiceCommandSuffix') }}</p>
            </div>
          </fieldset>
        </section>

        <details v-if="showMuseDisclosure" class="qq-disclosure" :open="groupMuse || privateMuse || undefined">
          <StudioDisclosureSummary>{{ companionQqPanelText('muse') }}</StudioDisclosureSummary>
          <div class="qq-disclosure-body" data-disclosure-content>
            <div class="qq-actions">
              <ToggleSwitch v-model="privateMuse">{{ companionQqPanelText('ownerPrivate') }}</ToggleSwitch>
              <ToggleSwitch v-model="groupMuse" aria-describedby="qq-muse-help">{{ companionQqPanelText('boundGroups') }}</ToggleSwitch>
            </div>
            <p id="qq-muse-help" class="field-help">{{ companionQqPanelText('museReplies') }}</p>
            <div v-if="groupMuse" class="qq-field">
              <label class="field-label" for="qq-muse-context">{{ companionQqPanelText('context') }}</label>
              <StudioSelect id="qq-muse-context" v-model="museContextLimit" :label="companionQqPanelText('context')" :options="contextOptions" />
            </div>
            <ToggleSwitch v-if="groupMuse" v-model="groupMuseAll">{{ companionQqPanelText('nonMentions') }}</ToggleSwitch>
            <ToggleSwitch v-if="groupMuse || privateMuse" v-model="museProactive">{{ companionQqPanelText('proactive') }}</ToggleSwitch>
            <p v-if="activeBot?.groupMuseStatus" class="field-help" role="status">{{ museStatusLabels[activeBot.groupMuseStatus] }}</p>
          </div>
        </details>

        <div class="qq-actions qq-form-footer">
          <button class="btn btn-primary btn-sm" type="submit" :disabled="busy || !loaded">
            {{ busy ? companionQqPanelText('processing') : creating ? companionQqPanelText('addConnect') : companionQqPanelText('saveConnection') }}
          </button>
          <button
            v-if="activeBot"
            class="btn btn-ghost btn-sm"
            type="button"
            :disabled="busy || !activeBot.enabled"
            @click="pair"
          >
            {{ activeBot.paired ? companionQqPanelText('rebindOwner') : companionQqPanelText('ownerCode') }}
          </button>
          <template v-if="activeBot">
            <button
              v-if="!confirmDelete"
              class="btn btn-quiet btn-sm"
              type="button"
              :disabled="busy"
              @click="confirmDelete = true"
            >{{ companionQqPanelText('deleteBot') }}</button>
            <span v-else class="qq-delete-confirm" role="group" :aria-label="companionQqPanelText('confirmBot')">
              <span class="field-help">{{ companionQqPanelText('deleteQuestion') }}</span>
              <button class="btn btn-ghost btn-sm qq-danger-btn" type="button" :disabled="busy" @click="removeBot">{{ companionQqPanelText('confirmDelete') }}</button>
              <button class="btn btn-quiet btn-sm" type="button" :disabled="busy" @click="confirmDelete = false">{{ companionQqPanelText('cancel') }}</button>
            </span>
          </template>
        </div>
        <p v-if="activeBot?.detail" class="field-help" role="status">{{ activeBot.detail }}</p>
      </form>
      <p v-else-if="!feedback" class="field-help" role="status">{{ companionQqPanelText('reading') }}</p>

      <div v-if="pairCommand" class="qq-pair">
        <p class="field-help">{{ companionQqPanelText('ownerInstructions') }}</p>
        <code>{{ pairCommand }}</code>
        <StudioCopyButton class="btn btn-ghost btn-sm" :label="companionQqPanelText('copyOwner')" :content-key="pairCommand" :action="() => showCopyResult(copyText(pairCommand))" />
      </div>

      <section v-if="activeBot?.friends" class="qq-groups" aria-labelledby="qq-friends-title">
        <header class="qq-heading">
          <h3 id="qq-friends-title" ref="friendHeading" tabindex="-1">{{ companionQqPanelText('friendAllowlist') }}</h3>
          <span class="qq-status" role="status">{{ activeBot.friends.length ? companionQqPanelText('friendCount', { length: activeBot.friends.length }) : companionQqPanelText('noFriends') }}</span>
        </header>
        <form class="qq-group-form" aria-labelledby="qq-friends-title" @submit.prevent="pairFriend">
          <div class="qq-field">
            <label class="field-label" for="qq-friend-name">{{ companionQqPanelText('friendNote') }}</label>
            <input id="qq-friend-name" v-model.trim="friendLabel" name="label" class="input" maxlength="40" autocomplete="off" />
          </div>
          <button class="btn btn-ghost btn-sm" type="submit" :disabled="busy || !activeBot.enabled">{{ companionQqPanelText('friendCode') }}</button>
        </form>
        <div v-if="friendPairCommand" class="qq-pair">
          <p class="field-help">{{ companionQqPanelText('friendInstructions') }}</p>
          <code>{{ friendPairCommand }}</code>
          <StudioCopyButton class="btn btn-ghost btn-sm" :label="companionQqPanelText('copyFriend')" :content-key="friendPairCommand" :action="() => showCopyResult(copyText(friendPairCommand))" />
        </div>
        <ul v-if="activeBot.friends.length" class="qq-group-list" :aria-label="companionQqPanelText('boundFriends')">
          <li v-for="friend in activeBot.friends" :key="friend.id">
            <span>{{ friend.label }}</span>
            <button class="btn btn-ghost btn-sm" type="button" :aria-label="companionQqPanelText('removeNamedFriend', { label: friend.label })" :disabled="busy" @click="removeFriend(friend.id)">{{ companionQqPanelText('removeFriend') }}</button>
          </li>
        </ul>
      </section>

      <section v-if="activeBot" class="qq-groups" aria-labelledby="qq-groups-title">
        <header class="qq-heading">
          <h3 id="qq-groups-title" ref="groupHeading" tabindex="-1">{{ companionQqPanelText('groups', { value: botTitle(activeBot) }) }}</h3>
          <span class="qq-status" role="status">{{ activeBot.groups.length ? companionQqPanelText('groupCount', { length: activeBot.groups.length }) : companionQqPanelText('noGroups') }}</span>
        </header>
        <p v-if="!activeBot.groups.length" class="field-help">{{ companionQqPanelText('joinGroup') }}</p>
        <form class="qq-group-form" aria-labelledby="qq-groups-title" @submit.prevent="pairGroup">
          <div class="qq-field">
            <label class="field-label" for="qq-group-name">{{ companionQqPanelText('groupNote') }}</label>
            <input id="qq-group-name" v-model.trim="groupLabel" name="label" class="input" maxlength="40" />
          </div>
          <button class="btn btn-ghost btn-sm" type="submit" :disabled="busy || !activeBot.enabled">{{ companionQqPanelText('groupCode') }}</button>
        </form>
        <div v-if="groupPairCommand" class="qq-pair">
          <p class="field-help">{{ companionQqPanelText('groupInstructions') }}</p>
          <code>{{ groupPairCommand }}</code>
          <StudioCopyButton class="btn btn-ghost btn-sm" :label="companionQqPanelText('copyGroup')" :content-key="groupPairCommand" :action="() => showCopyResult(copyText(groupPairCommand))" />
        </div>
        <ul v-if="activeBot.groups.length" class="qq-group-list" :aria-label="companionQqPanelText('boundQqGroups')">
          <li v-for="group in activeBot.groups" :key="group.id">
            <span class="qq-group-meta">
              <span>{{ group.label }}</span>
              <small v-if="group.ownerBound" class="qq-group-badge">{{ companionQqPanelText('ownerPaired') }}</small>
              <small v-else-if="ownerBond !== 'default'" class="qq-group-badge">{{ companionQqPanelText('ownerPending') }}</small>
            </span>
            <button class="btn btn-ghost btn-sm" type="button" :aria-label="companionQqPanelText('unpairNamed', { label: group.label })" :disabled="busy" @click="removeGroup(group.id)">{{ companionQqPanelText('unpair') }}</button>
          </li>
        </ul>
      </section>

      <p v-if="feedback" class="qq-error field-help" role="alert">{{ feedback }}</p>
      <div class="qq-actions">
        <a class="btn btn-ghost btn-sm" href="https://q.qq.com/qqbot/" target="_blank" rel="noopener noreferrer">{{ companionQqPanelText('qqPlatform') }}<ArchiveIcon name="chevron-down" /></a>
        <button v-if="!loaded && feedback" class="btn btn-ghost btn-sm" type="button" @click="refresh">{{ companionQqPanelText('reload') }}</button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { companionQqPanelText } from '@/i18n/companionQqPanel'

import { companionChatCommands } from '@/api/companionChatCommands'

import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { copyText } from '@/utils/clipboard'
import { showCopyResult } from '@/composables/useToast'
import {
  chatProviderOptions, contextOptions, museStatusLabels, ownerBondOptions, phaseLabel, voiceModeOptions,
} from './companion-qq/qqSettingsPresentation'
import { useQqBotSettings } from './companion-qq/useQqBotSettings'

const props = defineProps<{ active: boolean }>()
const {
  workspace, loaded, bots, qqExtension, selectedId, creating, confirmDelete, busy, feedback, activeBot, summaryLabel,
  botName, appId, secret, character, ownerBond, ownerCallName, ownerNote, chatProvider,
  voiceMode, groupVoice, voiceProfile, voiceProfileOptions, enabled, drawing, groupDrawing, groupNaturalReplies, groupLabel,
  groupMuse, privateMuse, groupMuseAll, museContextLimit, museProactive, showMuseDisclosure,
  groupHeading, friendHeading, idField, secretField, savedSecret, idError, secretError, pairCommand, groupPairCommand,
  friendLabel, friendPairCommand,
  botTitle, characterGroups, selectedCharacterName,
  usesChatGpt, chatProviderHelp, chatGptNeedsAttention, chatGptNotice, drawingHelp, voiceNeedsAttention, voiceNotice,
  selectBot, startCreate, cancelCreate, refresh, save, removeBot, pair, pairGroup, removeGroup, pairFriend, removeFriend,
} = useQqBotSettings(() => props.active)
</script>

<style scoped>
.qq-settings,.qq-form,.qq-form-section,.qq-field,.qq-pair,.qq-groups,.qq-disclosure-body { display:grid; gap:var(--s-2); min-inline-size:0; }
.qq-settings { gap:var(--s-3); }
.qq-heading,.qq-heading-meta,.qq-actions,.qq-delete-confirm { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
.qq-heading { justify-content:space-between; }
.qq-heading h2 { margin:0; display:flex; align-items:center; gap:var(--s-2); }
.qq-actions .archive-icon,.qq-heading .archive-icon,.qq-service-status .archive-icon,.qq-bot-chip-check { inline-size:1em; block-size:1em; flex:none; }
.qq-status { color:var(--text-secondary); font-size:var(--fs-label); }
.qq-bot-list { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.qq-bot-chip { display:inline-flex; align-items:center; gap:var(--s-2); min-block-size:var(--control-height-sm); padding:var(--s-1) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-elevated); color:var(--text-primary); font-size:var(--fs-label-sm); cursor:pointer; }
.qq-bot-chip[data-selected='true'] { border-color:var(--accent); box-shadow:var(--selection-shadow); }
.qq-bot-chip:disabled,.qq-bot-chip:disabled .qq-bot-chip-meta { color:var(--text-disabled); cursor:not-allowed; }
.qq-bot-chip:not([data-selected]) .qq-bot-chip-check { visibility:hidden; }
.qq-bot-chip:focus-visible,.qq-disclosure > summary:focus-visible { outline:2px solid var(--focus-color); outline-offset:2px; }
.qq-bot-chip-title { font-weight:600; }
.qq-bot-chip-meta { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.qq-form { align-items:start; gap:var(--s-3); }
.qq-form-section { gap:var(--s-3); padding-block-start:var(--s-3); border-block-start:1px solid var(--border-soft); }
.qq-form-section h3,.qq-groups h3 { margin:0; font-size:var(--fs-body); }
.qq-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr)); gap:var(--s-3) var(--s-4); align-items:start; }
.qq-form-row { padding-block:var(--s-3); border-block:1px solid var(--border-soft); }
.qq-voice-extras { align-items:end; }
.qq-field { align-content:start; }
.qq-field :is(.input,.studio-select-wrapper) { min-inline-size:0; }
.qq-field .input { inline-size:100%; }
.qq-field .input[aria-invalid='true'] { border-color:var(--danger-text); }
.qq-field .toggle-switch,.qq-heading .toggle-switch { justify-self:start; font-size:var(--fs-label-sm); }
.qq-settings .qq-error,.qq-danger-btn { color:var(--danger-text); }
.qq-settings .field-help { margin:0; overflow-wrap:anywhere; }
.qq-pair { justify-items:start; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-elevated); }
.qq-pair code { color:var(--text-primary); overflow-wrap:anywhere; }
.qq-form fieldset,.qq-group-list { min-inline-size:0; padding:0; margin:0; border:0; }
.qq-field legend { margin-block-end:var(--s-1); }
.qq-radio-group.studio-segments { display:inline-flex; flex-wrap:wrap; width:fit-content; max-width:100%; }
.qq-radio-option { position:relative; z-index:var(--z-base); display:inline-flex; align-items:center; justify-content:center; min-block-size:var(--control-height-sm); padding:var(--s-1) var(--s-3); border-radius:var(--r-sm); color:var(--text-secondary); font-size:var(--fs-label-sm); font-weight:500; cursor:pointer; user-select:none; }
.qq-radio-option:has(> input:checked) { color:var(--text-primary); font-weight:600; }
.qq-radio-option:has(> input:focus-visible) { outline:none; box-shadow:var(--focus-shadow); }
.qq-radio-option:has(> input:disabled) { color:var(--text-disabled); cursor:not-allowed; }
.qq-field-notes,.qq-service-status { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1) var(--s-2); }
.qq-field-notes { gap:var(--s-1) var(--s-4); }
.qq-service-status { font-size:var(--fs-label-xs); color:var(--text-secondary); overflow-wrap:anywhere; }
.qq-service-status:not(.qq-error) .archive-icon { color:var(--success-text); }
.qq-inline-link { color:var(--accent); text-decoration:underline; text-underline-offset:3px; margin-inline-start:var(--s-1); }
.qq-disclosure { min-inline-size:0; border-block-start:1px solid var(--border-soft); color:var(--text-primary); font-size:var(--fs-label-sm); }
.qq-disclosure-value { margin-inline-start:auto; font-size:var(--fs-label-xs); color:var(--text-secondary); }
.qq-disclosure :deep(.qq-disclosure-value + .studio-disclosure-chevron) { margin-inline-start:0; }
.qq-disclosure-body { padding-block:var(--s-1) var(--s-2); }
.qq-form-footer { padding-block-start:var(--s-3); border-block-start:1px solid var(--border-soft); }
.qq-groups { padding-block-start:var(--s-3); border-block-start:1px solid var(--border-soft); }
.qq-group-form { display:flex; align-items:end; flex-wrap:wrap; gap:var(--s-2); }
.qq-group-form .qq-field { flex:1 1 12rem; }
.qq-group-list { display:grid; gap:var(--s-1); list-style:none; }
.qq-group-list li { display:flex; justify-content:space-between; align-items:center; gap:var(--s-2); padding-block:var(--s-1); border-block-end:1px solid var(--border-soft); }
.qq-group-meta { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); min-inline-size:0; }
.qq-group-badge { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.qq-group-list li span { min-inline-size:0; overflow-wrap:anywhere; }
.qq-group-list li button { flex-shrink:0; }
@media (pointer:coarse) {
  .qq-bot-chip,.qq-radio-option,.qq-disclosure > summary { min-block-size:44px; }
}
</style>
