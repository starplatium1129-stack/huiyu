<script setup lang="ts">
import { characterRelationsText as t, groupDisplay } from '@/i18n/characterRelations'
import { localizeCharacterName, localizeFranchiseName } from '@/i18n/dataDisplay'
import { computed, nextTick, onDeactivated, ref, toRef, useId, watch } from 'vue'
import { VueFlow, useVueFlow, type Edge, type EdgeChange } from '@vue-flow/core'
import { useElementSize } from '@vueuse/core'
import '@vue-flow/core/dist/style.css'
import type { CharacterProfile } from '@/types/character'
import { useCharacterRelations } from '@/composables/useCharacterRelations'
import { prefersReducedMotion } from '@/utils/motionPreference'
import { cssTimeToMilliseconds } from '@/utils/motionPreference'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import { useFluidDialog } from '@/composables/useFluidDialog'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import CharacterRelationTerritory from './CharacterRelationTerritory.vue'
import CharacterRelationPortrait from './CharacterRelationPortrait.vue'
import { useRelationAtlasViewport, useRelationCircles } from '@/composables/useRelationCircles'
import CharacterRelationGroupControls from './CharacterRelationGroupControls.vue'

const props = defineProps<{ profiles: CharacterProfile[]; characterId: string }>()
const emit = defineEmits<{ openProfile: [id: string] }>()
const canvas = ref<HTMLElement | null>(null)
const { width: canvasWidth, height: canvasHeight } = useElementSize(canvas)
const canvasSize = computed(() => ({ width: canvasWidth.value, height: canvasHeight.value }))

const {
  graph, invalid, scope, showSpoilers, pendingOnly, pendingPeople, visiblePeople, visibleRelations,
  centerPerson, selectedPerson, selectedProfile, selectedRelation, selectedPair, selectedConnections, nodes, edges,
  selectPerson, selectPair, selectRelation, setHoveredPerson, setHoveredRelation, isAnyActive, expandPerson, reset,
  personQuery, matchingPeople, listedRelations, locatePerson, clearSelection,
  safePeople, safeRelations, profileFor,
} = useCharacterRelations(toRef(props, 'profiles'), toRef(props, 'characterId'))

const circlePeople = computed(() => pendingOnly.value ? safePeople.value.filter(person => !profileFor(person)) : safePeople.value)
const {
  mode, dimension, options: circleOptions, enabled: circlesEnabled, usesTerritories, dimensionLabel, groups, groupId, activeGroup,
  members, groupRelations, outsideConnections, hoveredGroup, overview, openGroup, reveal, canvasNodes, canvasEdges,
  backGroup, trail, page, pageSize, pageCount, setPage,
  rememberPositions, movePerson, resetPositions, hasManualPositions,
} = useRelationCircles({ work: computed(() => graph.value?.work || ''),
  workSize: computed(() => new Set(graph.value?.people.flatMap(person => {
    const profile = profileFor(person)
    return profile ? [profile.id] : []
  })).size),
  people: circlePeople, classificationPeople: safePeople, relations: safeRelations,
  nodes, edges, profileFor, clearSelection, size: canvasSize })
watch([circlesEnabled, toRef(props, 'characterId')], ([enabled]) => {
  if (enabled) { scope.value = 'work'; overview() }
}, { immediate: true, flush: 'post' })
const inspectorRelations = computed(() => selectedPair.value ? listedRelations.value : circlesEnabled.value ? groupRelations.value.filter(relation => !selectedPerson.value || selectedRelation.value
  || relation.source === selectedPerson.value.id || relation.target === selectedPerson.value.id) : listedRelations.value)
const inspectorOutside = computed(() => outsideConnections.value.filter(connection => !selectedPerson.value ||
  connection.relation.source === selectedPerson.value.id || connection.relation.target === selectedPerson.value.id))
