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

  // v0.2.6
  v026Headline: [
    // i18n-ignore: v026-zh
    '全栈性能优化：启动、画图、检索、存储与维护检查全面提速，界面字体与细节统一，桌面冷启动更快。',
    'Full-stack performance pass: faster startup, drawing, search, storage and maintenance checks, unified typography, and quicker desktop cold start.',
    // i18n-ignore: v026-zh
    '全スタック高速化：起動、描画、検索、ストレージと保守チェックを高速化し、文字と細部を統一、デスクトップの冷起動も速くなりました。',
  ],
  v026H1Title: ['全栈提速：画图、检索、存储与启动', 'Faster everywhere: drawing, search, storage & startup', '全て高速化：描画・検索・ストレージ・起動'],
  v026H1Detail: [
    // i18n-ignore: v026-zh
    '推理预处理、PNG 编码、语义检索、SQLite 热路径、模型验证与 Live2D 缓存全面加速；画图与高清放大更快，图库与场景列表加载更顺滑。',
    'Inference pre/post-processing, PNG encoding, semantic search, SQLite hot paths, model verification and Live2D caches all sped up; drawing and upscaling are faster and galleries load smoother.',
    // i18n-ignore: v026-zh
    '推論前後処理、PNG エンコード、意味検索、SQLite の熱い経路、モデル検証と Live2D キャッシュを高速化。描画と高画質化が速くなり、ギャラリーも滑らかに表示されます。',
  ],
  v026H2Title: ['界面统一：字体、品牌色与细节', 'Unified interface: type, brand accent & details', '画面統一：文字・ブランド色・細部'],
  v026H2Detail: [
    // i18n-ignore: v026-zh
    '统一字体字号与品牌强调色，界面层级更干净；移动分段选择药丸保持品牌色，房间与首屏氛围更精致。',
    'Unified type scale and brand accent with cleaner chrome; the moving segment pill keeps the brand accent, and room & hero atmosphere is refined.',
    // i18n-ignore: v026-zh
    '文字サイズとブランド強調色を統一し、画面の階層を整理。移動するセグメントピルはブランド色を維持し、部屋とヒーローの雰囲気を洗練しました。',
  ],
  v026H3Title: ['维护与构建提速，冷启动更稳', 'Faster maintenance & builds, steadier cold start', '保守・ビルド高速化、冷起動も安定'],
  v026H3Detail: [
    // i18n-ignore: v026-zh
    '后端 JSON 读取缓冲、并行下载写回解耦、PSD worker 启动卸载，并优化 Tauri 冷启动与蒙版画布；维护检查与脚本也明显更快。',
    'Buffered JSON reads, decoupled parallel download writes, offloaded PSD worker launch, and optimized Tauri cold start & mask canvas; maintenance checks and scripts run faster too.',
    // i18n-ignore: v026-zh
    'JSON 読み取りをバッファ化し、並行ダウンロードの書き戻しを分離、PSD ワーカー起動をオフロードし、Tauri の冷起動とマスクキャンバスを最適化。保守チェックとスクリプトも速くなりました。',
  ],
  // v0.2.5
  v025Headline: [
    // i18n-ignore: v026-zh
    '全新透明托盘菜单、重复文件清理、下载大幅提速、中文直出日语配音，画图与启动也全面更快。',
    'New transparent tray menu, safe duplicate cleanup, faster downloads, auto-translated Japanese voice, and quicker rendering & startup.',
    // i18n-ignore: v026-zh
    '新しい透過トレイ、重複ファイル整理、高速ダウンロード、中国語からの日本語自動翻訳音声、描画と起動の全面高速化。',
  ],
  v025H1Title: ['全新透明托盘，界面更清爽', 'New tray menu & cleaner interface', '透過トレイとすっきりした画面'],
  v025H1Detail: [
    // i18n-ignore: v026-zh
    '右下角托盘升级为半透明弹出菜单，自动跟随主题与语言；聊天、控制室与导出面板去掉多余文字，常用设置一眼找到。',
    'Upgraded to a sleek theme-matched tray popup with keyboard nav; tucked advanced tools away and decluttered chat, control, and export panels.',
    // i18n-ignore: v026-zh
    'テーマと言語に合う透過トレイメニューを新設。詳細設定を整理し、チャットや管理画面をより見やすくしました。',
  ],
  v025H2Title: ['重复文件一键清理，给 C 盘减负', 'Safe duplicate cleanup & extra drive support', '重複ファイル整理で C ドライブを節約'],
  v025H2Detail: [
    // i18n-ignore: v026-zh
    '控制室可安全清理多余重复文件，自动保护模型与运行库并保留孤本；作品和缓存可放进其他磁盘，下到 C 盘前会提醒。',
    'Clean extra duplicate files safely while protecting models and keeping one copy; store works and cache on another drive with C: drive warnings.',
    // i18n-ignore: v026-zh
    'モデルを保護しながら重複ファイルを安全整理。作品やキャッシュを別ドライブへ保存でき、C ドライブ保存前に確認します。',
  ],
  v025H3Title: ['下载更快，首次引导一步到位', 'Faster downloads & simpler first setup', 'ダウンロード高速化と簡単な初期設定'],
  v025H3Detail: [
    // i18n-ignore: v026-zh
    '下载自动优选最快线路并支持多线程断点续传；首次打开即可直接选盘、换源，实时查看下载速度与剩余时间。',
    'Auto-picks the fastest mirror with multi-thread resumable downloads; pick drives, switch sources, and see speed & ETA right on first launch.',
    // i18n-ignore: v026-zh
    '最速回線を自動選択し途中再開 DL に対応。初回起動時に保存先や回線、速度と残り時間をまとめて確認できます。',
  ],
  v025H4Title: ['中文直出日语配音，语气更自然', 'Auto-translated voice & lively emotions', '日本語自動翻訳音声と豊かな感情表現'],
  v025H4Detail: [
    // i18n-ignore: v026-zh
    '写好中文字幕直接点配音就能自动转日文朗读；新增叹气、轻笑及吃醋/哭腔/生气情绪，角色立绘表情实时同步。',
    'Type Chinese captions and synthesize natural Japanese speech automatically, with sighs, laughs, and synced Live2D/2.5D expressions.',
    // i18n-ignore: v026-zh
    '中国語字幕から自動で日本語音声を生成。ため息や笑い声、照れ・泣き・怒りの感情に合わせて立ち絵の表情も連動します。',
  ],
  v025H5Title: ['画图、放大、短片与启动全面提速', 'Faster drawing, upscaling, video & startup', '描画・高画質化・動画・起動を高速化'],
  v025H5Detail: [
    // i18n-ignore: v026-zh
    '本地画图、4 倍高清放大与 4 步短片更快更省显存；修复放大发糊和高速状态条消失问题，启动与翻页更顺滑。',
    'Faster local drawing, crisper 4x upscaling, and lower-VRAM 4-step videos; fixed the missing speed indicator and smoother scrolling.',
    // i18n-ignore: v026-zh
    'ローカル描画・4 倍高画質化・4 ステップ動画を高速化＆省 VRAM 化。表示の不具合修正に加え起動とスクロールも軽快に。',
  ],

  // v0.2.1
  v021Headline: [
    // i18n-ignore: v026-zh
    '场景与蓝图画幅全面升级、549 条 R18 蓝图修复，以及冷启动、检索与素材自动更新提速。',
    'Upgraded scene aspect ratios, 549 R18 blueprint fixes, faster startup/search, and auto pack updates.',
    // i18n-ignore: v026-zh
    'シーン画角の最適化、549 件の R18 修復、起動・検索の高速化と素材パック自動更新。',
  ],
  v021H1Title: ['蓝图分类与内容修复', 'Blueprint fixes & tag cleanup', 'ブループリント修復とタグ整理'],
  v021H1Detail: [
    // i18n-ignore: v026-zh
    '修复 549 条 R18 蓝图布局并清理 897 条误标分类，保留绑定服饰，检索结果更精准。',
    'Restored 549 R18 blueprint layouts, preserved bound outfits, and cleaned 897 mistagged items.',
    // i18n-ignore: v026-zh
    '549 件の R18 構図修復と 897 件の誤タグ整理を実施し、衣装保持と検索精度を改善。',
  ],
  v021H2Title: ['场景黄金画幅与 MOSS 布局优化', 'Golden scene ratios & MOSS framing', 'シーン画角と MOSS 配置の最適化'],
  v021H2Detail: [
    // i18n-ignore: v026-zh
    '96 个核心场景与 3,331 条蓝图统一升级 Anima 优势画幅，平衡主体框并消除重叠。',
    'Upgraded 96 core scenes and 3,331 blueprints to balanced Anima ratios with overlap-free MOSS boxes.',
    // i18n-ignore: v026-zh
    '96 シーンと 3,331 ブループリントを Anima 推奨比率へ統一し、MOSS 枠の重なりを解消。',
  ],
  v021H3Title: ['冷启动、检索与构建提速', 'Faster startup, search & builds', '起動・検索・ビルドの高速化'],
  v021H3Detail: [
    // i18n-ignore: v026-zh
    '加速图库索引、目录聚合、语义检索与投影缓存，拆分前端路由 chunk 更轻量。',
    'Accelerated gallery indexing, catalog aggregation, semantic search, and route chunk loading.',
    // i18n-ignore: v026-zh
    'ギャラリー索引・検索・キャッシュを高速化し、画面読み込みを軽量化。',
  ],
  v021H4Title: ['旅行主题语言切换与素材自动更新', 'Travel language transition & auto packs', '言語切替演出と素材自動更新'],
  v021H4Detail: [
    // i18n-ignore: v026-zh
    '新增旅行主题语言切换过渡与登机遮罩，控制室支持开启已下载资源包自动更新。',
    'Added travel-themed language switching overlay and optional auto-updates for installed art packs.',
    // i18n-ignore: v026-zh
    '旅テーマの言語切替トランジションを追加し、取得済み素材パックの自動更新に対応。',
  ],

  // v0.2.0
  v020Headline: [
    // i18n-ignore: v026-zh
    '全站中英日三语、3,880 条蓝图焕新、安装包瘦身 69% 与原生日语配音。',
    'Full ZH/EN/JA localization, 3,880 refreshed scenes, 69% smaller installer, and native Japanese voice.',
    // i18n-ignore: v026-zh
    '完全 3 言語化、3,880 シーン刷新、インストーラー 69% 軽量化、ネイティブ日本語音声。',
  ],
  v020H1Title: ['全站中 / 英 / 日三语', 'Complete ZH / EN / JA support', '完全な日中英 3 言語対応'],
  v020H1Detail: [
    // i18n-ignore: v026-zh
    '界面、319 位角色与 3,880 条场景全打通，切换语言即刻生效。',
    'UI, 319 characters, and 3,880 scenes switch language instantly.',
    // i18n-ignore: v026-zh
    '画面・319 キャラ・3,880 シーンまで即座に言語切替。',
  ],
  v020H2Title: ['轻量化安装包与原生日语配音', 'Slim ~41 MiB installer & native Japanese voice', '約 41 MiB 軽量化と日本語音声'],
  v020H2Detail: [
    // i18n-ignore: v026-zh
    '安装包直降 69% 至 ~41 MiB，新增开箱即用的本地日语配音。',
    'Cut installer size by 69% to ~41 MiB and added ready-to-use local Japanese voice.',
    // i18n-ignore: v026-zh
    'インストーラーを 69% 削減し、すぐ使えるローカル日本語音声を追加。',
  ],
  v020H3Title: ['3,880 条蓝图焕新与批量导出', '3,880 refreshed scenes & batch ZIP export', '3,880 件刷新と一括 ZIP 書出'],
  v020H3Detail: [
    // i18n-ignore: v026-zh
    '场景构图更自然生动，图库支持多选打包导出，动效更顺滑。',
    'More natural scene framing, gallery batch ZIP export, and smoother 120Hz motion.',
    // i18n-ignore: v026-zh
    '自然な構図へ刷新し、作品の一括 ZIP 書出と滑らかな操作感を実現。',
  ],

  // v0.1.0
  v010Headline: [
    // i18n-ignore: v026-zh
    '绘遇首个公开版本：免配置原生桌面画室，集绘图、短片、角色房间与桌宠于一体。',
    'First public release: native desktop studio for drawing, short films, character chat, and Live2D.',
    // i18n-ignore: v026-zh
    '初の公開版：環境構築不要のデスクトップ工房。描画・動画・チャット・Live2D を統合。',
  ],
  v010H1Title: ['免配置本地创作引擎', 'Zero-setup local creation engine', '環境構築不要のローカル生成'],
  v010H1Detail: [
    // i18n-ignore: v026-zh
    '原生桌面架构，支持多风格本地绘图与分镜短片生成。',
    'Native desktop pipeline for multi-style local drawing and short films.',
    // i18n-ignore: v026-zh
    'ネイティブ構成で多彩なローカル描画とショート動画生成に対応。',
  ],
  v010H2Title: ['角色房间、Live2D 陪伴与多主题', 'Character rooms, Live2D & themes', 'キャラクタールーム・Live2D・テーマ'],
  v010H2Detail: [
    // i18n-ignore: v026-zh
    '支持角色卡对话、实时配图与原声配音，内置多套视觉主题。',
    'Character card chat, live scene art, native voices, and multiple visual themes.',
    // i18n-ignore: v026-zh
    'キャラ会話・リアルタイム挿絵・音声連携に加え多彩なテーマを搭載。',
  ],
} as const

