<template>
  <article v-if="receipt && (compact || !known) || feedback" class="chat-image-recovery tw:flex tw:flex-wrap tw:items-center tw:gap-s-2" aria-label="对话绘图回执">
    <template v-if="receipt && (compact || !known)">
      <strong>对话绘图 · {{ known ? '已接收' : '提交待确认' }}</strong>
      <button type="button" class="btn btn-ghost btn-sm" :disabled="!!action" @click="run('query')">{{ action === 'query' ? '查询中…' : '查询接收状态' }}</button>
      <button v-if="!known?.upstreamSettled" type="button" class="btn btn-ghost btn-sm" :disabled="!!action" @click="run('cancel')">{{ action === 'cancel' ? '正在取消…' : '取消这次提交' }}</button>
    </template>
    <span role="status">{{ feedback || '查询仅核对原请求，不会重复生成。' }}</span>
  </article>
</template>
<script setup lang="ts">
import { useCompanionImageReceipt } from '@/composables/tasks/companionImageReceipt'
defineProps<{ compact?: boolean }>()
const { receipt, known, action, feedback, run } = useCompanionImageReceipt()
</script>
<style scoped>
.chat-image-recovery { padding:var(--s-3); background:var(--bg-base); border-radius:var(--r-md); font-size:var(--fs-label); }
.chat-image-recovery span { flex-basis:100%; color:var(--text-secondary); overflow-wrap:anywhere; }
</style>