const pairIncludesGroup = computed(() => !!selectedPair.value && [selectedPair.value.source, selectedPair.value.target].some(id => id.startsWith('territory:')))
function explorePerson(id: string) { mode.value = 'person'; expandPerson(id) }
async function enterGroup(id: string) {
  inspectorCollapsed.value = true; openGroup(id)
  await nextTick(); canvas.value?.focus({ preventScroll: true })
}
async function showOverview() {
  const previousGroup = groupId.value
  overview(); await nextTick()
  const territory = canvas.value?.querySelector<HTMLElement>(`.vue-flow__node[data-id="territory:${CSS.escape(previousGroup)}"] button`)
  ;(territory || canvas.value)?.focus({ preventScroll: true })
}
async function returnGroup() { inspectorCollapsed.value = true; backGroup(); await nextTick(); canvas.value?.focus({ preventScroll: true }) }
async function changePage(value: number) { setPage(value); await nextTick(); canvas.value?.focus({ preventScroll: true }) }
async function restoreLayout() { resetPositions(); await nextTick(); canvas.value?.focus({ preventScroll: true }) }

const flowId = useId(), canvasId = useId(), helpId = useId()
const { fitView, zoomIn, zoomOut, getViewport, setViewport } = useVueFlow(flowId)

const isFullscreen = ref(false)
const inspectorCollapsed = ref(true)
const showInspector = computed(() => !inspectorCollapsed.value && (!circlesEnabled.value || !!activeGroup.value && (!!selectedPerson.value || !!selectedRelation.value || !!selectedPair.value)))
const inspectorToggle = ref<HTMLButtonElement | null>(null)
const fullscreenDialog = ref<HTMLDialogElement | null>(null)
const fullscreenButton = ref<HTMLButtonElement | null>(null)
const { open: openFullscreen, close: closeFullscreen } = useFluidDialog(fullscreenDialog)

const name = (id: string) => id.startsWith('territory:') ? t('groupName', { group: groupDisplay(id.slice('territory:'.length)) })
  : localizeCharacterName(id, graph.value?.people.find(person => person.id === id)?.name || '')
const viewKey = computed(() => `${graph.value?.work}:${props.characterId}:${mode.value}:${dimension.value}:${groupId.value}:${page.value}:${scope.value}:${centerPerson.value?.id}:${pendingOnly.value}:${showSpoilers.value}:${canvasNodes.value.filter(node => !node.data.portal).map(node => node.id).join(',')}`)
const duration = () => prefersReducedMotion() ? 0 : cssTimeToMilliseconds(getComputedStyle(document.documentElement).getPropertyValue('--motion-control'))

function fit() {
  if (!circlesEnabled.value && !usesTerritories.value) {
    void fitView({ padding: .16, minZoom: .55, maxZoom: 1, duration: duration() }); return
  }
  if (!circlesEnabled.value || activeGroup.value) { reframe(); return }
  void fitView({ padding: .12, minZoom: .65, maxZoom: 1, duration: duration() })
}
function frameMap() {
  if (!circlesEnabled.value) {
    if (!usesTerritories.value) {
      void fitView({ padding: .16, minZoom: .55, maxZoom: 1, duration: duration() }); return
    }
    const person = canvasNodes.value.find(node => node.type === 'portrait' && node.id === centerPerson.value?.id)
      || canvasNodes.value.find(node => node.type === 'portrait')
    if (person) void setViewport({ x: (canvas.value?.clientWidth || 1000) / 2 - (person.position.x + 54) * 1.1,
      y: (canvas.value?.clientHeight || 700) / 2 - (person.position.y + 74) * 1.1, zoom: 1.1 }, { duration: duration() })
    return
  }
  const currentGroup = centerPerson.value && profileFor(centerPerson.value)?.identity?.[dimension.value]
  const territory = canvasNodes.value.find(node => node.type === 'territory' && node.data.label === (activeGroup.value?.id || currentGroup))
    || canvasNodes.value.find(node => node.type === 'territory')
  if (!territory) return
  const shape = territory.data.shape
  const zoom = activeGroup.value ? Math.min(1, Math.max(.9, ((canvas.value?.clientHeight || 700) - 180) / (shape.height + 100))) : .9
  const centerX = territory.position.x + shape.width / 2 + (activeGroup.value ? 90 : 0), centerY = territory.position.y + shape.height / 2
  void setViewport({ x: (canvas.value?.clientWidth || 1000) / 2 - centerX * zoom, y: (canvas.value?.clientHeight || 700) / 2 - centerY * zoom, zoom }, { duration: duration() })
}
function focusAtlasNode(id: string) {
  if (!document.activeElement?.matches(':focus-visible')) return
  const node = canvasNodes.value.find(node => node.id === id)
  if (!node || !canvas.value) return
  const zoom = getViewport().zoom, width = node.data.shape?.width || 108, height = node.data.shape?.height || 148
  const viewport = getViewport()
  const left = node.position.x * zoom + viewport.x, top = node.position.y * zoom + viewport.y
  if (left >= 0 && top >= 0 && left + width * zoom <= canvas.value.clientWidth && top + height * zoom <= canvas.value.clientHeight) return
  void setViewport({ x: canvas.value.clientWidth / 2 - (node.position.x + width / 2) * zoom,
    y: canvas.value.clientHeight / 2 - (node.position.y + height / 2) * zoom, zoom }, { duration: duration() })
}
const { initialize: initializeViewport, reframe } = useRelationAtlasViewport({ view: viewKey, size: canvasSize,
  get: getViewport, set: (viewport, animate) => setViewport(viewport, { duration: animate ? duration() : 0 }), frame: frameMap })