export type ReleaseMessageKey = keyof typeof messages
export const releaseNotesText = createTranslator(messages)

export const RELEASE_NOTES: readonly ReleaseEntrySpec[] = [
  {
    version: '0.2.6',
    headline: 'v026Headline',
    highlights: [
      { category: 'perf', title: 'v026H1Title', detail: 'v026H1Detail' },
      { category: 'fix', title: 'v026H2Title', detail: 'v026H2Detail' },
      { category: 'perf', title: 'v026H3Title', detail: 'v026H3Detail' },
    ],
  },
  {
    version: '0.2.5',
    headline: 'v025Headline',
    highlights: [
      { category: 'feature', title: 'v025H1Title', detail: 'v025H1Detail' },
      { category: 'feature', title: 'v025H2Title', detail: 'v025H2Detail' },
      { category: 'feature', title: 'v025H3Title', detail: 'v025H3Detail' },
      { category: 'feature', title: 'v025H4Title', detail: 'v025H4Detail' },
      { category: 'perf', title: 'v025H5Title', detail: 'v025H5Detail' },
    ],
  },
  {
    version: '0.2.1',
    headline: 'v021Headline',
    highlights: [
      { category: 'fix', title: 'v021H1Title', detail: 'v021H1Detail' },
      { category: 'assets', title: 'v021H2Title', detail: 'v021H2Detail' },
      { category: 'perf', title: 'v021H3Title', detail: 'v021H3Detail' },
      { category: 'feature', title: 'v021H4Title', detail: 'v021H4Detail' },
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
