// Original catalog titles and character names, shared by guide examples and model profiles.
// Display these verbatim; changing the UI language must not rename a work or a character.
export const sampleTitles = {
  sc002: '樱花树下的约定', // i18n-ignore: verbatim original catalog title
  sc004: '书架间的偶遇', // i18n-ignore: verbatim original catalog title
  sc215: '月光书页里的小小勇气', // i18n-ignore: verbatim original catalog title
  sc003: '只告诉你的天台秘密', // i18n-ignore: verbatim original catalog title
  sc007: '雨声里的正式回答', // i18n-ignore: verbatim original catalog title
  sc006: '平安夜的手作礼物', // i18n-ignore: verbatim original catalog title
} as const
export const portraitNames = { nene: '绫地宁宁', natsume: '四季夏目', triad: '宁宁与夏目' } as const // i18n-ignore: verbatim original character names

// Unknown-engine links from earlier releases already use this filter value.
export const unspecifiedEngineId = '引擎未标注' // i18n-ignore: legacy filter value persisted in earlier release links
