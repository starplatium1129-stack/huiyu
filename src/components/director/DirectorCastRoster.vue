<template>
  <section v-if="pb.cast.length || pb.isUnbound" class="director-cast" :aria-label="pb.cast.length > 1 ? panelText('roster') : panelText('cast')">
    <div v-if="showRoster" v-content-motion:up="true" class="cast-roster">
      <h3>{{ panelText('roster') }} <span>{{ pb.cast.length }} / 5</span></h3>
      <p v-if="pb.cast.length > 1" class="cast-status" role="status">{{ placementLabel }}</p>
      <div v-if="pb.cast.length > 1" class="cast-stacked-field">
        <label :for="interactionId">{{ panelText('interaction') }}</label>
        <textarea :id="interactionId" v-model="pb.castInteraction" class="textarea input-sm" rows="2" maxlength="1000"
          :placeholder="panelText('interactionExample')" />
      </div>
      <div v-if="canChooseFormation" class="cast-field">
        <label :for="formationId">{{ panelText('formation') }}</label>
        <StudioSelect :id="formationId" :model-value="displayedFormation" :options="formationOptions" :label="panelText('formation')" size="sm"
          @update:model-value="setFormation" />
      </div>
      <ol ref="roster" class="cast-list" role="list">
        <li v-for="(actor, index) in actors" :key="actor.key" :data-actor="actor.key" class="cast-actor">
          <div class="cast-actor-header">
            <CharacterPortrait :src="actor.image" :name="actor.name" />
            <div class="cast-actor-name">
              <small>#{{ index + 1 }}<template v-if="actor.isLead"> {{ panelText('lead') }}</template><template v-if="staggered"> · {{ index < 2 ? panelText('frontRow') : panelText('backRow') }}</template></small>
              <strong>{{ actor.name }}</strong>
            </div>
            <div class="cast-actor-actions">
              <StudioTooltip :content="panelText('earlier')">
                <button class="btn btn-quiet btn-sm cast-move-earlier" type="button" :aria-disabled="index === 0"
                  :aria-label="panelText('moveEarlier', { name: actor.name })" @click="moveActor(index, -1, $event)"><ArchiveIcon name="chevron-down" /></button>
              </StudioTooltip>
              <StudioTooltip :content="panelText('later')">
                <button class="btn btn-quiet btn-sm" type="button" :aria-disabled="index === actors.length - 1"
                  :aria-label="panelText('moveLater', { name: actor.name })" @click="moveActor(index, 1, $event)"><ArchiveIcon name="chevron-down" /></button>
              </StudioTooltip>
            </div>
          </div>
          <div class="cast-field">
            <label :for="`${rosterId}-${index}-outfit`">{{ panelText('clothing') }}</label>
            <StudioSelect :id="`${rosterId}-${index}-outfit`" :model-value="actor.outfitId"
              :options="actor.outfits" :label="panelText('outfitFor', { name: actor.name })" size="sm"
              @update:model-value="setOutfit(index, $event)" />
            <button v-if="referenceOutfit" class="btn btn-quiet btn-sm cast-reference-outfit" type="button"
              :aria-label="panelText('referenceFor', { name: actor.name })" @click="applyReferenceOutfit(index)">
              <ArchiveIcon name="image" />{{ panelText('useReference') }}
            </button>
          </div>
          <div v-if="actor.outfitId === 'custom'" class="cast-stacked-field">
            <label :for="`${rosterId}-${index}-outfit-prompt`">{{ panelText('customOutfit') }}</label>
            <textarea :id="`${rosterId}-${index}-outfit-prompt`" class="textarea input-sm" rows="2" maxlength="400"
              :value="actor.member.outfitPrompt ?? ''" :aria-label="panelText('customFor', { name: actor.name })" :placeholder="panelText('outfitExample')"
              @input="updateText(index, 'outfitPrompt', $event)" @compositionend="updateText(index, 'outfitPrompt', $event)" />
          </div>
          <div class="cast-field">
            <label :for="`${rosterId}-${index}-action`">{{ panelText('action') }}</label>
            <input :id="`${rosterId}-${index}-action`" class="input input-sm" type="text" :value="actor.action"
              :aria-label="panelText('actionFor', { name: actor.name })" :placeholder="panelText('actionExample')" maxlength="600"
              @input="updateText(index, 'action', $event)" @compositionend="updateText(index, 'action', $event)" />
          </div>
          <div class="cast-actor-footer">
            <button v-if="actor.member.source === 'custom'" class="btn btn-quiet btn-sm" type="button" :aria-label="panelText('editNamed', { name: actor.name })"
              @click="openOriginal($event, actor.member)">{{ panelText('edit') }}</button>
            <button v-if="!actor.isLead" class="btn btn-quiet btn-sm" type="button" :aria-label="panelText('leadNamed', { name: actor.name })"
              @click="setLead(index)">{{ panelText('makeLead') }}</button>
            <button v-if="pb.cast.length > 1 || actor.member.source === 'custom'" class="btn btn-quiet btn-sm cast-remove" type="button" :aria-label="panelText('removeNamed', { name: actor.name })"
              @click="removeActor(index)"><ArchiveIcon name="trash" />{{ panelText('remove') }}</button>
          </div>
        </li>
      </ol>
    </div>
    <p v-else-if="singleReferenceLabel" class="cast-status" role="status">{{ singleReferenceLabel }}</p>
    <p class="sr-only" role="status">{{ announcement }}</p>
    <div class="cast-add-actions">
      <button v-if="pb.cast.length" ref="addButton" class="btn btn-quiet btn-sm cast-add" type="button" aria-haspopup="dialog"
        :aria-disabled="pb.cast.length >= 5" @click="openDirectory">
        <ArchiveIcon name="plus" />{{ pb.cast.length >= 5 ? panelText('full') : panelText('add') }}
      </button>
      <button v-if="pb.cast.length < 5" ref="originalButton" class="btn btn-quiet btn-sm" type="button" aria-haspopup="dialog"
        @click="openOriginal($event)"><ArchiveIcon name="plus" />{{ panelText('addOriginal') }}</button>
    </div>
    <DirectorOriginalActorDialog ref="original" @save="saveOriginal" />
    <CharacterDirectoryDialog ref="directory" :title="panelText('add')"
      :description="panelText('chooseHint')"
      :items="availableCharacters" selected-id="" @select="addActor">
      <template #notice>
        <p v-if="loadingCatalog" role="status">{{ panelText('loading') }}</p>
        <div v-else-if="catalogError" class="cast-catalog-error">
          <p role="status">{{ panelText('readFailed') }}</p>
          <button type="button" class="btn btn-quiet btn-sm" @click="loadCatalog">{{ panelText('reload') }}</button>
        </div>
      </template>
    </CharacterDirectoryDialog>
  </section>
