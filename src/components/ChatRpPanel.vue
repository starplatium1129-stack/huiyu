<template>
  <section class="chat-rp-panel room-tool-panel" aria-labelledby="chatRpTitle">
    <header class="room-tool-heading">
      <div>
        <h2 id="chatRpTitle">{{ chatRoomRoleplayText('title', { characterName }) }}</h2>
      </div>
      <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomRoleplayText('close')" @click="emit('close')">
        <ArchiveIcon name="close" />
      </button>
    </header>
    <div class="room-tool-body rp-panel-body">
      <section class="rp-card" aria-labelledby="rpPresetHeading">
        <div class="rp-card-head">
          <h3 id="rpPresetHeading">{{ chatRoomRoleplayText('presets') }}</h3>
          <div class="rp-card-actions">
            <button type="button" class="btn btn-ghost btn-sm" @click="startNewPreset">{{ chatRoomRoleplayText('newPreset') }}</button>
            <button v-if="!activePreset.builtin" type="button" class="btn btn-ghost btn-sm" @click="startEditPreset">{{ chatRoomRoleplayText('edit') }}</button>
            <button type="button" class="btn btn-ghost btn-sm" @click="presetFile?.click()">{{ chatRoomRoleplayText('importAction') }}</button>
            <button type="button" class="btn btn-ghost btn-sm" @click="exportCurrentPreset">{{ chatRoomRoleplayText('exportAction') }}</button>
            <button v-if="!activePreset.builtin" type="button" class="btn btn-danger btn-sm" @click="removeCustomPreset">{{ chatRoomRoleplayText('deleteAction') }}</button>
          </div>
          <input ref="presetFile" type="file" accept=".json,application/json" hidden @change="onImportPreset" />
        </div>
        <div class="rp-preset-list" role="radiogroup" :aria-label="chatRoomRoleplayText('select')">
          <button
            v-for="preset in allPresets"
            :key="preset.id"
            type="button"
            role="radio"
            class="rp-preset-chip"
            :class="{ active: rpState.activePresetId === preset.id }"
            :aria-checked="rpState.activePresetId === preset.id"
            @click="rp.selectPreset(preset.id)"
          >
            <strong>{{ presetLabel(preset) }}</strong>
            <span v-if="preset.description">{{ presetLabel(preset, true) }}</span>
          </button>
        </div>

        <form v-if="presetEditorOpen" class="rp-preset-form" @submit.prevent="savePresetForm">
          <label class="studio-field-label" for="rp-preset-name">{{ chatRoomRoleplayText('name') }}</label>
          <input id="rp-preset-name" v-model="presetDraft.name" class="input" maxlength="60" :placeholder="chatRoomRoleplayText('nameExample')" required />
          <label class="studio-field-label" for="rp-preset-desc">{{ chatRoomRoleplayText('description') }}</label>
          <input id="rp-preset-desc" v-model="presetDraft.description" class="input" maxlength="160" :placeholder="chatRoomRoleplayText('descriptionHint')" />
          <label class="studio-field-label" for="rp-preset-prefix">{{ chatRoomRoleplayText('prefix') }}</label>
          <textarea id="rp-preset-prefix" v-model="presetDraft.systemPrefix" class="textarea rp-autosize" maxlength="4000" rows="3" :placeholder="chatRoomRoleplayText('prefixHint')"></textarea>
          <label class="studio-field-label" for="rp-preset-post">{{ chatRoomRoleplayText('postHistory') }}</label>
          <textarea id="rp-preset-post" v-model="presetDraft.postHistory" class="textarea rp-autosize" maxlength="4000" rows="2" :placeholder="chatRoomRoleplayText('postHint')"></textarea>
          <ToggleSwitch v-model="presetDraft.disableBubbleSplit" :label="chatRoomRoleplayText('longReply')">{{ chatRoomRoleplayText('longReplyHint') }}</ToggleSwitch>
          <div class="rp-form-actions">
            <button type="submit" class="btn btn-primary btn-sm">{{ chatRoomRoleplayText('savePreset') }}</button>
            <button type="button" class="btn btn-ghost btn-sm" @click="presetEditorOpen = false">{{ chatRoomRoleplayText('cancel') }}</button>
          </div>
        </form>
      </section>

      <section class="rp-card" aria-labelledby="rpGrowthHeading">
        <div class="rp-card-head">
          <h3 id="rpGrowthHeading">{{ chatRoomRoleplayText('relationship') }}</h3>
          <span v-if="affectionLevel" class="rp-meta">Lv.{{ affectionLevel.level }} {{ affectionLabel() }} · {{ affectionScore }}/100</span>
        </div>
        <div class="rp-toggle-stack">
          <ToggleSwitch :model-value="rpState.affectionPromptEnabled" :label="chatRoomRoleplayText('affection')" @update:model-value="rp.setAffectionPromptEnabled($event)">{{ chatRoomRoleplayText('affectionHelp') }}</ToggleSwitch>
          <ToggleSwitch :model-value="rpState.statusBarEnabled" :label="chatRoomRoleplayText('status')" @update:model-value="rp.setStatusBarEnabled($event)">{{ chatRoomRoleplayText('statusHelp') }}</ToggleSwitch>
        </div>
        <div v-if="affection" class="rp-inline-row">
          <label class="studio-field-label" for="rp-affection-range">{{ chatRoomRoleplayText('adjustAffection', { description: affectionLabel(true) }) }}</label>
          <input
            id="rp-affection-range"
            type="range"
            min="0"
            max="100"
            :value="affectionScore"
            @input="onAffectionRange($event)"
          />
        </div>
        <details v-if="sceneState" :key="characterId" ref="sceneDetails" class="rp-disclosure">
          <summary class="rp-disclosure-summary">
            <ArchiveIcon class="rp-disclosure-chevron" name="chevron-down" />
            <span>{{ chatRoomRoleplayText('scene') }}</span>
            <span class="rp-summary-pill">{{ sceneConfigured ? chatRoomRoleplayText('configured') : chatRoomRoleplayText('unset') }}</span>
          </summary>
          <div class="rp-disclosure-body">
            <div class="rp-number-grid">
              <label>
                <span>{{ chatRoomRoleplayText('location') }}</span>
                <input class="input" maxlength="80" :placeholder="chatRoomRoleplayText('locationExample')"
                  :value="currentScene.location" @change="onSceneField('location', $event)" />
              </label>
              <label>
                <span>{{ chatRoomRoleplayText('outfit') }}</span>
                <input class="input" maxlength="160" :placeholder="chatRoomRoleplayText('outfitExample')"
                  :value="currentScene.outfit" @change="onSceneField('outfit', $event)" />
              </label>
            </div>
          </div>
        </details>
        <div v-if="roomBackground" class="rp-bg-controls">
          <template v-if="roomBackground.entry.value">
            <div class="rp-inline-row">
              <ToggleSwitch :model-value="roomBackground.entry.value.enabled" :label="chatRoomRoleplayText('showBackground')" @update:model-value="onToggleRoomBackground($event)">{{ chatRoomRoleplayText('background', { name: roomBackground.entry.value.image.name }) }}</ToggleSwitch>
              <button type="button" class="btn btn-quiet btn-sm" @click="onClearRoomBackground">{{ chatRoomRoleplayText('resetBackground') }}</button>
            </div>
            <p v-if="roomBackground.imageMissing.value" class="rp-error" role="status">{{ chatRoomRoleplayText('missingBackground') }}</p>
            <StudioSlider
              class="rp-bg-opacity-slider"
              compact
              :label="chatRoomRoleplayText('opacity')"
              :min="0.12"
              :max="0.45"
              :step="0.02"
              :model-value="roomBackground.entry.value.opacity"
              :format-value="v => `${Math.round(v * 100)}%`"
              @update:model-value="roomBackground.setOpacity($event, characterId)"
            />
          </template>
          <p v-else class="rp-help">{{ chatRoomRoleplayText('backgroundHelp') }}</p>
        </div>
      </section>

      <details :key="characterId" ref="noteDetails" class="rp-disclosure">
        <summary class="rp-disclosure-summary">
          <ArchiveIcon class="rp-disclosure-chevron" name="chevron-down" />
          <span>{{ chatRoomRoleplayText('direction') }}</span>
          <span class="rp-summary-pill">{{ noteStatus }}</span>
        </summary>
        <div class="rp-disclosure-body">
          <ToggleSwitch :model-value="noteDraft.enabled" :label="chatRoomRoleplayText('enableDirection')" @update:model-value="updateNote({ enabled: $event })">{{ chatRoomRoleplayText('enable') }}</ToggleSwitch>
          <p class="rp-help">{{ chatRoomRoleplayText('directionHelp', { characterName }) }}</p>
          <div class="rp-inline-row">
            <label class="studio-field-label" for="rp-note-depth">{{ chatRoomRoleplayText('depth') }}</label>
            <input
              id="rp-note-depth"
              type="number"
              class="input rp-depth-input"
              min="0"
              max="24"
              :value="noteDraft.depth"
              @change="onDepthChange($event)"
            />
          </div>
          <label class="sr-only" for="rp-note-text">{{ chatRoomRoleplayText('note') }}</label>
          <textarea
            id="rp-note-text"
            :value="noteDraft.text"
            class="textarea rp-autosize"
            maxlength="2000"
            rows="3"
            :placeholder="chatRoomRoleplayText('noteExample')"
            @input="onNoteInput($event)"
          ></textarea>
        </div>
      </details>

      <section class="rp-card" aria-labelledby="rpBudgetHeading">
        <div class="rp-card-head">
          <h3 id="rpBudgetHeading">{{ chatRoomRoleplayText('budget') }}</h3>
          <span class="rp-meta">{{ chatRoomRoleplayText('budgetCompact', { maxMessages: rpState.contextBudget.maxMessages, value: Math.round(rpState.contextBudget.maxChars / 1000) }) }}</span>
        </div>
        <div class="rp-tier-segments studio-segments studio-segments--compact" role="radiogroup" :aria-label="chatRoomRoleplayText('tier')">
          <AnimatedSelection />
          <button
            v-for="tier in CONTEXT_BUDGET_TIERS"
            :key="tier.id"
            type="button"
            role="radio"
            :aria-checked="isTierActive(tier.maxMessages, tier.maxChars)"
            :class="{ active: isTierActive(tier.maxMessages, tier.maxChars) }"
            @click="rp.setContextBudget({ maxMessages: tier.maxMessages, maxChars: tier.maxChars })"
          >
            {{ tierLabel(tier) }}
          </button>
        </div>
        <details class="rp-disclosure" :open="customBudget">
          <summary class="rp-disclosure-summary">
            <ArchiveIcon class="rp-disclosure-chevron" name="chevron-down" />
            <span>{{ chatRoomRoleplayText('customBudget') }}</span>
            <span class="rp-summary-pill">{{ chatRoomRoleplayText('budgetDetails', { maxMessages: rpState.contextBudget.maxMessages, maxChars: rpState.contextBudget.maxChars }) }}</span>
          </summary>
          <div class="rp-disclosure-body">
            <div class="rp-number-grid">
              <label>
                <span>{{ chatRoomRoleplayText('messageLimit') }}</span>
                <input
                  type="number"
                  class="input"
                  min="8"
                  max="120"
                  :value="rpState.contextBudget.maxMessages"
                  @change="onBudgetChange('maxMessages', $event)"
                />
              </label>
              <label>
                <span>{{ chatRoomRoleplayText('characterLimit') }}</span>
                <input
                  type="number"
                  class="input"
                  min="4000"
                  max="120000"
                  step="2000"
                  :value="rpState.contextBudget.maxChars"
                  @change="onBudgetChange('maxChars', $event)"
                />
              </label>
            </div>
          </div>
        </details>
      </section>

      <details class="rp-disclosure">
        <summary class="rp-disclosure-summary">
          <ArchiveIcon class="rp-disclosure-chevron" name="chevron-down" />
          <span>{{ chatRoomRoleplayText('sampling') }}</span>
        </summary>
        <div class="rp-disclosure-body">
          <p class="rp-help">{{ chatRoomRoleplayText('samplingHint', { value: provider === 'chatgpt' ? chatRoomRoleplayText('ignoresSampling') : chatRoomRoleplayText('samplingApplies') }) }}</p>
          <div class="rp-number-grid">
            <label>
              <span>Temperature (0–2)</span>
              <input type="number" class="input" min="0" max="2" step="0.05" :placeholder="chatRoomRoleplayText('defaultValue')"
                :value="rpState.sampling.temperature ?? ''" @change="onSamplingChange('temperature', $event)" />
            </label>
            <label>
              <span>Top P (0–1)</span>
              <input type="number" class="input" min="0" max="1" step="0.05" :placeholder="chatRoomRoleplayText('defaultValue')"
                :value="rpState.sampling.topP ?? ''" @change="onSamplingChange('topP', $event)" />
            </label>
            <label>
              <span>Max Tokens (64–16384)</span>
              <input type="number" class="input" min="64" max="16384" step="64" :placeholder="chatRoomRoleplayText('defaultValue')"
                :value="rpState.sampling.maxTokens ?? ''" @change="onSamplingChange('maxTokens', $event)" />
            </label>
            <label>
              <span>Frequency Penalty (-2–2)</span>
              <input type="number" class="input" min="-2" max="2" step="0.05" :placeholder="chatRoomRoleplayText('defaultValue')"
                :value="rpState.sampling.frequencyPenalty ?? ''" @change="onSamplingChange('frequencyPenalty', $event)" />
            </label>
            <label>
              <span>Presence Penalty (-2–2)</span>
              <input type="number" class="input" min="-2" max="2" step="0.05" :placeholder="chatRoomRoleplayText('defaultValue')"
                :value="rpState.sampling.presencePenalty ?? ''" @change="onSamplingChange('presencePenalty', $event)" />
            </label>
            <label>
              <span>{{ chatRoomRoleplayText('dry') }}</span>
              <input type="number" class="input" min="0" max="4" step="0.05" :placeholder="chatRoomRoleplayText('defaultValue')"
                :value="rpState.sampling.dryMultiplier ?? ''" @change="onSamplingChange('dryMultiplier', $event)" />
            </label>
          </div>
          <div class="rp-form-actions">
            <button type="button" class="btn btn-ghost btn-sm" @click="rp.resetSampling()">{{ chatRoomRoleplayText('restoreDefaults') }}</button>
          </div>
        </div>
      </details>

      <details class="rp-disclosure">
        <summary class="rp-disclosure-summary">
          <ArchiveIcon class="rp-disclosure-chevron" name="chevron-down" />
          <span>{{ chatRoomRoleplayText('regexRules', { length: rpState.regexRules.length }) }}</span>
        </summary>
        <div class="rp-disclosure-body">
          <p class="rp-help">{{ chatRoomRoleplayText('regexHelp') }}</p>
          <div v-if="rpState.regexRules.length" class="rp-regex-list">
            <article v-for="rule in rpState.regexRules" :key="rule.id" class="rp-regex-item">
              <div class="rp-regex-meta">
                <strong>{{ rule.name }}</strong>
                <code>/{{ rule.pattern }}/{{ rule.flags }}</code>
              </div>
              <div class="rp-regex-controls">
                <ToggleSwitch :model-value="rule.enabled" :label="chatRoomRoleplayText('enableRule', { name: rule.name })" @update:model-value="rp.toggleRegexRule(rule.id, $event)" />
                <button type="button" class="btn btn-quiet btn-sm" @click="rp.deleteRegexRule(rule.id)">{{ chatRoomRoleplayText('deleteAction') }}</button>
              </div>
            </article>
          </div>
          <form class="rp-regex-form" @submit.prevent="addRegexRule">
            <div class="rp-number-grid">
              <label>
                <span>{{ chatRoomRoleplayText('ruleName') }}</span>
                <input v-model="regexDraft.name" class="input" maxlength="60" :placeholder="chatRoomRoleplayText('ruleExample')" />
              </label>
              <label>
                <span>{{ chatRoomRoleplayText('flags') }}</span>
                <input v-model="regexDraft.flags" class="input" maxlength="8" placeholder="g" />
              </label>
            </div>
            <label class="studio-field-label" for="rp-regex-pattern">{{ chatRoomRoleplayText('pattern') }}</label>
            <input id="rp-regex-pattern" v-model="regexDraft.pattern" class="input" maxlength="200" :placeholder="chatRoomRoleplayText('patternExample')" />
            <label class="studio-field-label" for="rp-regex-replace">{{ chatRoomRoleplayText('replacement') }}</label>
            <input id="rp-regex-replace" v-model="regexDraft.replacement" class="input" maxlength="500" :placeholder="chatRoomRoleplayText('replacementHint')" />
            <p v-if="regexError" class="rp-error" role="status">{{ regexError }}</p>
            <div class="rp-form-actions">
              <button type="submit" class="btn btn-ghost btn-sm">{{ chatRoomRoleplayText('addRule') }}</button>
            </div>
          </form>
        </div>
      </details>
    </div>
  </section>
