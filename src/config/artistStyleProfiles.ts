import type { ArtistStyleProfile, ArtistTraitId } from './artistStyles.ts'

export interface ArtistTraitFilterDef {
  id: ArtistTraitId
  label: string
  group: 'rendering' | 'lighting' | 'linework'
}

export const ARTIST_TRAIT_FILTERS: readonly ArtistTraitFilterDef[] = Object.freeze([
  { id: 'cel', label: '赛璐璐', group: 'rendering' },
  { id: 'semi-impasto', label: '半厚涂', group: 'rendering' },
  { id: 'impasto', label: '浓郁厚涂', group: 'rendering' },
  { id: 'watercolor', label: '水彩透明', group: 'rendering' },
  { id: 'luminous', label: '通透高光', group: 'lighting' },
  { id: 'dramatic', label: '戏剧光影', group: 'lighting' },
  { id: 'vivid', label: '高饱和撞色', group: 'lighting' },
  { id: 'crisp-line', label: '利落线条', group: 'linework' },
])

export const ARTIST_TRAIT_LABELS: Readonly<Record<ArtistTraitId, string>> = Object.freeze(
  Object.fromEntries(ARTIST_TRAIT_FILTERS.map(item => [item.id, item.label])) as Record<ArtistTraitId, string>,
)

/**
 * 全部画师的结构化风味档案（仅由异步加载的画师目录消费，不进入主路由闭包）：
 * - traits：2-3 个视觉特征微标签（用于卡片与多维快筛）
 * - works：拆分后的可读代表作/知名领域胶囊（避免被单行截断）
 * - bestFor：通俗直白的选型建议，一眼看懂拿这位画师最适合画什么
 */