</template>

<script setup lang="ts">
import { drawingCastRosterText as panelText } from '@/i18n/drawingCastRoster'
import { computed, nextTick, ref, useId } from 'vue'
import DirectorOriginalActorDialog from '@/components/director/DirectorOriginalActorDialog.vue'
import CharacterDirectoryDialog from '@/components/library/CharacterDirectoryDialog.vue'
import type { DirectoryCharacter } from '@/components/library/CharacterDirectory.vue'
import CharacterPortrait from '@/components/library/CharacterPortrait.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import neneShelfPortrait from '@/assets/illustrations/nene-portrait-384.webp'
import natsumeShelfPortrait from '@/assets/illustrations/natsume-portrait-384.webp'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { characterArtEntry } from '@/platform/characterArtState'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { CastMember } from '@/types/prompt'
import { CANONICAL_OUTFITS } from '@/utils/canonicalOutfits'
import { singleReferenceCastOutfit } from '@/utils/mossCast'
import { popularPortraitSrc } from '@/utils/popularPortraitSource'
import { castMemberKey, isCustomCastOutfit, parseCastFormation } from '@/utils/promptCast'
import { referenceCharacterCount } from '@/application/artwork/interrogateLayout'
import { localizeCharacterName, localizeFranchiseName, localizeOutfitName } from '@/i18n/dataDisplay'

const props = defineProps<{ engine: string; canvasSize: string; sizeManuallySet: boolean; customMossLayout: boolean }>()
const pb = usePromptBuilderStore()
const rosterId = useId()
const formationId = useId()
const interactionId = useId()
const original = ref<InstanceType<typeof DirectorOriginalActorDialog> | null>(null)
const originalButton = ref<HTMLButtonElement | null>(null)
const directory = ref<InstanceType<typeof CharacterDirectoryDialog> | null>(null)
const roster = ref<HTMLOListElement | null>(null)
const addButton = ref<HTMLButtonElement | null>(null)
const loadingCatalog = ref(false)
const catalogError = ref(false)
const announcement = ref('')