</template>

<script setup lang="ts">
import { chatRoomRoleplayText, type ChatRoomRoleplayMessageKey } from '@/i18n/chatRoomRoleplay'

import { computed, shallowRef, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import { useChatRpPanel } from '@/composables/chat/useChatRpPanel'
import type { useChatRpSettings, useChatSceneState } from '@/composables/chat/useChatRpSettings'
import type { useCompanionAffection } from '@/composables/useCompanionAffection'
import type { useChatRoomBackground } from '@/composables/chat/useChatRoomPanels'

const props = defineProps<{
  rp: ReturnType<typeof useChatRpSettings>
  characterId: string
  branchId?: string
  characterName: string
  provider: string
  affection?: ReturnType<typeof useCompanionAffection>
  sceneState?: ReturnType<typeof useChatSceneState>
  roomBackground?: ReturnType<typeof useChatRoomBackground>
}>()

const emit = defineEmits<{
  close: []
  notice: [message: string, kind?: 'info' | 'warning' | 'error']
}>()

const {
  CONTEXT_BUDGET_TIERS, rpState, allPresets, activePreset, noteDraft,
  affectionScore, affectionLevel, currentScene, onAffectionRange, onSceneField,
  presetFile, presetEditorOpen, presetDraft, startNewPreset, startEditPreset,
  savePresetForm, removeCustomPreset, exportCurrentPreset, onImportPreset,
  updateNote, onNoteInput, onDepthChange, isTierActive, onBudgetChange,
  onSamplingChange, regexDraft, regexError, addRegexRule,
} = useChatRpPanel(props, emit)

// Display metadata only. Preset exports, prompts and runtime settings keep their original values.
const builtinMetadata: Readonly<Record<string, readonly [ChatRoomRoleplayMessageKey, ChatRoomRoleplayMessageKey] | undefined>> = {
  'default': ['defaultName', 'defaultDesc'],
  'novel-rp': ['novelrpName', 'novelrpDesc'],
  'casual-chat': ['casualchatName', 'casualchatDesc'],
  'creative-free': ['creativefreeName', 'creativefreeDesc'],
}
const tierLabels: Readonly<Record<string, ChatRoomRoleplayMessageKey | undefined>> = { light: 'light', standard: 'standard', long: 'long', ultra: 'ultra' }
function presetLabel(preset: (typeof allPresets.value)[number], description = false) {
  const key = preset.builtin && builtinMetadata[preset.id]?.[description ? 1 : 0]
  return key ? chatRoomRoleplayText(key) : description ? preset.description : preset.name
}
function tierLabel(tier: (typeof CONTEXT_BUDGET_TIERS)[number]) {
  const key = tierLabels[tier.id]
  return key ? chatRoomRoleplayText(key) : tier.label
}
const stageTexts = [
  ['stage1', 'stage1Hint'], ['stage2', 'stage2Hint'], ['stage3', 'stage3Hint'], ['stage4', 'stage4Hint'], ['stage5', 'stage5Hint'],
] as const
function affectionLabel(description = false): string {
  const level = affectionLevel.value
  if (!level) return ''
  const key = stageTexts[level.level - 1]?.[description ? 1 : 0]
  return key ? chatRoomRoleplayText(key) : description ? level.description : level.title
}
const customBudget = computed(() => !CONTEXT_BUDGET_TIERS.some(tier => isTierActive(tier.maxMessages, tier.maxChars)))
const noteHasText = computed(() => Boolean(noteDraft.value.text.trim()))
const noteActive = computed(() => noteHasText.value && noteDraft.value.enabled)
const noteStatus = computed(() => !noteHasText.value ? chatRoomRoleplayText('unset') : noteActive.value ? chatRoomRoleplayText('enabled') : chatRoomRoleplayText('disabled'))
const sceneConfigured = computed(() => Boolean(currentScene.value.location || currentScene.value.outfit))
const noteDetails = shallowRef<HTMLDetailsElement | null>(null)
const sceneDetails = shallowRef<HTMLDetailsElement | null>(null)
watch([noteDetails, noteActive], ([details, active]) => { if (details && active) details.open = true })
watch([sceneDetails, sceneConfigured], ([details, configured]) => { if (details && configured) details.open = true })

async function onToggleRoomBackground(enabled: boolean) {
  if (!props.roomBackground) return
  const ok = await props.roomBackground.setEnabled(enabled, props.characterId)
  if (!ok) emit('notice', chatRoomRoleplayText('toggleError'), 'warning')
}

async function onClearRoomBackground() {
  if (!props.roomBackground) return
  const ok = await props.roomBackground.clearBackground(props.characterId)
  emit('notice', ok ? chatRoomRoleplayText('backgroundRestored') : chatRoomRoleplayText('restoreError'), ok ? 'info' : 'warning')
}
</script>

<style scoped>
.rp-panel-body { gap:var(--s-4); }
.rp-card { display:grid; gap:var(--s-3); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.rp-card-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.rp-card-head h3 { margin:0; font:600 var(--fs-body-sm)/var(--lh-tight) var(--font-sans); color:var(--text-primary); }
.rp-card-actions { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.rp-meta { color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-mono); }
.rp-help { margin:0; color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-body) var(--font-sans); }
.rp-preset-list { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:var(--s-2); }
.rp-preset-chip { display:grid; gap:2px; padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); color:var(--text-primary); text-align:left; cursor:pointer; }
.rp-preset-chip strong { font:600 var(--fs-label)/var(--lh-tight) var(--font-sans); }
.rp-preset-chip span { color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-body) var(--font-sans); }
.rp-preset-chip:hover { background:var(--bg-hover); }
.rp-preset-chip.active { border-color:var(--accent); background:var(--accent-soft); }
.rp-preset-form, .rp-regex-form { display:grid; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.rp-autosize { width:100%; height:auto; min-block-size:3lh; max-block-size:10lh; resize:vertical; }
@supports (field-sizing:content) { .rp-autosize { field-sizing:content; resize:none; } }
.rp-inline-row { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.rp-toggle-stack { display:grid; gap:var(--s-2); }
.rp-bg-controls { display:grid; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.rp-depth-input { width:84px; }
.rp-tier-segments { flex-wrap:wrap; }
.rp-number-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(160px,1fr)); gap:var(--s-2); }
.rp-number-grid > label { display:grid; gap:4px; color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.rp-form-actions { display:flex; gap:var(--s-2); justify-content:flex-end; }
.rp-disclosure { border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); overflow:hidden; }
.rp-disclosure-summary { list-style:none; display:flex; align-items:center; gap:var(--s-2); padding:var(--s-3); font:600 var(--fs-body-sm)/var(--lh-tight) var(--font-sans); color:var(--text-primary); cursor:pointer; user-select:none; }
.rp-disclosure-summary::-webkit-details-marker { display:none; }
.rp-disclosure-summary:hover { background:var(--bg-hover); }
.rp-disclosure-summary:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.rp-disclosure-chevron { width:16px; height:16px; flex:none; transform:rotate(-90deg); transition:transform var(--motion-control) var(--ease-out); }
.rp-disclosure[open] > .rp-disclosure-summary .rp-disclosure-chevron { transform:rotate(0deg); }
.rp-summary-pill { margin-inline-start:auto; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.rp-disclosure-body { padding:0 var(--s-3) var(--s-3); display:grid; gap:var(--s-3); }
.rp-regex-list { display:grid; gap:var(--s-2); }
.rp-regex-item { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); padding:var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); }
.rp-regex-meta { display:grid; gap:2px; min-width:0; }
.rp-regex-meta strong { font:500 var(--fs-label)/var(--lh-tight) var(--font-sans); }
.rp-regex-meta code { color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-mono); overflow-wrap:anywhere; }
.rp-regex-controls { display:flex; align-items:center; gap:var(--s-2); flex:none; }
.rp-error { margin:0; color:var(--danger-text); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .rp-disclosure-chevron { transition:none; }
}
:root:is([data-motion='reduce'],[data-motion='reduced']) .rp-disclosure-chevron { transition:none; }
</style>
