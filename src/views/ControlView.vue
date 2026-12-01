<template>
  <div class="control-page">
    <a class="skip-link" href="#control-main" @click.prevent="focusMain">跳到主要内容</a>
    <header class="control-compact-nav">
      <RouterLink to="/" aria-label="返回绘遇"><BrandLogo class="nav-logo" /></RouterLink>
      <StudioSelect :model-value="activeSection" label="控制面板分区" :groups="compactOptions" @update:model-value="selectSection" @trigger-hidden="focusNavigation" />
      <div class="control-utility-row"><TaskCenterButton /><AppThemeToggle /><AppSoundToggle /></div>
    </header>
    <div class="control-layout">
      <aside class="control-rail" aria-label="控制面板导航">
        <RouterLink to="/" class="control-rail-brand"><BrandLogo class="nav-logo" /><span>控制面板</span></RouterLink>
        <nav class="control-rail-nav" aria-label="设置分区">
          <AnimatedSelection target=".control-rail-link[aria-current='page']" />
          <div v-for="group in groups" :key="group.label" class="control-nav-group">
            <p class="control-nav-label">{{ group.label }}</p>
            <RouterLink v-for="item in group.sections" :key="item.id" class="control-rail-link"
              :to="{ path: '/control', hash: '#' + item.id }" :aria-current="activeSection === item.id ? 'page' : undefined">
              <ArchiveIcon :name="item.icon" /><span>{{ item.label }}</span><span v-if="activeSection === item.id" class="control-nav-dot" aria-hidden="true" />
            </RouterLink>
          </div>
        </nav>
        <div class="control-rail-foot">
          <RouterLink class="control-home-link nav-local-home" to="/"><ArchiveIcon name="chevron-down" class="control-back-icon" />返回画室</RouterLink>
          <div class="control-utility-row"><TaskCenterButton /><AppThemeToggle /><AppSoundToggle /></div>
        </div>
      </aside>
      <div class="control-content">
        <main id="control-main" class="control-shell" tabindex="-1">
          <ControlIntro :title="currentSection.label" :description="currentSection.description" :group="currentSection.group">
            <template #actions><RouterLink class="btn btn-ghost btn-sm" to="/guide"><ArchiveIcon name="book" />使用指南</RouterLink></template>
          </ControlIntro>
          <div v-if="statusError" class="control-alert" role="alert">
            <ArchiveIcon name="warning" /><span>{{ statusError }}</span>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="serviceChecking || opBusy" @click="pollStatus(true)">{{ serviceChecking ? '检测中…' : '重新连接' }}</button>
          </div>
          <ControlOperation :active-section="activeSection" />
          <!-- Retain opened panels so switching never discards downloads, recovery or unsaved drafts. -->
          <div v-for="item in controlSections" :key="item.id" v-show="activeSection === item.id"
            class="control-section" :data-control-section="item.id" v-content-motion:[sectionMotionDir]="activeSection === item.id" :data-route-arrive="activeSection === item.id ? '' : undefined">
            <template v-if="visited.has(item.id) || item.id === 'control-setup' && localSetupRequested">
              <ControlWelcome v-if="item.id === 'control-overview'" />
              <AsyncPanel v-else-if="item.id === 'control-setup'" :loader="loadSetup" label="绘图与模型" v-slot="{ component }"><component :is="component" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-voice'" :loader="loadVoice" label="语音与朗读" v-slot="{ component }"><component :is="component" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-interrogate'" :loader="loadInterrogateSetup" label="图片反推" v-slot="{ component }"><component :is="component" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-library'" :loader="loadLibrary" label="资源与素材" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <div v-else-if="item.id === 'control-personalization'" class="control-panel-stack">
                <section class="panel-card"><h2 class="panel-heading">外观与交互</h2><AppearanceLaunchers /></section>
                <DesktopPreferences />
              </div>
              <AsyncPanel v-else-if="item.id === 'control-services'" :loader="loadServices" label="服务与连接" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-share'" :loader="loadShare" label="分享与访问" v-slot="{ component }"><component :is="component" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
              <AsyncPanel v-else-if="item.id === 'control-logs'" :loader="loadLogs" label="日志与排查" v-slot="{ component }"><component :is="component" :active="activeSection === item.id" @vue:mounted="panelReady(item.id)" /></AsyncPanel>
            </template>
          </div>
        </main>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import '@/assets/css/fluid-workspaces.css'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppearanceLaunchers from '@/components/AppearanceLaunchers.vue'
import BrandLogo from '@/components/BrandLogo.vue'
import TaskCenterButton from '@/components/tasks/TaskCenterButton.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AppSoundToggle from '@/components/AppSoundToggle.vue'
import AppThemeToggle from '@/components/AppThemeToggle.vue'
import DesktopPreferences from '@/components/DesktopPreferences.vue'
import ControlIntro from '@/components/ControlIntro.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ControlWelcome from '@/components/control/ControlWelcome.vue'
import ControlOperation from '@/components/control/ControlOperation.vue'
import { controlSections, useControlNavigation } from '@/composables/useControlNavigation'
import { provideControlContext } from '@/composables/useControlContext'
import { useLocalSetupPanelLoading } from '@/composables/useLocalSetupPanelLoading'
const router = useRouter()
const { status } = provideControlContext()
const { statusError, serviceChecking, opBusy, pollStatus } = status
const { activeSection, currentSection, groups, visited, focusNavigation, panelReady } = useControlNavigation(status.imageProvider)
const sectionMotionDir = ref<'up' | 'down'>('up')
watch(activeSection, (next, prev) => {
  const nextIndex = controlSections.findIndex(section => section.id === next)
  const prevIndex = controlSections.findIndex(section => section.id === prev)
  if (nextIndex >= 0 && prevIndex >= 0 && nextIndex !== prevIndex) {
    sectionMotionDir.value = nextIndex > prevIndex ? 'up' : 'down'
  }
}, { flush: 'sync' })
watch(() => activeSection.value === 'control-share', status.setShareVisible, { immediate: true })
const { localSetupRequested } = useLocalSetupPanelLoading()
const compactOptions = groups.map(group => ({ label: group.label, options: group.sections.map(section => ({ value: section.id, label: section.label })) }))
const loadInterrogateSetup = () => import('@/components/InterrogateSetupPanel.vue')
const loadSetup = () => import('@/components/control/ControlSetupPanel.vue')
const loadVoice = () => import('@/components/control/ControlVoicePanel.vue')
const loadLibrary = () => import('@/components/ResourceLibraryPanel.vue')
const loadServices = () => import('@/components/control/ControlServicesPanel.vue')
const loadShare = () => import('@/components/control/ControlSharePanel.vue')
const loadLogs = () => import('@/components/control/ControlLogsPanel.vue')
function selectSection(id: string | number) { void router.push({ path: '/control', hash: '#' + id }) }
function focusMain() { document.getElementById('control-main')?.focus({ preventScroll: true }) }
onMounted(status.startPolling)
onUnmounted(status.stopPolling)
</script>
<style src="@/assets/css/control-view.css"></style>
