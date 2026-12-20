// Each step registers the upstream's exact ranges, not an eagerly downloaded
// monolithic font. Cover the shell at all three weights before rare characters.
export const chineseFontWeights = [
  () => import('virtual:huiyu-noto-common-400.css'),
  () => import('virtual:huiyu-noto-common-600.css'),
  () => import('virtual:huiyu-noto-common-700.css'),
  () => import('virtual:huiyu-noto-supplemental-1.css'),
  () => import('virtual:huiyu-noto-supplemental-2.css'),
  () => import('virtual:huiyu-noto-supplemental-3.css'),
] as const
