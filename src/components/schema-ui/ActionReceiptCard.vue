<script setup lang="ts">
import { computed, useId } from 'vue'
import { ProgressIndicator, ProgressRoot } from 'reka-ui'
import { RouterLink } from 'vue-router'
import type { UiActionReceipt, UiPlanStep } from '../../../types/uiSchema'
import { tSchemaUi } from '@/i18n/schemaUi'

const props = defineProps<{ receipt: UiActionReceipt; disabled?: boolean }>()
const emit = defineEmits<{ confirm: []; cancel: []; retry: [] }>()
const titleId = useId()
const stepStates = computed((): Record<NonNullable<UiPlanStep['status']>, string> => ({
  waiting: tSchemaUi('stepWaiting'),
  running: tSchemaUi('stepRunning'),
  succeeded: tSchemaUi('stepSucceeded'),
  failed: tSchemaUi('stepFailed'),
  cancelled: tSchemaUi('stepCancelled'),
}))
const progress = computed(() => {
  const value = props.receipt.phase === 'running' ? props.receipt.progress : undefined
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null
})
const result = computed(() => {
  const value = props.receipt.phase === 'succeeded' ? props.receipt.result : undefined
  return value && /^\/(?!\/)/.test(value.to) && !value.to.includes('\\') ? value : undefined
})
</script>

<template>
  <!-- Existing consumers can retain their visual layout while sharing progress bounds. -->
  <slot v-if="$slots.presentation" name="presentation" :receipt="receipt" :progress="progress" />
  <section v-else class="schema-receipt" :aria-labelledby="titleId">
    <h3 :id="titleId">{{ receipt.title }}</h3>
    <p v-if="receipt.description">{{ receipt.description }}</p>
    <ol v-if="receipt.steps?.length" class="receipt-steps">
      <li v-for="step in receipt.steps" :key="step.key" :data-state="step.status">
        <div><strong>{{ step.label }}</strong><span v-if="step.status"> · {{ stepStates[step.status] }}</span></div>
        <p v-if="step.detail">{{ step.detail }}</p>
      </li>
    </ol>
    <slot />
    <div v-if="receipt.phase === 'confirm'" class="receipt-actions">
      <button class="btn btn-primary" type="button" :disabled="disabled" @click="emit('confirm')">{{ receipt.confirmLabel || tSchemaUi('confirmAction') }}</button>
      <button class="btn btn-ghost" type="button" :disabled="disabled" @click="emit('cancel')">{{ receipt.cancelLabel || tSchemaUi('cancel') }}</button>
    </div>
    <template v-else-if="receipt.phase === 'running'">
      <ProgressRoot v-if="progress !== null" class="receipt-progress" :model-value="progress" :aria-label="tSchemaUi('progressAria')">
        <ProgressIndicator class="receipt-progress-value" :style="{ width: progress + '%' }" />
      </ProgressRoot>
      <p v-else role="status">{{ tSchemaUi('running') }}</p>
      <button v-if="receipt.canCancel" class="btn btn-ghost" type="button" :disabled="disabled" @click="emit('cancel')">{{ tSchemaUi('stopAction') }}</button>
    </template>
    <div v-else-if="receipt.phase === 'succeeded'" class="receipt-actions">
      <span role="status">{{ tSchemaUi('stepSucceeded') }}</span>
      <RouterLink v-if="result" class="btn btn-primary" :to="result.to">{{ result.label }}</RouterLink>
    </div>
    <template v-else>
      <p class="receipt-error" role="alert">{{ receipt.error.message }}<span v-if="receipt.error.code">（{{ receipt.error.code }}）</span></p>
      <button v-if="receipt.error.retryable" class="btn btn-primary" type="button" :disabled="disabled" @click="emit('retry')">{{ tSchemaUi('retry') }}</button>
    </template>
  </section>
</template>

<style scoped>
.schema-receipt { display: grid; gap: var(--s-3); padding: var(--s-4); border: 1px solid var(--border-strong); border-radius: var(--r-md); color: var(--text-primary); background: var(--bg-surface); }
.schema-receipt h3, .schema-receipt p { margin: 0; }
.schema-receipt p, .receipt-steps span { color: var(--text-secondary); overflow-wrap: anywhere; }
.receipt-steps { display: grid; gap: var(--s-2); margin: 0; padding-inline-start: var(--s-5); }
.receipt-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.receipt-progress { overflow: hidden; border-radius: var(--r-pill); background: var(--bg-elevated); }
.receipt-progress-value { height: var(--s-2); background: var(--accent); }
.schema-receipt .receipt-error { color: var(--danger-text); }
</style>
