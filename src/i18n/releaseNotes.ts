import { createTranslator } from './runtime'

export type ReleaseCategory = 'feature' | 'perf' | 'fix' | 'assets'

export interface ReleaseHighlightKey {
  category: ReleaseCategory
  title: ReleaseMessageKey
  detail: ReleaseMessageKey
}

export interface ReleaseEntrySpec {
  version: string
  headline: ReleaseMessageKey
  highlights: readonly ReleaseHighlightKey[]
}

const messages = {
  // Dialog chrome
  dialogTitle: ['版本更新说明', "What's new", 'アップデート内容'],
  updatedBadge: ['已更新至 v{version}', 'Updated to v{version}', 'v{version} にアップデートしました'],
  upgradedFrom: ['从 v{previous} 升级', 'Upgraded from v{previous}', 'v{previous} から更新'],
  currentBadge: ['当前版本', 'Current', '現在のバージョン'],
  latestBadge: ['最新', 'Latest', '最新'],
  versionTabsAria: ['选择版本查看更新内容', 'Choose a version to view release notes', 'バージョンを選んで更新内容を表示'],
  openFullNotes: ['查看完整发布页', 'View full release notes', 'リリースページを開く'],
  startCreating: ['开始创作', 'Start creating', '創作を始める'],
  gotIt: ['知道了', 'Got it', '閉じる'],

  // Category pills
  catFeature: ['新功能', 'New', '新機能'],
  catPerf: ['性能优化', 'Performance', '高速化'],
  catFix: ['问题修复', 'Fixes', '修正'],
  catAssets: ['素材与蓝图', 'Assets', '素材・ブループリント'],

  // v0.2.1
  v021Headline: [
    '下载大幅提速、场景画幅全面优化，冷启动与出图更快更顺手。',
    'Faster downloads, upgraded scene framing, and quicker startup and generation.',
    'ダウンロード高速化、構図の最適化、起動と生成のレスポンス向上。',
  ],
  v021H1Title: ['下载提速与开箱引导升级', 'Faster downloads & guided setup', 'ダウンロード高速化と初期設定刷新'],
  v021H1Detail: [
    '自动优选最快线路并支持多线程续传，开箱即可换盘符与查看剩余时间。',
    'Auto-selects the fastest mirror with resumable downloads, drive picking, and live ETA.',
    '最速回線を自動選択し再開 DL に対応。初期設定で保存先や残り時間も確認可能。',
  ],
  v021H2Title: ['日语配音情绪联动与画质提速', 'Expressive Japanese voice & faster rendering', '日本語音声の感情連動と描画高速化'],
  v021H2Detail: [
    '配音支持自然叹息、轻笑并与情绪联动，画质增强与本地生成速度同步提升。',
    'Adds natural vocal cues synced with emotions, plus faster upscaling and local generation.',
    '自然な息遣いや感情連動に対応し、高画質化とローカル生成速度を向上。',
  ],
  v021H3Title: ['蓝图分类与内容修复', 'Blueprint fixes & tag cleanup', 'ブループリント修復とタグ整理'],
  v021H3Detail: [
    '修复 549 条蓝图布局并清理 897 条误标分类，检索结果更精准。',
    'Restored 549 blueprint layouts and cleaned 897 mistagged items for cleaner browsing.',
    '549 件の構図修復と 897 件の誤タグ整理で検索精度を改善。',
  ],
  v021H4Title: ['场景黄金画幅升级', 'Upgraded scene aspect ratios', 'シーン画角の最適化'],
  v021H4Detail: [
    '3,300+ 条场景蓝图统一升级高清黄金比例，画面构图更自然饱满。',
    'Upgraded 3,300+ scene blueprints to high-res balanced framing without overlap.',
    '3,300 件以上のシーンを高解像度比率へ統一し、より自然な構図に。',
  ],
  v021H5Title: ['冷启动提速与素材自动更新', 'Faster startup & auto pack updates', '起動高速化と素材自動更新'],
  v021H5Detail: [
    '图库加载与搜索明显提速，支持自动更新已下载的高清素材包。',
    'Faster gallery loading and search, plus optional auto-updates for installed art packs.',
    'ギャラリー表示と検索を高速化し、素材パックの自動更新に対応。',
  ],

  // v0.2.0
  v020Headline: [
    '全站中英日三语、3,880 条蓝图焕新、安装包瘦身 69% 与原生日语配音。',
    'Full ZH/EN/JA localization, 3,880 refreshed scenes, 69% smaller installer, and native Japanese voice.',
    '完全 3 言語化、3,880 シーン刷新、インストーラー 69% 軽量化、ネイティブ日本語音声。',
  ],
  v020H1Title: ['全站中 / 英 / 日三语', 'Complete ZH / EN / JA support', '完全な日中英 3 言語対応'],
  v020H1Detail: [
    '界面、319 位角色与 3,880 条场景全打通，切换语言即刻生效。',
    'UI, 319 characters, and 3,880 scenes switch language instantly.',
    '画面・319 キャラ・3,880 シーンまで即座に言語切替。',
  ],
  v020H2Title: ['轻量化安装包与原生日语配音', 'Slim ~41 MiB installer & native Japanese voice', '約 41 MiB 軽量化と日本語音声'],
  v020H2Detail: [
    '安装包直降 69% 至 ~41 MiB，新增开箱即用的本地日语配音。',
    'Cut installer size by 69% to ~41 MiB and added ready-to-use local Japanese voice.',
    'インストーラーを 69% 削減し、すぐ使えるローカル日本語音声を追加。',
  ],
  v020H3Title: ['3,880 条蓝图焕新与批量导出', '3,880 refreshed scenes & batch ZIP export', '3,880 件刷新と一括 ZIP 書出'],
  v020H3Detail: [
    '场景构图更自然生动，图库支持多选打包导出，动效更顺滑。',
    'More natural scene framing, gallery batch ZIP export, and smoother 120Hz motion.',
    '自然な構図へ刷新し、作品の一括 ZIP 書出と滑らかな操作感を実現。',
  ],

  // v0.1.0
  v010Headline: [
    '绘遇首个公开版本：免配置原生桌面画室，集绘图、短片、角色房间与桌宠于一体。',
    'First public release: native desktop studio for drawing, short films, character chat, and Live2D.',
    '初の公開版：環境構築不要のデスクトップ工房。描画・動画・チャット・Live2D を統合。',
  ],
  v010H1Title: ['免配置本地创作引擎', 'Zero-setup local creation engine', '環境構築不要のローカル生成'],
  v010H1Detail: [
    '原生桌面架构，支持多风格本地绘图与分镜短片生成。',
    'Native desktop pipeline for multi-style local drawing and short films.',
    'ネイティブ構成で多彩なローカル描画とショート動画生成に対応。',
  ],
  v010H2Title: ['角色房间、Live2D 陪伴与多主题', 'Character rooms, Live2D & themes', 'キャラクタールーム・Live2D・テーマ'],
  v010H2Detail: [
    '支持角色卡对话、实时配图与原声配音，内置多套视觉主题。',
    'Character card chat, live scene art, native voices, and multiple visual themes.',
    'キャラ会話・リアルタイム挿絵・音声連携に加え多彩なテーマを搭載。',
  ],
} as const

