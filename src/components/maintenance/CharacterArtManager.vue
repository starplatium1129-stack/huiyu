<template>
  <section class="character-art-manager" aria-labelledby="character-art-title">
    <header class="character-art-heading">
      <h2 id="character-art-title">角色图片维护</h2>
      <button class="btn btn-ghost" type="button" :disabled="loading || saving" @click="load">重新读取</button>
    </header>
    <p v-if="loading" class="character-art-note" role="status">正在读取角色和当前形象…</p>
    <p v-if="error" class="character-art-error" role="alert">{{ error }}</p>
    <p v-if="feedback" class="character-art-success" role="status">{{ feedback }}</p>
    <template v-if="profiles.length">
      <StudioSelect :model-value="selectedId" label="选择要维护的角色" :options="profiles.map(item => ({ value: item.id, label: item.name }))" :disabled="saving || reading" @update:model-value="value => selectCharacter(String(value))" />
      <div v-content-motion:fade="selectedId" class="character-art-grid">
        <section class="character-art-card">
          <h3>当前形象 <span>{{ custom ? '自定义' : '内置' }}</span></h3>
          <RuntimeImage v-if="originalUrl" :src="originalUrl" v-slot="{ image, failed }"><img v-if="image.src && !failed" v-bind="image" class="character-art-image" :alt="`${current?.name || ''}当前立绘`" /><ArchiveStatePanel v-else compact :kind="failed ? 'error' : 'loading'" :title="failed ? '当前立绘未能加载' : '正在读取当前立绘…'" :message="failed ? '可重新读取角色图片，或选择新图片替换。' : ''" /></RuntimeImage>
          <ArchiveStatePanel v-else compact kind="empty" title="尚未登记立绘" />
          <p class="character-art-note" v-if="custom">{{ custom.width }} × {{ custom.height }} · {{ custom.hasTransparency ? '透明背景' : '不透明背景' }}</p>
          <button class="btn btn-ghost" type="button" @click="showParticles = !showParticles">{{ showParticles ? '收起粒子预览' : '查看当前粒子形象' }}</button>
        </section>
        <section class="character-art-card">
          <h3 ref="replacementHeading" tabindex="-1">替换预览 <span v-if="file">{{ fileReady ? '本窗口候选' : '原来源待核对' }}</span></h3>
          <RuntimeImage v-if="previewUrl" :src="previewUrl" v-slot="{ image, failed }"><img v-if="image.src && !failed" v-bind="image" class="character-art-image" alt="准备替换的新立绘" /><ArchiveStatePanel v-else compact :kind="failed ? 'error' : 'loading'" :title="failed ? '替换预览未能加载' : '正在读取替换预览…'" :message="failed ? '请重新选择图片，确认预览后再应用。' : ''" /></RuntimeImage>
          <ArchiveStatePanel v-else compact kind="empty" title="尚未选择图片" />
          <p class="character-art-note">PNG / JPEG / WebP · ≤15 MB · 边长 ≤8192 px · ≤3200 万像素</p>
          <p class="character-art-note">建议透明背景 · 仅替换展示立绘</p>
          <input ref="fileInput" hidden type="file" accept="image/png,image/jpeg,image/webp" @change="onFile" />
          <div class="character-art-actions">
            <button class="btn btn-ghost" type="button" :disabled="!ready || saving || reading || !local" @click="chooseFile"><ArchiveIcon name="image" />{{ reading ? '正在检查图片…' : '选择图片' }}</button>
            <button v-if="file" class="btn btn-ghost" type="button" :disabled="saving" @click="cancelReplacement">取消替换</button>
          </div>
        </section>
      </div>
      <div v-if="showParticles" v-content-motion:fade="showParticles" class="character-art-particles">
        <AsyncPanel :loader="loadParticleField" label="粒子形象预览" v-slot="{ component }"><component :is="component" :shape="particleTheme.shape" :portrait-id="selectedId" :label="`${current?.name || ''}已保存的粒子形象`" density="ambient" /></AsyncPanel>
      </div>
      <footer class="character-art-actions">
        <button class="btn btn-primary" type="button" :disabled="!fileReady || !ready || saving || reading" @click="save">{{ saving ? '正在同步形象…' : '应用立绘并同步粒子' }}</button>
        <button class="btn btn-ghost" type="button" :disabled="!custom || !ready || saving || reading" @click="reset">恢复内置形象</button>
      </footer>
    </template>
  </section>
