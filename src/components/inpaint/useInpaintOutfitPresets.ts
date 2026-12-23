import { computed, ref, watch } from 'vue'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { tInpaintRuntime } from '@/i18n/inpaintRuntime'

interface OutfitPreset {
  id: string
  label: string
  icon: ArchiveIconName
  isNsfw?: boolean
  description: string
  prompt: string
  negativeAdd?: string
}

export const OUTFIT_PRESETS: OutfitPreset[] = [
  {
    id: 'bikini_white',
    get label() { return tInpaintRuntime('presetBikiniLabel') },
    icon: 'bikini',
    get description() { return tInpaintRuntime('presetBikiniDesc') },
    prompt: 'wearing white frilled bikini, swimsuit, halterneck bikini top, side-tie bikini bottoms, bare navel, smooth skin',
    negativeAdd: 'heavy clothes, long sleeves, jacket, coat',
  },
  {
    id: 'nude_pure',
    get label() { return tInpaintRuntime('presetNudeLabel') },
    icon: 'lock',
    isNsfw: true,
    get description() { return tInpaintRuntime('presetNudeDesc') },
    prompt: 'completely naked, full body bare, natural skin, without clothes, bare chest, exposed skin',
    negativeAdd: 'clothes, clothing, shirt, dress, sleeves, bra, panties, fabric, robe, towel',
  },
  {
    id: 'evening_dress',
    get label() { return tInpaintRuntime('presetEveningDressLabel') },
    icon: 'dress',
    get description() { return tInpaintRuntime('presetEveningDressDesc') },
    prompt: 'wearing elegant off-shoulder white evening gown, silk dress, sweetheart neckline, delicate lace trim',
    negativeAdd: 'casual clothes, swimsuit, bikini',
  },
  {
    id: 'bunny_girl',
    get label() { return tInpaintRuntime('presetBunnyLabel') },
    icon: 'bunny',
    isNsfw: true,
    get description() { return tInpaintRuntime('presetBunnyDesc') },
    prompt: 'wearing glossy black bunny suit, strapless leotard, bunny ears, collar with black bow tie, white wrist cuffs',
    negativeAdd: 'coat, casual shirt, dress',
  },
  {
    id: 'maid_classic',
    get label() { return tInpaintRuntime('presetMaidLabel') },
    icon: 'coffee',
    get description() { return tInpaintRuntime('presetMaidDesc') },
    prompt: 'wearing classic black and white maid uniform, frilled white apron, maid headdress, puffy short sleeves',
    negativeAdd: 'bikini, modern jacket',
  },
  {
    id: 'casual_trench',
    get label() { return tInpaintRuntime('presetTrenchLabel') },
    icon: 'coat',
    get description() { return tInpaintRuntime('presetTrenchDesc') },
    prompt: 'wearing stylish beige open trench coat over a soft knit sweater, casual chic outfit',
    negativeAdd: 'swimsuit, bikini, bare skin',
  },
  {
    id: 'sailor_uniform',
    get label() { return tInpaintRuntime('presetSailorLabel') },
    icon: 'school',
    get description() { return tInpaintRuntime('presetSailorDesc') },
    prompt: 'wearing navy blue sailor uniform, white collar with red neckerchief, pleated navy skirt',
    negativeAdd: 'swimsuit, bikini, fantasy armor',
  },
  {
    id: 'yukata_floral',
    get label() { return tInpaintRuntime('presetYukataLabel') },
    icon: 'kimono',
    get description() { return tInpaintRuntime('presetYukataDesc') },
    prompt: 'wearing traditional floral patterned yukata, colorful kimono dress, decorative wide obi sash, elegant drape',
    negativeAdd: 'bikini, modern clothes',
  },
  {
    id: 'silk_nightgown',
    get label() { return tInpaintRuntime('presetNightgownLabel') },
    icon: 'ribbon',
    get description() { return tInpaintRuntime('presetNightgownDesc') },
    prompt: 'wearing silky lace-trimmed camisole nightgown, thin shoulder straps, delicate satin sleepwear',
    negativeAdd: 'heavy jacket, school uniform',
  },
]

interface InpaintOutfitPresetsDeps {
  /** 弹窗开关（每次打开重置角色 LoRA 选择为 auto）。 */
  open: () => boolean
}

/**
 * 局部换装弹窗「服装预设 + 换装参数」（2026-08-22 自 AnimaInpaintModal 下沉）。
 *
 * 九套服装预设（含 LoRA 正/负词与 NSFW 标记）+ 自定义描述、CLIPSeg
 * 语义遮罩 prompt 与灵敏度、denoise/扩边等提交参数。预设切换联动
 * 参数（纯粹形态 = 高 denoise 大扩边）；所有预设均可选择。
 */
export function useInpaintOutfitPresets(deps: InpaintOutfitPresetsDeps) {
  const selectedPresetId = ref<string>('bikini_white')
  const customPrompt = ref<string>('')
  const maskPrompt = ref<string>('clothing | clothes | outfit | dress | shirt | sweater | blouse | jacket | cardigan | coat | top | uniform | skirt | pants | shorts | sleeves | collar | costume | garment | fabric | bra | panties | underwear | swimsuit | bikini')
  // CLIPSeg 识别灵敏度：阈值越低识别区域越大。实测 0.20 会把身体/背景大片拉进
  // 重绘区（denoise 高时构图漂移），0.45 起才聚焦服装主体（2026-08-21 实机验证）。
  const maskThreshold = ref<number>(0.45)
  const denoisingStrength = ref<number>(0.85)
  const growMaskBy = ref<number>(8)
  const preserveSeed = ref<boolean>(true)
  const characterMode = ref<'auto' | 'nene' | 'natsume' | 'none'>('auto')

  const currentPreset = computed(() => OUTFIT_PRESETS.find(p => p.id === selectedPresetId.value))

  watch(selectedPresetId, (newId) => {
    if (newId !== 'custom') {
      const preset = OUTFIT_PRESETS.find(p => p.id === newId)
      if (preset) {
        customPrompt.value = preset.prompt
        if (preset.id === 'nude_pure') {
          denoisingStrength.value = 0.95
          growMaskBy.value = 16
        } else {
          denoisingStrength.value = 0.85
          growMaskBy.value = 8
        }
      }
    }
  }, { immediate: true })

  watch(deps.open, (isOpen) => {
    if (isOpen) characterMode.value = 'auto'
  })

  return {
    presets: OUTFIT_PRESETS,
    currentPreset,
    selectedPresetId,
    customPrompt,
    maskPrompt,
    maskThreshold,
    denoisingStrength,
    growMaskBy,
    preserveSeed,
    characterMode,
  }
}
