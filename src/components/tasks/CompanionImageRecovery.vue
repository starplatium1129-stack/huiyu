<template>
  <article v-if="receipt && (compact || !known) || feedback" class="chat-image-recovery tw:flex tw:flex-wrap tw:items-center tw:gap-s-2" :aria-label="t('label')">
    <template v-if="receipt && (compact || !known)">
      <strong>{{ t('receipt', { status: t(known ? 'received' : 'pending') }) }}</strong>
      <button type="button" class="btn btn-ghost btn-sm" :disabled="!!action" @click="run('query')">{{ action === 'query' ? t('checking') : t('check') }}</button>
      <button v-if="!known?.upstreamSettled" type="button" class="btn btn-ghost btn-sm" :disabled="!!action" @click="run('cancel')">{{ action === 'cancel' ? t('cancelling') : t('cancel') }}</button>
    </template>
    <span role="status">{{ feedback || t('checkNote') }}</span>
  </article>
</template>
<script setup lang="ts">
import { taskReceiptText as t } from '@/i18n/taskReceipt'
import { useCompanionImageReceipt } from '@/composables/tasks/companionImageReceipt'
defineProps<{ compact?: boolean }>()
const { receipt, known, action, feedback, run } = useCompanionImageReceipt()
</script>
<style scoped>
.chat-image-recovery { padding:var(--s-3); background:var(--bg-base); border-radius:var(--r-md); font-size:var(--fs-label); }
.chat-image-recovery span { flex-basis:100%; color:var(--text-secondary); overflow-wrap:anywhere; }
</style>