</template>

<script lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { useSceneStore } from '@/stores/sceneStore'
import { parseCharacterProfiles } from '@/utils/characterProfiles'
import { isPopularPortraitPending, popularPortraitFullSrc } from '@/utils/popularPortraitSource'
import { withinImageDecodeBudget } from '@/utils/imageThumb'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { confirmAction } from '@/composables/useConfirm'
import { characterArtApi } from '@/api/characterArtApi'
import { characterArtManifest, characterArtEntry } from '@/platform/characterArtState'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

function useCharacterArtManager(initialId: () => string | undefined) {
  const store = useSceneStore()
  const selectedId = ref(''), previewUrl = ref(''), feedback = ref(''), error = ref('')
  const loading = ref(false), saving = ref(false), reading = ref(false), ready = ref(false)
  const file = shallowRef<File | null>(null)
  const fileReady = ref(false)
  const local = isLocalStudioHost()
  const profiles = computed(() => parseCharacterProfiles(store.characters))
  const current = computed(() => profiles.value.find(item => item.id === selectedId.value))
  const custom = computed(() => characterArtEntry(selectedId.value))
  const originalUrl = computed(() => {
    if (custom.value) return custom.value.portraitUrl
    if (isPopularPortraitPending(selectedId.value)) return popularPortraitFullSrc(selectedId.value)
    return current.value?.portrait?.image?.replace(/^\.\.\//, '/') || ''
  })
  const abort = new AbortController()
  let reader: FileReader | null = null
  let alive = true
  let readRevision = 0
  let saveAttempted = false
  const newSource = () => ({ session: imageMediaSession(), controller: new AbortController() })
  let source = newSource()
  type Source = typeof source
  let picker: { source: Source; id: string; revision: number } | undefined
  const ownsSource = (expected: Source) => alive && expected === source && !expected.controller.signal.aborted
    && expected.session === imageMediaSession()
  function syncSource() {
    if (source.session === imageMediaSession()) return
    source.controller.abort(); source = newSource()
    readRevision++; picker = undefined; reader?.abort()
    ready.value = false; fileReady.value = false; feedback.value = ''
    error.value = '连接已变化，请重新读取并重新选择图片；原候选仍保留，已发出的保存需回到原来源核对'
  }
  const stopRuntime = onRuntimeChange(syncSource)
  const stopResource = watch(runtimeResourceIdentity, syncSource, { flush: 'sync' })

  function discard() {
    readRevision++; picker = undefined
    reader?.abort(); reader = null
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''; file.value = null; fileReady.value = false; saveAttempted = false
  }
  const releaseMaintenance = registerMaintenanceParticipant(() => {
    if (saving.value || file.value) throw new Error('UNSAVED_CHARACTER_ART')
  })
  onBeforeUnmount(() => { alive = false; stopRuntime(); stopResource(); source.controller.abort(); abort.abort(); discard(); releaseMaintenance() })
  async function canLeave() {
    const unapplied = fileReady.value && !saveAttempted
    return !saving.value && (!file.value || await confirmAction({
      title: unapplied ? '放弃尚未保存的立绘？' : '丢弃本窗口保留的候选图片？',
      message: unapplied ? '当前候选图片尚未提交，离开只放弃这次选择，不会提交这张图片。'
        : '离开只丢弃本窗口的候选图片，不会撤销已提交的修改；保存结果未确认时，请回到原来源核对。',
      confirmLabel: unapplied ? '放弃替换' : '丢弃候选并离开',
    }))
  }
  onBeforeRouteLeave(canLeave)

  async function selectCharacter(id: string) {
    if (saving.value || reading.value || id === selectedId.value || !profiles.value.some(item => item.id === id)) return
    const expected = source, previousId = selectedId.value, previousFile = file.value
    if (file.value && !await confirmAction({ title: '切换角色并放弃当前图片？',
      message: fileReady.value && !saveAttempted ? undefined : '切换只丢弃本窗口的候选图片，不会撤销已提交的修改；保存结果未确认时，请回到原来源核对。',
      confirmLabel: '切换角色', signal: expected.controller.signal })) return
    if (!ownsSource(expected) || previousId !== selectedId.value || previousFile !== file.value || saving.value || reading.value) return
    discard(); selectedId.value = id; feedback.value = ''; error.value = ''
  }
  watch(initialId, id => { if (id) void selectCharacter(id) })

  async function load() {
    if (loading.value || saving.value) return
    const expected = source, signal = AbortSignal.any([abort.signal, expected.controller.signal])
    loading.value = true; error.value = ''
    try {
      if (!local) throw new Error('角色图片维护仅允许在本机使用')
      await Promise.all([
        store.loadCharacterShell(), characterArtApi.get({ signal }),
      ])
      if (!ownsSource(expected)) return
      ready.value = true
      if (file.value && !fileReady.value) error.value = '已读取当前来源；原候选尚未绑定，请重新选择图片后再应用'
      if (!selectedId.value) selectedId.value = profiles.value.some(item => item.id === initialId())
        ? initialId()! : profiles.value[0]?.id || ''
    } catch (cause) { if (ownsSource(expected)) { ready.value = false; error.value = cause instanceof Error ? cause.message : '读取角色图片失败' } }
    finally { loading.value = false }
  }
  onMounted(load)

  function beginPick() {
    if (!alive || !ready.value || saving.value || reading.value || !local || !selectedId.value || !ownsSource(source)) return false
    picker = { source, id: selectedId.value, revision: ++readRevision }
    return true
  }
  async function pick(candidate: File) {
    const selected = picker; picker = undefined
    const current = () => !!selected && ownsSource(selected.source) && selected.id === selectedId.value && selected.revision === readRevision
    if (!current() || saving.value || reading.value) return
    error.value = ''; feedback.value = ''; reading.value = true
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(candidate.type)) throw new Error('请选择 PNG、JPEG 或 WebP 静态图片')
      if (candidate.size > 15 * 1024 * 1024) throw new Error('图片不能超过 15 MB')
      if (!await withinImageDecodeBudget(candidate)) throw new Error('图片无法读取，或超过 8192 像素边长 / 3200 万像素上限')
      if (!current()) return
      discard()
      file.value = candidate; fileReady.value = true; previewUrl.value = URL.createObjectURL(candidate)
    } catch (cause) { if (current()) error.value = cause instanceof Error ? cause.message : '图片读取失败' }
    finally { reading.value = false }
  }
  function dataUrl(image: Blob, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const selected = new FileReader(); reader = selected
      const cancel = () => selected.abort()
      function finish(error?: Error) {
        signal.removeEventListener('abort', cancel)
        selected.onload = selected.onerror = selected.onabort = null
        if (reader === selected) reader = null
        if (error) reject(error); else resolve(String(selected.result || ''))
      }
      selected.onload = () => finish()
      selected.onerror = () => finish(new Error('图片读取失败'))
      selected.onabort = () => finish(new Error('已取消图片读取'))
      signal.addEventListener('abort', cancel, { once: true })
      try { selected.readAsDataURL(image) } catch { finish(new Error('图片读取失败')) }
    })
  }
  async function commit(reset = false) {
    if (!ready.value || saving.value || reading.value || !selectedId.value || (!reset && (!file.value || !fileReady.value))) return
    const id = selectedId.value, candidate = file.value, expected = source, baseVersion = characterArtManifest.value.version
    const ownsIntent = () => ownsSource(expected) && id === selectedId.value
    let posted = false
    saving.value = true
    try {
      if (reset && !await confirmAction({ title: `恢复${current.value?.name || '该角色'}的内置形象？`,
        message: '立绘、缩略图和粒子会一起恢复为内置资源。', confirmLabel: '恢复内置', signal: expected.controller.signal })) return
      if (!ownsIntent()) return
      error.value = ''; feedback.value = ''
      const payload = reset ? { id, baseVersion, reset: true as const } : { id, baseVersion, image: await dataUrl(candidate!, expected.controller.signal) }
      if (!ownsIntent()) return
      // Source retirement stops preparation, not an already accepted write.
      posted = true
      saveAttempted = true
      await characterArtApi.save(payload, { signal: abort.signal })
      if (!alive) return
      if (!ownsIntent()) { error.value = ''; feedback.value = '原来源的形象保存已完成；连接已变化，请回到原来源核对'; return }
      discard()
      feedback.value = reset ? '已恢复内置立绘、缩略图与粒子形象' : '已替换立绘，关联缩略图和粒子已同步更新'
    } catch (cause) {
      if (!alive) return
      if (!ownsIntent()) {
        if (posted) error.value = '原来源的形象保存结果尚未确认，请回到原来源核对；不会自动重试或绑定当前来源'
        return
      }
      error.value = cause instanceof Error ? cause.message : '保存失败，请重试'
      // Re-read the authority after conflicts or a lost acknowledgement; keep the candidate.
      try { await characterArtApi.get({ signal: AbortSignal.any([abort.signal, expected.controller.signal]) }) }
      catch { ready.value = false }
    } finally { reader = null; saving.value = false }
  }
  return { selectedId, previewUrl, feedback, error, loading, saving, reading, ready, file, fileReady,
    profiles, current, custom, originalUrl, local, load, selectCharacter, beginPick, pick, discard, canLeave,
    save: () => commit(), reset: () => commit(true) }
}
</script>

