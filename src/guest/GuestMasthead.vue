<script setup lang="ts">
import { computed } from 'vue'
import BrandLogo from '@/components/BrandLogo.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { GuestTheme } from './guestTheme'
import { tGuestStudio } from '@/i18n/guestStudio'

const props = defineProps<{
  checking: boolean
  connected: boolean
  ready: boolean
  theme: GuestTheme
}>()

const emit = defineEmits<{
  reconnect: []
  openHelp: []
  toggleTheme: []
}>()

const connectionState = computed(() => {
  if (props.checking) return 'checking'
  if (props.ready) return 'ready'
  if (props.connected) return 'standby'
  return 'offline'
})

const connectionLabel = computed(() => {
  if (props.checking) return tGuestStudio('connChecking')
  if (props.ready) return tGuestStudio('connReady')
  if (props.connected) return tGuestStudio('connStandby')
  return tGuestStudio('connOffline')
})

const connectionTip = computed(() => {
  if (props.checking) return tGuestStudio('connCheckingTip')
  if (props.ready) return tGuestStudio('connReadyTip')
  if (props.connected) return tGuestStudio('connStandbyTip')
  return tGuestStudio('connOfflineTip')
})

const themeLabel = computed(() => (props.theme === 'dark' ? tGuestStudio('switchToLight') : tGuestStudio('switchToDark')))
</script>

<template>
  <header class="guest-masthead">
    <div class="guest-mastheadLeft">
      <BrandLogo class="guest-brand" />
      <span class="guest-mastheadDivider" aria-hidden="true" />
      <span class="guest-mastheadPill">
        <ArchiveIcon name="spark" />{{ tGuestStudio('guestPill') }}
      </span>
    </div>

    <div class="guest-mastheadRight">
      <StudioTooltip v-if="connectionState === 'offline'" :content="connectionTip">
        <button
          type="button"
          class="guest-connection"
          :data-state="connectionState"
          @click="emit('reconnect')"
        >
          <span class="guest-connectionDot" aria-hidden="true" />
          <span>{{ connectionLabel }}</span>
        </button>
      </StudioTooltip>
      <StudioTooltip v-else :content="connectionTip">
        <span
          class="guest-connection"
          :data-state="connectionState"
          role="status"
        >
          <span class="guest-connectionDot" aria-hidden="true" />
          <span>{{ connectionLabel }}</span>
        </span>
      </StudioTooltip>

      <button
        class="btn btn-quiet btn-sm"
        type="button"
        @click="emit('openHelp')"
      >
        <ArchiveIcon name="info" />{{ tGuestStudio('helpButton') }}
      </button>

      <StudioTooltip :content="themeLabel">
        <button
          class="guest-themeToggle"
          type="button"
          :aria-label="themeLabel"
          :aria-pressed="theme === 'dark'"
          :data-dark="theme === 'dark'"
          @click="emit('toggleTheme')"
        >
          <span class="guest-themeSymbol" aria-hidden="true">
            <ArchiveIcon class="guest-themeSun" name="sun" />
            <ArchiveIcon class="guest-themeMoon" name="moon" />
          </span>
        </button>
      </StudioTooltip>
    </div>
  </header>
</template>
