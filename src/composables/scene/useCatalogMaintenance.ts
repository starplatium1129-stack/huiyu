import { catalogWorkflowText } from '@/i18n/catalogWorkflow'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { catalogApi, isCatalogRecord, type CatalogChange, type CatalogKind, type CatalogPage, type CatalogReceipt, type CatalogRecord, type CatalogSummary, type CatalogSnapshot } from '@/api/catalogApi'
import { ApiClientError } from '@/api/client'
import { useSceneStore } from '@/stores/sceneStore'
import { confirmAction } from '@/composables/useConfirm'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { blankPopularCharacter, blankRecord, fieldValue, recordTitle } from './catalogFields'
import { downloadBlob } from '@/utils/artworkDownload'
import { markCatalogPendingPortrait } from '@/utils/popularPortraitSource'
import { everyNonEmpty } from '@/utils/concurrencyContract'
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const key = (kind: string, id: string) => `${kind}:${id}`
const allowsAdvanced = (record: CatalogRecord) => record.kind !== 'document' || ['curation', 'tags', 'tag-dictionary-policy'].includes(record.id)
const needsBatchReview = (change?: CatalogChange) => !!change && (change.patch !== undefined || !!change.remove)
// Project whole data and metadata only; patch planning remains owned by the server.
const editorRecord = (record: CatalogRecord, change?: CatalogChange): CatalogRecord => clone(change
  ? { ...record, revision: change.expectedRevision, data: change.data ?? record.data,
    sortOrder: change.sortOrder ?? record.sortOrder, createdAt: change.createdAt ?? record.createdAt }
  : record)
// New, unfinished records may not have an ID yet; the server still validates saved records.
const isDraftRecord = (value: unknown): value is CatalogRecord => !!value && typeof value === 'object'
  && typeof (value as CatalogRecord).id === 'string' && isCatalogRecord({ ...value, id: (value as CatalogRecord).id || 'draft' })