export const ARTIST_STYLE_PROFILES: Readonly<Record<string, ArtistStyleProfile>> = Object.freeze({
  blue_archive_style: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['《蔚蓝档案》官方画风'],
    bestFor: '清澈蓝白日光、校园青春日常与干净明快的日系立绘',
  },

  // ── 电影光影与通透氛围 ──────────────────────────────────────────
  yoneyama_mai: {
    traits: ['semi-impasto', 'dramatic', 'crisp-line'],
    works: ['《赛博朋克 边缘行者》ED', '《EVA》官方海报', '《RADIO EVA》'],
    bestFor: '强情绪电影镜头、松弛流动的动态线条与高反差霓虹/夕阳调色',
  },
  rella: {
    traits: ['semi-impasto', 'luminous', 'dramatic'],
    works: ['《初音未来交响乐》', 'VOCALOID 官方主视觉'],
    bestFor: '星空夜景辉光、空灵华服大场面与晶莹细腻的光斑反射',
  },
  swav: {
    traits: ['impasto', 'dramatic'],
    works: ['《明日方舟》周年视觉大片', '《少女前线》视觉图'],
    bestFor: '宏大建筑透视、魔法体积光与极具史诗纵深感的海报大片',
  },
  hidulume: {
    traits: ['semi-impasto', 'luminous', 'dramatic'],
    works: ['《勇者斗恶龙 III HD-2D》概念艺术', '《崩坏：星穹铁道》同人', '《原神》同人'],
    bestFor: '强广角透视与视线引导、通透空气感大场景与漂浮光粒',
  },

  // ── 清透少女与顶级 Galgame / 动漫画风 ───────────────────────────
  kantoku: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['《变态王子与不笑猫》', '《如果有妹妹就好了》原案'],
    bestFor: '清透柔和暖阳、飘逸长发与经典高质感日系美少女日常',
  },
  momoco_haru: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《邻座艾莉同学（俄妹）》小说原案'],
    bestFor: '水润宝石眼眸、通透白皙肌肤与极具吸引力的轻小说封面感',
  },
  ponkan8: {
    traits: ['watercolor', 'cel', 'luminous'],
    works: ['《我的青春恋爱物语果然有问题》小说原案'],
    bestFor: '水彩层叠通透感、轻盈细线与略带文学气息的校园青春',
  },
  shirotaka: {
    traits: ['semi-impasto', 'watercolor', 'luminous'],
    works: ['《无职转生》小说原案插画'],
    bestFor: '柔润奇幻冒险氛围、精致服饰褶皱与温暖自然光线',
  },
  abe_tsukasa: {
    traits: ['watercolor', 'crisp-line'],
    works: ['《葬送的芙莉莲》漫画作画'],
    bestFor: '古典宁静、克制素雅的奇幻旅途与电影般留白意境',
  },
  fujiwara_cocoa: {
    traits: ['cel', 'crisp-line'],
    works: ['《妖狐×仆SS》', '《曾经有些魔法少女与邪恶为敌》'],
    bestFor: '精致哥特礼服、清冷灵动眼神与复古少女漫画优雅感',
  },
  kazutake_hazano: {
    traits: ['watercolor', 'luminous'],
    works: ['《白圣女与黑牧师》原作漫画'],
    bestFor: '温暖治愈系柔光、圣洁浅色调与软萌柔和线条',
  },
  azuuru: {
    traits: ['watercolor', 'luminous'],
    works: ['《魔女之旅》小说原案', '《天才王子的赤字国家重生术》'],
    bestFor: '空灵水彩发丝、蓝金澄澈光晕与轻盈童话旅行感',
  },
  'hiten_(hitenkei)': {
    traits: ['semi-impasto', 'luminous'],
    works: ['《义妹生活》轻小说', '《三角距离恋爱挺难》'],
    bestFor: '逆光暖阳空气感、唯美柔和肤质与精致治愈向少女特写',
  },
  tiv: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《政宗君的复仇》漫画', '《偶像大师 百万现场》'],
    bestFor: '微风拂发回眸、轻小说封面级优雅构图与柔亮环境光',
  },
  anmi: {
    traits: ['watercolor', 'luminous'],
    works: ['《少女前线》角色立绘', '《放学后的昴星团》'],
    bestFor: '轻盈马卡龙粉彩、夏日通透水彩与舒展优美的少女体态',
  },
  tsunako: {
    traits: ['cel', 'vivid', 'crisp-line'],
    works: ['《约会大作战》原案', '《超次元游戏 海王星》', '《契约之吻》'],
    bestFor: '华丽宝石眼、明快高甜配色与灵动华美的动漫美少女',
  },
  morikura_en: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['绊爱（Kizuna AI）角色设计', '《丸井集团》商业动画'],
    bestFor: '元气现代穿搭、清新商业自然光与干净利落的青春感',
  },
  paryi: {
    traits: ['semi-impasto', 'luminous'],
    works: ['Paryi 企划 VTuber 角色设计', '个人美少女画集'],
    bestFor: '极致柔顺发丝刻画、明亮水灵双眸与精致偶像立绘感',
  },
  muririn: {
    traits: ['cel', 'luminous'],
    works: ['柚子社《魔女的夜宴》', '《千恋＊万花》', '《星光咖啡馆与死神之蝶》'],
    bestFor: '正统柚子社柔亮赛璐璐、圆润甜美脸型与透明感萌系日常',
  },
  kobuichi: {
    traits: ['cel', 'crisp-line', 'vivid'],
    works: ['柚子社《RIDDLE JOKER》', '《魔女的夜宴》', '《天使☆嚣嚣》'],
    bestFor: '利落清晰轮廓、鲜亮明快的 Galgame 立绘与活泼神态',
  },
  nekotomi_chao: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['《邻座艾莉同学》动画工房核心原画'],
    bestFor: '灵动精细线稿、高质量番剧通透赛璐璐与细腻微表情',
  },
  atdan: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《碧蓝航线》高人气同人', '精美美少女个人画集'],
    bestFor: '细腻通透肤色、水光与丝织物反光、清纯又带娇羞张力的立绘',
  },
  jazz_jack: {
    traits: ['cel', 'vivid', 'crisp-line'],
    works: ['《碧蓝航线》同人', '《蔚蓝档案》高人气同人'],
    bestFor: '清爽利落线条、明亮轻快色调与元气灵动的游戏同人',
  },
  hisasi: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《魔装学园H×H》角色原案与插画'],
    bestFor: '柔润平滑肤质、暖甜娇羞氛围与成熟向精致美少女',
  },
  suimya: {
    traits: ['watercolor', 'semi-impasto', 'luminous'],
    works: ['《东方Project》同人画集', '《碧蓝航线》私密氛围插画'],
    bestFor: '温润湿泽高光、慵懒私密室内柔光与梦幻微醺质感',
  },
  mignon: {
    traits: ['semi-impasto', 'luminous', 'crisp-line'],
    works: ['画集《YUMMY TUMMY》', '技法书《肌塗りの秘訣》'],
    bestFor: '顶级细腻肤色渐层、柔润通透肌理与清透高光线条',
  },
  rucarachi: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《NIKKE》2.5 周年主视觉', '《原神》《绝区零》同人'],
    bestFor: '柔和精致游戏角色立绘、优雅色彩过渡与细腻神态刻画',
  },
  'misaka_12003-gou': {
    traits: ['semi-impasto', 'luminous'],
    works: ['《原神》高人气同人', '《崩坏：星穹铁道》同人', '《绝区零》《碧蓝航线》同人'],
    bestFor: '高完成度美少女立绘、水润通透光影、细腻肤质与丝袜/布料高光质感',
  },
  'maccha_(mochancc)': {
    traits: ['semi-impasto', 'watercolor', 'luminous'],
    works: ['《碧蓝航线》同人插画', '《原神》《鸣潮》同人', '初音未来与个人原创插画'],
    bestFor: '细腻纸纹水彩半厚涂、冷暖色相柔光过渡、层次丰盈发丝与梦幻柔和少女特写',
  },

  // ── Anima 特色画师标签 ──────────────────────────────────────────
  uof: {
    traits: ['cel', 'crisp-line'],
    works: ['《明日方舟》同人插画'],
    bestFor: '生动人物互动、自然日常表情与轻松干净的同人氛围',
  },
  okkimon: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['《蔚蓝档案》同人（陆八魔亚瑠 / 便利屋68）'],
    bestFor: '俏皮灵动神情、轻快校园日常与清亮日系赛璐璐',
  },
  oouso: {
    traits: ['cel', 'crisp-line'],
    works: ['《不想去上班的 OL 酱》', '《东方Project》同人'],
    bestFor: '腿部与袜子细节刻画、生动微表情与轻熟日常场景',
  },
  dairi: {
    traits: ['cel', 'crisp-line'],
    works: ['《东方Project》同人立绘系列'],
    bestFor: '干净平涂立绘、鲜明角色辨识度与多样表情差分感',
  },
  ebifurya: {
    traits: ['cel', 'crisp-line'],
    works: ['《舰队Collection》同人插画'],
    bestFor: '柔和日常装扮、亲切可爱的角色互动与清淡赛璐璐',
  },
  'hammer_(sunset_beach)': {
    traits: ['cel', 'crisp-line'],
    works: ['《东方Project》同人（娜兹玲 / 帕秋莉）'],
    bestFor: '清爽复古线条、俏皮可爱神态与轻快日常场景',
  },
  haruyama_kazunori: {
    traits: ['cel', 'crisp-line'],
    works: ['《大运动会 ReSTART!》角色设计', '动画原画与美少女插画'],
    bestFor: '经典日系动画人设线条、修长体态与明快健康活力感',
  },
  'ruu_(tksymkw)': {
    traits: ['cel', 'luminous'],
    works: ['《东方Project》同人（比那名居天子等）'],
    bestFor: '柔和清新配色、童话般轻盈东方幻想与可爱少女氛围',
  },
  'itomugi-kun': {
    traits: ['cel', 'crisp-line'],
    works: ['《东方Project》藤原妹红同人'],
    bestFor: '温暖柔和线稿、自然生活化镜头与亲切漫画质感',
  },
  yaegashi_nan: {
    traits: ['cel', 'vivid', 'crisp-line'],
    works: ['《闪乱神乐》系列角色设计'],
    bestFor: '高辨识度游戏美少女立绘、丰满柔韧体态与明艳配色',
  },
  mizuki_hitoshi: {
    traits: ['cel', 'crisp-line'],
    works: ['《がんばれ小傘さん》东方同人漫画'],
    bestFor: '软萌治愈日常、轻松诙谐漫画线条与亲和少女表情',
  },
  'kouji_(campus_life)': {
    traits: ['cel', 'crisp-line'],
    works: ['《舰队Collection》铃谷同人漫画'],
    bestFor: '明快可爱校园/日常风、干净赛璐璐与俏皮神态',
  },
  'kanon_(kurogane_knights)': {
    traits: ['cel', 'luminous'],
    works: ['《舰队Collection》时雨等换装同人'],
    bestFor: '精致换装立绘、柔和清透配色与温婉可人少女感',
  },

  // ── 潮流先锋与高饱和 ──────────────────────────────────────────
  'lam_(ramdayo)': {
    traits: ['vivid', 'dramatic', 'crisp-line'],
    works: ['《宿命回响：命运节拍》人设', '《东京离线少女》'],
    bestFor: '极高饱和霓虹撞色、锐利潮流眼妆与极具视觉冲击的海报构图',
  },
  mika_pikazo: {
    traits: ['vivid', 'crisp-line'],
    works: ['《火焰之纹章 Engage》人设', '辉夜月 / Hakos Baelz'],
    bestFor: '大胆波普几何撞色、闪耀高饱和潮酷时尚与炸裂活力感',
  },
  bunbun: {
    traits: ['semi-impasto', 'dramatic', 'crisp-line'],
    works: ['《刀剑神域（SAO）》原案', '《结城友奈是勇者》'],
    bestFor: '帅气动态战姿、层次分明的服装材质与轻小说主视觉大片',
  },
  fujimoto_tatsuki: {
    traits: ['crisp-line', 'dramatic'],
    works: ['《电锯人》', '《炎拳》', '《蓦然回首》'],
    bestFor: '粗粝胶片电影镜头、强烈张力构图与荒诞冷峻的漫画笔触',
  },

  // ── 华丽厚涂与大片级主视觉 ────────────────────────────────────
  takeuchi_takashi: {
    traits: ['cel', 'dramatic', 'crisp-line'],
    works: ['《Fate/stay night》', '《月姬》', '《空之境界》'],
    bestFor: '凛然典雅的英灵气质、锐利眼神焦点与庄重逆光仪式感',
  },
  shirabi: {
    traits: ['semi-impasto', 'dramatic', 'crisp-line'],
    works: ['《86 -不存在的战区-》', '《龙王的工作！》'],
    bestFor: '利落厚重线稿、鲜明戏剧光影与高完成度轻小说大片',
  },
  'ask_(askzy)': {
    traits: ['semi-impasto', 'luminous'],
    works: ['《明日方舟》斯卡蒂/琴柳/黑键', '《Fate/Grand Order》'],
    bestFor: '清冷贵气千金感、如丝绸般顺滑的上色与克制高级红白冷调',
  },
  hxxg: {
    traits: ['impasto', 'dramatic', 'vivid'],
    works: ['《黑岩射手 FRAGMENT》原案', '《FGO》礼装插画'],
    bestFor: '极限广角动态透视、绚丽色散光效与恢弘空间纵深',
  },
  nardack: {
    traits: ['semi-impasto', 'luminous', 'vivid'],
    works: ['《修罗场恋人！》', '《世界末日的世界录》小说插画'],
    bestFor: '宝石般璀璨华服、精细金饰刺绣与梦幻奇幻发光细节',
  },
  fuzichoco: {
    traits: ['watercolor', 'luminous', 'vivid'],
    works: ['《八男？别闹了！》原案', '《东方Project》官方画集'],
    bestFor: '瑰丽繁复和风幻想、万花筒般花鸟建筑层叠与绚烂水彩光晕',
  },
  lack: {
    traits: ['impasto', 'dramatic'],
    works: ['《FGO》冈田以藏等英灵', 'Hololive 不知火芙蕾雅'],
    bestFor: '厚重扎实幻想厚涂、火光暮色强明暗与成熟硬核史诗感',
  },
  'so-bin': {
    traits: ['impasto', 'dramatic'],
    works: ['《OVERLORD（不死者之王）》原作插画'],
    bestFor: '暗黑哥特油画厚涂、黑金红深邃影调与神圣庄严史诗感',
  },
  kousaki_rui: {
    traits: ['semi-impasto', 'luminous', 'dramatic'],
    works: ['《FGO》同人画集《CHALDEA GLAMOUR》'],
    bestFor: '端庄华美礼服、丝绸金属光泽与 FGO 主视觉级精致氛围',
  },
  xinzoruo: {
    traits: ['semi-impasto', 'dramatic'],
    works: ['《原神》高人气同人插画与漫画'],
    bestFor: '深邃暗系氛围、高对比魅惑光影与危险华丽的夜间情绪',
  },
  gweda: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《明日方舟》《NIKKE》同人', '《崩坏：星穹铁道》同人'],
    bestFor: '精致韩系半厚涂、玻璃般通透眼眸与柔亮珠光美少女',
  },
  eufoniuz: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《电锯人》《我推的孩子》同人'],
    bestFor: '平滑温润肤质、暖金柔光氛围与软萌娇甜私密特写',
  },
  'solar_(happymonk)': {
    traits: ['semi-impasto', 'vivid', 'luminous'],
    works: ['《FGO》同人（玛修/杨贵妃）', '《蔚蓝档案》同人'],
    bestFor: '光泽感鲜明肌肤、饱满艳丽色彩与极具张力的魅惑神情',
  },
  alllisso: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['游戏角色同人插画'],
    bestFor: '干净利落细线、通透明快色彩与自然清爽的游戏同人立绘',
  },
  mesilmen: {
    traits: ['semi-impasto', 'luminous'],
    works: ['成人向游戏角色同人'],
    bestFor: '柔润平滑肌理、温暖边缘逆光与亲密柔和的角色特写',
  },
  betanonbeet: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['《蔚蓝档案》《碧蓝幻想》同人', '《明日方舟：终末地》同人'],
    bestFor: '清澈干净线稿、和谐明朗配色与轻盈现代游戏角色画风',
  },

  // ── 明日方舟 / 巨人 / 我推 / 出包王女官方原画师 ─────────────────
  'namie-kun': {
    traits: ['watercolor', 'luminous'],
    works: ['《明日方舟》澄闪 / 水月 / 佩佩'],
    bestFor: '梦幻粉彩宝石色调、软糯柔和笔触与极富治愈感的萌系立绘',
  },
  ryuuzaki_ichi: {
    traits: ['semi-impasto', 'crisp-line'],
    works: ['《明日方舟》初雪 / 瑕光 / 白面鸮 / 塑心'],
    bestFor: '清雅冷银灰调、极精细剪裁服装细节与典雅克制的暗幻想立绘',
  },
  'sho_(sho_lwlw)': {
    traits: ['semi-impasto', 'luminous'],
    works: ['《明日方舟》忍冬 / 铃兰 / 苏苏洛'],
    bestFor: '细腻柔光布料层次、温润恬静气质与高雅童话感角色立绘',
  },
  'banban_(vvvviiiiiia)': {
    traits: ['semi-impasto', 'dramatic', 'crisp-line'],
    works: ['《明日方舟》伊内丝 / 娜仁图亚'],
    bestFor: '时尚大片剪影、冷暖戏剧强打光与高级摩登气质立绘',
  },
  norizc: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《明日方舟》缪尔赛思'],
    bestFor: '精灵自然水感、通透轻盈纱衣与清新阳光空气感',
  },
  'yuji_(fantasia)': {
    traits: ['cel', 'vivid', 'luminous'],
    works: ['《明日方舟》妮芙'],
    bestFor: '宝石般通透明快色彩、精巧幻想洋装与灵动阳光光斑',
  },
  'lm7_(op-center)': {
    traits: ['semi-impasto', 'crisp-line', 'dramatic'],
    works: ['《明日方舟》霍尔海雅 / 刻俄柏 / 安洁莉娜'],
    bestFor: '锐利高级剪影造型、微旧概念质感与帅气冷调设计感',
  },
  cenm0: {
    traits: ['cel', 'crisp-line', 'vivid'],
    works: ['《明日方舟》莱伊'],
    bestFor: '鲜明活力神态、丰富机能分层穿搭与干净利落的现代线条',
  },
  chuzenji: {
    traits: ['semi-impasto', 'crisp-line'],
    works: ['《明日方舟》鸿雪 / 歌蕾蒂娅'],
    bestFor: '极细优雅线条、沉静暮色氛围与内敛典雅的电影肖像感',
  },
  skade: {
    traits: ['semi-impasto', 'dramatic'],
    works: ['《明日方舟》早露 / 夜莺 / 幽灵鲨'],
    bestFor: '修长贵族优雅轮廓、冷蓝银灰薄雾与典雅忧郁厚涂质感',
  },
  wenquangua: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《明日方舟》仇白 / 若叶睦联动立绘'],
    bestFor: '珠光柔和过渡、清丽端庄神态与轻盈雅致的东方人物画风',
  },
  infukun: {
    traits: ['semi-impasto', 'dramatic', 'crisp-line'],
    works: ['《明日方舟》星熊 / 红'],
    bestFor: '利落硬朗建筑感剪影、醒目暗色撞色与飒爽气场角色立绘',
  },
  m9nokuro: {
    traits: ['semi-impasto', 'crisp-line'],
    works: ['《明日方舟》号角'],
    bestFor: '克制黑白灰配宝石点缀、严谨军装织物细节与沉稳质感',
  },
  starshadowmagician: {
    traits: ['semi-impasto', 'luminous'],
    works: ['《明日方舟》苇草 / 焰影苇草'],
    bestFor: '星尘流光粒子、蓝金华美飘逸衣袂与诗意浪漫的幻想立绘',
  },
  'five-fall': {
    traits: ['semi-impasto', 'vivid', 'crisp-line'],
    works: ['《明日方舟》Mon3tr / 石英'],
    bestFor: '干练鲜明平面剪影、自信张力线条与极具现代感的高光配色',
  },
  xiayehongming: {
    traits: ['impasto', 'dramatic'],
    works: ['《明日方舟》令 / 温蒂 / 琴柳'],
    bestFor: '色块拼接国风气韵、强烈冷暖明暗切割与洒脱写意古风大片',
  },
  huanxiang_heitu: {
    traits: ['impasto', 'luminous', 'vivid'],
    works: ['《明日方舟》夕 / 能天使', '《少女前线》'],
    bestFor: '瑰丽神魔东方幻想、金翠流光饰品与华美飘逸绸缎大片',
  },
  liduke: {
    traits: ['impasto', 'luminous'],
    works: ['《明日方舟》森蚺 / 波登可'],
    bestFor: '温润丝滑厚涂、低饱和高级暖灰调与温柔沉静的肖像质感',
  },
  alchemaniac: {
    traits: ['watercolor', 'dramatic'],
    works: ['《明日方舟》斯卡蒂'],
    bestFor: '深海幽蓝银白冷调、飘逸墨韵线条与静谧忧郁的海底水光',
  },
  asano_kyoji: {
    traits: ['cel', 'crisp-line', 'dramatic'],
    works: ['《进击的巨人》S1-S3 总作监', '《心理测量者》'],
    bestFor: '深黑重轮廓线条、凌厉眼神特写与极具速度感的霸权社动画大片',
  },
  isayama_hajime: {
    traits: ['crisp-line', 'dramatic'],
    works: ['《进击的巨人》原作漫画'],
    bestFor: '粗犷硬朗排线、沉重史诗光影与极富冲击力的坚毅情绪特写',
  },
  yokoyari_mengo: {
    traits: ['cel', 'luminous', 'vivid'],
    works: ['《【我推的孩子】》漫画作画', '《人渣的本愿》'],
    bestFor: '闪耀晶莹星星眼、玫红青蓝舞台华光与精致戏剧化情绪特写',
  },
  wei_at_w: {
    traits: ['semi-impasto', 'crisp-line', 'dramatic'],
    works: ['《明日方舟》主美（阿米娅/陈）', '《终末地》视觉监修'],
    bestFor: '冷冽未来机能美学、精准建筑线条与硬核科技感角色概念图',
  },
  yabuki_kentarou: {
    traits: ['cel', 'luminous', 'crisp-line'],
    works: ['《出包王女》', '《妖幻三重奏》', '《黑猫》'],
    bestFor: '极致清甜细腻线稿、水润通透肌理与柔美轻盈的日系美少女',
  },
})
