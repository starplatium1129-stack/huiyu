# 绘遇界面三语术语表

新增或迁移界面文案时，从这里选**同一功能在同一语境下**的称呼。中文是源文案，英语和日语保留产品已有译名；完整句子可以按语法调整单复数、词序和助词。下列 `词典.键` 可回查界面中的实际用法。

## 页面、角色与作品

| 简体中文 | English | 日本語 | 使用位置 |
| --- | --- | --- | --- |
| 绘遇 | HUIYU | HUIYU | `shell.brand`、`home.brandMark`；品牌全大写 |
| 绘制工作台 | Drawing studio | イラスト制作 | `shell.drawing`；路由全称，不是导航短词“绘制” |
| 灵感场景 | Scene inspiration | シーンのアイデア | `shell.inspiration`；短导航“灵感”为 `shell.navScenes` |
| 参考画册 | Lookbook | 参考画集 | `shell.navLookbook`；不可与用户自己建立的画册（album／アルバム）混用 |
| 角色档案 | Character profiles | キャラクター資料 | `shell.characters`；页面名 |
| 角色房间 | Character room | キャラクタールーム | `shell.room`；短导航“房间”是 Room／ルーム |
| 角色聊天 | Character chat | キャラクターチャット | `chatRoom.title`；聊天界面，不替代房间的页面名 |
| 聊天设置 | Chat settings | チャット設定 | `chatRoom.settings` |
| 角色语音输出 | Character voice | キャラクター音声 | `chatRoom.voiceOutput` |
| 桌面陪伴（桌宠） | Desktop companion | デスクトップコンパニオン | `shell.companion`；“桌宠”是同一功能的中文简称 |
| 陪伴聊天 | Companion chat | コンパニオンチャット | `shell.companionChat`；独立聊天窗口 |
| 角色场景 | Character scenes | キャラクターシーン | `shell.characterScenes` |
| 我的作品 | My works | 作品 | `shell.navWorks`、`gallery.title` |
| 最近创作 | Recent works | 最近の作品 | `home.recentWorks` |
| 作品展墙 | Artwork wall | 作品ギャラリー | `gallery.galleryWall` |
| 收藏 | Favorites | お気に入り | `gallery.favorites`；作品分类 |
| 创作项目 | Projects | 制作プロジェクト | `shell.projects` |
| 故事短片 | Short films | ショート動画 | `shell.video` |
| 控制面板 | Control panel | コントロールパネル | `shell.control`、`control.navigation`；“控制室”指同一设置页时也沿用此名 |
| 任务中心 | Task Center | タスクセンター | `video.reviewTask`；单独的“任务”导航为 Tasks／タスク（`shell.tasks`） |
| 使用指南 | User guide | ユーザーガイド | `shell.guide` |

`drawing.studio` 里的“绘图画室”已有展示标题 **Drawing Studio／イラスト工房**；它不是新的导航全称。相似的入口先确定指向，再选词，不要为了统一字面而改写旧标题、按钮或角色台词。

## 绘图与视频

| 简体中文 | English | 日本語 | 使用位置 |
| --- | --- | --- | --- |
| 绘图引擎 | Drawing engine | イラスト生成エンジン | `control.drawingEngine` |
| 底模 | Base model | ベースモデル | `control.nativeRuntime` 使用集合名 Base models；此处给出单数 |
| LoRA | LoRA | LoRA | `control.remoteModels`；模型、权重、文件名及大小写保持原样 |
| 提示词 | Prompt | プロンプト | `drawing.promptTab` |
| 正向提示词 | Positive prompt | ポジティブプロンプト | `video.positivePrompt` |
| 负向提示词（负面词） | Negative prompt | ネガティブプロンプト | `video.negativePrompt` |
| 提示词预览 | Prompt preview | プロンプトプレビュー | `drawing.promptPreview` |
| 图片反推（反推） | Image analysis | 画像解析 | `control.imageAnalysis`、`shell.reloadTasks`；指从图提取描述／标签 |
| 生成图片 | Generate image | 画像を生成 | `drawing.generate` |
| 画幅比例 | Aspect ratio | アスペクト比 | `drawing.aspectRatio` |
| 画布 | Canvas | キャンバス | `drawing.canvasShort` |
| 参考图 | Reference images | 参照画像 | `video.referenceImages`；单张英文用 reference image |
| 分镜工作台 | Storyboard workbench | 絵コンテ作業台 | `video.storyboardWorkbench` |
| 首帧／尾帧 | First frame / Last frame | 開始フレーム／終了フレーム | `video.firstFrame`、`video.lastFrame` |
| 高清修复 | Hires.fix | Hires.fix | [场景参数规范](characters/scene-spec.html)使用的功能标识；现有词典没有独立三语条目，两种语言先保留原标识，不把普通“放大”也译成 Hires.fix |

来源：[外壳](../../src/i18n/shell.ts)、[首页](../../src/i18n/home.ts)、[绘制](../../src/i18n/drawing.ts)、[角色房间](../../src/i18n/chatRoom.ts)、[控制面板](../../src/i18n/control.ts)、[作品](../../src/i18n/gallery.ts)、[视频](../../src/i18n/video.ts)。拆分后的英语、日语词条沿用中文词典的语义键。

## 如何新增词条

- 用业务域和动作命名稳定的键，不用中文原句或译文作键。放在所属域中；只有主导航、通用外壳与全局错误恢复才属于 `shell`。不要在外壳或统一入口静态导入所有语言或路由的词典。
- 新域参考 [home.ts](../../src/i18n/home.ts)：中文直接定义，`createLocaleBook(domain, messages, { en: () => import('./en/domain'), ja: () => import('./ja/domain') })` 返回同步翻译函数。两份模块分别默认导出对象，以 `satisfies Readonly<Record<DomainMessageKey, string>>` 约束键，`import type` 引入键类型。旧的三语数组可继续使用 `createTranslator`。
- 三语都保留相同的 `{name}`、`{count}` 等占位符，允许改变顺序，不拼接半句话。完整保留数字、品牌、文件名和用户传入的值。日期、数字有本地化格式要求时由界面格式化，不要改变原始数据。
- 模板、`computed` 或 `watchEffect` 中调用翻译函数。英文或日文首次使用时先显示源中文，模块到达后原位更新；不要在模块初始化时固定译后的字符串，也不要仅用语言代码作译文的 `v-memo` 依赖。
- 这里只翻译界面。用户输入、作品标题、场景文案、模型提示词、语音语言、后端错误原文、任务 ID 和回执均不是词条。显示标签可以翻译，不能把译名写回数据或用于接口判断。
