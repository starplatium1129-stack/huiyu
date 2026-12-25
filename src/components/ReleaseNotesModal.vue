<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { acknowledgeReleaseNotes } from '@/composables/useReleaseNotes'
import {
  RELEASE_NOTES,
  releaseNotesText as t,
  type ReleaseCategory,
  type ReleaseMessageKey,
} from '@/i18n/releaseNotes'
import { getDesktopUpdater } from '@/platform/desktop/updater'

const props = defineProps<{
  currentVersion: string
  previousVersion?: string | null
  justUpdated?: boolean
}>()

const open = defineModel<boolean>('open', { default: false })

const updater = getDesktopUpdater()
const fallbackVersion = RELEASE_NOTES[0]?.version ?? '0.2.5'
const activeVersion = ref(fallbackVersion)

function pickInitialVersion() {
  const target = props.currentVersion.trim().replace(/^v/i, '')
  const matched = RELEASE_NOTES.find(item => item.version === target)
  activeVersion.value = matched ? matched.version : fallbackVersion
}

watch(open, isOpen => {
  if (isOpen) pickInitialVersion()
}, { immediate: true })

const selectedRelease = computed(() =>
  RELEASE_NOTES.find(item => item.version === activeVersion.value) ?? RELEASE_NOTES[0],
)

const categoryLabelKey: Record<ReleaseCategory, ReleaseMessageKey> = {
  feature: 'catFeature',
  perf: 'catPerf',
  fix: 'catFix',
  assets: 'catAssets',
}

function handleClose() {
  if (props.currentVersion) acknowledgeReleaseNotes(props.currentVersion)
  open.value = false
}

async function openExternalReleasePage() {
  try {
    await updater?.openReleasePage()
  } catch { /* non-fatal */ }
}
</script>

<template>
  <StudioDialog
    v-model:open="open"
    :title="t('dialogTitle')"
    size="lg"
    closedby="any"
    @close="handleClose"
  >
    <div class="release-notes">
      <div class="release-notes-bar" role="tablist" :aria-label="t('versionTabsAria')">
        <button
          v-for="(entry, index) in RELEASE_NOTES"
          :key="entry.version"
          type="button"
          role="tab"
          class="release-version-tab"
          :aria-selected="activeVersion === entry.version"
          @click="activeVersion = entry.version"
        >
          <span class="release-version-num">v{{ entry.version }}</span>
          <span v-if="entry.version === currentVersion" class="release-version-pill current">{{ t('currentBadge') }}</span>
          <span v-else-if="index === 0" class="release-version-pill">{{ t('latestBadge') }}</span>
        </button>
      </div>

      <section v-if="selectedRelease" class="release-hero">
        <div class="release-hero-meta">
          <span class="release-hero-kicker">
            <ArchiveIcon name="spark" />
            <span>{{ justUpdated && selectedRelease.version === currentVersion ? t('updatedBadge', { version: selectedRelease.version }) : `v${selectedRelease.version}` }}</span>
          </span>
          <span v-if="justUpdated && previousVersion && selectedRelease.version === currentVersion" class="release-hero-prev">
            {{ t('upgradedFrom', { previous: previousVersion }) }}
          </span>
        </div>
        <p class="release-hero-headline">{{ t(selectedRelease.headline) }}</p>
      </section>

      <ul v-if="selectedRelease" class="release-list">
        <li v-for="(item, idx) in selectedRelease.highlights" :key="`${selectedRelease.version}-${idx}`" class="release-item">
          <span class="release-cat" :data-cat="item.category">{{ t(categoryLabelKey[item.category]) }}</span>
          <div class="release-item-copy">
            <strong>{{ t(item.title) }}</strong>
            <p>{{ t(item.detail) }}</p>
          </div>
        </li>
      </ul>
    </div>

    <template #footer>
      <button v-if="updater" class="btn btn-ghost btn-sm release-notes-external" type="button" @click="openExternalReleasePage">
        <ArchiveIcon name="book" />{{ t('openFullNotes') }}
      </button>
      <button class="btn btn-primary" type="button" autofocus @click="handleClose">
        <ArchiveIcon v-if="justUpdated" name="spark" />
        {{ justUpdated ? t('startCreating') : t('gotIt') }}
      </button>
    </template>
  </StudioDialog>
</template>

<style scoped>
.release-notes {
  display: grid;
  gap: var(--s-4);
}
.release-notes-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.release-version-tab {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  min-block-size: var(--control-height-sm);
  padding: var(--s-1) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-base);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), color var(--motion-hover) var(--ease-out);
}
.release-version-tab:hover {
  border-color: var(--border-strong);
  color: var(--text-primary);
}
.release-version-tab[aria-selected='true'] {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
  background: var(--accent-soft);
  color: var(--text-primary);
  font-weight: 600;
}
.release-version-tab:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}
.release-version-num {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.release-version-pill {
  padding: 1px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 500;
}
.release-version-pill.current {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  color: var(--accent);
}
.release-hero {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-4);
  border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--border-soft));
  border-radius: var(--r-lg);
  background: linear-gradient(135deg, var(--accent-soft), transparent 64%), var(--bg-base);
}
.release-hero-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.release-hero-kicker {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  color: var(--accent);
  font-size: var(--fs-label-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.release-hero-prev {
  padding: 1px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--fs-label-xs);
  font-variant-numeric: tabular-nums;
}
.release-hero-headline {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
}
.release-list {
  display: grid;
  gap: var(--s-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.release-item {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}
.release-cat {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 4.6em;
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  line-height: var(--lh-label);
  white-space: nowrap;
}
.release-cat[data-cat='feature'] {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}
.release-cat[data-cat='perf'] {
  border-color: color-mix(in srgb, var(--success) 38%, transparent);
  background: color-mix(in srgb, var(--success) 12%, var(--bg-surface));
  color: var(--success-text);
}
.release-cat[data-cat='fix'] {
  border-color: color-mix(in srgb, var(--info) 38%, transparent);
  background: color-mix(in srgb, var(--info) 12%, var(--bg-surface));
  color: var(--info-text);
}
.release-cat[data-cat='assets'] {
  border-color: color-mix(in srgb, var(--warning) 38%, transparent);
  background: color-mix(in srgb, var(--warning) 12%, var(--bg-surface));
  color: var(--warning-text);
}
.release-item-copy {
  display: grid;
  gap: var(--s-1);
  min-inline-size: 0;
}
.release-item-copy strong {
  color: var(--text-primary);
  font-size: var(--fs-label);
  font-weight: 600;
  line-height: var(--lh-label);
}
.release-item-copy p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-body);
}
.release-notes-external {
  margin-inline-end: auto;
}
@media (max-width: 600px) {
  .release-item {
    grid-template-columns: 1fr;
    gap: var(--s-2);
  }
  .release-cat {
    inline-size: fit-content;
  }
}
@media (prefers-reduced-motion: reduce) {
  .release-version-tab {
    transition: none;
  }
}
</style>
