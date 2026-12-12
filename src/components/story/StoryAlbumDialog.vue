<template>
  <StudioDialog v-model:open="open" :title="chapter?.title || '剧情回放 / 成册'"
    :subtitle="chapter ? '视觉小说回放' : '整理当前会话或打开本地章节'"
    size="lg" :closedby="busy || hidden ? 'none' : 'closerequest'" @cancel="hidden = false" :show-close="!busy && !hidden"
    :dialog-class="hidden ? 'story-album-dialog story-album-capture' : 'story-album-dialog'">
    <div class="story-album">
      <template v-if="chapter">
        <StoryReplayPlayer v-model:hidden="hidden" :chapter="chapter" @back="chapter = null" />
        <p v-if="!hidden && chapter.omittedMedia" class="story-album-note">{{ chapter.omittedMedia }} 项原素材无法读取或超出上限，回放已保留可用内容。</p>
        <div v-if="!hidden" class="story-album-actions">
          <button type="button" class="btn btn-primary btn-sm" :disabled="busy || savedIds.has(chapter.id)" @click="save">
            {{ savedIds.has(chapter.id) ? '已收藏' : '收藏本章' }}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="exportChapter('html')">导出离线 HTML</button>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="exportChapter('comic')">导出连环画</button>
        </div>
      </template>
      <template v-else>
        <form class="story-album-form" @submit.prevent="prepare">
          <label for="story-album-title">章节名</label>
          <input id="story-album-title" v-model="title" class="story-album-title" type="text" maxlength="120" :disabled="busy">
          <div class="story-album-range">
            <label>起始消息
              <StudioSelect v-model="from" label="起始消息" :options="fromOptions" searchable :disabled="busy || !messages.length" />
            </label>
            <label>结束消息
              <StudioSelect v-model="to" label="结束消息" :options="toOptions" searchable :disabled="busy || !messages.length" />
            </label>
          </div>
          <p class="story-album-note">保留这段对白与能读取的本地素材。语音只使用已有缓存，不会重新合成。</p>
          <div class="story-album-actions">
            <button type="submit" class="btn btn-primary" :disabled="busy || !messages.length || !title.trim()">
              {{ busy ? '正在整理…' : '生成回放' }}
            </button>
          </div>
        </form>
        <section class="story-album-shelf" aria-labelledby="story-shelf-label">
          <h3 id="story-shelf-label">本地章节收藏</h3>
          <p v-if="!cards.length" class="story-album-note">暂时没有收藏。整理好剧情后，可把这一章留在本机。</p>
          <ul v-else>
            <li v-for="card in cards" :key="card.id">
              <button type="button" class="btn btn-ghost" :disabled="busy" @click="load(card.id)">
                {{ card.title }} · {{ card.lines }} 句
              </button>
              <button type="button" class="btn btn-quiet btn-sm" :disabled="busy" :aria-label="'移除 ' + card.title" @click="remove(card.id)">移除</button>
            </li>
          </ul>
        </section>
      </template>
      <p v-if="!hidden && notice" role="status" class="story-album-note">{{ notice }}</p>
      <p v-if="!hidden && error" role="alert" class="story-album-error">{{ error }}</p>
      <button v-if="busy && canStop" type="button" class="btn btn-ghost btn-sm" @click="cancel">停止当前操作</button>
    </div>
  </StudioDialog>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { useTheme } from '@/composables/useTheme'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
import { confirmAction } from '@/composables/useConfirm'
import { captureStoryChapter } from '@/composables/chat/captureStoryChapter'
import type { ChatMessage } from '@/composables/chat/chatStorageState'
import type { CompanionChatImage } from '@/types/companion'
import { captureStoryAlbum } from '@/storage/storyAlbumRepository'
import { storyMessageRange, type StoryChapter } from '@/application/story/storyChapter'
import { downloadStoryComic, downloadStoryHtml } from '@/platform/web/storyBrowserExport'
import StoryReplayPlayer from './StoryReplayPlayer.vue'

const props = defineProps<{
  messages: readonly ChatMessage[]
  characterId: string
  characterName: string
  branchId: string
  userName: string
  portrait: string
  background?: CompanionChatImage
  backgroundUrl?: string
  cachedAudio: (mid: string) => readonly Blob[]
}>()
const open = defineModel<boolean>('open', { default: false })
const { themeStyle } = useDesktopPreferences()
const { displayTheme } = useTheme()
const hidden = ref(false)
const busy = ref(false), canStop = ref(false), notice = ref(''), error = ref('')
const title = ref(''), from = ref(''), to = ref('')
const chapter = shallowRef<StoryChapter | null>(null)
const cards = shallowRef<Awaited<ReturnType<ReturnType<typeof captureStoryAlbum>['list']>>>([])
const savedIds = computed(() => new Set(cards.value.map(card => card.id)))
let album: ReturnType<typeof captureStoryAlbum> | undefined
let request: AbortController | undefined
let opening = 0
const options = computed(() => props.messages.map((row, index) => ({
  value: row.mid, label: `${index + 1} · ${row.role === 'assistant' ? props.characterName : props.userName} · ${row.content.replace(/\s+/g, ' ').slice(0, 45) || '〔画面〕'}`,
})))
const fromOptions = computed(() => [{ value: '', label: '会话开头' }, ...options.value])
const toOptions = computed(() => [{ value: '', label: '会话末尾' }, ...options.value])
const problem = (value: unknown) => value instanceof Error ? value.message : String(value)
function reset() {
  request?.abort(); request = undefined
  busy.value = false; canStop.value = false; hidden.value = false
  chapter.value = null; cards.value = []; album = undefined
  notice.value = ''; error.value = ''
  title.value = `${props.characterName} · 剧情章节`
  from.value = ''; to.value = ''
}
watch([open, () => props.characterId, () => props.branchId], async ([shown]) => {
  const epoch = ++opening
  reset()
  if (!shown) return
  try {
    const access = captureStoryAlbum()
    album = access
    const items = await access.list()
    if (epoch === opening && open.value) cards.value = items
  } catch (cause) { if (epoch === opening && open.value) error.value = problem(cause) }
}, { immediate: true })
watch(runtimeResourceIdentity, () => {
  if (open.value && album) {
    try { album.assertCurrent() } catch { open.value = false; ++opening; reset() }
  }
})
onScopeDispose(() => { ++opening; reset() })

