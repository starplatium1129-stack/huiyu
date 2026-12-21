<template>
  <div v-if="issues.length" class="shot-review-list" aria-live="polite">
    <div
      v-for="(issue, issueIndex) in issues"
      :key="issueIndex"
      class="shot-review-item"
      :data-severity="issue.severity"
    >
      <span class="shot-review-tag">{{ videoShotEditorText(issue.severity === 'error' ? 'reviewSeverityError' : 'reviewSeverityWarn') }}</span>
      <span class="shot-review-copy">
        {{ videoShotEditorText('reviewIssuePrefix', { index: issue.index + 1, message: issue.message }) }}
        <em v-if="issue.suggestion">→ {{ issue.suggestion }}</em>
      </span>
      <button
        v-if="issue.suggestion"
        class="btn btn-ghost btn-sm"
        type="button"
        :disabled="disabled"
        @click="emit('apply', issue)"
      >{{ videoShotEditorText('reviewApplySuggestion') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { VideoAiIssue } from '@/api/videoAiApi'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

defineProps<{
  issues: VideoAiIssue[]
  disabled: boolean
}>()

const emit = defineEmits<{
  (event: 'apply', issue: VideoAiIssue): void
}>()
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.shot-review-list { @apply tw:grid tw:gap-s-2; margin: 0 0 var(--s-3); }
.shot-review-item { @apply tw:flex tw:flex-wrap tw:gap-s-2 tw:items-center; padding: var(--s-2) var(--s-3); @apply tw:rounded-md tw:text-body-sm; }
.shot-review-item[data-severity="error"] { background: color-mix(in srgb, var(--danger) 10%, transparent); }
.shot-review-item[data-severity="warn"] { background: color-mix(in srgb, var(--warning) 10%, transparent); }
.shot-review-tag { padding: 1px var(--s-2); @apply tw:rounded-pill; font: 700 var(--fs-mono-xs) var(--font-mono); }
.shot-review-item[data-severity="error"] .shot-review-tag { background: var(--danger); @apply tw:text-inverse; }
/* 审计修复：warn 标签原为 40% 透明 warning 底配 --warning-text（4.05:1 压线不过），
   与同级 error 标签统一为「实心底 + 反色深字」 */
.shot-review-item[data-severity="warn"] .shot-review-tag { background: var(--warning); @apply tw:text-inverse; }
.shot-review-copy { flex: 1 1 280px; @apply tw:min-w-0 tw:leading-body; overflow-wrap:anywhere; }
.shot-review-copy em { @apply tw:text-secondary tw:not-italic; }
</style>