const formations = computed(() => ({ row: panelText('row'), close: panelText('closeTogether'), staggered: panelText('staggered') } as const))
const formationOptions = computed(() => Object.entries(formations.value)
  .filter(([value]) => value !== 'staggered' || pb.cast.length >= 4).map(([value, label]) => ({ value, label })))
const displayedFormation = computed(() => pb.effectiveCastFormation === 'staggered' && pb.cast.length < 4 ? 'row' : pb.effectiveCastFormation)
const showRoster = computed(() => pb.cast.length > 1 || pb.cast.some(member => member.source === 'custom' || isCustomCastOutfit(member.outfitId)))
const studioCharacters = computed(() => [
  { id: 'nene', name: panelText('neneFull'), aliases: ['宁宁', '绫地宁宁', 'Ayachi Nene', '綾地寧々'] }, // i18n-ignore: multilingual search aliases for Nene
  { id: 'natsume', name: panelText('natsumeFull'), aliases: ['夏目', '四季夏目', 'Shiki Natsume', '四季ナツメ'] }, // i18n-ignore: multilingual search aliases for Natsume
] as const)
const outfitNames = computed(() => ({
  neneWitch: panelText('witch'),
  neneSchool: panelText('school'),
  neneSailor: panelText('sailor'),
  neneRedCardigan: panelText('cardigan'),
  neneBluePajamas: panelText('catPajamas'),
  neneGreenSleepwear: panelText('mint'),
  neneBatDress: panelText('batDress'),
  neneBlackDress: panelText('blackDress'),
  natsumeQipao: panelText('qipao'),
  natsumeCafe: panelText('cafe'),
  natsumePinkCafe: panelText('pinkCafe'),
  natsumeMaid: panelText('maid'),
  natsumeWinter: panelText('winter'),
  natsumeSleepwear: panelText('pajamas'),
} satisfies Record<keyof typeof CANONICAL_OUTFITS, string>))

type ActorDirectoryEntry = DirectoryCharacter & { characterId: string; kind: CastMember['source'] }
function actorKey(source: CastMember['source'], id: string) { return `${source}:${id}` }
const catalog = computed<ActorDirectoryEntry[]>(() => [
  ...studioCharacters.value.map(item => ({
    id: actorKey('studio', item.id),
    characterId: item.id,
    kind: 'studio' as const,
    name: item.name,
    source: panelText('studio'),
    aliases: [...item.aliases],
    image: characterArtEntry(item.id)?.thumbnailUrl || (item.id === 'natsume' ? natsumeShelfPortrait : neneShelfPortrait),
  })),
  ...pb.popularCharacters.map(item => ({
    id: actorKey('popular', item.id),
    characterId: item.id,
    kind: 'popular' as const,
    name: localizeCharacterName(item.id, item.displayName),
    source: localizeFranchiseName(item.franchise),
    aliases: [...item.aliases, item.displayName, item.franchise],
    image: popularPortraitSrc(item.id),
  })),
])
const availableCharacters = computed(() => {
  const occupied = new Set(pb.cast.map(item => actorKey(item.source, item.characterId)))
  return catalog.value.filter(item => !occupied.has(item.id))
})
const actors = computed(() => pb.cast.map((item, index) => {
  const key = actorKey(item.source, item.characterId)
  const person = catalog.value.find(entry => entry.id === key)
  const options = item.source === 'studio'
    ? Object.entries(outfitNames.value).filter(([id]) => id.startsWith(item.characterId)).map(([value, label]) => ({ value, label }))
    : pb.popularCharacters.find(character => character.id === item.characterId)?.outfits.map(outfit => ({ value: outfit.id, label: localizeOutfitName(item.characterId, outfit.id, outfit.name) })) ?? []
  return {
    key,
    isLead: pb.castLead !== null && castMemberKey(pb.castLead) === key,
    member: item,
    name: item.source === 'custom' ? item.name || panelText('original') : person?.name || item.characterId,
    image: resolveRuntimeUrl(person?.image),
    outfitId: isCustomCastOutfit(item.outfitId) || item.outfitExplicit && options.some(option => option.value === item.outfitId) ? item.outfitId : '',
    action: item.action ?? '',
    outfits: [{ value: '', label: referenceCount.value >= 2 && index < referenceCount.value ? panelText('followReference') : panelText('defaultOutfit') }, ...options, { value: 'custom', label: panelText('customOutfit') }, { value: 'none', label: panelText('noDefault') }],
  }
}))
const referenceCount = computed(() => referenceCharacterCount(pb.referenceInput?.layout))
const referenceMapping = computed(() => referenceCount.value >= 2 && referenceCount.value >= pb.cast.length)
const referenceOutfit = computed(() => {
  if (props.engine !== 'anima' && (props.engine !== 'moss' || props.customMossLayout)) return ''
  return singleReferenceCastOutfit(pb.referenceInput)
})
const canChooseFormation = computed(() => props.engine === 'moss' && pb.cast.length >= 2 && !referenceMapping.value && !props.customMossLayout)
const staggered = computed(() => canChooseFormation.value && displayedFormation.value === 'staggered')
const placementLabel = computed(() => {
  const people = pb.cast.length
  if (props.engine === 'anima') return panelText('animaOrder')
  if (props.engine !== 'moss') return panelText('engineHelp')
  if (props.customMossLayout) return panelText('editedLayout')
  if (referenceMapping.value) {
    const remaining = referenceCount.value - people
    return panelText('mapped', { people, value2: remaining ? panelText('remaining', { remaining }) : '' })
  }
  const formation = formations.value[displayedFormation.value]
  if (referenceCount.value >= 2) return panelText('referencePlacement', { formation })
  return pb.referenceInput ? panelText('referenceAtmosphere', { formation }) : panelText('placement', { formation })
})
const singleReferenceLabel = computed(() => props.engine === 'moss' && !props.customMossLayout && referenceCount.value >= 2
  ? panelText('detected', { referenceCount: referenceCount.value }) : '')

