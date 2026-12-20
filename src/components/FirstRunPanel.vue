<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { commandFirstRun, firstRunPlan, firstRunQueue, type FirstRunPlan, type FirstRunQueue, type QueueRow } from '@/api/firstRunApi'
import { firstRunText as t } from '@/i18n/firstRun'
import { formatSetupBytes } from '@/utils/localSetupPreparation'
import { RouterLink } from 'vue-router'

const props = defineProps<{ assistant?: boolean }>()
const emit = defineEmits<{ leave: [] }>()
const plan = shallowRef<FirstRunPlan | null>(null), queue = shallowRef<FirstRunQueue | null>(null)
const busy = ref(false), issue = ref(''), selection = ref<string[]>([])
let timer: ReturnType<typeof setTimeout> | undefined, generation = 0, closed = false, reading = false
const labels = computed(() => new Map(plan.value?.deferred.map(row => [row.key, row.label]) ?? []))
const queueLabel = computed(() => {
  const q = queue.value
  if (!q?.enrolled) return t('off')
  if (q.reason === 'yielding' || (q.paused && q.items.some(r => r.status === 'running' || r.status === 'yielding'))) return t('hold')
  if (q.paused) return t('paused')
  if (q.reason === 'foreground') return t('yield')
  if (q.reason === 'syncing') return t('sync')
  if (q.reason === 'settled' || q.items.every(r => ['blocked', 'complete'].includes(r.status))) return t('settled')
  if (q.reason === 'backoff') return t('backoff')
  return t('reserved')
})
function stateLabel(r: QueueRow) {
  return t(({ queued: 'pending', running: 'current', yielding: 'hold', backoff: 'backoff', blocked: 'blocked', complete: 'installed' } as const)[r.status])
}
function safeLink(value: string | null) { return value && /^https:\/\//i.test(value) ? value : undefined }
function schedule() {
  clearTimeout(timer)
  if (!closed && !document.hidden && !busy.value && plan.value?.operation?.status === 'running') {
    timer = setTimeout(() => { void load(false) }, 2_000); return
  }
  if (!closed && !document.hidden && !busy.value && queue.value?.enrolled && !queue.value.fault &&
      (!queue.value.paused || queue.value.reason === 'yielding') && queue.value.items.some(r => r.status !== 'blocked' && r.status !== 'complete')) {
    timer = setTimeout(() => { void load(false) }, 2_000)
  }
}
async function load(full: boolean, index = false) {
  if (busy.value || (reading && !full) || closed) return
  const version = ++generation
  reading = true
  try {
    const q = await firstRunQueue(Boolean(props.assistant))
    let p = plan.value
    if (full || !p || (q.minimalReady !== null && p.ready !== q.minimalReady) || (p.operation?.status === 'running' && q.operation?.status !== 'running')) p = await firstRunPlan(Boolean(props.assistant), index)
    else p = { ...p, operation: q.operation }
    if (closed || version !== generation) return
    plan.value = p; queue.value = q; issue.value = ''
  } catch (e) { if (!closed && version === generation) issue.value = e instanceof Error ? e.message : String(e) }
  finally { if (version === generation) { reading = false; schedule() } }
}
async function change(command: Parameters<typeof commandFirstRun>[0]) {
  if (busy.value || closed) return
  busy.value = true; generation++; clearTimeout(timer); issue.value = ''
  try { queue.value = await commandFirstRun(command, Boolean(props.assistant)); selection.value = [] }
  catch (e) { issue.value = (e instanceof Error ? e.message : String(e)) + ' · ' + t('uncertain') }
  finally { busy.value = false; reading = false; schedule() }
}
async function prepare(kind: 'image' | 'voice') {
  const p = plan.value
  if (!p || props.assistant || busy.value || p.operation?.status === 'running') return
  busy.value = true; generation++; clearTimeout(timer); issue.value = ''
  try {
    const { prepareRequired } = await import('@/composables/control/firstRunPreparation')
    await prepareRequired(p, kind)
  } catch (e) {
    if (!closed) issue.value = (e instanceof Error ? e.message : String(e)) + ' · ' + t('uncertain')
    return
  } finally { busy.value = false; reading = false; schedule() }
  await load(true)
}
function enroll() {
  const p = plan.value
  if (!p) return
  const items = p.deferred.filter(r => r.selectable && r.review && selection.value.includes(r.key)).map(r => ({ key: r.key, review: r.review! }))
  if (items.length) void change({ action: 'enroll', identity: p.identity, items })
}
function visibility() { if (document.hidden) clearTimeout(timer); else void load(true) }
onMounted(() => { void load(true); document.addEventListener('visibilitychange', visibility) })
onUnmounted(() => { closed = true; generation++; clearTimeout(timer); document.removeEventListener('visibilitychange', visibility) })
</script>
<template>
  <section class="first-run" :aria-label="t('title')">
    <div class="head"><div><small>{{ t('title') }}</small><h3>{{ plan ? t(plan.ready ? 'ready' : 'missing') : t('waiting') }}</h3></div>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="load(true)">{{ t('check') }}</button></div>
    <p>{{ t('note') }}</p>
    <p v-if="issue || queue?.fault" role="alert">{{ issue || queue?.fault }}</p>
    <template v-if="plan">
      <p v-if="!assistant">{{ t('destination',{path:plan.workspace}) }}</p>
      <div v-for="part in (['image','voice'] as const)" :key="part" class="required">
        <div><strong>{{ plan[part].label }}</strong> · {{ plan[part].ready ? t('installed') : formatSetupBytes(plan[part].bytes) }}
          <a v-if="part === 'image' && safeLink(plan.image.source)" :href="safeLink(plan.image.source)" target="_blank" rel="noopener noreferrer">{{ t('source') }}</a>
          <p v-if="!plan[part].ready && plan[part].requiredBytes">{{ t('disk',{size:formatSetupBytes(plan[part].requiredBytes)}) }}</p>
          <p v-if="part === 'image' && !plan.image.ready">{{ plan.image.restartRequired ? t('reboot') : plan.image.reasons.join('；') }}</p>
          <p v-if="part === 'voice' && !plan.voice.ready">{{ plan.voice.conflict || plan.voice.reason || plan.voice.missing.join('、') }}</p>
        </div>
        <button v-if="!assistant && !plan[part].ready && plan[part].supported" type="button" class="btn btn-sm" :disabled="busy || plan.operation?.status === 'running' || (part==='voice' && !!plan.voice.conflict) || (part==='image' && plan.image.restartRequired && plan.image.modelReady && plan.image.runtimeReady)" @click="prepare(part)">{{ t('prepare') }}</button>
        <small v-if="!plan[part].supported">{{ t('unavailable') }}</small>
      </div>
      <div v-if="plan.operation?.status === 'running'" role="status">
        {{ plan.operation.message }}
        <span v-if="plan.operation.totalBytes"> · {{ formatSetupBytes(plan.operation.downloadedBytes || 0) }} / {{ formatSetupBytes(plan.operation.totalBytes) }}</span>
      </div>
      <RouterLink v-if="!assistant && (issue || plan.operation?.status === 'running' || plan.image.restartRequired)" :to="{path:'/control',query:{section:'control-setup',engine:'native',model:plan.image.id}}" @click="emit('leave')">{{ t('receipt') }}</RouterLink>
      <div v-if="!assistant && plan.ready" class="actions"><RouterLink class="btn btn-primary btn-sm" :to="{ path:'/prompt-builder', query:{ preparedModel:plan.image.id, firstDraw:'1' } }" @click="emit('leave')">{{ t('draw') }}</RouterLink>
        <RouterLink class="btn btn-ghost btn-sm" to="/chat" @click="emit('leave')">{{ t('voice') }}</RouterLink></div>
      <div class="head"><strong>{{ t('optional') }}</strong><span role="status">{{ queueLabel }}</span></div>
      <p>{{ t('optIn') }}</p>
      <div v-if="queue?.enrolled" class="actions"><button type="button" class="btn btn-sm" :disabled="busy || !!queue.fault" @click="change({action:queue.paused?'resume':'pause'})">{{ t(queue.paused?'resume':'pause') }}</button>
        <span v-if="queue.progress && queue.items.some(r => ['running','yielding'].includes(r.status))">{{ labels.get(queue.progress.key) || queue.progress.key }} · {{ formatSetupBytes(queue.progress.bytes) }} / {{ formatSetupBytes(queue.progress.total) }}</span></div>
      <details v-if="queue?.items.length"><summary>{{ t('details', {count:queue.items.length}) }}</summary><ul><li v-for="row in queue.items" :key="row.key">
        <strong>{{ labels.get(row.key) || row.key }}</strong> · {{ stateLabel(row) }}
        <p v-if="row.reason">{{ row.reason }} <span v-if="row.status==='backoff'">{{ t('when', {time:new Date(row.nextAt).toLocaleTimeString()}) }}</span></p>
        <button v-if="['queued','backoff'].includes(row.status)" type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="change({action:'priority', key:row.key})">{{ t('priority') }}</button>
        <button v-if="['blocked','backoff'].includes(row.status)" type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="change({action:'retry', key:row.key})">{{ t('retry') }}</button>
      </li></ul></details>
      <details v-if="!assistant"><summary>{{ t('select') }}</summary>
        <p>{{ t('advanced') }}</p>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="load(true,true)">{{ t('readIndex') }}</button>
        <div class="offers"><label v-for="row in plan.deferred" :key="row.key">
          <input v-model="selection" type="checkbox" :value="row.key" :disabled="busy || !row.selectable || row.ready">
          <span>{{ row.label }} · {{ row.ready ? t('installed') : row.bytes === null ? t('noIndex') : formatSetupBytes(row.bytes) }}
            <small v-if="!row.selectable && !row.ready">{{ row.key.startsWith('media:') ? t('noIndex') : t('manual') }}</small>
            <a v-if="safeLink(row.source)" :href="safeLink(row.source)" target="_blank" rel="noopener noreferrer">{{ t('source') }}</a></span>
        </label></div>
        <button class="btn btn-primary btn-sm" type="button" :disabled="busy || !selection.length || !!queue?.fault" @click="enroll">{{ t('enroll') }} ({{ selection.length }})</button>
      </details>
    </template>
  </section>
</template>
<style scoped>
.first-run { display:grid; gap:var(--s-3); margin-block:var(--s-3); border:1px solid var(--border-soft); padding:var(--s-4); border-radius:var(--r-lg); background:var(--bg-surface); color:var(--text-primary); min-width:0; overflow-wrap:anywhere; }
.first-run h3,.first-run p { margin:0; }
.first-run p,.first-run small { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.6; }
.first-run .head,.first-run .actions,.first-run .required { display:flex; gap:var(--s-2); align-items:center; flex-wrap:wrap; }
.first-run .head,.first-run .required { justify-content:space-between; }
.first-run .required { padding-block:var(--s-2); border-bottom:1px solid var(--border-soft); }
.first-run a { margin-inline-start:var(--s-1); }
.first-run details summary { cursor:pointer; }
.first-run ul,.first-run .offers { display:grid; gap:var(--s-2); max-height:15rem; overflow:auto; padding:var(--s-2); }
.first-run .offers label { display:flex; gap:var(--s-2); align-items:baseline; }
.first-run [role=alert] { color:var(--warning-text); }
</style>