<script setup lang="ts">
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import { characterParticleTheme } from '@/utils/characterTheme'
const props = defineProps<{ initialCharacterId?: string }>()
const { selectedId, previewUrl, feedback, error, loading, saving, reading, ready, file, fileReady,
  profiles, current, custom, originalUrl, local, load, selectCharacter, beginPick, pick, discard, save, reset, canLeave } = useCharacterArtManager(() => props.initialCharacterId)
defineExpose({ canLeave })
const loadParticleField = () => import('@/components/visual/SemanticParticleField.vue')
const fileInput = ref<HTMLInputElement | null>(null), showParticles = ref(false)
const replacementHeading = ref<HTMLElement | null>(null)
const particleTheme = computed(() => characterParticleTheme(selectedId.value))
function chooseFile() { if (fileInput.value && beginPick()) fileInput.value.click() }
function cancelReplacement(event: MouseEvent) {
  if (document.activeElement === event.currentTarget) replacementHeading.value?.focus({ preventScroll: true })
  discard()
}
async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const candidate = input.files?.[0]; input.value = ''
  if (candidate) await pick(candidate)
}
</script>

<style scoped>
.character-art-manager { display: grid; gap: var(--s-4); min-width: 0; }
.character-art-heading { display: flex; justify-content: space-between; gap: var(--s-3); flex-wrap: wrap; align-items: center; }
.character-art-heading h2, .character-art-card h3 { margin: 0; color: var(--text-primary); }
.character-art-card h3:focus-visible { outline:none; box-shadow:var(--focus-shadow); border-radius:var(--r-sm); }
.character-art-note { color: var(--text-secondary); line-height: 1.7; margin: 0; }
.character-art-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); gap: var(--s-4); }
.character-art-card { display: flex; flex-direction: column; gap: var(--s-3); min-width: 0; padding: var(--s-4); background: var(--bg-surface); border: 1px solid var(--border-soft); border-radius: var(--r-md); }
.character-art-card h3 span { color: var(--text-secondary); font-size: var(--fs-label); font-weight: 400; }
.character-art-card :deep(.character-art-image) { display: block; width: 100%; height: 320px; object-fit: contain; background: var(--bg-base); border-radius: var(--r-md); }
.character-art-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.character-art-error { color: var(--danger-text); margin: 0; }
.character-art-success { color: var(--success-text); margin: 0; }
.character-art-particles { height: 360px; min-width: 0; }
.character-art-particles :deep(.async-panel) { height: 100%; }
.character-art-particles :deep(.semantic-particle-field) { height: 100%; }
</style>