export type ReleaseMessageKey = keyof typeof messages
export const releaseNotesText = createTranslator(messages)

export const RELEASE_NOTES: readonly ReleaseEntrySpec[] = [
  {
    version: '0.2.1',
    headline: 'v021Headline',
    highlights: [
      { category: 'feature', title: 'v021H1Title', detail: 'v021H1Detail' },
      { category: 'perf', title: 'v021H2Title', detail: 'v021H2Detail' },
      { category: 'fix', title: 'v021H3Title', detail: 'v021H3Detail' },
      { category: 'assets', title: 'v021H4Title', detail: 'v021H4Detail' },
      { category: 'perf', title: 'v021H5Title', detail: 'v021H5Detail' },
    ],
  },
  {
    version: '0.2.0',
    headline: 'v020Headline',
    highlights: [
      { category: 'feature', title: 'v020H1Title', detail: 'v020H1Detail' },
      { category: 'perf', title: 'v020H2Title', detail: 'v020H2Detail' },
      { category: 'assets', title: 'v020H3Title', detail: 'v020H3Detail' },
    ],
  },
  {
    version: '0.1.0',
    headline: 'v010Headline',
    highlights: [
      { category: 'feature', title: 'v010H1Title', detail: 'v010H1Detail' },
      { category: 'feature', title: 'v010H2Title', detail: 'v010H2Detail' },
    ],
  },
]
