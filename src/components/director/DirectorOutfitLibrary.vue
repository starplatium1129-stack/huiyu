<template>
  <div class="character-wardrobe">
    <div class="wardrobe-filters">
      <label :for="typeId">{{ panelText('type') }}</label>
      <StudioSelect :id="typeId" v-model="type" :label="panelText('outfitType')" :options="OUTFIT_TYPE_OPTIONS" size="sm" />
      <label :for="sourceId">{{ panelText('source') }}</label>
      <StudioSelect :id="sourceId" v-model="source" :label="panelText('outfitSource')" :options="OUTFIT_SOURCE_OPTIONS" size="sm" />
    </div>
    <div ref="results" class="wardrobe-results" tabindex="-1">
      <div v-if="catalogStatus" class="wardrobe-description">
        <span v-if="catalogStatus === 'loading'" role="status">{{ panelText('loading') }}</span>
        <template v-else-if="catalogStatus === 'failed'">
          <span role="status">{{ panelText('failed') }}</span>
          <button class="btn btn-ghost btn-sm" type="button" @click="retryCatalog">{{ panelText('reload') }}</button>
        </template>
        <span v-else role="status">{{ panelText('noPopular') }}</span>
      </div>
      <p v-if="!canApply" class="wardrobe-description">{{ panelText('needCharacter') }}</p>
      <p v-if="pb.outfitOverride?.label" class="wardrobe-description" role="status">{{ panelText('equipped', { label: pb.outfitOverride.label }) }}</p>
      <MeasuredVirtualRows v-if="visible.length" class="outfit-preset-list" :items="visible" :item-key="group => group.id"
        :keep-keys="openSources ? [openSources] : []" :estimate="66" v-slot="{ item: group }">
        <div class="wardrobe-entry">
          <StudioTooltip
            :content="group.item.kind === 'tag' ? tagDescription(group.item.tag) : group.item.kind === 'catalog' ? panelText('outfitSourceName', { sourceName: group.item.sourceName }) : group.item.description"
            :anchor="group.item.kind === 'catalog' && !canApply">
            <button type="button" class="outfit-preset" :class="{ selected: isSelected(group.item) }"
              :aria-pressed="isSelected(group.item)" :disabled="group.item.kind === 'catalog' && !canApply" @click="select(group.item)">
              <ArchiveIcon name="success" class="tag-option-check" />
              <strong>{{ group.item.kind === 'tag' ? tagMeaning(group.item.tag.en, group.item.tag.cn) : group.item.name }}</strong>
              <small v-if="group.item.kind === 'tag'">{{ panelText('tagValue', { value1: displayTag(group.item.tag.en) }) }}</small>
              <small v-else>{{ group.item.kind === 'catalog' ? panelText('outfitSourceName', { sourceName: group.item.sourceName }) : group.item.sourceName }}</small>
            </button>
          </StudioTooltip>
          <StudioPopover v-if="group.variants.length > 1" :open="openSources === group.id"
            :label="panelText('chooseNamed', { name: group.item.name })" @update:open="openSources = $event ? group.id : null">
            <template #trigger>
              <button class="btn btn-quiet btn-sm wardrobe-sources-toggle" type="button" :aria-label="panelText('viewSources', { name: group.item.name, count: group.variants.length })">
                {{ panelText('sources', { count: group.variants.length }) }} <ArchiveIcon name="chevron-down" />
              </button>
            </template>
            <div class="wardrobe-source-list">
              <strong>{{ panelText('chooseSource') }}</strong>
              <StudioSearch v-if="group.variants.length > 12" v-model="sourceSearch" :label="panelText('searchSources')" :placeholder="panelText('searchHint')" size="sm" />
              <p v-if="!sourceOptions.length" role="status">{{ panelText('noSources') }}</p>
              <button v-for="variant in sourceOptions" :key="variant.id" class="wardrobe-source-option" type="button" data-control-motion
                :disabled="variant.kind === 'catalog' && !canApply" :aria-pressed="isSelected(variant)"
                @click="select(variant); openSources = null">
                <span><strong>{{ variant.sourceName }}</strong><small>{{ variant.name }}</small></span>
                <ArchiveIcon v-if="isSelected(variant)" name="success" />
              </button>
            </div>
          </StudioPopover>
        </div>
      </MeasuredVirtualRows>
      <p v-else-if="!catalogStatus" class="wardrobe-description" role="status">{{ panelText('noResults') }}</p>
      <div v-if="matched.length > visible.length" :key="visible.length" ref="loadSentinel" class="workbench-load-sentinel" aria-hidden="true"></div>
      <div v-if="matched.length" class="wardrobe-more">
        <span>{{ panelText('shown', { count: visible.length, value2: matched.length }) }}</span>
        <button v-if="matched.length > 48" class="btn btn-quiet btn-sm" type="button"
          :aria-disabled="matched.length <= visible.length" @click="limit += matched.length > visible.length ? 48 : 0">{{ matched.length > visible.length ? panelText('more') : panelText('allShown') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { localizeCharacterName, localizeOutfitName } from '@/i18n/dataDisplay'
import { drawingOutfitsText as panelText } from '@/i18n/drawingOutfits'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { useSceneStore } from '@/stores/sceneStore'
import { usePromptTagTools } from '@/composables/prompt/usePromptTagTools'
import { OUTFIT_BUNDLES } from '@/composables/scene/useDirectorCatalog'
import { UNIVERSAL_WARDROBE_PRESETS } from '@/config/universalWardrobe'
import { suppressedOutfitTags } from '@/utils/outfitReplacement'
import { wardrobeTokens } from '@/utils/wardrobeContent'
import { catalogWardrobe, prepareCatalogWardrobe, type CatalogWardrobeRecipe } from '@/utils/catalogWardrobe'
import { computed, ref, toRef, useId, watch, type Ref } from 'vue'
import { useIntersectionObserver } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioPopover from '@/components/ui/StudioPopover.vue'
import MeasuredVirtualRows from '@/components/ui/MeasuredVirtualRows.vue'
import type { PromptTagSource } from '@/utils/promptTagDictionary'

const OUTFIT_TYPES = [
  { value: 'uniform', get label() { return panelText('uniform') }, match: /uniform|serafuku|schoolwear|制服|校服|水手服/i },
  { value: 'daily', get label() { return panelText('daily') }, match: /casual|everyday|daily|streetwear|日常|私服|便服|休闲/i },
  { value: 'dress', get label() { return panelText('dresses') }, match: /dress|gown|skirt|wedding|bridal|裙|礼服|婚纱/i },
  { value: 'top', get label() { return panelText('tops') }, match: /shirt|blouse|sweater|cardigan|hoodie|jacket|coat|blazer|上衣|衬衫|毛衣|针织|外套|风衣|连帽衫/i },
  { value: 'bottom', get label() { return panelText('pants') }, match: /pants|trousers|shorts|jeans|裤|牛仔/i },
  { value: 'swim', get label() { return panelText('swim') }, match: /swimsuit|swimwear|bikini|monokini|水着|泳装|泳衣|比基尼|死库水/i },
  { value: 'sleep', get label() { return panelText('sleep') }, match: /pajamas|pyjamas|sleepwear|nightgown|nightdress|loungewear|negligee|babydoll|睡衣|睡裙|睡袍|家居|居家/i },
  { value: 'lingerie', get label() { return panelText('underwear') }, match: /lingerie|underwear|panties|brassiere|(?:^|[\s_-])bra(?:$|[\s_-])|内衣|内裤|文胸|胸罩/i },
  { value: 'nude', get label() { return panelText('nude') }, match: /nude|naked|裸体|赤裸|全裸/i },
  { value: 'traditional', get label() { return panelText('traditional') }, match: /kimono|yukata|qipao|china[_ -]dress|hanfu|hanbok|和服|浴衣|旗袍|汉服|韩服/i },
  { value: 'costume', get label() { return panelText('costume') }, match: /maid|bunny[_ -]suit|witch|armor|armour|costume|女仆|兔女郎|魔女|战斗装|铠甲|职业装/i },
  { value: 'sport', get label() { return panelText('sport') }, match: /sportswear|sports[_ -]bra|gym|athletic|tracksuit|jersey|yoga|运动|健身|瑜伽|球衣/i },
  { value: 'accessory', get label() { return panelText('accessories') }, match: /shoes|boots|heels|socks|thighhighs|stockings|gloves|hat|ribbon|accessor|鞋|靴|袜|手套|帽|饰品|发饰/i },
] as const

const OUTFIT_TYPE_OPTIONS = computed(() => [
  { value: 'all', label: panelText('allTypes') },
  ...OUTFIT_TYPES.map(({ value, label }) => ({ value, label })),
  { value: 'other', label: panelText('other') },
])

const OUTFIT_SOURCE_OPTIONS = computed(() => [
  { value: 'all', label: panelText('allSources') },
  { value: 'character', label: panelText('character') },
  { value: 'universal', label: panelText('universal') },
  { value: 'tag', label: panelText('tag') },
  { value: 'official', label: panelText('official') },
])

interface ItemBase {
  id: string
  name: string
  sourceName: string
  search: string
  types: string[]
}
interface CatalogOutfit extends ItemBase, CatalogWardrobeRecipe {
  kind: 'catalog'
}
interface BundleOutfit extends ItemBase {
  kind: 'bundle' | 'universal'
  description: string
  tokens: string[]
}
interface ClothingTag extends ItemBase {
  kind: 'tag'
  tag: PromptTagSource
}
type OutfitItem = CatalogOutfit | BundleOutfit | ClothingTag
interface OutfitGroup {
  id: string
  variants: OutfitItem[]
}

/** One browsing card per name or applied recipe. Each source keeps its own action and ID. */
function groupOutfits(items: OutfitItem[], recipeKey: (item: CatalogOutfit | BundleOutfit) => string | null) {
  const byTitle = new Map<string, OutfitGroup>()
  for (const item of items) {
    const title = item.name.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
    const key = item.kind === 'tag' || !title ? item.id : `outfit/${title}`
    const group = byTitle.get(key)
    if (group) group.variants.push(item)
    else byTitle.set(key, { id: item.id, variants: [item] })
  }
  const result: OutfitGroup[] = [], byRecipe = new Map<string, OutfitGroup>()
  for (const group of byTitle.values()) {
    // An alternate name can join a card only if *every* source has that recipe.
    // A title with several distinct looks must keep its own set of choices.
    const recipes = new Set(group.variants.map(item => item.kind === 'tag' ? null : recipeKey(item)))
    const [key] = recipes
    if (key && recipes.size === 1) {
      const same = byRecipe.get(key)
      if (same) { same.variants.push(...group.variants); continue }
      byRecipe.set(key, group)
    }
    result.push(group)
  }
  return result
}

const searchText = (value: string) => value.toLowerCase().replace(/[_-]+/g, ' ')
const outfitTypes = (value: string) => {
  const matches = OUTFIT_TYPES.filter(type => type.match.test(value)).map(type => type.value as string)
  return matches.length ? matches : ['other']
}

const UNIVERSAL_ITEMS: BundleOutfit[] = UNIVERSAL_WARDROBE_PRESETS.map(preset => ({
  id: `universal/${preset.id}`, kind: 'universal', name: preset.label, get sourceName() { return panelText('universal') },
  description: preset.description, tokens: wardrobeTokens(preset.tags),
  search: searchText([preset.label, preset.id, preset.description, ...preset.tags].join(' ')),
  types: outfitTypes([preset.label, preset.id, ...preset.tags].join(' ')),
}))

function computeRecipeKey(tokens: readonly string[], prose: string, canonicalize: (token: string) => string): string | null {
  const applied = [...new Set(tokens.map(canonicalize))]
  return applied.length ? 'recipe/' + JSON.stringify([applied, prose]) : null
}

function useOutfitPresetLibrary(
  search: Readonly<Ref<string>>,
  tags: Readonly<Ref<readonly PromptTagSource[]>>,
  tagMeaning: (tag: string, label?: string) => string,
) {
  const pb = usePromptBuilderStore(), scenes = useSceneStore()
  const { toggleOutfitBundle } = usePromptTagTools(pb)
  const limit = ref(48), type = ref('all'), source = ref('all')
  const canApply = computed(() => pb.isPopular || (!pb.isUnbound && pb.char !== 'triad'))
  const catalogItems = computed<CatalogOutfit[]>(() =>
    catalogWardrobe(scenes.drawingProfiles, pb.popularCharacters).map(recipe => {
      const name = localizeOutfitName(recipe.sourceId, recipe.outfitId, recipe.name)
      const sourceName = localizeCharacterName(recipe.sourceId, recipe.sourceName)
      return {
        ...recipe,
        name,
        sourceName,
        kind: 'catalog',
        search: searchText([...recipe.searchWords, name, sourceName].join(' ')),
        types: outfitTypes([recipe.outfitId, recipe.name, name, ...recipe.tokens].join(' ')),
      }
    }),
  )
  const clothingTagItems = computed<ClothingTag[]>(() =>
    tags.value.map(tag => {
      const meaning = tagMeaning(tag.en, tag.cn)
      return { id: `tag/${tag.en}`, kind: 'tag', name: meaning, sourceName: panelText('tag'), tag,
        search: searchText([tag.en, meaning, tag.cn || '', ...(tag.aliases || []), tag.desc || ''].join(' ')),
        types: outfitTypes([tag.en, meaning, tag.cn || '', ...(tag.aliases || [])].join(' ')) }
    }),
  )
  const bundleItems = computed<BundleOutfit[]>(() =>
    OUTFIT_BUNDLES
      .filter(bundle => !pb.isPopular && (pb.char === 'triad' || bundle.character === pb.char))
      .map(bundle => ({
        id: `bundle/${bundle.id}`, kind: 'bundle', name: bundle.label.split(' · ').slice(1).join(' · '),
        sourceName: panelText('bundle', { value1: bundle.label.split(' · ')[0] }), description: wardrobeTokens(bundle.tags).join(', '), tokens: wardrobeTokens(bundle.tags),
        search: searchText([bundle.label, bundle.id, ...bundle.tags].join(' ')),
        types: outfitTypes([bundle.label, bundle.id, ...bundle.tags].join(' ')),
      })),
  )
  const items = computed<OutfitItem[]>(() => {
    // Show each source on the first page, even when the character catalog is large.
    const sources: OutfitItem[][] = [UNIVERSAL_ITEMS, catalogItems.value, bundleItems.value, clothingTagItems.value]
    const combined: OutfitItem[] = [], longest = Math.max(...sources.map(group => group.length))
    for (let index = 0; index < longest; index++) {
      for (const group of sources) {
        const item = group[index]
        if (item) combined.push(item)
      }
    }
    return combined
  })
  const universalRecipeKeys = computed(() => {
    const canonicalize = pb.tagDictionary.canonicalize
    return new Map(UNIVERSAL_ITEMS.map(item => [item.id, computeRecipeKey(item.tokens, '', canonicalize)]))
  })
  const catalogRecipeKeys = computed(() => {
    const canonicalize = pb.tagDictionary.canonicalize
    const map = new Map<string, { generic: string | null; own: string | null }>()
    for (const item of catalogItems.value) {
      const genericPrep = prepareCatalogWardrobe(item, false)
      const generic = computeRecipeKey(genericPrep.tokens, genericPrep.prose, canonicalize)
      const hasStudioControl = item.tokens.some(token => /^(?:nene|natsume)_/i.test(token.trim()))
      const own = hasStudioControl
        ? (() => {
            const ownPrep = prepareCatalogWardrobe(item, true)
            return computeRecipeKey(ownPrep.tokens, ownPrep.prose, canonicalize)
          })()
        : generic
      map.set(item.id, { generic, own })
    }
    return map
  })
  const groups = computed(() => {
    const canonicalize = pb.tagDictionary.canonicalize
    const ownChar = !pb.isPopular ? pb.char : ''
    const universalKeys = universalRecipeKeys.value
    const catalogKeys = catalogRecipeKeys.value
    return groupOutfits(items.value, item => {
      if (item.kind === 'universal') return universalKeys.get(item.id) ?? null
      if (item.kind === 'catalog') {
        const entry = catalogKeys.get(item.id)
        if (!entry) return null
        return ownChar && ownChar === item.sourceId ? entry.own : entry.generic
      }
      return computeRecipeKey(item.tokens, '', canonicalize)
    })
  })
  const matched = computed(() => {
    const terms = searchText(search.value.trim()).split(/\s+/).filter(Boolean)
    if (!terms.length && type.value === 'all' && source.value === 'all') return groups.value
    function matches(item: OutfitItem) {
      const matchesSource = source.value === 'all'
        || (source.value === 'character' ? item.kind === 'catalog' || item.kind === 'bundle'
          : source.value === 'official' ? item.kind === 'tag' && item.tag.cat === 'Official Outfit' : item.kind === source.value)
      return matchesSource && (type.value === 'all' || item.types.includes(type.value))
        && terms.every(term => item.search.includes(term))
    }
    return groups.value.flatMap(group => {
      const variants = group.variants.filter(matches)
      return variants.length ? [{ id: group.id, variants }] : []
    })
  })
  const visible = computed(() => {
    const characterId = pb.subject.kind === 'popular' ? pb.subject.characterId : pb.char
    return matched.value.slice(0, limit.value).map(group => {
      const item = group.variants.find(variant => isSelected(variant) && (variant.kind !== 'catalog' || canApply.value))
        || group.variants.find(variant => variant.kind === 'catalog' && variant.sourceId === characterId)
        || group.variants.find(variant => variant.kind !== 'catalog' || canApply.value)
        || group.variants[0]
      return { ...group, item }
    })
  })
  watch([search, source, type], () => { limit.value = 48 })

  const canonicalOutfitOverrideTokens = computed(() =>
    pb.outfitOverride ? pb.outfitOverride.tokens.map(pb.tagDictionary.canonicalize) : null,
  )

  function isPresetActive(tokens: string[]): boolean {
    if (!tokens.length) return false
    const canonical = [...new Set(tokens.map(pb.tagDictionary.canonicalize))]
    const selected = canonicalOutfitOverrideTokens.value
    if (selected) {
      return canonical.length === selected.length && canonical.every((token, i) => token === selected[i])
    }
    return canonical.every(token => pb.manualTags.has(token))
  }
  function isSelected(item: OutfitItem): boolean {
    if (item.kind === 'tag') return pb.manualTags.has(item.tag.en)
    if (item.kind === 'catalog' || pb.outfitOverride?.presetId) return pb.outfitOverride?.presetId === item.id
    if (pb.outfitOverride?.label && pb.outfitOverride.label !== item.name) return false
    return isPresetActive(item.tokens)
  }
  function selectBundle(item: BundleOutfit) {
    if (!pb.isPopular && (pb.isUnbound || pb.char === 'triad')) {
      const active = isPresetActive(item.tokens)
      toggleOutfitBundle(item.tokens)
      pb.flash(active ? panelText('unequipped', { name: item.name }) : panelText('equippedNamed', { name: item.name }))
    } else if (isSelected(item)) {
      if (pb.outfitOverride) pb.clearOutfitOverride()
      else toggleOutfitBundle(item.tokens)
      pb.flash(panelText('unequipped', { name: item.name }))
    } else {
      pb.setOutfitOverride(item.tokens, null, { presetId: item.id, label: item.name, suppressedTags: suppressedOutfitTags(pb.manualTags) })
      pb.flash(panelText('changed', { name: item.name }))
    }
  }
  function prepareCatalogOutfit(item: CatalogOutfit) {
    return prepareCatalogWardrobe(item, !pb.isPopular && pb.char === item.sourceId)
  }
  function select(item: OutfitItem) {
    if (item.kind === 'tag') { pb.toggleManualTag(item.tag.en); return }
    if (item.kind !== 'catalog') { selectBundle(item); return }
    if (!canApply.value) return
    if (pb.outfitOverride?.presetId === item.id) {
      pb.clearOutfitOverride()
      pb.flash(panelText('restored'))
      return
    }
    const { tokens, prose } = prepareCatalogOutfit(item)
    if (!tokens.length) { pb.flash(panelText('noTokens')); return }
    pb.setOutfitOverride(tokens, null, { presetId: item.id, label: item.name,
      ...(prose ? { prose } : {}),
      suppressedTags: suppressedOutfitTags(pb.manualTags) })
    pb.flash(panelText('changed', { name: item.name }))
  }

  return { pb, limit, type, source, canApply, matched, visible, isSelected, select }
}

const props = defineProps<{
  search: string
  tags: readonly PromptTagSource[]
  tagMeaning: (tag: string, label?: string) => string
  tagDescription: (tag: PromptTagSource) => string
  displayTag: (tag: string) => string
}>()
const search = toRef(props, 'search')
const { pb, limit, type, source, canApply, matched, visible, isSelected, select } = useOutfitPresetLibrary(search, toRef(props, 'tags'), props.tagMeaning)
const typeId = useId(), sourceId = useId(), results = ref<HTMLElement | null>(null), loadSentinel = ref<HTMLElement | null>(null)
// A partial catalog is still useful: keep local presets and filters interactive
// without reporting an empty search while the other source is unavailable.
const catalogRead = ref<'loading' | 'failed' | 'ready'>('ready')
const catalogStatus = computed(() => !pb.popularCharacters.length && (source.value === 'all' || source.value === 'character')
  ? catalogRead.value : null)
async function loadCatalog() {
  catalogRead.value = 'loading'
  try {
    await pb.loadPopularCatalog()
    catalogRead.value = 'ready'
  } catch { catalogRead.value = 'failed' }
}
function retryCatalog(event: MouseEvent) {
  if (document.activeElement === event.currentTarget) results.value?.focus({ preventScroll: true })
  void loadCatalog()
}
if (!pb.popularCharacters.length) void loadCatalog()

const openSources = ref<string | null>(null)
const sourceSearch = ref('')
const sourceOptions = computed(() => {
  const variants = visible.value.find(group => group.id === openSources.value)?.variants || []
  const words = sourceSearch.value.trim().toLowerCase().replace(/[_-]+/g, ' ').split(/\s+/).filter(Boolean)
  return words.length ? variants.filter(item => words.every(word => item.search.includes(word))) : variants
})
watch(openSources, () => { sourceSearch.value = '' }, { flush: 'sync' })
watch([search, type, source], () => { openSources.value = null; if (results.value) results.value.scrollTop = 0 })
useIntersectionObserver(loadSentinel, entries => {
  if (entries.some(entry => entry.target === loadSentinel.value && entry.isIntersecting) && visible.value.length < matched.value.length) limit.value += 48
}, { rootMargin: '160px 0px' })
</script>
