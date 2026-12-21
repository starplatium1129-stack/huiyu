import { computed } from 'vue'
import type { StudioSelectOption, StudioSelectGroup } from '@/components/ui/StudioSelect.vue'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

/** 镜头级参数与剧本档位的选项：原先内联在 <option> 里，抽出来让模板保持单行。 */
export const shotSizeOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: videoShotEditorText('optionDefault') },
  { value: 'wide', label: videoShotEditorText('shotSizeWide') },
  { value: 'medium', label: videoShotEditorText('shotSizeMedium') },
  { value: 'closeup', label: videoShotEditorText('shotSizeCloseup') },
])

/** 时长是数字值：shot.duration 为 number，保持类型不要字符串化。 */
export const durationOptions = computed<StudioSelectOption[]>(() => [
  { value: 3, label: videoShotEditorText('duration3s') },
  { value: 5, label: videoShotEditorText('duration5sRecommended') },
  { value: 10, label: videoShotEditorText('duration10sLong') },
  { value: 15, label: videoShotEditorText('duration15sLong') },
])

export const scriptCountOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: videoShotEditorText('optionAuto') },
  { value: 8, label: videoShotEditorText('scriptCountShots', { count: 8 }) },
  { value: 10, label: videoShotEditorText('scriptCountShots', { count: 10 }) },
  { value: 12, label: videoShotEditorText('scriptCountShots', { count: 12 }) },
])

export const scriptTotalOptions = computed<StudioSelectOption[]>(() => [
  { value: '', label: videoShotEditorText('optionAuto') },
  { value: 40, label: videoShotEditorText('scriptTotalSeconds', { seconds: 40 }) },
  { value: 60, label: videoShotEditorText('scriptTotalSeconds', { seconds: 60 }) },
  { value: 90, label: videoShotEditorText('scriptTotalSeconds', { seconds: 90 }) },
])

/** 角色资料选择与其他分镜选项共用此模块，保留页面体量边界。 */
export function characterSelectGroups(characters: readonly { id: string; displayName: string }[]): StudioSelectGroup[] {
  return [
    { label: videoShotEditorText('charGroupPreset'), options: [{ value: '', label: videoShotEditorText('charSelectPresetPlaceholder') }] },
    { label: videoShotEditorText('charGroupExclusive'), options: [
      { value: 'nene', label: videoShotEditorText('charNeneFull') },
      { value: 'natsume', label: videoShotEditorText('charNatsumeFull') },
    ] },
    { label: videoShotEditorText('charGroupPopular'), options: characters.map(c => ({ value: c.id, label: c.displayName })) },
  ]
}