onDeactivated(() => { isFullscreen.value = false })

function resetView() {
  reset()
  if (circlesEnabled.value) { overview(); scope.value = 'work' }
  void nextTick(reframe)
}

async function toggleFullscreen() {
  if (isFullscreen.value) {
    closeFullscreen()
    isFullscreen.value = false
  } else {
    isFullscreen.value = true
    await nextTick()
    openFullscreen(fullscreenButton.value)
  }
  await nextTick()
  fullscreenButton.value?.focus({ preventScroll: true })
}

function inspectPerson(id: string) { inspectorCollapsed.value = false; selectPerson(id) }
function inspectRelation(id: string) { inspectorCollapsed.value = false; selectRelation(id) }
function inspectConnection(edge: Edge) {
  const ids = Array.isArray(edge.data?.relationIds) ? edge.data.relationIds : [edge.id]
  if (ids.length === 1) { inspectRelation(ids[0]); return }
  inspectorCollapsed.value = false; selectPair(edge.source, edge.target, ids)
}
async function locate(id: string) {
  inspectorCollapsed.value = false
  const person = safePeople.value.find(person => person.id === id)
  if (circlesEnabled.value && person) {
    pendingOnly.value = false; reveal(person); selectPerson(id); personQuery.value = ''; scope.value = 'work'
  } else locatePerson(id)
  await nextTick()
  const target = canvasNodes.value.find(node => node.type === 'portrait' && node.id === id)
  if (target && canvas.value) {
    const zoom = Math.max(1, getViewport().zoom)
    reframe({ x: canvas.value.clientWidth / 2 - (target.position.x + 54) * zoom,
      y: canvas.value.clientHeight / 2 - (target.position.y + 74) * zoom, zoom })
  } else reframe()
  canvas.value?.focus({ preventScroll: true })
}
async function setInspectorCollapsed(collapsed: boolean) {
  const returnFocus = document.activeElement?.closest('.relations-inspector, .relations-inspector-collapsed')
  inspectorCollapsed.value = collapsed
  if (returnFocus) { await nextTick(); inspectorToggle.value?.focus({ preventScroll: true }) }
}
function fitOnDoubleClick(event: MouseEvent) {
  if ((event.target as HTMLElement).classList.contains('vue-flow__pane')) fit()
}

function edgeSelection(changes: EdgeChange[]) {
  for (const change of changes) if (change.type === 'select') {
    if (change.selected) {
      const edge = canvasEdges.value.find(item => item.id === change.id)
      if (edge) inspectConnection(edge)
    }
    else if (selectedRelation.value?.id === change.id) selectRelation('')
  }
}

function keyboardPan(event: KeyboardEvent) {
  if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return
  const directions: Record<string, [number, number]> = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }
  const delta = directions[event.key]
  if (!delta) return
  event.preventDefault(); event.stopPropagation()
  const viewport = getViewport()
  void setViewport({ ...viewport, x: viewport.x + delta[0], y: viewport.y + delta[1] })
}

</script>

