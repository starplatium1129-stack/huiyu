import { tConfigCatalog } from '../i18n/configCatalog.ts'
/** Krea 2 官方风格 LoRA 中文显示名映射（保留英文 ID 作为稳定接口标识）。 */
const KREA_STYLE_LORA_LABELS: Readonly<Record<string, string>> = Object.freeze({
  get bartstyle() { return tConfigCatalog('kreaLoraBartstyle') },
  get darkbrush() { return tConfigCatalog('kreaLoraDarkbrush') },
  get dotmatrix() { return tConfigCatalog('kreaLoraDotmatrix') },
  get flatcelanime() { return tConfigCatalog('kreaLoraFlatcelanime') },
  get kidsdrawing() { return tConfigCatalog('kreaLoraKidsdrawing') },
  get neondrip() { return tConfigCatalog('kreaLoraNeondrip') },
  get rainywindow() { return tConfigCatalog('kreaLoraRainywindow') },
  get retroanime() { return tConfigCatalog('kreaLoraRetroanime') },
  get softwatercolor() { return tConfigCatalog('kreaLoraSoftwatercolor') },
  get sunsetblur() { return tConfigCatalog('kreaLoraSunsetblur') },
  get vintagetarot() { return tConfigCatalog('kreaLoraVintagetarot') },
})

export function kreaStyleLoraLabel(id: string | null | undefined, label?: string | null): string {
  if (!id) return ''
  return KREA_STYLE_LORA_LABELS[id] || label?.trim() || id.replace(/^krea2\//, '').replace(/\.safetensors$/i, '')
}
