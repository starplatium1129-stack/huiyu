<script setup lang="ts">
import { computed } from 'vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { tGuestStudio } from '@/i18n/guestStudio'

const open = defineModel<boolean>('open', { default: false })
const props = defineProps<{ characterId?: string }>()

const steps = computed(() => [
  {
    number: '1',
    icon: 'character' as const,
    title: tGuestStudio('helpStep1Title'),
    body: tGuestStudio('helpStep1Body'),
  },
  {
    number: '2',
    icon: 'spark' as const,
    title: tGuestStudio('helpStep2Title'),
    body: tGuestStudio('helpStep2Body'),
  },
  {
    number: '3',
    icon: 'download' as const,
    title: tGuestStudio('helpStep3Title'),
    body: tGuestStudio('helpStep3Body'),
  },
])
</script>

<template>
  <StudioDialog
    v-model:open="open"
    :title="tGuestStudio('helpTitle')"
    :subtitle="tGuestStudio('helpSubtitle')"
    size="md"
    :character="props.characterId"
    :close-label="tGuestStudio('helpClose')"
  >
    <ol class="guest-helpList">
      <li v-for="step in steps" :key="step.number" class="guest-helpItem">
        <span class="guest-helpStep" aria-hidden="true">{{ step.number }}</span>
        <div class="guest-helpText">
          <strong><ArchiveIcon :name="step.icon" />{{ step.title }}</strong>
          <p>{{ step.body }}</p>
        </div>
      </li>
    </ol>

    <div class="guest-helpShortcut">
      <ArchiveIcon name="lightning" />
      <span>{{ tGuestStudio('helpShortcutPrefix') }} <kbd>Ctrl</kbd> + <kbd>Enter</kbd>{{ tGuestStudio('helpShortcutMac') }} <kbd>⌘</kbd> + <kbd>Enter</kbd>{{ tGuestStudio('helpShortcutSuffix') }}</span>
    </div>

    <template #footer="{ close }">
      <button class="btn btn-primary" type="button" autofocus @click="close('')">{{ tGuestStudio('helpConfirm') }}</button>
    </template>
  </StudioDialog>
</template>

<style scoped>
.guest-helpList {
  display: grid;
  gap: var(--s-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.guest-helpItem {
  display: flex;
  align-items: flex-start;
  gap: var(--s-3);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}

.guest-helpStep {
  display: grid;
  place-items: center;
  flex: none;
  inline-size: var(--s-6);
  block-size: var(--s-6);
  border-radius: 50%;
  background: var(--accent-soft);
  border: 1px solid color-mix(in srgb, var(--character-accent, var(--accent)) 36%, transparent);
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: var(--fs-label);
  font-weight: 700;
}

.guest-helpText {
  min-inline-size: 0;
}

.guest-helpText strong {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  color: var(--text-primary);
  font-size: var(--fs-body-sm);
  font-weight: 600;
}

.guest-helpText strong .archive-icon {
  color: var(--accent);
}

.guest-helpText p {
  margin: var(--s-1) 0 0;
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
}

.guest-helpShortcut {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  margin-block-start: var(--s-3);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-body);
}

.guest-helpShortcut .archive-icon {
  flex: none;
  color: var(--accent);
}
</style>
