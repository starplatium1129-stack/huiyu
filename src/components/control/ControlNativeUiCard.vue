<template>
  <details v-if="available" id="control-native-ui" class="panel-card native-ui-panel">
    <StudioDisclosureSummary>
      <span>{{ controlServicesPanelText('nativeUiTitle') }}</span>
      <span class="voice-count">{{ controlServicesPanelText('nativeUiMeta', { count: enabledCount }) }}</span>
    </StudioDisclosureSummary>
    <div data-disclosure-content class="native-ui-body">
      <p class="field-help">{{ controlServicesPanelText('nativeUiDesc') }}</p>
      <div class="native-ui-launch-row">
        <button class="btn btn-primary btn-sm" type="button" :disabled="launching" @click="launch('studio')">
          <ArchiveIcon name="spark" />{{ controlServicesPanelText('nativeUiOpenStudio') }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="launching" @click="launch('monitor')">
          {{ controlServicesPanelText('nativeUiRouteMonitor') }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="launching" @click="launch('quickgen')">
          {{ controlServicesPanelText('nativeUiRouteQuickGen') }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="launching" @click="launch('resources')">
          {{ controlServicesPanelText('nativeUiRouteResources') }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="launching" @click="launch('relations')">
          {{ controlServicesPanelText('nativeUiOpenRelations') }}
        </button>
      </div>
      <div class="native-ui-grid">
        <ToggleSwitch
          v-for="item in routeItems"
          :key="item.key"
          :model-value="routes[item.key]"
          :disabled="saving"
          @change="toggleRoute(item.key, $event)"
        >
          <span>{{ controlServicesPanelText(item.labelKey) }}</span>
        </ToggleSwitch>
      </div>
      <p v-if="feedback" class="field-help" :role="feedbackError ? 'alert' : 'status'">{{ feedback }}</p>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { controlServicesPanelText, type ControlServicesPanelMessageKey } from '@/i18n/controlServicesPanel'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import {
  DEFAULT_NATIVE_UI_ROUTES,
  getNativeUiRoutes,
  isBloodShellAvailable,
  openNativeUiWindow,
  saveNativeUiRoutes,
  type NativeUiLaunchTarget,
  type NativeUiRoutesConfig,
} from '@/platform/desktop/bloodShellAdapter'

const shellReady = isBloodShellAvailable()
const available = ref(false)
const routes = ref<NativeUiRoutesConfig>({ ...DEFAULT_NATIVE_UI_ROUTES })
const saving = ref(false)
const launching = ref(false)
const feedback = ref('')
const feedbackError = ref(false)

type RouteKey = keyof NativeUiRoutesConfig
const routeItems: ReadonlyArray<{ key: RouteKey; labelKey: ControlServicesPanelMessageKey }> = [
  { key: 'monitor', labelKey: 'nativeUiRouteMonitor' },
  { key: 'quickgen', labelKey: 'nativeUiRouteQuickGen' },
  { key: 'resources', labelKey: 'nativeUiRouteResources' },
  { key: 'catalog', labelKey: 'nativeUiRouteCatalog' },
  { key: 'gallery', labelKey: 'nativeUiRouteGallery' },
  { key: 'chat', labelKey: 'nativeUiRouteChat' },
  { key: 'video', labelKey: 'nativeUiRouteVideo' },
  { key: 'settings', labelKey: 'nativeUiRouteSettings' },
]

const enabledCount = computed(() => routeItems.filter(item => routes.value[item.key]).length)

onMounted(async () => {
  if (!shellReady) return
  try {
    const state = await getNativeUiRoutes()
    available.value = state.available
    if (state.available) {
      routes.value = {
        monitor: state.monitor,
        quickgen: state.quickgen,
        resources: state.resources,
        catalog: state.catalog,
        gallery: state.gallery,
        chat: state.chat,
        video: state.video,
        settings: state.settings,
      }
    }
  } catch { /* retain safe hidden default when Engine\huiyu-ui-app.exe is absent */ }
})

async function toggleRoute(key: RouteKey, nextValue: boolean) {
  if (saving.value) return
  const prev = { ...routes.value }
  const next = { ...routes.value, [key]: nextValue }
  routes.value = next
  saving.value = true
  feedback.value = ''
  feedbackError.value = false
  try {
    routes.value = await saveNativeUiRoutes(next)
    feedback.value = controlServicesPanelText('nativeUiSaved')
  } catch {
    routes.value = prev
    feedbackError.value = true
    feedback.value = controlServicesPanelText('nativeUiSaveFailed')
  } finally {
    saving.value = false
  }
}

async function launch(target: NativeUiLaunchTarget) {
  if (launching.value) return
  launching.value = true
  feedback.value = ''
  feedbackError.value = false
  try {
    const res = await openNativeUiWindow(target)
    if (res.ok) {
      feedback.value = controlServicesPanelText('nativeUiLaunched')
    } else {
      feedbackError.value = true
      feedback.value = res.detail || controlServicesPanelText('nativeUiMissingBinary')
    }
  } catch {
    feedbackError.value = true
    feedback.value = controlServicesPanelText('nativeUiMissingBinary')
  } finally {
    launching.value = false
  }
}
</script>

<style scoped>
.native-ui-body {
  display: grid;
  gap: 0.75rem;
}
.native-ui-launch-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
}
.native-ui-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 0.5rem 0.9rem;
}
</style>