async function perform(cancellable: boolean, work: (access: ReturnType<typeof captureStoryAlbum>, signal: AbortSignal) => Promise<void>) {
  if (busy.value || !open.value) return
  const current = new AbortController()
  request = current; busy.value = true; canStop.value = cancellable; error.value = ''; notice.value = ''
  try {
    const access = album ?? captureStoryAlbum()
    access.assertCurrent()
    album = access
    await work(access, current.signal)
  } catch (cause) {
    if (request === current) {
      if (current.signal.aborted) notice.value = '操作已停止。'
      else error.value = problem(cause)
    }
  } finally {
    if (request === current) { request = undefined; busy.value = false; canStop.value = false }
  }
}
function cancel() { if (canStop.value) request?.abort() }
function prepare() {
  return perform(true, async (access, signal) => {
    const rows = storyMessageRange(props.messages, String(from.value), String(to.value))
    const result = await captureStoryChapter({
      title: title.value, characterId: props.characterId, characterName: props.characterName, userName: props.userName,
      messages: rows, portrait: props.portrait, background: props.background, backgroundUrl: props.backgroundUrl,
      cachedAudio: props.cachedAudio, assertCurrent: access.assertCurrent, signal,
    })
    signal.throwIfAborted()
    chapter.value = result
  })
}
function load(id: string) {
  return perform(false, async (access, signal) => {
    const value = await access.load(id)
    signal.throwIfAborted()
    chapter.value = value
  })
}
function save() {
  const value = chapter.value
  if (!value) return
  return perform(false, async (access, signal) => {
    await access.save(value)
    const items = await access.list()
    signal.throwIfAborted()
    cards.value = items; notice.value = '已收藏到本机。'
  })
}
function exportChapter(format: 'html' | 'comic') {
  const value = chapter.value
  if (!value) return
  return perform(true, async (access, signal) => {
    access.assertCurrent()
    if (format === 'html') {
      await downloadStoryHtml(value, signal, access.assertCurrent, { style: themeStyle.value, theme: displayTheme.value })
      notice.value = '已生成单文件 HTML，可离线打开。'
    } else {
      const pages = await downloadStoryComic(value, signal, themeStyle.value === 'terraria', access.assertCurrent)
      notice.value = pages === 1 ? '已生成连环画长图。' : `内容较长，已分为 ${pages} 张连环画。`
    }
  })
}
function remove(id: string) {
  return perform(false, async (access, signal) => {
    const confirmed = await confirmAction({ title: '移除本地章节？', message: '不会变更原聊天或作品。', confirmLabel: '移除章节', signal })
    if (!confirmed) return
    access.assertCurrent()
    await access.remove(id)
    const items = await access.list()
    signal.throwIfAborted()
    cards.value = items; notice.value = '章节已从本地收藏移除。'
  })
}
</script>

<style scoped>
.story-album, .story-album-form { display: grid; gap: var(--s-3); }
.story-album-range { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px),1fr)); gap: var(--s-3); }
.story-album-range label { display: grid; gap: var(--s-1); }
.story-album-title { border: 1px solid var(--border-strong); border-radius: var(--r-md); color: var(--text-primary); background: var(--bg-surface); padding: var(--s-2); font: inherit; }
.story-album-title:focus-visible { outline: 2px solid var(--focus-color); outline-offset: 2px; }
.story-album-actions { display: flex; gap: var(--s-2); flex-wrap: wrap; }
.story-album-shelf { border-top: 1px solid var(--border-soft); padding-block-start: var(--s-2); }
.story-album-shelf li { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.story-album-shelf ul { list-style: none; padding-inline: 0; display: grid; gap: var(--s-2); max-height: 14rem; overflow: auto; }
.story-album-note, .story-album-error { margin: 0; }
.story-album-note { color: var(--text-secondary); }
.story-album-error { color: var(--danger-text); }
:global(:root[data-theme-style='terraria']) .story-album-title { border-radius: 0; }
/* Keep the dialog name in the accessibility tree while hiding its chrome for screenshots. */
:global(.story-album-capture .studio-dialog-header) { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
:global(.story-album-capture .studio-dialog-body) { padding: 0; }
</style>