async function loadCatalog() {
  if (loadingCatalog.value || pb.popularCharacters.length) return
  loadingCatalog.value = true
  catalogError.value = false
  try { await pb.loadPopularCatalog() }
  catch { catalogError.value = true }
  finally { loadingCatalog.value = false }
}

function openDirectory() {
  const source = addButton.value
  if (!source || pb.cast.length >= 5) return
  void directory.value?.open(source)
  void loadCatalog()
}

function addActor(id: string) {
  const selected = availableCharacters.value.find(item => item.id === id)
  if (!selected || !pb.cast.length || pb.cast.length >= 5) return
  const firstPartner = pb.cast.length === 1
  pb.addCoStar({ source: selected.kind, characterId: selected.characterId, outfitId: '', outfitExplicit: false })
  recommendWideCanvas(firstPartner)
}

function recommendWideCanvas(firstPartner: boolean) {
  if (!firstPartner || pb.cast.length !== 2 || props.sizeManuallySet || pb.sdParamsTouched.has('size')) return
  const [width, height] = props.canvasSize.split(/[x×:]/).map(Number)
  if (width < height) pb.flash(panelText('landscapeHint'), 4200)
}

function setFormation(value: string | number) {
  const formation = parseCastFormation(value)
  if (formation) pb.castFormation = formation
}

function setOutfit(index: number, value: string | number) {
  const outfitId = String(value)
  pb.updateCastMember(index, { outfitId, outfitExplicit: Boolean(outfitId) })
}

function applyReferenceOutfit(index: number) {
  const actor = actors.value[index]
  const outfitPrompt = referenceOutfit.value
  if (!actor || !outfitPrompt) return
  pb.updateCastMember(index, { outfitId: 'custom', outfitExplicit: true, outfitPrompt })
  announcement.value = panelText('referenceApplied', { name: actor.name })
}

function updateText(index: number, field: 'outfitPrompt' | 'action', event: Event) {
  if (event instanceof InputEvent && event.isComposing) return
  const input = event.target
  if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) pb.updateCastMember(index, { [field]: input.value })
}

function openOriginal(event: MouseEvent, member?: CastMember) {
  if (event.currentTarget instanceof HTMLElement && (member || pb.cast.length < 5)) original.value?.open(event.currentTarget, member)
}