<template>
  <dialog ref="fullscreenDialog" class="relations-fullscreen-dialog" :aria-label="t('fullscreenMap')" @cancel.prevent="toggleFullscreen" />
  <Teleport :to="fullscreenDialog || 'body'" :disabled="!isFullscreen">
  <section class="character-relations is-atlas" :class="{ 'is-fullscreen': isFullscreen }" :aria-label="t('canonMap')">
    <ArchiveStatePanel
      v-if="!graph"
      :kind="invalid ? 'error' : 'empty'"
      :title="invalid ? t('invalid') : t('awaitingData')"
      :message="invalid ? t('fixData') : t('noVerified')"
    />
    <template v-else>
      <header class="relations-heading">
        <div>
          <span class="page-kicker">{{ t('atlas') }}</span>
          <h2>{{ localizeFranchiseName(graph.work) }}</h2>
        </div>
        <div class="relations-heading-actions">
          <span class="relations-summary">{{ t('canonCount', { count: pendingPeople.length }) }}</span>
          <button ref="fullscreenButton" class="btn btn-ghost btn-sm" type="button" :aria-expanded="isFullscreen" @click="toggleFullscreen">
            <ArchiveIcon :name="isFullscreen ? 'compress' : 'expand'" />
            <span>{{ isFullscreen ? t('exitFullscreen') : t('enterFullscreen') }}</span>
          </button>
        </div>
      </header>

      <div class="relations-browsebar">
      <div class="relations-toolbar">
        <div v-if="circleOptions.length" class="studio-segments studio-segments--compact" role="group" :aria-label="t('browseMode')">
          <AnimatedSelection />
          <button type="button" :aria-pressed="mode === 'circles'" @click="mode = 'circles'">{{ t('overview') }}</button>
          <button type="button" :aria-pressed="mode === 'person'" @click="mode = 'person'">{{ t('relations') }}</button>
        </div>
        <StudioSelect v-if="circlesEnabled" v-model="dimension" :options="circleOptions" :label="t('grouping')" :hint="dimension === 'region' ? t('regionHint') : undefined" size="sm" inline />
        <div v-else class="studio-segments studio-segments--compact" role="group" :aria-label="t('scope')">
          <AnimatedSelection />
          <button type="button" :aria-pressed="scope === 'nearby'" @click="scope = 'nearby'">{{ t('currentPerson') }}</button>
          <button type="button" :aria-pressed="scope === 'work'" @click="scope = 'work'">{{ t('entireWork') }}</button>
        </div>
        <StudioCheckbox v-model:checked="pendingOnly" :label="t('canonOnly')">{{ t('canonOnly') }}</StudioCheckbox>
        <StudioCheckbox v-model:checked="showSpoilers" :label="t('spoilers')">{{ t('spoilers') }}</StudioCheckbox>
        <div class="relations-toolbar-spacer"></div>
        <button
          v-if="!circlesEnabled || (activeGroup && (selectedPerson || selectedRelation))"
          ref="inspectorToggle"
          class="btn btn-ghost btn-sm"
          type="button"
          :aria-expanded="!inspectorCollapsed"
          @click="setInspectorCollapsed(!inspectorCollapsed)"
        >
          <ArchiveIcon :name="inspectorCollapsed ? 'expand' : 'minus'" />
          <span>{{ inspectorCollapsed ? t('expandInfo') : t('collapseInfo') }}</span>
        </button>
      </div>

      <div class="relations-finder">
        <StudioSearch v-model="personQuery" :label="t('find')" :placeholder="t('findHint')" size="sm" @keydown="event => { if (event.key === 'Enter' && !event.isComposing && matchingPeople.length === 1) locate(matchingPeople[0].id) }" />
        <div v-if="personQuery.trim()" class="relations-finder-results" :aria-label="t('results')">
          <span v-if="!matchingPeople.length" role="status">{{ t('noMatch') }}</span>
          <button v-for="person in matchingPeople" :key="person.id" class="btn btn-ghost btn-sm" type="button" @click="locate(person.id)">
            {{ localizeCharacterName(person.id, person.name) }}<ArchiveIcon name="search" />
          </button>
        </div>
      </div>

      </div>
      <div class="relations-layout" :class="{ 'is-inspector-collapsed': !showInspector }">
        <div class="relations-map">
          <div class="relations-map-head">
            <template v-if="circlesEnabled">
              <div class="relations-circle-breadcrumb">
                <button v-if="trail.length" class="btn btn-ghost btn-sm" type="button" @click="returnGroup"><ArchiveIcon class="atlas-back" name="chevron-down" />{{ t('backToGroup', { group: groupDisplay(trail[trail.length - 1]?.id) }) }}</button>
                <button v-if="activeGroup" class="btn btn-ghost btn-sm" type="button" @click="showOverview">{{ t('dimensionOverview', { dimension: dimensionLabel }) }}</button>
                <strong>{{ activeGroup ? groupDisplay(activeGroup.id) : t('dimensionOverview', { dimension: dimensionLabel }) }}</strong>
              </div>
              <span>{{ activeGroup ? t('members', { count: members.length }) : t('groupSummary', { groups: groups.length, dimension: dimensionLabel, people: circlePeople.length }) }}</span>
            </template>
            <template v-else>
              <strong>{{ scope === 'nearby' ? t('personRelations', { name: localizeCharacterName(centerPerson?.id || '', centerPerson?.name || '') }) : selectedRelation ? t('selectedRelation') : selectedPair ? t('selectedPair') : t('personEdges', { name: localizeCharacterName((selectedPerson || centerPerson)?.id || '', (selectedPerson || centerPerson)?.name || '') }) }}</strong>
              <span>{{ t('mapSummary', { people: visiblePeople.length, relations: visibleRelations.length }) }}</span>
            </template>
          </div>
          <div v-if="circlesEnabled && activeGroup" v-content-motion:fade="groupId" class="atlas-group-strip">
            <CharacterRelationGroupControls :group="activeGroup.id" :members="members" :page="page" :page-size="pageSize" :page-count="pageCount" @page="changePage" @locate="locate" />
          </div>

          <div
            :id="canvasId"
            ref="canvas"
            class="relations-canvas"
            :class="{ 'has-focus-context': isAnyActive }"
            role="group"
            :aria-label="t('canvas')"
            :aria-describedby="helpId"
            tabindex="0"
            @keydown="keyboardPan"
            @dblclick="fitOnDoubleClick"
          >
            <VueFlow
              :id="flowId"
              :nodes="canvasNodes"
              :edges="canvasEdges"
              :nodes-draggable="true"
              :node-drag-threshold="6"
              :select-nodes-on-drag="false"
              :nodes-connectable="false"
              :edges-updatable="false"
              :delete-key-code="null"
              :selection-key-code="null"
              :multi-selection-key-code="null"
              :zoom-on-scroll="true"
              :zoom-on-pinch="true"
              :pan-on-scroll="false"
              :pan-on-drag="[0, 1]"
              :pane-click-distance="6"
              :zoom-on-double-click="false"
              :min-zoom=".55"
              :max-zoom="2.5"
              :fit-view-on-init="false"
              @init="initializeViewport"
              @nodes-change="rememberPositions"
              @edge-click="(!circlesEnabled || activeGroup) && inspectConnection($event.edge)"
              @edge-mouse-enter="(!circlesEnabled || activeGroup) && setHoveredRelation($event.edge.id)"
              @edge-mouse-leave="setHoveredRelation('')"
              @pane-click="clearSelection"
              @edges-change="(!circlesEnabled || activeGroup) && edgeSelection($event)"
            >
              <template #node-territory="node"><CharacterRelationTerritory :data="node.data" @open="enterGroup" @hover="hoveredGroup = $event" @focus="focusAtlasNode(node.id)" /></template>
              <template #node-portrait="node"><CharacterRelationPortrait :data="node.data" @select="inspectPerson" @move="movePerson" @hover="(id, enter) => setHoveredPerson(enter ? id : '')" @focus="focusAtlasNode(node.id)" /></template>
            </VueFlow>

            <div class="relations-map-controls nopan" role="group" :aria-label="t('mapControls')">
              <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('zoomIn')" :aria-controls="canvasId" @click="zoomIn({ duration: duration() })">
                <ArchiveIcon name="plus" />
              </button>
              <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('zoomOut')" :aria-controls="canvasId" @click="zoomOut({ duration: duration() })">
                <ArchiveIcon name="minus" />
              </button>
              <button class="btn btn-ghost btn-sm" type="button" @click="fit">
                <ArchiveIcon name="expand" />{{ circlesEnabled && !activeGroup ? t('fitMap') : t('fitReading') }}
              </button>
              <button class="btn btn-ghost btn-sm" type="button" @click="resetView">
                {{ circlesEnabled ? t('backOverview') : t('backCenter') }}
              </button>
              <button v-if="hasManualPositions" class="btn btn-ghost btn-sm" type="button" @click="restoreLayout">{{ t('resetLayout') }}</button>
            </div>
          </div>

          <p :id="helpId" class="relations-map-help">
            {{ circlesEnabled && !activeGroup ? t('regionHelp') : t('characterHelp') }}
          </p>
          <p v-if="circlesEnabled && !circlePeople.length" class="relations-map-empty" role="status">{{ t('noMatchingPeople') }}</p>
          <p v-else-if="!circlesEnabled && !visibleRelations.length" class="relations-map-empty" role="status">
            {{ pendingOnly ? t('noCanonRelations') : t('noPublicRelations') }}
          </p>
          <p v-else-if="!circlesEnabled && !usesTerritories && !canvasEdges.length" class="relations-map-empty" role="status">{{ t('noFilteredRelations') }}</p>
        </div>

        <aside v-if="showInspector" v-content-motion:fade="selectedRelation?.id || selectedPair?.source || selectedPerson?.id" class="relations-inspector" :aria-label="t('inspector')">
          <section v-if="selectedRelation" :key="selectedRelation.id" v-content-motion:fade="selectedRelation.id" class="relation-description">
            <div class="relation-description-head">
              <span class="page-kicker">{{ selectedRelation.spoiler ? t('spoilerRelation') : t('canonRelation') }}</span>
              <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('collapseInfo')" @click="setInspectorCollapsed(true)">
                <ArchiveIcon name="minus" />
              </button>
            </div>
            <h3>{{ selectedRelation.directed ? name(selectedRelation.source) + ' → ' + name(selectedRelation.target) : t('pair', { source: name(selectedRelation.source), target: name(selectedRelation.target) }) }}</h3>
            <strong>{{ selectedRelation.label }}</strong>
            <p>{{ selectedRelation.description }}</p>
            <div class="relation-person-actions">
              <button class="btn btn-ghost btn-sm" type="button" @click="locate(selectedRelation.source)">{{ t('locatePerson', { name: name(selectedRelation.source) }) }}</button>
              <button class="btn btn-ghost btn-sm" type="button" @click="locate(selectedRelation.target)">{{ t('locatePerson', { name: name(selectedRelation.target) }) }}</button>
            </div>
            <span class="relation-stage">{{ selectedRelation.stage }}</span>
            <a class="relation-evidence" :href="selectedRelation.evidence.url" target="_blank" rel="noopener noreferrer">{{ selectedRelation.evidence.title }} ↗</a>
          </section>

          <section v-else-if="selectedPair" :key="selectedPair.source + selectedPair.target" v-content-motion:fade="selectedPair.source + selectedPair.target" class="relation-description">
            <div class="relation-description-head">
              <span class="page-kicker">{{ t('relations') }}</span>
              <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('collapseInfo')" @click="setInspectorCollapsed(true)">
                <ArchiveIcon name="minus" />
              </button>
            </div>
            <h3>{{ t('pair', { source: name(selectedPair.source), target: name(selectedPair.target) }) }}</h3>
            <p>{{ t(pairIncludesGroup ? 'groupDetails' : 'pairDetails', { count: inspectorRelations.length }) }}</p>
          </section>

          <section v-else-if="selectedPerson" :key="selectedPerson.id" v-content-motion:fade="selectedPerson.id" class="relation-description">
            <div class="relation-description-head">
              <span class="page-kicker">{{ selectedProfile ? t('hasProfile') : t('backgroundCharacter') }}</span>
              <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('collapseInfo')" @click="setInspectorCollapsed(true)">
                <ArchiveIcon name="minus" />
              </button>
            </div>
            <h3>{{ localizeCharacterName(selectedProfile?.id || selectedPerson.id, selectedPerson.name) }}</h3>
            <span v-if="selectedPerson.role" class="relation-person-role">{{ selectedPerson.role }}</span>
            <p v-if="!selectedProfile" class="relation-person-summary">
              {{ selectedPerson.summary || t('unknownBio', { work: localizeFranchiseName(graph.work) }) }}
            </p>
            <p v-else>{{ t('characterHint', { name: localizeCharacterName(selectedProfile?.id || selectedPerson.id, selectedPerson.name) }) }}</p>
            <div class="relation-person-actions">
              <button class="btn btn-ghost btn-sm" type="button" @click="explorePerson(selectedPerson.id)">{{ t('centerPerson') }}</button>
              <button v-if="selectedProfile" class="btn btn-primary btn-sm" type="button" @click="emit('openProfile', selectedProfile.id)">{{ t('openProfile') }}</button>
            </div>
            <a v-if="selectedConnections[0]" class="relation-evidence" :href="selectedConnections[0].evidence.url" target="_blank" rel="noopener noreferrer">{{ selectedConnections[0].evidence.title }} ↗</a>
          </section>

          <section v-else class="relation-description relation-description--idle">
            <div class="relation-description-head">
              <span class="page-kicker">{{ t('explore') }}</span>
              <button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('collapseInfo')" @click="setInspectorCollapsed(true)">
                <ArchiveIcon name="minus" />
              </button>
            </div>
            <h3>{{ t('selectNode') }}</h3>
            <p>{{ t('selectNodeHint') }}</p>
          </section>

          <section class="relation-list" :aria-label="t('visibleRelationships')">
            <div class="relation-list-heading"><h3>{{ selectedPair ? pairIncludesGroup ? t('related') : t('pairRelationships') : selectedPerson && !selectedRelation ? t('personRelations', { name: localizeCharacterName(selectedProfile?.id || selectedPerson.id, selectedPerson.name) }) : circlesEnabled ? t('localRelationships') : t('allRelationships') }}</h3><span>{{ inspectorRelations.length }}</span></div>
            <button v-if="!circlesEnabled && (selectedPair || selectedPerson || selectedRelation)" class="btn btn-ghost btn-sm" type="button" @click="clearSelection">{{ t('showAll') }}</button>
            <p v-if="!inspectorRelations.length">{{ circlesEnabled ? t('noLocalRelationships') : t('noRelationships') }}</p>
            <button
              v-for="relation in inspectorRelations"
              :key="relation.id"
              class="relation-list-item"
              type="button"
              :aria-pressed="selectedRelation?.id === relation.id"
              @click="inspectRelation(relation.id)"
              @mouseenter="setHoveredRelation(relation.id)"
              @mouseleave="setHoveredRelation('')"
            >
              <span>{{ relation.directed ? name(relation.source) + ' → ' + name(relation.target) : t('pair', { source: name(relation.source), target: name(relation.target) }) }}</span>
              <strong>{{ relation.label }}</strong>
              <small>{{ relation.stage }}</small>
            </button>
            <template v-if="circlesEnabled && !selectedPair && inspectorOutside.length"><h3 class="relations-outside-title">{{ t('external', { dimension: dimensionLabel }) }}</h3>
              <button v-for="connection in inspectorOutside" :key="connection.relation.id" class="relation-list-item" type="button" @click="locate(connection.person.id)"><span>{{ groupDisplay(connection.group) }} · {{ localizeCharacterName(connection.person.id, connection.person.name) }}<ArchiveIcon name="search" /></span><strong>{{ connection.relation.label }}</strong></button>
            </template>
          </section>
        </aside>

      </div>
    </template>
  </section>
  </Teleport>
