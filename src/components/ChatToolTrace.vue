<template>
  <details class="chat-tool-trace" :open="hasRunning">
    <summary class="tool-trace-summary">
      <span class="tool-trace-dot" :class="summaryState" aria-hidden="true" />
      <span class="tool-trace-title">{{ summaryTitle }}</span>
      <span v-if="totalDuration" class="tool-trace-time">{{ totalDuration }}</span>
    </summary>
    <ol class="tool-trace-list">
      <li v-for="entry in entries" :key="entry.id" class="tool-trace-item">
        <span class="tool-trace-dot" :class="`is-${entry.status}`" aria-hidden="true" />
        <div class="tool-trace-body">
          <div class="tool-trace-head">
            <span class="tool-trace-label">{{ entry.label }}</span>
            <span v-if="entry.detail" class="tool-trace-detail">{{ entry.detail }}</span>
            <span v-if="entry.durationMs !== undefined" class="tool-trace-time">{{ formatDuration(entry.durationMs) }}</span>
          </div>
          <p v-if="entry.summary" class="tool-trace-result" :class="{ 'is-error': entry.status === 'error' }">{{ entry.summary }}</p>
        </div>
      </li>
    </ol>
  </details>
</template>

<script setup lang="ts">
import { chatRoomMessageRowText } from '@/i18n/chatRoomMessageRow'

import { computed } from 'vue'
import type { ChatToolTraceEntry } from '@/types/chatState'

const props = defineProps<{ entries: readonly ChatToolTraceEntry[] }>()

const hasRunning = computed(() => props.entries.some(entry => entry.status === 'running'))
const errorCount = computed(() => props.entries.filter(entry => entry.status === 'error').length)
const summaryState = computed(() => hasRunning.value ? 'is-running' : errorCount.value ? 'is-error' : 'is-ok')

const summaryTitle = computed(() => {
  const running = props.entries.find(entry => entry.status === 'running')
  if (running) {
    return running.detail ? chatRoomMessageRowText('traceRunningDetail', { label: running.label, detail: running.detail }) : chatRoomMessageRowText('traceRunning', { label: running.label })
  }
  const total = props.entries.length
  if (errorCount.value) return chatRoomMessageRowText('traceErrors', { total, errorCount: errorCount.value })
  return total === 1 ? chatRoomMessageRowText('traceSingle', { value: props.entries[0]!.label }) : chatRoomMessageRowText('traceTotal', { total })
})

const totalDuration = computed(() => {
  if (hasRunning.value) return ''
  const sum = props.entries.reduce((acc, entry) => acc + (entry.durationMs ?? 0), 0)
  return sum > 0 ? formatDuration(sum) : ''
})

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}
</script>

<style scoped>
.chat-tool-trace {
  margin-block: var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
}
.tool-trace-summary {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  cursor: pointer;
  list-style: none;
  color: var(--text-secondary);
  user-select: none;
}
.tool-trace-summary::-webkit-details-marker { display: none; }
.tool-trace-title {
  flex: 1 1 auto;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tool-trace-list {
  display: grid;
  gap: var(--s-2);
  margin: 0;
  padding: 0 var(--s-3) var(--s-2);
  list-style: none;
  border-block-start: 1px solid var(--border-soft);
  padding-block-start: var(--s-2);
}
.tool-trace-item {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  min-inline-size: 0;
}
.tool-trace-body {
  display: grid;
  gap: 2px;
  flex: 1 1 auto;
  min-inline-size: 0;
}
.tool-trace-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
}
.tool-trace-label {
  color: var(--text-primary);
  font-weight: 500;
}
.tool-trace-detail,
.tool-trace-time {
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.tool-trace-time { margin-inline-start: auto; }
.tool-trace-result {
  margin: 0;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
.tool-trace-result.is-error { color: var(--danger-text); }
.tool-trace-dot {
  inline-size: 7px;
  block-size: 7px;
  margin-block-start: 5px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: var(--text-secondary);
}
.tool-trace-dot.is-ok { background: var(--success-text); }
.tool-trace-dot.is-error { background: var(--danger-text); }
.tool-trace-dot.is-running {
  background: var(--accent);
  animation: tool-trace-pulse 1.1s ease-in-out infinite;
}
@keyframes tool-trace-pulse {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}
</style>