export type CatalogFieldError = { field: string; message: string }
export function useCatalogMaintenance(editorPane: Ref<HTMLElement | null>) {
  const kind = ref<CatalogKind>('scene'), search = ref(''), character = ref(''), category = ref(''), rating = ref(''), sort = ref('order'), page = ref(1)
  const result = ref<CatalogPage | null>(null), counts = ref<Record<string, number>>({}), loading = ref(false), error = ref(''), hint = ref('')
  const listScope = ref(''), listKind = ref<CatalogKind>()
  const listMatchesKind = computed(() => listKind.value === kind.value)
  const selected = ref<CatalogRecord | null>(null), currentServer = ref<CatalogRecord | null>(null), detailLoading = ref(false)
  const pending = ref<CatalogChange[]>([]), busy = ref(false), preview = ref<CatalogReceipt | null>(null)
  const history = ref<Array<{ revision: number; at: string; removed: boolean }>>([])
  const historyLoading = ref(false), historyError = ref('')
  const baseline = ref(''), bulkInput = ref(''), bulkError = ref('')
  const advanced = ref<string | null>(null), advancedError = ref(''), editorSession = ref(0)
  const fieldError = ref<CatalogFieldError | null>(null)
  const nextSceneId = ref('')
  const lastOnboardedCharacter = ref('')
  const characterNames = ref<Record<string, string>>({})
  const characterNamesUnavailable = ref(false)
  let namesVersion = -1, namesController: AbortController | null = null
  let namesLoadingVersion: number | null = null, statsVersion = -1
  async function loadCharacterNames(version: number) {
    if (version === namesVersion || version === namesLoadingVersion) return
    namesController?.abort()
    const controller = new AbortController(); namesController = controller
    // 角色改名后先回退到编号，不能拿旧姓名标注新目录，也不能把不同版本的分页拼在一起。
    namesLoadingVersion = version
    namesVersion = -1
    characterNames.value = {}
    characterNamesUnavailable.value = false
    const pageSize = 100
    async function readPage(page: number) {
      const result = await catalogApi.query({ kind: 'character', page, pageSize }, controller.signal)
      controller.signal.throwIfAborted()
      if ((result.characterVersion ?? result.version) !== version) throw new Error(catalogWorkflowText('directoryChanged'))
      return result
    }
    try {
      const first = await readPage(1)
      const remaining = await Promise.all(Array.from({ length: Math.ceil(first.total / pageSize) - 1 }, (_, i) => readPage(i + 2)))
      if (controller.signal.aborted) return
      const names = Object.fromEntries([first, ...remaining].flatMap(result => result.items).map(item => [item.id, item.title]))
      if (Object.keys(names).length !== first.total) throw new Error(catalogWorkflowText('directoryPartial'))
      characterNames.value = names
      namesVersion = version
    } catch {
      if (controller.signal.aborted) return
      controller.abort()
      characterNamesUnavailable.value = true
    } finally {
      if (namesController === controller) { namesController = null; namesLoadingVersion = null }
    }
  }
  const importSnapshot = ref<CatalogSnapshot | null>(null), importPreview = ref(false)
  let listController: AbortController | null = null, detailController: AbortController | null = null, historyController: AbortController | null = null
  let listSeq = 0, detailSeq = 0, historySeq = 0
  const dirtyEditor = computed(() => !!selected.value && (advanced.value !== null || JSON.stringify(selected.value) !== baseline.value))
  const dirty = computed(() => !!pending.value.length || dirtyEditor.value)
  const editorPendingNotice = computed(() => {
    const record = selected.value
    if (!record || !needsBatchReview(pending.value.find(change => key(change.kind, change.id) === key(record.kind, record.id)))) return ''
    return dirtyEditor.value
      ? catalogWorkflowText('editRetained')
      : catalogWorkflowText('stagedConflict')
  })
  let disposed = false, requestedPage = 1, bulkReadSeq = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function invalidateDetail() {
    detailController?.abort(); detailController = null; detailLoading.value = false
    return ++detailSeq
  }
  function renewEditorSession() {
    editorSession.value++; advanced.value = null; advancedError.value = ''; fieldError.value = null
  }
  async function focusInvalidField(field: CatalogFieldError['field']) {
    const owner = editorSession.value, record = selected.value
    await nextTick()
    if (disposed || owner !== editorSession.value || selected.value !== record) return
    const container = editorPane.value?.querySelector<HTMLElement>(`[data-catalog-field="${field}"]`)
    for (let node: HTMLElement | null = container ?? null; node && node !== editorPane.value; node = node.parentElement)
      if (node instanceof HTMLDetailsElement) node.open = true
    await nextTick()
    if (disposed || owner !== editorSession.value || selected.value !== record) return
    const input = container?.querySelector<HTMLElement>('input:not(:disabled), textarea:not(:disabled), [role="combobox"]:not(:disabled)')
    input?.focus({ preventScroll: true })
    input?.scrollIntoView({ block: 'center', behavior: 'instant' })
  }
  function rejectField(field: CatalogFieldError['field'], message: string): false {
    fieldError.value = { field, message }; hint.value = message
    void focusInvalidField(field)
    return false
  }
  const formattedRecordData = computed(() => selected.value ? JSON.stringify(selected.value.data, null, 2) : '')
  function updateAdvanced(text: string, owner: number) {
    const record = selected.value
    if (disposed || busy.value || detailLoading.value || owner !== editorSession.value || !record || !allowsAdvanced(record) || editorPendingNotice.value) return
    advanced.value = text === formattedRecordData.value ? null : text
    advancedError.value = ''
  }
  function discardAdvanced(owner: number) {
    if (disposed || busy.value || owner !== editorSession.value) return
    advanced.value = null; advancedError.value = ''
    hint.value = catalogWorkflowText('discarded')
  }
  function applyAdvanced(owner = editorSession.value): boolean {
    const record = selected.value
    if (disposed || busy.value || owner !== editorSession.value || !record || editorPendingNotice.value) return false
    if (advanced.value === null) return true
    try {
      if (!allowsAdvanced(record)) throw new Error(catalogWorkflowText('readOnly'))
      const value: unknown = JSON.parse(advanced.value)
      if (!value || typeof value !== 'object' || (Array.isArray(value) && record.kind !== 'document')) throw new Error(catalogWorkflowText('invalidData'))
      record.data = value as Record<string, unknown> | unknown[]
      advanced.value = null; advancedError.value = ''
      hint.value = catalogWorkflowText('applied')
      return true
    } catch (e) {
      advancedError.value = (e as Error).message
      hint.value = catalogWorkflowText('invalidBuffer')
      void focusInvalidField('advanced')
      return false
    }
  }
  function resetEditor(record: CatalogRecord | null = null) {
    invalidateDetail(); renewEditorSession()
    selected.value = record; baseline.value = record ? JSON.stringify(record) : ''
    currentServer.value = null; clearHistory()
  }
  function clearHistory() {
    historyController?.abort(); historyController = null; historySeq++
    history.value = []; historyLoading.value = false; historyError.value = ''
  }
  async function loadHistory() {
    const record = selected.value
    if (disposed || !record?.revision) return
    historyController?.abort()
    const controller = new AbortController(), seq = ++historySeq; historyController = controller
    const current = () => !disposed && seq === historySeq && !controller.signal.aborted
      && selected.value?.kind === record.kind && selected.value.id === record.id
    historyLoading.value = true; historyError.value = ''
    try {
      const versions = await catalogApi.history(record.kind, record.id, controller.signal)
      if (current()) history.value = versions.items
    } catch (e) { if (current()) historyError.value = (e as Error).message }
    finally { if (current()) { historyLoading.value = false; historyController = null } }
  }
  const totalPages = computed(() => listMatchesKind.value ? Math.max(1, Math.ceil((result.value?.total ?? 0) / 24)) : 1)
  async function load() {
    if (disposed) return
    clearTimeout(timer); requestedPage = page.value
    listController?.abort(); const controller = new AbortController(); listController = controller; const seq = ++listSeq
    loading.value = true; error.value = ''
    try {
      const query = { kind: kind.value, search: search.value, character: character.value, category: category.value, rating: rating.value, sort: sort.value, page: page.value }
      const data = await catalogApi.query(query, controller.signal)
      if (seq !== listSeq) return
      result.value = data; listKind.value = query.kind; listScope.value = JSON.stringify({ ...query, page: data.page }); page.value = data.page
      void loadCharacterNames(data.characterVersion ?? data.version)
      if (data.version !== statsVersion) {
        const stats = await catalogApi.stats(controller.signal)
        if (seq === listSeq) { counts.value = stats.counts; nextSceneId.value = stats.nextSceneId; statsVersion = data.version }
      }
    } catch (e) { if (seq === listSeq && !controller.signal.aborted) error.value = (e as Error).message }
    finally { if (seq === listSeq) loading.value = false }
  }
  async function canSwitch() {
    return !dirtyEditor.value || await confirmAction({ title: catalogWorkflowText('leaveEdit'), message: catalogWorkflowText('leaveEditHint'), confirmLabel: catalogWorkflowText('discard'), danger: true })
  }
  async function changeKind(value: CatalogKind) {
    if (busy.value || disposed) return false
    if (value === kind.value) return true
    const seq = invalidateDetail()
    if (!await canSwitch() || disposed || busy.value || seq !== detailSeq) return false
    resetEditor()
    kind.value = value
    hint.value = ''
    return true
  }
  async function select(item: CatalogSummary | { kind: CatalogKind; id: string }): Promise<boolean> {
    if (busy.value || disposed || item.kind !== kind.value) return false
    const seq = invalidateDetail()
    if (!await canSwitch() || seq !== detailSeq || busy.value || disposed || item.kind !== kind.value) return false
    const controller = new AbortController(); detailController = controller
    let opened = false
    detailLoading.value = true; hint.value = ''; currentServer.value = null
    try {
      const record = (await catalogApi.record(item.kind, item.id, undefined, controller.signal)).record
      if (seq !== detailSeq) return false
      // Pending may have been replaced or withdrawn while the detail request was running.
      const draft = pending.value.find(c => key(c.kind, c.id) === key(item.kind, item.id))
      if (needsBatchReview(draft)) {
        hint.value = catalogWorkflowText('stagedConflict')
        return false
      }
      renewEditorSession()
      selected.value = editorRecord(record, draft)
      currentServer.value = draft && draft.expectedRevision !== record.revision ? clone(record) : null
      baseline.value = JSON.stringify(selected.value)
      opened = true
      clearHistory(); void loadHistory()
    } catch (e) { if (seq === detailSeq && !controller.signal.aborted) hint.value = (e as Error).message }
    finally { if (seq === detailSeq) detailLoading.value = false }
    return opened && seq === detailSeq && !disposed
  }
  async function add(copy = false, popular = false): Promise<boolean> {
    if (busy.value || disposed || kind.value === 'document' || copy && editorPendingNotice.value) return false
    const seq = invalidateDetail()
    if (!await canSwitch() || seq !== detailSeq || busy.value || disposed) return false
    const record = copy && selected.value ? clone(selected.value) : popular && kind.value === 'character' ? blankPopularCharacter() : blankRecord(kind.value)
    record.id = ''; record.revision = 0; record.sortOrder = 0; record.createdAt = null; record.updatedAt = null
    if (record.kind === 'scene' && nextSceneId.value) {
      const occupied = new Set(pending.value.filter(c => c.kind === 'scene').map(c => c.id))
      let number = Number(nextSceneId.value.slice(2))
      while (occupied.has('sc' + String(number).padStart(3, '0'))) number++
      record.id = 'sc' + String(number).padStart(3, '0')
    } else if (record.kind === 'blueprint') record.id = 'bp_' + crypto.randomUUID().replaceAll('-', '')
    resetEditor(record)
    return true
  }
  function stage(): boolean {
    const record = selected.value
    if (!record || busy.value) return false
    if (editorPendingNotice.value) { hint.value = editorPendingNotice.value; return false }
    if (!applyAdvanced()) return false
    fieldError.value = null
    if (!record.id.trim() || record.id.trim() !== record.id) return rejectField('id', catalogWorkflowText('id'))
    if (!Number.isSafeInteger(record.sortOrder)) return rejectField('sortOrder', catalogWorkflowText('order'))
    const newPopular = record.kind === 'character' && !record.revision && !!fieldValue(record.data, 'popular')
    const onboarding = newPopular && !!fieldValue(record.data, 'draftDefaultOutfit')
    if (newPopular && !onboarding && !pending.value.some(item => item.kind === 'outfit' && item.expectedRevision === 0
      && item.id === `${record.id}/${fieldValue(record.data, 'popular.defaultOutfitId')}` && fieldValue(item.data ?? {}, 'outfit.default') === true))
      return rejectField('advanced', catalogWorkflowText('needOutfit'))
    if (newPopular) {
      if (!/^[a-z][a-z0-9_]*$/.test(record.id)) return rejectField('id', catalogWorkflowText('idFormat'))
      for (const [path, label] of [
        ['profile.name', catalogWorkflowText('characterName')], ['profile.source', catalogWorkflowText('source')], ['profile.speech', catalogWorkflowText('opening')],
        ['profile.visual_dna.signature', catalogWorkflowText('signature')], ['popular.displayName', catalogWorkflowText('displayName')], ['popular.originalName', catalogWorkflowText('originalName')],
        ['popular.franchise', catalogWorkflowText('series')], ['popular.identityProse', catalogWorkflowText('description')],
        ...(onboarding ? [['draftDefaultOutfit.id', catalogWorkflowText('outfitId')], ['draftDefaultOutfit.name', catalogWorkflowText('outfitName')], ['draftDefaultOutfit.prose', catalogWorkflowText('outfitDescription')]] : []),
      ]) if (!String(fieldValue(record.data, path) ?? '').trim()) return rejectField(path, catalogWorkflowText('required', { label }))
      if (onboarding && !/^[a-z][a-z0-9_-]*$/.test(String(fieldValue(record.data, 'draftDefaultOutfit.id'))))
        return rejectField('draftDefaultOutfit.id', catalogWorkflowText('outfitFormat'))
      if (!Array.isArray(fieldValue(record.data, 'profile.traits')) || (fieldValue(record.data, 'profile.traits') as unknown[]).length < 3)
        return rejectField('profile.traits', catalogWorkflowText('needTraits'))
      for (const [path, label] of [['popular.identityTokens', catalogWorkflowText('tokens')], ...(onboarding ? [['draftDefaultOutfit.tokens', catalogWorkflowText('outfitTokens')]] : [])])
        if (!Array.isArray(fieldValue(record.data, path)) || !(fieldValue(record.data, path) as unknown[]).length)
          return rejectField(path, catalogWorkflowText('oneRequired', { label }))
    }
    if (record.kind === 'scene' && !fieldValue(record.data, 'generatedRecipe')) {
      for (const [path, label] of [['title', catalogWorkflowText('title')], ['story', catalogWorkflowText('story')], ['prompt', catalogWorkflowText('imageTerms')]])
        if (!String(fieldValue(record.data, path) ?? '').trim()) return rejectField(path, catalogWorkflowText('required', { label }))
    }
    if (record.kind === 'blueprint' && !fieldValue(record.data, 'generatedRecipe')) {
      for (const [path, label] of [
        ['title', catalogWorkflowText('title')], ['characterId', catalogWorkflowText('character')], ['outfitId', catalogWorkflowText('outfit')], ['category', catalogWorkflowText('category')],
        ['description', catalogWorkflowText('notes')], ['location', catalogWorkflowText('location')], ['action', catalogWorkflowText('action')], ['timeOfDay', catalogWorkflowText('time')],
        ['lighting', catalogWorkflowText('lighting')], ['camera', catalogWorkflowText('camera')], ['mood', catalogWorkflowText('mood')], ['recommendedSize', catalogWorkflowText('size')],
        ['promptProse', catalogWorkflowText('krea')],
      ]) if (!String(fieldValue(record.data, path) ?? '').trim()) return rejectField(path, catalogWorkflowText('required', { label }))
      if (!Array.isArray(fieldValue(record.data, 'promptTokens')) || !(fieldValue(record.data, 'promptTokens') as unknown[]).length)
        return rejectField('promptTokens', catalogWorkflowText('needKeyword'))
    }
    const data = clone(record.data) as Record<string, unknown>
    if (record.kind === 'character') {
      data.id = record.id
      for (const field of ['profile', 'popular']) if (data[field] && typeof data[field] === 'object') (data[field] as Record<string, unknown>).id = record.id
    } else if (record.kind === 'outfit') {
      const outfit = data.outfit as Record<string, unknown>
      if (!outfit || typeof outfit !== 'object' || Array.isArray(outfit) || record.id !== `${data.characterId}/${outfit.id}`) return rejectField('advanced', catalogWorkflowText('pathFormat'))
    } else if (record.kind !== 'document') data.id = record.id
    const defaultOutfit = onboarding ? data.draftDefaultOutfit as { id: string; name: string; prose: string; tokens: string[] } : null
    if (defaultOutfit) {
      (data.popular as Record<string, unknown>).defaultOutfitId = defaultOutfit.id
      delete data.draftDefaultOutfit
    }
    const previous = pending.value.find(change => key(change.kind, change.id) === key(record.kind, record.id))
    const before = baseline.value ? JSON.parse(baseline.value) as CatalogRecord : null
    const createdAt = previous?.createdAt ?? (before?.kind === record.kind && before.id === record.id
      && before.createdAt === null && typeof record.createdAt === 'string' ? record.createdAt : undefined)
    const change: CatalogChange = { kind: record.kind, id: record.id, expectedRevision: record.revision, data,
      ...(record.revision || record.sortOrder ? { sortOrder: record.sortOrder } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}) }
    const outfitChange: CatalogChange | null = defaultOutfit ? { kind: 'outfit', id: `${record.id}/${defaultOutfit.id}`, expectedRevision: 0,
      data: { characterId: record.id, outfit: { ...defaultOutfit, default: true, isDefault: true, characterId: record.id } } } : null
    pending.value = [...pending.value.filter(c => key(c.kind, c.id) !== key(change.kind, change.id)
      && !(outfitChange && c.kind === 'outfit' && c.expectedRevision === 0 && c.id.startsWith(record.id + '/') && fieldValue(c.data ?? {}, 'outfit.default') === true)), change, ...(outfitChange ? [outfitChange] : [])]
    selected.value = { ...record, data: clone(data) }; baseline.value = JSON.stringify(selected.value); preview.value = null
    hint.value = outfitChange ? catalogWorkflowText('stagedPair') : catalogWorkflowText('staged')
    return true
  }
  async function remove() {
    const record = selected.value
    if (!record || busy.value || !record.revision || record.kind === 'document' || editorPendingNotice.value) return
    if (advanced.value !== null) { hint.value = catalogWorkflowText('beforeArchive'); return }
    const recordKey = key(record.kind, record.id)
    const staged = pending.value.find(change => key(change.kind, change.id) === recordKey)
    if (!await confirmAction({ title: catalogWorkflowText('archiveTitle', { value: recordTitle(record) }), message: catalogWorkflowText('archiveHint'), confirmLabel: catalogWorkflowText('archive'), danger: true })) return
    if (busy.value || disposed) return
    if (advanced.value !== null || selected.value !== record || key(record.kind, record.id) !== recordKey
      || pending.value.find(change => key(change.kind, change.id) === recordKey) !== staged) return
    pending.value = [...pending.value.filter(c => key(c.kind, c.id) !== key(record.kind, record.id)), { kind: record.kind, id: record.id, expectedRevision: record.revision, remove: true }]
    if (selected.value === record) resetEditor()
    preview.value = null
  }
  function withdrawPending(change: CatalogChange): boolean {
    if (busy.value || disposed || !pending.value.includes(change)) return false
    const characterChange = change.kind === 'character' ? change : pending.value.find(item => item.kind === 'character' && item.expectedRevision === 0
      && change.kind === 'outfit' && change.id === `${item.id}/${fieldValue(item.data ?? {}, 'popular.defaultOutfitId')}`)
    const outfitChange = characterChange && pending.value.find(item => item.kind === 'outfit' && item.expectedRevision === 0
      && item.id === `${characterChange.id}/${fieldValue(characterChange.data ?? {}, 'popular.defaultOutfitId')}` && fieldValue(item.data ?? {}, 'outfit.default') === true)
    const record = selected.value
    const current = !!record && (key(record.kind, record.id) === key(change.kind, change.id)
      || !!outfitChange && record.kind === 'character' && record.id === characterChange?.id)
    if (current) {
      invalidateDetail()
      if (outfitChange && record.kind === 'character') record.data = { ...record.data,
        draftDefaultOutfit: { id: fieldValue(outfitChange.data ?? {}, 'outfit.id'), name: fieldValue(outfitChange.data ?? {}, 'outfit.name'),
          prose: fieldValue(outfitChange.data ?? {}, 'outfit.prose'), tokens: fieldValue(outfitChange.data ?? {}, 'outfit.tokens') } }
      // Keep the mounted editor's unapplied JSON too; withdrawal no longer means this editor is saved.
      if (change.createdAt !== undefined && record.createdAt === change.createdAt) {
        const before = baseline.value ? JSON.parse(baseline.value) as CatalogRecord : record
        const sameRecord = before.kind === record.kind && before.id === record.id
        // Retain explicit date backfill as an editor/baseline difference, including exported drafts.
        baseline.value = JSON.stringify({ ...(sameRecord ? before : record), createdAt: null })
      } else baseline.value = ''
    }
    pending.value = pending.value.filter(item => item !== change && item !== characterChange && item !== outfitChange)
    preview.value = null
    hint.value = outfitChange ? catalogWorkflowText('unstagedPair') : current ? catalogWorkflowText('unstagedCurrent') : catalogWorkflowText('unstaged')
    return true
  }
  async function submit(previewOnly = false) {
    if (busy.value || !pending.value.length || dirtyEditor.value) return
    const missingOutfit = pending.value.find(change => change.kind === 'character' && change.expectedRevision === 0 && fieldValue(change.data ?? {}, 'popular')
      && !pending.value.some(item => item.kind === 'outfit' && item.expectedRevision === 0 && item.id.startsWith(change.id + '/') && fieldValue(item.data ?? {}, 'outfit.default') === true))
    if (missingOutfit) { hint.value = catalogWorkflowText('missingFirst', { id: missingOutfit.id }); return }
    const submission = clone(pending.value)
    const record = selected.value
    const editor = record ? { record, kind: record.kind, id: record.id, seq: detailSeq } : null
    const ownsEditor = () => !!editor && !disposed && selected.value === editor.record && detailSeq === editor.seq
      && editor.record.kind === editor.kind && editor.record.id === editor.id
    busy.value = true; hint.value = ''; preview.value = null
    try {
      const receipt = await catalogApi.changes(submission, previewOnly)
      if (previewOnly) preview.value = receipt
      else {
        lastOnboardedCharacter.value = submission.find(change => change.kind === 'character' && change.expectedRevision === 0
          && fieldValue(change.data ?? {}, 'popular') && submission.some(item => item.kind === 'outfit' && item.id.startsWith(change.id + '/')))?.id ?? ''
        if (lastOnboardedCharacter.value && submission.some(change => change.kind === 'character' && change.id === lastOnboardedCharacter.value && fieldValue(change.data ?? {}, 'profile.portrait.image') === '../assets/characters/portrait-pending.svg')) markCatalogPendingPortrait(lastOnboardedCharacter.value)
        pending.value = []
        const saved = receipt.diffs.find(diff => editor && diff.kind === editor.kind && diff.id === editor.id)
        if (saved && ownsEditor()) {
          resetEditor(saved.after && clone(saved.after))
          if (selected.value) void loadHistory()
        }
        useSceneStore().invalidateCatalog(receipt)
        const warnings = receipt.promptReview?.issues.length ?? 0
        if (warnings) preview.value = receipt
        hint.value = catalogWorkflowText('saved', { length: receipt.items.length, value: (warnings ? catalogWorkflowText('warnings', { warnings }) : '') }); await load()
      }
    } catch (e) {
      hint.value = (e as Error).message
      if (editor && ownsEditor() && (e instanceof ApiClientError && (e.status === 409 || e.kind === 'network' || e.kind === 'timeout'))) {
        try {
          const current = (await catalogApi.record(editor.kind, editor.id)).record
          if (ownsEditor()) currentServer.value = clone(current)
        }
        catch { /* Keep the original failure and draft when confirmation is unavailable. */ }
      }
    } finally { busy.value = false }
  }
  async function compareCurrent() {
    const target = selected.value
    if (!target?.revision || busy.value) return
    const targetKind = target.kind, targetId = target.id, seq = detailSeq
    busy.value = true
    try {
      const latest = (await catalogApi.record(targetKind, targetId)).record
      if (disposed || seq !== detailSeq || selected.value?.kind !== targetKind || selected.value?.id !== targetId) return
      currentServer.value = clone(latest)
    }
    catch (e) { if (!disposed && seq === detailSeq) hint.value = (e as Error).message }
    finally { busy.value = false }
  }
  function adoptRevision() {
    if (!selected.value || !currentServer.value || editorPendingNotice.value) return
    if (selected.value.kind !== currentServer.value.kind || selected.value.id !== currentServer.value.id) return
    selected.value.revision = currentServer.value.revision; currentServer.value = null; preview.value = null
    hint.value = catalogWorkflowText('merged')
  }
  async function restore(revision: number) {
    const target = selected.value
    if (!target || busy.value || editorPendingNotice.value || !await canSwitch()) return
    const targetKind = target.kind, targetId = target.id, seq = detailSeq
    busy.value = true
    try {
      const old = (await catalogApi.record(targetKind, targetId, revision)).record
      if (disposed || seq !== detailSeq || !selected.value || selected.value.kind !== targetKind || selected.value.id !== targetId) return
      renewEditorSession()
      selected.value.data = clone(old.data); selected.value.sortOrder = old.sortOrder
      hint.value = catalogWorkflowText('restored')
    } catch (e) { if (!disposed && seq === detailSeq) hint.value = (e as Error).message }
    finally { busy.value = false }
  }
  function parseBulk(raw: string) {
    bulkError.value = ''
    try {
      const value: unknown = JSON.parse(raw)
      if (value && typeof value === 'object' && Array.isArray((value as CatalogSnapshot).records)) {
        if ('editor' in value || 'advanced' in value || 'format' in value && value.format === 'huiyu-content-draft') throw new Error(catalogWorkflowText('mixed'))
        const snapshot = value as CatalogSnapshot
        if (snapshot.version !== 1 || !everyNonEmpty(snapshot.records, isCatalogRecord) || !Array.isArray(snapshot.retired)) throw new Error(catalogWorkflowText('invalidSnapshot'))
        importSnapshot.value = snapshot; importPreview.value = false; return true
      }
      if (!value || typeof value !== 'object' || !Array.isArray((value as { changes?: unknown }).changes)) throw new Error(catalogWorkflowText('missingChanges'))
      const file = value as { changes: CatalogChange[]; format?: unknown; version?: unknown; editor?: unknown; baseline?: unknown; advanced?: unknown }
      const draft = 'editor' in file || 'advanced' in file || file.format === 'huiyu-content-draft'
      // Legacy exports had no format/version; v2 preserves even invalid JSON text.
      if (draft && (file.format !== undefined || file.version !== undefined)
        && (file.format !== 'huiyu-content-draft' || (file.version !== 1 && file.version !== 2))) throw new Error(catalogWorkflowText('draftVersion'))
      if (draft && file.version === 2 && file.advanced !== null && typeof file.advanced !== 'string') throw new Error(catalogWorkflowText('bufferFormat'))
      if (draft && file.version !== 2 && 'advanced' in file) throw new Error(catalogWorkflowText('bufferVersion'))
      if (draft && (file.editor !== null && !isDraftRecord(file.editor)
        || file.baseline != null && !isDraftRecord(file.baseline))) throw new Error(catalogWorkflowText('editorFormat'))
      if (draft && typeof file.advanced === 'string' && (!isDraftRecord(file.editor) || !allowsAdvanced(file.editor))) throw new Error(catalogWorkflowText('missingEditor'))
      if (draft && dirtyEditor.value) throw new Error(catalogWorkflowText('backupFirst'))
      const changes = file.changes
      if ((!changes.length && !draft) || changes.some(c => !c || !['character', 'outfit', 'scene', 'blueprint', 'document'].includes(c.kind) || typeof c.id !== 'string' || !Number.isSafeInteger(c.expectedRevision))) throw new Error(catalogWorkflowText('changeFormat'))
      const keySet = new Set(changes.map(c => key(c.kind, c.id)))
      if (keySet.size !== changes.length) throw new Error(catalogWorkflowText('duplicate'))
      const replacesEditor = !!selected.value && keySet.has(key(selected.value.kind, selected.value.id))
      if (!draft && replacesEditor && dirtyEditor.value) throw new Error(catalogWorkflowText('overlap'))
      if (draft) {
        resetEditor(file.editor as CatalogRecord | null)
        baseline.value = file.baseline ? JSON.stringify(file.baseline) : ''
        advanced.value = file.version === 2 ? file.advanced as string | null : null
        if (selected.value) kind.value = selected.value.kind
        hint.value = catalogWorkflowText('draftRestored')
      } else if (replacesEditor) {
        resetEditor()
        hint.value = catalogWorkflowText('loaded')
      }
      pending.value = [...pending.value.filter(c => !keySet.has(key(c.kind, c.id))), ...changes]; preview.value = null
      if (draft && selected.value && !dirtyEditor.value) {
        const record = selected.value
        const change = pending.value.find(item => key(item.kind, item.id) === key(record.kind, record.id))
        if (!needsBatchReview(change)) {
          selected.value = editorRecord(record, change)
          baseline.value = JSON.stringify(selected.value)
        }
      }
      importSnapshot.value = null; importPreview.value = false
      return true
    } catch (e) { bulkError.value = (e as Error).message; return false }
  }
  function loadBulk() {
    if (busy.value || disposed) return
    ++bulkReadSeq
    parseBulk(bulkInput.value)
  }
  async function readBulkFile(file: Pick<File, 'text'>) {
    if (busy.value || disposed) return
    const seq = ++bulkReadSeq
    try {
      const raw = await file.text()
      if (seq !== bulkReadSeq || busy.value || disposed) return
      if (parseBulk(raw)) bulkInput.value = raw
    } catch (e) { if (seq === bulkReadSeq && !disposed) bulkError.value = (e as Error).message }
  }
  async function importContent(previewOnly: boolean) {
    if (!importSnapshot.value || busy.value || dirty.value || (!previewOnly && !importPreview.value)) return
    busy.value = true; hint.value = ''; preview.value = null
    try {
      const receipt = await catalogApi.importSnapshot(clone(importSnapshot.value), previewOnly)
      preview.value = receipt; importPreview.value = previewOnly
      if (!previewOnly) { resetEditor(); useSceneStore().invalidateCatalog(receipt); hint.value = catalogWorkflowText('imported'); await load() }
    } catch (e) { importPreview.value = false; hint.value = (e as Error).message }
    finally { busy.value = false }
  }
  function download(value: unknown, name: string) {
    downloadBlob(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }), name)
  }
  const exportDraft = () => download({ format: 'huiyu-content-draft', version: 2, changes: pending.value,
    editor: selected.value, advanced: advanced.value, baseline: baseline.value ? JSON.parse(baseline.value) : null }, 'content-draft.json')
  async function exportSnapshot() { try { download(await catalogApi.snapshot(), 'content-snapshot.json'); hint.value = catalogWorkflowText('downloaded') } catch (e) { hint.value = (e as Error).message } }
  watch(kind, () => {
    invalidateDetail()
    search.value = ''; character.value = ''; category.value = ''; rating.value = ''
  }, { flush: 'sync' })
  const listOptions = computed(() => [kind.value, character.value, category.value, rating.value, sort.value])
  watch([listOptions, search], ([options], [previous]) => {
    clearTimeout(timer)
    const refresh = () => { page.value = 1; void load() }
    if (options === previous && search.value) timer = setTimeout(refresh, 180)
    else refresh()
  })
  watch(page, () => { if (page.value !== result.value?.page && page.value !== requestedPage) void load() })
  watch(bulkInput, () => { ++bulkReadSeq }, { flush: 'sync' })
  watch(busy, value => { if (value) ++bulkReadSeq }, { flush: 'sync' })
  watch(pending, () => { preview.value = null }, { flush: 'sync' })
  watch(() => [selected.value?.id, selected.value?.sortOrder, selected.value?.data], () => { fieldError.value = null }, { flush: 'sync' })
  const release = registerMaintenanceParticipant(() => { if (dirty.value) throw new Error('UNSAVED_CONTENT'); if (busy.value) throw new Error('CONTENT_BUSY') })
  const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty.value || busy.value) event.preventDefault() }
  onMounted(() => { window.addEventListener('beforeunload', beforeUnload); void load() })
  onBeforeUnmount(() => { disposed = true; ++bulkReadSeq; ++listSeq; invalidateDetail(); clearHistory(); listController?.abort(); detailController?.abort(); namesController?.abort(); clearTimeout(timer); release(); window.removeEventListener('beforeunload', beforeUnload) })
  onBeforeRouteLeave(async () => !busy.value && (!dirty.value || await confirmAction({ title: catalogWorkflowText('leave'), message: catalogWorkflowText('unsaved'), confirmLabel: catalogWorkflowText('leaveAction'), danger: true })))
  return { kind, changeKind, search, character, category, rating, sort, page, result, listScope, listMatchesKind, counts, loading, error, hint, selected, currentServer, detailLoading, pending, busy, preview, history, historyLoading, historyError, loadHistory, advanced, advancedError, fieldError, editorSession, updateAdvanced, applyAdvanced, discardAdvanced, dirtyEditor, dirty, editorPendingNotice, totalPages, bulkInput, bulkError, importSnapshot, importPreview, importContent, load, select, add, stage, remove, withdrawPending, submit, compareCurrent, adoptRevision, lastOnboardedCharacter, restore, loadBulk, readBulkFile, exportDraft, exportSnapshot, characterNames, characterNamesUnavailable }
}
