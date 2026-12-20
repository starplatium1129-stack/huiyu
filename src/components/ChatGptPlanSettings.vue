<template>
  <section class="chatgpt-settings" :aria-label="chatRoomPlanText('settings')">
    <div class="chatgpt-head">
      <div class="chatgpt-title">
        <strong>{{ chatRoomPlanText('title') }}</strong>
      </div>
      <span class="chatgpt-storage-note" role="note" :aria-label="chatRoomPlanText('storageHelp')">
        <ArchiveIcon name="lock" aria-hidden="true" />{{ chatRoomPlanText('encrypted') }}</span>
    </div>

    <div v-if="auth.authPending.value" class="chatgpt-pending">
      <p role="status">{{ chatRoomPlanText('signInHint') }}</p>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="busy || auth.acting.value" @click="auth.cancelAuth()">{{ chatRoomPlanText('cancelSignIn') }}</button>
    </div>

    <div v-else-if="auth.signedIn.value && !auth.planEnabled.value" class="chatgpt-callout" data-state="warning">
      <p><strong>{{ chatRoomPlanText('noConsent') }}</strong></p>
      <div class="chatgpt-actions">
        <button class="btn btn-primary btn-sm" type="button" data-oai-siwc-button :disabled="locked" @click="auth.requestPlanConsent()">{{ chatRoomPlanText('enable') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="emit('switch-api')">{{ chatRoomPlanText('switchApi') }}</button>
      </div>
    </div>

    <template v-else-if="auth.signedIn.value && auth.planEnabled.value">
      <div class="chatgpt-plan-bar">
        <div class="chatgpt-plan-meta">
          <span class="chatgpt-plan-badge">{{ chatRoomPlanText('using') }}</span>
          <span v-if="auth.activeAccount.value" class="chatgpt-account-name">{{ auth.activeAccount.value.label }}</span>
        </div>
        <a v-if="!auth.usagePaused.value" class="chatgpt-usage-link" :href="CHATGPT_USAGE_SETTINGS_URL" target="_blank" rel="noopener noreferrer" :aria-label="chatRoomPlanText('usageNewWindow')">{{ chatRoomPlanText('manage') }}</a>
      </div>
      <div v-if="auth.usagePaused.value" class="chatgpt-callout" data-state="warning">
        <p>{{ chatRoomPlanText('paused') }}</p>
        <div class="chatgpt-actions">
          <a class="btn btn-primary btn-sm" :href="CHATGPT_USAGE_SETTINGS_URL" target="_blank" rel="noopener noreferrer">{{ chatRoomPlanText('manage') }}</a>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="auth.resumeUsage()">{{ chatRoomPlanText('resume') }}</button>
        </div>
      </div>

      <div class="chatgpt-model-row">
        <div class="chatgpt-field">
          <span>{{ chatRoomPlanText('model') }}</span>
          <ChatModelPicker
            :model-value="auth.selectedModel.value"
            :options="modelOptions"
            :label="chatRoomPlanText('selectModel')"
            :placeholder="auth.loadingModels.value ? chatRoomPlanText('fetchingModels') : chatRoomPlanText('searchModel')"
            :disabled="locked || auth.loadingModels.value || !modelOptions.length"
            @update:model-value="auth.selectModel(String($event))"
          />
        </div>
        <button class="btn btn-ghost chatgpt-refresh-btn" type="button" :disabled="locked || auth.loadingModels.value" @click="auth.refreshModels(true)">
          <ArchiveIcon name="refresh" />{{ auth.loadingModels.value ? chatRoomPlanText('fetching') : chatRoomPlanText('refresh') }}
        </button>
      </div>
    </template>

    <div v-else class="chatgpt-signin-box">
      <button
        class="btn chatgpt-continue-btn"
        type="button"
        data-oai-siwc-button
        :disabled="locked"
        :data-oai-siwc-button-client="auth.activeAccount.value?.clientId"
        @click="auth.activeAccount.value ? auth.reauthorizeAccount(auth.activeAccount.value.clientId) : auth.startSignIn()"
      >
        <span lang="en">Continue with ChatGPT</span>
      </button>
      <p v-if="auth.activeAccount.value" class="chatgpt-signin-hint">{{ chatRoomPlanText('continueAs', { label: auth.activeAccount.value.label }) }}</p>
      <p v-else class="chatgpt-signin-hint">{{ chatRoomPlanText('planRequired') }}</p>
    </div>

    <p class="chatgpt-feedback" :class="{ 'sr-only': !feedback }" :data-state="auth.errorText.value ? 'error' : 'info'" role="status">{{ feedback }}</p>
    <button v-if="auth.canRetryRegistration.value" class="btn btn-ghost btn-sm chatgpt-retry" type="button" data-oai-siwc-button :disabled="locked" @click="auth.retryRegistration()">{{ chatRoomPlanText('retry') }}</button>

    <details v-if="accounts.length" class="chatgpt-accounts">
      <StudioDisclosureSummary>{{ chatRoomPlanText('accounts', { length: accounts.length }) }}</StudioDisclosureSummary>
      <div class="chatgpt-accounts-body" data-disclosure-content>
        <ul class="chatgpt-account-list">
          <li v-for="account in accounts" :key="account.clientId" class="chatgpt-account-item" :data-active="account.active || undefined">
            <div class="chatgpt-account-info">
              <strong>{{ account.label }}</strong>
              <small>
                {{ account.active ? chatRoomPlanText('current') : '' }}{{ account.planEnabled ? chatRoomPlanText('authorized') : account.hasSession ? chatRoomPlanText('notAuthorized') : chatRoomPlanText('signedOut') }}
              </small>
            </div>
            <div class="chatgpt-account-actions">
              <button
                v-if="!account.active && account.hasSession"
                class="btn btn-ghost btn-sm"
                type="button"
                :disabled="locked"
                @click="auth.selectAccount(account.clientId)"
              >{{ chatRoomPlanText('switchAccount') }}</button>
              <button
                v-if="!account.hasSession"
                class="btn btn-ghost btn-sm"
                type="button"
                data-oai-siwc-button
                :data-oai-siwc-button-client="account.clientId"
                :disabled="locked"
                @click="auth.reauthorizeAccount(account.clientId)"
              >{{ chatRoomPlanText('continueSignIn') }}</button>
              <button
                v-else
                class="btn btn-ghost btn-sm"
                type="button"
                data-oai-siwc-button
                :data-oai-siwc-button-client="account.clientId"
                :disabled="locked"
                @click="auth.requestPlanConsent(account.clientId)"
              >{{ account.planEnabled ? chatRoomPlanText('reauthorize') : chatRoomPlanText('enableUsage') }}</button>
              <button
                v-if="account.hasSession"
                class="btn btn-quiet btn-sm"
                type="button"
                :disabled="locked"
                @click="auth.signOut(account.clientId)"
              >{{ chatRoomPlanText('signOut') }}</button>
              <button
                class="btn btn-quiet btn-sm"
                type="button"
                :aria-label="chatRoomPlanText('removeAccount', { label: account.label })"
                :disabled="locked"
                @click="auth.removeAccount(account.clientId)"
              >{{ chatRoomPlanText('remove') }}</button>
            </div>
          </li>
        </ul>
        <div class="chatgpt-account-footer">
          <button class="btn btn-ghost btn-sm" type="button" data-oai-siwc-button :disabled="locked" @click="auth.startSignIn()">
            <ArchiveIcon name="plus" />{{ chatRoomPlanText('add') }}</button>
          <a class="chatgpt-usage-link" :href="CHATGPT_USAGE_SETTINGS_URL" target="_blank" rel="noopener noreferrer" :aria-label="chatRoomPlanText('appLimits')">{{ chatRoomPlanText('usageSettings') }}</a>
        </div>
      </div>
    </details>

    <p class="chatgpt-policy-note">{{ chatRoomPlanText('policy') }}</p>

    <Teleport to="body">
      <dialog
        ref="welcomeDialog"
        class="chatgpt-welcome-dialog"
        :aria-labelledby="welcomeTitleId"
        @cancel.prevent="closeWelcome"
        @close="onWelcomeClosed"
        @click="onWelcomeBackdrop"
      >
        <div class="chatgpt-welcome-card">
          <h3 :id="welcomeTitleId">{{ chatRoomPlanText('activeNotice') }}</h3>
          <p>{{ chatRoomPlanText('usageHelp') }}</p>
          <form method="dialog" class="chatgpt-welcome-actions" @submit.prevent="closeWelcome">
            <a class="btn btn-ghost btn-sm" :href="CHATGPT_USAGE_SETTINGS_URL" target="_blank" rel="noopener noreferrer">{{ chatRoomPlanText('manage') }}</a>
            <button class="btn btn-primary" type="submit" value="confirm" autofocus>{{ chatRoomPlanText('dismiss') }}</button>
          </form>
        </div>
      </dialog>
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { chatRoomPlanText } from '@/i18n/chatRoomPlan'

import { computed, nextTick, onMounted, ref, useId, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ChatModelPicker from '@/components/ChatModelPicker.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import { CHATGPT_USAGE_SETTINGS_URL, type ChatGptAuthController } from '@/composables/chat/useChatGptAuth'

const props = defineProps<{
  auth: ChatGptAuthController
  busy?: boolean
}>()

const emit = defineEmits<{
  (e: 'switch-api'): void
}>()

const welcomeTitleId = useId()
const welcomeDialog = ref<HTMLDialogElement | null>(null)
const welcomeMotion = useFluidDialog(welcomeDialog)

const accounts = computed(() => props.auth.status.value?.accounts ?? [])
const locked = computed(() => Boolean(props.busy || props.auth.acting.value || props.auth.authPending.value))
const feedback = computed(() => props.auth.errorText.value || props.auth.noticeText.value)
const modelOptions = computed(() => {
  const list = props.auth.models.value.map(({ slug, displayName }) => ({ value: slug, label: displayName }))
  const current = props.auth.selectedModel.value
  if (current && !list.some(item => item.value === current)) {
    return [{ value: current, label: props.auth.selectedModelName.value || current }, ...list]
  }
  return list
})

watch(() => props.auth.welcomeOpen.value, async open => {
  if (!open) {
    if (welcomeDialog.value?.open) welcomeMotion.close()
    return
  }
  await nextTick()
  if (props.auth.welcomeOpen.value) welcomeMotion.open()
}, { immediate: true })

function closeWelcome() {
  welcomeMotion.close(() => {
    void props.auth.confirmWelcome()
  })
}

function onWelcomeClosed() {
  if (welcomeDialog.value) welcomeDialog.value.returnValue = ''
  if (props.auth.welcomeOpen.value) void props.auth.confirmWelcome()
}

function onWelcomeBackdrop(event: MouseEvent) {
  if (isBackdropClick(event, welcomeDialog.value)) closeWelcome()
}

onMounted(() => {
  void props.auth.refreshStatus(true)
})
</script>

<style scoped>
.chatgpt-settings {
  display: grid;
  gap: var(--s-3);
  width: 100%;
  min-inline-size: 0;
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
}
.chatgpt-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-2);
  flex-wrap: wrap;
}
.chatgpt-title {
  display: grid;
  min-inline-size: 0;
}
.chatgpt-title strong {
  color: var(--text-primary);
  font-size: var(--fs-label);
}
.chatgpt-title small {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
.chatgpt-storage-note {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
.chatgpt-policy-note,
.chatgpt-signin-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.chatgpt-retry { justify-self: start; }
.chatgpt-signin-box {
  display: grid;
  gap: var(--s-2);
  justify-items: start;
}
.chatgpt-continue-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--s-2);
  min-block-size: var(--control-height);
  padding: var(--s-2) var(--s-4);
  border: 1px solid var(--border-strong, var(--border-soft));
  border-radius: var(--r-md);
  background: var(--text-primary);
  color: var(--bg-base);
  font-weight: 600;
}
.chatgpt-continue-btn:hover:not(:disabled) {
  background: var(--accent);
  color: var(--text-inverse);
  border-color: transparent;
}
.chatgpt-continue-btn:disabled {
  background: var(--bg-elevated);
  color: var(--text-disabled);
  border-color: var(--border-soft);
}
.chatgpt-pending,
.chatgpt-callout {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
  font-size: var(--fs-label-sm);
}
.chatgpt-pending p,
.chatgpt-callout p {
  margin: 0;
  color: var(--text-primary);
  line-height: 1.55;
}
.chatgpt-callout[data-state='warning'] {
  border-color: var(--warning-border, var(--border-soft));
}
.chatgpt-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.chatgpt-plan-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.chatgpt-plan-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  min-inline-size: 0;
}
.chatgpt-plan-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
}
.chatgpt-account-name {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  overflow-wrap: anywhere;
}
.chatgpt-usage-link {
  color: var(--character-ink, var(--accent));
  font-size: var(--fs-label-xs);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.chatgpt-model-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--s-2);
  align-items: end;
}
.chatgpt-field {
  display: grid;
  gap: var(--s-1);
  min-inline-size: 0;
}
.chatgpt-field > span {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
}
.chatgpt-refresh-btn {
  white-space: nowrap;
}
.chatgpt-feedback {
  margin: 0;
  font-size: var(--fs-label-xs);
  line-height: 1.55;
}
.chatgpt-feedback[data-state='error'] {
  color: var(--danger-text);
}
.chatgpt-feedback[data-state='info'] {
  color: var(--text-secondary);
}
.chatgpt-accounts {
  min-inline-size: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
}
.chatgpt-accounts-body {
  display: grid;
  gap: var(--s-2);
  padding-top: var(--s-2);
}
.chatgpt-account-list {
  display: grid;
  gap: var(--s-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.chatgpt-account-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}
.chatgpt-account-item[data-active='true'] {
  border-color: var(--accent);
}
.chatgpt-account-info {
  display: grid;
  min-inline-size: 0;
}
.chatgpt-account-info strong {
  color: var(--text-primary);
  font-size: var(--fs-label-sm);
  overflow-wrap: anywhere;
}
.chatgpt-account-info small {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
.chatgpt-account-actions,
.chatgpt-account-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.chatgpt-account-footer {
  justify-content: space-between;
}

.chatgpt-welcome-dialog {
  max-width: min(420px, calc(100vw - var(--s-6)));
  padding: 0;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: var(--shadow-lg);
}
.chatgpt-welcome-dialog:modal {
  overscroll-behavior: contain;
}
.chatgpt-welcome-dialog::backdrop {
  overflow: hidden;
  overscroll-behavior: contain;
  background: var(--art-scrim);
}
.chatgpt-welcome-card {
  display: grid;
  gap: var(--s-3);
  padding: var(--s-5);
}
.chatgpt-welcome-card h3 {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--fs-title-sm);
  line-height: 1.35;
}
.chatgpt-welcome-card p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-body-sm);
  line-height: 1.65;
}
.chatgpt-welcome-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--s-2);
  padding-top: var(--s-2);
}
</style>