async function saveOriginal(id: string | null, identity: Pick<CastMember, 'name' | 'appearance' | 'gender'>) {
  if (id) {
    pb.updateCastMember(pb.cast.findIndex(member => member.source === 'custom' && member.characterId === id), identity)
    return
  }
  const firstPartner = pb.cast.length === 1
  const characterId = globalThis.crypto?.randomUUID?.() ?? `oc-${Date.now()}-${Math.random().toString(36).slice(2)}`
  pb.addCoStar({ source: 'custom', characterId, outfitId: '', ...identity })
  recommendWideCanvas(firstPartner)
  await nextTick()
  if (document.activeElement === document.body) addButton.value?.focus({ preventScroll: true })
}

async function setLead(index: number) {
  const actor = actors.value[index]
  pb.selectCastLead(index)
  announcement.value = panelText('leadSet', { name: actor.name })
  await nextTick()
  if (document.activeElement === document.body) roster.value?.children[index]?.querySelector<HTMLElement>('.cast-remove')?.focus({ preventScroll: true })
}

async function moveActor(index: number, step: number, event: MouseEvent) {
  const next = index + step
  if (next < 0 || next >= actors.value.length) return
  const control = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const focused = document.activeElement === control
  const actor = actors.value[index]
  pb.moveCastMember(index, next)
  announcement.value = panelText('position', { name: actor.name, value2: next + 1 })
  // A keyed Vue move can detach and reinsert the same focused DOM node.
  await nextTick()
  if (focused && document.activeElement === document.body) control?.focus({ preventScroll: true })
}

async function removeActor(index: number) {
  const actor = actors.value[index]
  pb.removeCastMember(index)
  announcement.value = panelText('removed', { name: actor.name, count: pb.cast.length })
  await nextTick()
  if (document.activeElement === document.body) {
    const next = roster.value?.children[Math.min(index, actors.value.length - 1)]?.querySelector<HTMLElement>('.cast-remove')
    ;(next ?? addButton.value ?? originalButton.value)?.focus({ preventScroll: true })
  }
}
</script>

<style scoped>
.director-cast, .cast-roster, .cast-list, .cast-actor { display: grid; gap: var(--s-2); min-inline-size: 0; }
.director-cast { margin-block-start: var(--s-3); }
.cast-roster { gap: var(--s-3); }
.cast-roster h3 {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--s-2);
  margin: 0;
  color: var(--text-primary);
  font: 650 var(--fs-title-xs)/var(--lh-body) var(--font-sans);
}
.cast-roster h3 span, .cast-status, .cast-actor-name small, .cast-field label, .cast-stacked-field label {
  color: var(--text-secondary);
  font: 500 var(--fs-label)/var(--lh-label) var(--font-sans);
}
.cast-status { margin: 0; }
.cast-list { margin: 0; padding: 0; list-style: none; }
.cast-actor {
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-surface);
}
.cast-actor-header, .cast-actor-actions, .cast-catalog-error, .cast-actor-footer, .cast-add-actions { display: flex; align-items: center; gap: var(--s-2); min-inline-size: 0; }
.cast-actor-header :deep(.character-portrait) { inline-size: 2rem; block-size: 2.5rem; }
.cast-actor-name, .cast-field, .cast-stacked-field { display: grid; gap: var(--s-1); min-inline-size: 0; }
.cast-actor-name strong { color: var(--text-primary); overflow-wrap: anywhere; }
.cast-actor-actions { margin-inline-start: auto; gap: 0; }
.cast-actor-actions .btn { min-inline-size: var(--control-height-sm); padding-inline: var(--s-1); }
.cast-move-earlier .archive-icon { transform: rotate(180deg); }
.cast-actor-actions [aria-disabled='true'], .cast-add[aria-disabled='true'] { color: var(--text-disabled); cursor: default; }
.director-cast .btn[aria-disabled='true']:focus-visible { outline: 2px solid var(--focus-color); outline-offset: 2px; }
.cast-field { grid-template-columns: 4em minmax(0, 1fr); align-items: center; }
.cast-reference-outfit { grid-column: 2; justify-self: start; }
.cast-actor-footer, .cast-add-actions { flex-wrap: wrap; }
.cast-actor-footer { justify-content: end; }
.cast-stacked-field textarea { min-block-size: calc(2 * var(--control-height-sm)); }
</style>