</template>

<style scoped src="@/assets/css/character-relations.css"></style>
<style scoped src="@/assets/css/character-relations-inspector.css"></style>
<style scoped src="@/assets/css/character-relations-graph.css"></style>
<style scoped>
.is-atlas .relations-browsebar { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: var(--s-3); margin-bottom: var(--s-3); }
.is-atlas .relations-toolbar { flex: 1 1 auto; gap: var(--s-3); margin: 0; }
.is-atlas .relations-finder { flex: 0 1 280px; margin: 0; }
.is-atlas .relations-finder > .studio-search { flex: 1 1 auto; }
.is-atlas .relations-layout { position: relative; display: block; }
.is-atlas .relations-map { position: relative; isolation: isolate; border-radius: var(--r-lg); background: var(--bg-base); }
.is-atlas .relations-map-head { position: absolute; z-index: 5; top: var(--s-4); left: var(--s-4); right: var(--s-4); padding: 0; border: 0; pointer-events: none; }
.is-atlas .relations-circle-breadcrumb { gap: var(--s-3); padding: var(--s-2) var(--s-3); background: var(--bg-surface); border-left: 3px solid var(--accent); box-shadow: var(--shadow-sm); }
.is-atlas .relations-map-head > span { padding: var(--s-2) var(--s-3); background: var(--bg-surface); color: var(--text-primary); }
.is-atlas .relations-map-head button { pointer-events: auto; }
.is-atlas .atlas-group-strip { position: absolute; z-index: 6; top: 82px; left: var(--s-4); max-width: calc(100% - 32px); }
.is-atlas .atlas-back { transform: rotate(90deg); }
.is-atlas .relations-canvas { height: clamp(650px, 76dvh, 1200px); background-color: var(--bg-base); background-image: radial-gradient(ellipse at 35% 30%, color-mix(in srgb, var(--accent) 6%, transparent), transparent 65%), linear-gradient(135deg, var(--bg-base), var(--bg-surface)); background-size: auto; }
.is-atlas .relations-map-help { position: absolute; z-index: 5; bottom: var(--s-3); right: var(--s-3); max-width: 48%; padding: var(--s-2) var(--s-3); background: var(--bg-surface); pointer-events: none; }
.is-atlas .relations-map-empty { position: absolute; z-index: 5; left: var(--s-5); top: 85px; border: 0; }
.is-atlas .relations-inspector { position: absolute; z-index: 7; top: 140px; right: var(--s-4); width: 310px; max-height: calc(100% - 212px); background: var(--bg-surface); box-shadow: var(--shadow-lg); }
.is-atlas .relation-description { max-height: min(380px, 44dvh); }
.is-atlas .relation-list { max-height: 32dvh; }
.is-atlas .relations-canvas :deep(.vue-flow__handle) { opacity: 0; pointer-events: none; }
.is-atlas .relations-canvas :deep(.vue-flow__pane) { cursor:var(--cursor-grab, grab); }
.is-atlas .relations-canvas :deep(.relation-territory:not(.is-expanded)),
.is-atlas .relations-canvas :deep(.atlas-portrait),
.is-atlas .relations-canvas :deep(.vue-flow__edge-interaction) { cursor:pointer; }
.is-atlas .relations-canvas:has(.vue-flow__pane.dragging) :deep(*) { cursor:var(--cursor-grabbing, grabbing) !important; }
.is-atlas .relations-canvas :deep(.atlas-portrait) { cursor:var(--cursor-grab, grab); }
.is-atlas .relations-canvas :deep(.vue-flow__node.dragging .atlas-portrait) { cursor:var(--cursor-grabbing, grabbing); transform: none; transition: none; }
.is-atlas .relations-canvas :deep(.vue-flow__node-territory) { background: none; border: 0; }
.is-atlas .relations-canvas :deep(.vue-flow__edge-path) { stroke-width: 1.5; }
.is-atlas .relations-canvas :deep(.relation-edge-active .vue-flow__edge-path) { stroke: var(--accent); stroke-width: 2.5; }
.is-atlas .relations-canvas :deep(.relation-edge-dimmed .vue-flow__edge-path) { opacity: .25; }
.is-atlas.is-fullscreen .relations-layout { overflow: hidden; }
.is-atlas.is-fullscreen .relations-map { height: 100%; }
.is-atlas.is-fullscreen .relations-inspector { height: auto; max-height: calc(100% - 212px); }
@container (max-width: 900px) {
  .is-atlas .relations-inspector { display: flex; max-height: 65%; width: min(310px, calc(100% - 32px)); }
  .is-atlas .relation-description { border-bottom: 1px solid var(--border-soft); }
  .is-atlas .relation-list { border-left: 0; }
  .is-atlas.is-fullscreen .relations-inspector { width: min(310px, calc(100% - 32px)); }
}
@container (max-width: 620px) {
  .is-atlas .relations-finder { flex: 1 1 100%; }
  .is-atlas .relations-map-help { display: none; }
  .is-atlas .relations-map-head > span { display: none; }
}
</style>
