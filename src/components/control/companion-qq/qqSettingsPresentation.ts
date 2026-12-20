import { qqSettingsPresentationText } from '@/i18n/qqSettingsPresentation'
import { computed, type Ref } from 'vue'
import type { StudioSelectGroup, StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import type { ChatGptStatus } from '@/types/companion'
import {
  qqMuseContextLimits,
  type QqChannelStatus,
  type QqCharacterId,
  type QqChatCardOption,
  type QqChatProvider,
  type QqOwnerBond,
  type QqVoiceMode,
  type QqVoiceServiceStatus,
} from '@/api/chatApi'

const builtinCharacters = computed<readonly StudioSelectOption[]>(() => [
  { value: 'nene', label: qqSettingsPresentationText('builtinNene') },
  { value: 'natsume', label: qqSettingsPresentationText('builtinNatsume') },
])
export const ownerBondOptions = computed<ReadonlyArray<{ value: QqOwnerBond; label: string }>>(() => [
  { value: 'default', label: qqSettingsPresentationText('defaultBond') },
  { value: 'close', label: qqSettingsPresentationText('closeBond') },
  { value: 'intimate', label: qqSettingsPresentationText('intimateBond') },
])
export const chatProviderOptions = computed<ReadonlyArray<{ value: QqChatProvider; label: string }>>(() => [
  { value: 'default', label: qqSettingsPresentationText('hostApi') },
  { value: 'chatgpt', label: qqSettingsPresentationText('allChats') },
  { value: 'chatgpt-private', label: qqSettingsPresentationText('privateChats') },
])
export const voiceModeOptions = computed<ReadonlyArray<{ value: QqVoiceMode; label: string }>>(() => [
  { value: 'off', label: qqSettingsPresentationText('off') },
  { value: 'on-demand', label: qqSettingsPresentationText('onDemand') },
  { value: 'auto', label: qqSettingsPresentationText('always') },
])
export function useQqVoiceProfileOptions(voiceStatus: Ref<QqVoiceServiceStatus | null>) {
  return computed<readonly StudioSelectOption[]>(() => {
    const voices = voiceStatus.value?.voices ?? {}
    const labels = voiceStatus.value?.voiceLabels ?? {}
    const extraIds = Object.keys(voices)
      .filter(id => id !== 'nene' && id !== 'natsume')
      .sort()
    const engineNeedsLocalFiles = voiceStatus.value?.engineId === 'gpt-sovits-native'
      || voiceStatus.value?.engineId === 'gpt-sovits'
      || voiceStatus.value?.engineId === 'voxcpm2'
    const options: StudioSelectOption[] = [
      { value: 'auto', label: qqSettingsPresentationText('matchVoice') },
      { value: 'nene', label: qqSettingsPresentationText('voiceLabel', { value: labels.nene || qqSettingsPresentationText('nene') }) },
      { value: 'natsume', label: qqSettingsPresentationText('voiceLabel', { value: labels.natsume || qqSettingsPresentationText('natsume') }) },
    ]
    for (const id of extraIds) {
      const name = labels[id] || (id === 'roxy' ? qqSettingsPresentationText('roxy') : id)
      const ready = Boolean(voices[id]) && (!engineNeedsLocalFiles || voiceStatus.value?.available === true || voiceStatus.value?.online === true)
      options.push({
        value: id,
        label: ready ? qqSettingsPresentationText('voiceName', { name }) : qqSettingsPresentationText('voiceUnavailable', { name }),
        disabled: !ready,
      })
    }
    return options
  })
}
export const contextOptions = computed(() => qqMuseContextLimits.map(value => ({ value, label: qqSettingsPresentationText('contextLength', { value }) })))
export const museStatusLabels = computed(() => ({
  remoteDisabled: qqSettingsPresentationText('remoteDisabled'),
  waiting: qqSettingsPresentationText('waiting'),
  receiving: qqSettingsPresentationText('receiving'),
  vmConfigured: qqSettingsPresentationText('vmConfigured'),
  vmUnavailable: qqSettingsPresentationText('vmUnavailable'),
  vmConfigError: qqSettingsPresentationText('vmInvalid'),
}))

export function phaseLabel(bot: QqChannelStatus): string {
  if (bot.phase === 'online') return bot.paired || bot.groups.length ? qqSettingsPresentationText('paired') : qqSettingsPresentationText('unpaired')
  return { connecting: qqSettingsPresentationText('connecting'), disabled: qqSettingsPresentationText('disabled'), error: qqSettingsPresentationText('error') }[bot.phase]
}

export function useQqCharacterOptions(cards: Ref<QqChatCardOption[]>, character: Ref<QqCharacterId>) {
  const cardMap = computed(() => new Map(cards.value.map(card => [card.id, card])))
  const projectCards = computed(() => cards.value.filter(card => Boolean(card.catalogId)))
  const importedCards = computed(() => cards.value.filter(card => !card.catalogId))

  function characterDisplayName(id: string): string {
    if (id === 'nene') return qqSettingsPresentationText('neneName')
    if (id === 'natsume') return qqSettingsPresentationText('natsumeName')
    return cardMap.value.get(id as `card-${string}`)?.name || qqSettingsPresentationText('projectCard')
  }

  const selectedCharacterName = computed(() => characterDisplayName(character.value))

  const characterGroups = computed<readonly StudioSelectGroup[]>(() => {
    const groups: StudioSelectGroup[] = [
      { label: qqSettingsPresentationText('defaultCharacters'), options: builtinCharacters.value },
    ]
    if (projectCards.value.length) {
      groups.push({
        label: qqSettingsPresentationText('projectCards', { length: projectCards.value.length }),
        options: projectCards.value.map(card => ({
          value: card.id,
          label: card.catalogId ? `${card.name} · ${card.catalogId}` : card.name,
        })),
      })
    }
    if (importedCards.value.length) {
      groups.push({
        label: qqSettingsPresentationText('importedCards', { length: importedCards.value.length }),
        options: importedCards.value.map(card => ({
          value: card.id,
          label: card.name,
        })),
      })
    }
    const hasCurrent = character.value === 'nene' || character.value === 'natsume'
      || cardMap.value.has(character.value as `card-${string}`)
    if (!hasCurrent && character.value) {
      groups.push({
        label: qqSettingsPresentationText('bound'),
        options: [{ value: character.value, label: qqSettingsPresentationText('boundCard') }],
      })
    }
    return groups
  })

  function botTitle(bot: QqChannelStatus): string {
    return bot.name.trim() || characterDisplayName(bot.character) || bot.appId || qqSettingsPresentationText('bot')
  }

  return { botTitle, characterGroups, selectedCharacterName }
}

type ServiceStatusInputs = {
  chatProvider: Ref<QqChatProvider>
  chatGptStatus: Ref<ChatGptStatus | null>
  groupDrawing: Ref<boolean>
  voiceStatus: Ref<QqVoiceServiceStatus | null>
}

export function useQqServiceStatus({ chatProvider, chatGptStatus, groupDrawing, voiceStatus }: ServiceStatusInputs) {
  const usesChatGpt = computed(() => chatProvider.value === 'chatgpt' || chatProvider.value === 'chatgpt-private')

  const chatProviderHelp = computed(() => {
    if (chatProvider.value === 'chatgpt') return qqSettingsPresentationText('groupUsage')
    if (chatProvider.value === 'chatgpt-private') return qqSettingsPresentationText('groupHost')
    return ''
  })

  const chatGptNeedsAttention = computed(() => {
    const value = chatGptStatus.value
    if (!value) return false
    return !value.signedIn || !value.planEnabled || !value.selectedModel || value.usagePaused
  })

  const chatGptNotice = computed(() => {
    const value = chatGptStatus.value
    if (!value) return ''
    if (!value.signedIn) return qqSettingsPresentationText('signIn')
    if (!value.planEnabled) return qqSettingsPresentationText('authorize')
    if (!value.selectedModel) return qqSettingsPresentationText('chooseModel')
    if (value.usagePaused) return qqSettingsPresentationText('limit')
    const activeAccount = value.accounts.find(account => account.active)
    const modelLabel = value.selectedModelName || value.selectedModel
    return activeAccount ? `${modelLabel} · ${activeAccount.label}` : modelLabel
  })

  const drawingHelp = computed(() => {
    if (chatProvider.value === 'default') return qqSettingsPresentationText('drawingTools')
    if (chatProvider.value === 'chatgpt-private' && groupDrawing.value) return qqSettingsPresentationText('groupDrawing')
    return qqSettingsPresentationText('drawingModel')
  })

  const voiceReady = computed(() => {
    const value = voiceStatus.value
    if (!value) return false
    return value.available ?? value.online
  })

  const voiceHasProfile = computed(() => {
    const voices = voiceStatus.value?.voices
    if (!voices) return true
    return Object.values(voices).some(Boolean)
  })

  const voiceNeedsAttention = computed(() => {
    const value = voiceStatus.value
    if (!value) return false
    return value.engineId === 'off'
      || value.engineId === 'system'
      || Boolean(value.clientSide)
      || !voiceReady.value
      || !voiceHasProfile.value
  })

  const voiceNotice = computed(() => {
    const value = voiceStatus.value
    if (!value) return ''
    if (value.engineId === 'off') return qqSettingsPresentationText('voiceOff')
    if (value.engineId === 'system' || value.clientSide) return qqSettingsPresentationText('chooseVoice')
    if (!voiceReady.value) return qqSettingsPresentationText('notReady', { engine: value.engine })
    if (!voiceHasProfile.value) return qqSettingsPresentationText('noVoice', { engine: value.engine })
    return value.online ? qqSettingsPresentationText('ready', { engine: value.engine }) : qqSettingsPresentationText('loadsOnDemand', { engine: value.engine })
  })

  return { usesChatGpt, chatProviderHelp, chatGptNeedsAttention, chatGptNotice, drawingHelp, voiceNeedsAttention, voiceNotice }
}
