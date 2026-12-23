#!/usr/bin/env node
/**
 * Offline build script generating multilingual display maps for data/ without
 * modifying any canonical IDs, prompts, tags, or persisted user records.
 *
 * Usage:
 *   node scripts/maintenance/build-data-l10n.ts          # write data/l10n/display-{en,ja}.json
 *   node scripts/maintenance/build-data-l10n.ts --check  # verify generated files are up to date
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import franchiseEn from '../../src/i18n/en/franchiseCatalog.ts'
import franchiseJa from '../../src/i18n/ja/franchiseCatalog.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const DATA_DIR = path.join(ROOT, 'data')
const OUT_DIR = path.join(DATA_DIR, 'l10n')
const SOURCES_DIR = path.join(__dirname, 'l10n-sources')

const CHECK_ONLY = process.argv.includes('--check')

interface RawCharacter {
  id: string
  name?: string
  alias?: string[]
  identity?: Record<string, string | undefined>
  voice?: string
  voiceJa?: string
  bg_story?: string
  tags?: string[]
  personality?: string[]
  likes?: string[]
  traits?: string[]
  palette?: string[]
  weather?: string[]
}

interface RawPopularOutfit {
  id: string
  name: string
  category?: string
}

interface RawPopularCharacter {
  id: string
  displayName?: string
  originalName?: string
  franchise?: string
  outfits?: RawPopularOutfit[]
}

interface RawScene {
  id: string
  title?: string
  category?: string
}

interface RawBlueprint {
  id: string
  category?: string
  title?: string
  description?: string
  location?: string
}

interface DisplayPack {
  version: 1
  locale: 'en' | 'ja'
  franchises: Record<string, string>
  characters: Record<string, string>
  scenes: Record<string, string>
  sceneCategories: Record<string, string>
  tagCategories: Record<string, string>
}

interface TagL10nPack {
  version: 1
  locale: 'en' | 'ja'
  tags: Record<string, string>
}

interface OutfitL10nPack {
  version: 1
  locale: 'en' | 'ja'
  outfits: Record<string, string>
  byOutfitId: Record<string, string>
  categories: Record<string, string>
}

interface CharacterProfileL10n {
  identity?: Record<string, string>
  voice?: string
  tags?: string[]
  bg_story?: string
  personality?: string[]
  likes?: string[]
  traits?: string[]
  palette?: string[]
  weather?: string[]
}

interface ProfileL10nPack {
  version: 1
  locale: 'en' | 'ja'
  characters: Record<string, CharacterProfileL10n>
  coreScenes: Record<string, Record<string, string>>
  curation: {
    personaCoreReasons: Record<string, string>
    recommendationReasons: Record<string, string>
  }
}

interface BlueprintL10nPack {
  version: 1
  locale: 'en' | 'ja'
  blueprints: Record<string, { t: string; d: string; l?: string }>
}

interface StudioCatalogL10nPack {
  version: 1
  locale: 'en' | 'ja'
  artistStyles: {
    traitFilters: Record<string, string>
    traitLabels: Record<string, string>
    artists: Record<string, { name?: string; description?: string; masterpiece?: string; bestFor?: string }>
  }
  videoPrompts: {
    presetCategories: Record<string, string>
    slots: Record<string, { label?: string; options?: Record<string, string> }>
    sounds: Record<string, string>
    music: Record<string, string>
    presets: Record<string, { title?: string; summary?: string }>
  }
  setupModels: Record<string, { label?: string; purpose?: string }>
  loras: Record<string, { name?: string; description?: string; notes?: string }>
}

const HAS_HAN = /[\u4e00-\u9fff]/
const HAS_KANA = /[\u3040-\u30ff]/

const SCENE_CATEGORIES_EN: Record<string, string> = {
  '日常校园': 'Daily & Campus',
  '恋爱约会': 'Romance & Dates',
  '特工潜行': 'Stealth & Espionage',
  '亲密微醺': 'Intimate & Tipsy',
  '专属私密': 'Private Moments',
  '官方CG': 'Official CG',
  'MOSS精选': 'MOSS Picks',
  '艺术海报': 'Art Posters',
  '成人': 'Mature',
  '成人私密': 'Mature & Private',
  '成人单人': 'Mature Solo',
  '单人成人': 'Mature Solo',
  '私密内衣': 'Intimate Lingerie',
  '私密温存': 'Intimate Tenderness',
  '私密情欲': 'Intimate Passion',
  '私密写真': 'Intimate Portrait',
  '私密自持': 'Intimate Restraint',
  '私密探索': 'Intimate Exploration',
  '私享时刻': 'Private Moment',
  '深层欢愉': 'Deep Pleasure',
  '亲密时刻': 'Intimate Moment',
  '主控骑乘': 'Intimate Pose',
  '更衣事故': 'Wardrobe Moment',
  '水光湿身': 'Wet & Glossy',
  '夏日海滩': 'Summer Beach',
  '夏日度假': 'Summer Vacation',
  '海滨度假': 'Seaside Resort',
  '海滨假日': 'Seaside Holiday',
  '盛夏水色': 'Midsummer Water',
  '现代日常': 'Modern Daily',
  '日常生活': 'Daily Life',
  '校园日常': 'Campus Daily',
  '居家日常': 'Home Daily',
  '温馨日常': 'Cozy Daily',
  '相伴日常': 'Everyday Together',
  '日常相处': 'Daily Companionship',
  '日常陪伴': 'Daily Company',
  '日常约会': 'Casual Date',
  '日常羁绊': 'Daily Bond',
  '专属羁绊': 'Exclusive Bond',
  '街头约会': 'Street Date',
  '假日出行': 'Holiday Outing',
  '圣洁花嫁': 'Bridal Grace',
  '泰拉日常': 'Terra Daily',
  '泰拉都市': 'Terra City',
  '泰拉自然': 'Terra Nature',
  '泰拉古风': 'Terra Classic',
  '索拉里斯日常': 'Solaris Daily',
  '奇幻': 'Fantasy',
  '和风奇幻': 'Japanese Fantasy',
  '战斗': 'Combat',
  '冒险': 'Adventure',
  '日常': 'Daily',
  '唯美': 'Aesthetic',
}

const SCENE_CATEGORIES_JA: Record<string, string> = {
  '日常校园': '日常・学園',
  '恋爱约会': '恋愛・デート',
  '特工潜行': '潜入・スパイ',
  '亲密微醺': '親密・ほろ酔い',
  '专属私密': 'プライベート',
  '官方CG': '公式CG',
  'MOSS精选': 'MOSS厳選',
  '艺术海报': 'アートポスター',
  '成人': 'アダルト',
  '成人私密': 'アダルト・親密',
  '成人单人': 'アダルト・ソロ',
  '单人成人': 'アダルト・ソロ',
  '私密内衣': 'ランジェリー',
  '私密温存': '甘いひととき',
  '私密情欲': '情熱の夜',
  '私密写真': 'プライベート写真',
  '私密自持': '秘めた想い',
  '私密探索': '親密な探究',
  '私享时刻': '特別なひととき',
  '深层欢愉': '深い余韻',
  '亲密时刻': '親密な時間',
  '主控骑乘': '親密ポーズ',
  '更衣事故': '着替えハプニング',
  '水光湿身': '濡れ艶シーン',
  '夏日海滩': '夏のビーチ',
  '夏日度假': 'サマーリゾート',
  '海滨度假': '海辺のリゾート',
  '海滨假日': '海辺の休日',
  '盛夏水色': '真夏の水辺',
  '现代日常': '現代日常',
  '日常生活': '日常生活',
  '校园日常': '学園の日常',
  '居家日常': 'おうち時間',
  '温馨日常': '穏やかな日常',
  '相伴日常': '寄り添う日常',
  '日常相处': 'いつもの時間',
  '日常陪伴': 'そばにいる日常',
  '日常约会': '普段のデート',
  '日常羁绊': '日常の絆',
  '专属羁绊': '特別な絆',
  '街头约会': '街角デート',
  '假日出行': '休日のお出かけ',
  '圣洁花嫁': '純白の花嫁',
  '泰拉日常': 'テラの日常',
  '泰拉都市': 'テラ都市',
  '泰拉自然': 'テラの自然',
  '泰拉古风': 'テラ古風',
  '索拉里斯日常': 'ソラリスの日常',
  '奇幻': 'ファンタジー',
  '和风奇幻': '和風ファンタジー',
  '战斗': 'バトル',
  '冒险': '冒険',
  '日常': '日常',
  '唯美': '耽美・幻想',
}

const TAG_CATEGORIES_EN: Record<string, string> = {
  Character: 'Character',
  Clothing: 'Clothing',
  Action: 'Action & Pose',
  Emotion: 'Expression',
  Scene: 'Scene',
  Lighting: 'Lighting',
  Appearance: 'Appearance',
  Camera: 'Camera',
  Style: 'Style',
  Body: 'Body',
  Mature: 'Mature',
  'Official Outfit': 'Official Outfit',
}

const TAG_CATEGORIES_JA: Record<string, string> = {
  Character: 'キャラクター',
  Clothing: '衣装',
  Action: 'ポーズ・動作',
  Emotion: '表情',
  Scene: '背景・場所',
  Lighting: 'ライティング',
  Appearance: '外見',
  Camera: 'カメラ・構図',
  Style: '画風',
  Body: '体型',
  Mature: 'アダルト',
  'Official Outfit': '公式衣装',
}

const CORE_SCENES_EN: Record<string, string> = {
  sc001: 'After-School Notes by the Window',
  sc002: 'A Backward Glance on the Sakura Slope',
  sc003: 'A Rooftop Secret Just for You',
  sc004: 'Afternoon Encounter Between Tall Bookshelves',
  sc005: 'Navy Yukata Glance Under Summer Fireworks',
  sc006: 'Handmade Gift Box Beneath Christmas Eve Lights',
  sc007: 'Clear Umbrella & Answer in the Rain',
  sc008: 'Bookmark in a Shower of Ginkgo Leaves',
  sc009: 'Turpentine & Lavender Paint in the Afternoon Studio',
  sc010: 'Old Book Pages on the Taisho Seaside Train',
  sc011: 'First Morning Sunbeam in the Lecture Hall',
  sc013: 'Sakura Petals Falling Into Her Palm',
  sc014: 'Goldfish Bag in Summer Festival Lantern Light',
  sc015: 'Developing Negatives Under Darkroom Red Light',
  sc016: 'Covert Disc Swap on a Rainy Castle Terrace',
  sc017: 'Chambering a Round After Lights Out in the Safehouse',
  sc018: 'Canned Hot Coffee Under Convenience Store Eaves',
  sc019: 'Zipper Help on the Gym Storage Mat',
  sc020: 'Back Clasp Behind the Velvet Fitting Curtain',
  sc021: 'Leaning Close in the Snowy Bamboo Hot Spring',
  sc022: 'Rain-Soaked Striped Shirt in the Entryway',
  sc023: 'Steady Hand Under the Afternoon Greenhouse Glass',
  sc025: 'Whale Shark Overhead in the Blue Aquarium Tunnel',
  sc026: 'White Socks Beneath the Winter Kotatsu',
  sc027: 'Unarming by the Safehouse Fireplace Rug',
  sc028: 'Adjusting Formal Wear in the Candlelit Hall',
  sc029: 'Over-the-Shoulder Gaze at the Steamy Vanity Mirror',
  sc030: 'Gothic Unlacing by the Moonlit Manor Window',
  sc031: 'Ripples on Warm Stone Steps in the Snowy Bath',
  sc032: 'Window-Light Whispers on the Night Sleeper Train',
  sc033: 'A Birthday Surprise Waiting Behind the Front Door',
  sc034: 'Linen Apron at the Closed Bakery Counter',
  sc035: 'Siphon Pour-Over at the Closing Roastery Bar',
  sc036: 'Curator Pause Before the Minimalist Gallery Wall',
  sc037: 'Sharing Earbuds on the Sunset Coastal Train',
  sc038: 'Lights-Out Signal Behind Safehouse Blinds',
  sc039: 'Hidden Note Beneath the Jazz Lounge Velvet Glass',
  sc040: 'Turning the Tables with a Necktie in Command',
  sc041: 'Emergency Bandaging in the Rainy Overpass Backseat',
  sc042: 'Stealth Zip Against the Skyscraper Server Glass',
  sc043: 'Azure Ripples by the Summer Night Poolside',
  sc044: 'Dark Backless Knit by the Safehouse Hearth',
  sc045: 'Folding Fan & Slipped Qipao in a Vintage Booth',
  sc046: 'Plum Wine Warmth on a Rainy Wooden Veranda',
  sc047: 'Tables Turned in the Safehouse Interrogation Chair',
  sc048: 'Unzipping Leather in the Rainy Garage Backseat',
  sc049: 'Tiptoe Tug Amid Sakura Petals on Stone Steps',
  sc050: 'Joined Hands in the Darkened Theater Before Credits',
  sc051: 'Barista Apron at the Closed Marble Counter',
  sc052: 'Crimson Gown in the Velvet Lounge Booth',
  sc053: 'Wet Hair Against the Steamy Cypress Bath Wall',
  sc054: 'Moonlit Honesty by the Penthouse Rain Window',
  sc055: 'Half-Slipped Maid Dress Before the Tri-Fold Mirror',
  sc056: 'Crossover Dessert Afternoon at Cafe Stella',
  sc057: 'Shared Headphones on the Dusk Seaside Rooftop',
  sc058: 'Back-to-Back Watch in Twin Trench Coats',
  sc059: 'Shared Slipped Yukata in the Snowy Hot Spring',
  sc060: 'Twin Robes by the Fireplace After Extraction',
  sc067: 'Third Outfit Choice Before the Date Mirror',
  sc069: 'Half a Step Closer Under a Shared Rain Umbrella',
  sc070: 'Golden Silhouette by the Evening Floor Window',
  sc073: 'Snow-Viewing Evening Tea on the Ryokan Engawa',
  sc080: 'Holding Down Her Hat in the Midsummer Sea Breeze',
  sc085: 'A Confession Borrowed Through a Cat Cafe Window',
  sc105: 'Candlelit Witch Behind the Locked Clubroom Door',
  sc142: 'Floating Frying Pan Mishap in the Morning Kitchen',
  sc215: 'A Small Courage Between Moonlit Book Pages',
  sc256: 'Hot Cocoa Saved for You at the Rainy Closing Bar',
  sc260: 'A Request with Clasped Hands by the Window',
  sc261: 'Blue Pajamas in the Pink Bedroom',
  sc262: 'Bouquet & Gift Box Before the Starlit Stage',
  sc263: 'Witch Gunpoint Amid a Sea of Stars',
  sc264: 'An Uncontrolled Moment in the Sunset Library',
  sc266: 'Morning Confession on a Golden Pillow',
  sc267: 'Witch Glance Across the Clubroom Wooden Desk',
  sc268: 'Morning Gaze in Mint Sleepwear',
  sc272: 'A Quiet Reminder in a Pink Knit Sweater',
  sc273: 'Backward Glance in Red & Gold Qipao by the Wooden Door',
  sc274: 'A Quiet Gaze Waking Beside the Pillow',
  sc275: 'Cupping Soft Light Before the Cafe Wooden Shelves',
  sc277: 'Purple Lace & Black Stockings at the Backstage Mirror',
  sc279: 'A Hushed Whisper on the Wooden Floor',
  sc282: 'Warm Candlelight Silence After Black Lace Slips',
  sc284: 'Loosened Suspender Skirt Beside the Red Sofa',
  sc285: 'Low-Angle Maid Skirt Between Storage Racks',
  sc286: 'Rain-Soaked Black Lace Shirt in the Entryway',
  sc307: 'Dusk Triptych: After School to Moonlit Night',
  sc308: 'Sabbat of the Witch Theatrical Poster',
  sc309: 'Cafe Stella Rainy Night Chalkboard Sign',
  sc310: 'Agent Triptych: Infiltration · Signal · Extraction',
  sc311: 'Autumn/Winter Fashion Dual-Heroine Cover',
  sc312: 'Classified Darkroom: Dual Intel Standoff',
  sc313: 'Color Splash · Crimson Sakura Kimono Concept Poster',
  sc314: 'Pastel Strokes · Starlight in Palm Picture-Book Poster',
  sc315: 'Ink & Neon · Feather-Melt Kimono Concept Poster',
  sc316: 'Dark Wash Watercolor · Amber Glow Picture-Book Poster',
}

const CORE_SCENES_JA: Record<string, string> = {
  sc001: '放課後、窓際の講義ノート',
  sc002: '桜坂で振り返る約束',
  sc003: 'あなただけに打ち明ける屋上の秘密',
  sc004: '高い書棚のあいだの午後の偶然',
  sc005: '夏祭りの花火と紺浴衣の振り返り',
  sc006: '聖夜のイルミネーションと手作りギフト',
  sc007: '雨音の中のビニール傘と返事',
  sc008: 'イチョウ吹雪で拾うしおり',
  sc009: '午後のアトリエ、テレピン油と薄紫の絵の具',
  sc010: '大正海辺電車と古い本頁',
  sc011: '大学階段教室に差し込む一番目の朝陽',
  sc013: '桜並木で掌に落ちた花びら',
  sc014: '夏祭りの提灯と金魚すくいの水袋',
  sc015: '暗室の赤い光で現像するフィルム',
  sc016: '雨夜の古城テラスでの極秘ディスク交換',
  sc017: '隠れ家の消灯後、静かな装填',
  sc018: 'コンビニの軒先で分け合うホット缶コーヒー',
  sc019: '体育倉庫のマットで頼まれたファスナー',
  sc020: '試着室の緑のカーテン越しに留めるホック',
  sc021: '雪夜の竹林温泉、湯気に寄り添う肩',
  sc022: '豪雨の玄関、濡れ透けたストライプシャツ',
  sc023: '午後の温室ガラス天井、支え合う肩',
  sc025: 'ジンベエザメが頭上を泳ぐ青いトンネル',
  sc026: '冬夜のこたつで触れる白い靴下',
  sc027: '隠れ家の暖炉ラグで武装を解く瞬間',
  sc028: 'キャンドルの広間で整えるドレスと礼装',
  sc029: '湯気の洗面鏡越しに振り返る視線',
  sc030: '月夜の洋館ステンドグラスとゴシックの紐解き',
  sc031: '雪見露天の暖かい石段と揺れる水面',
  sc032: '夜行寝台列車の窓光とささやき',
  sc033: '玄関の扉の向こうに隠しきれない誕生日サプライズ',
  sc034: '閉店後のベーカリーカウンターとリネンエプロン',
  sc035: '閉店後の焙煎バーで淹れるサイフォン珈琲',
  sc036: 'ミニマル美術館の白壁前で立ち止まるひととき',
  sc037: '夕焼けの海辺電車で分け合うイヤホン',
  sc038: '隠れ家のブラインド越しに送る消灯暗号',
  sc039: 'ジャズラウンジのグラス底に忍ばせた密書',
  sc040: '司令室の冷徹なスーツとネクタイの逆転劇',
  sc041: '豪雨の高架下、後部座席での応急手当',
  sc042: '高層ビルサーバールームの潜入ジッパー',
  sc043: '夏夜のプールサイドに揺れる碧い水光',
  sc044: '隠れ家の暖炉前、黒い背中開きニット',
  sc045: 'レトロ個室、はだけたチャイナと扇子の誘い',
  sc046: '雨夜の縁側、肩落ち浴衣と梅酒の余韻',
  sc047: '隠れ家暗室の尋問椅子で入れ替わる主導権',
  sc048: '豪雨の地下駐車場、後部座席で解くレザージャケット',
  sc049: '桜吹雪の石段で背伸びして引く袖',
  sc050: 'エンドロール前、暗い映画館で重なる手のひら',
  sc051: '閉店後の大理石カウンターとバリスタエプロン',
  sc052: 'ベルベット個室の深紅ドレスと艶めく仕草',
  sc053: '湯気満ちる檜風呂、濡れ髪を壁に預けて',
  sc054: '雨夜の最上階ホテル、月光に素直になる瞬間',
  sc055: '更衣室の三面鏡前で半ば脱ぎかけたメイド服',
  sc056: '喫茶ステラのクロスオーバースイーツ午後',
  sc057: '黄昏の海辺屋上で分け合うヘッドホン',
  sc058: '隠れ家暗室、双トレンチコートの背中合わせ警戒',
  sc059: '雪夜温泉のふたりきり肩落ち浴衣',
  sc060: '撤収後の隠れ家、暖炉前のペアローブ',
  sc067: 'デートの姿見前で迷う三着目の服',
  sc069: '雨夜の相合傘、半歩だけ近づく距離',
  sc070: '夕暮れの大きな窓辺に浮かぶ金色のシルエット',
  sc073: '温泉旅館の縁側で味わう雪見の夜茶',
  sc080: '真夏の防波堤、海風に帽子を押さえて',
  sc085: '猫カフェの窓際で猫に託した「好き」',
  sc105: '鍵を掛けた部室とキャンドルの魔女',
  sc142: '朝のキッチンで起きた宙に浮くフライパン事件',
  sc215: '月明かりのページに記した小さな勇気',
  sc256: '雨夜の閉店バーに残してくれたホットココア',
  sc260: '窓辺で両手を重ねたお願い',
  sc261: 'ピンクの寝室と青いパジャマ',
  sc262: '星灯りのステージ前、花束とギフトボックス',
  sc263: '星海の中で構える魔女の銃口',
  sc264: '夕焼けの図書室で抑えきれなくなった瞬間',
  sc266: '金色の枕の上、朝陽の中の告白',
  sc267: '部室の木机越しに振り返る魔女',
  sc268: 'ミント色のルームウェアと朝の眼差し',
  sc272: 'ピンクニット越しの小さな忠告',
  sc273: '赤金チャイナで木扉の前に振り返る',
  sc274: '枕元で目覚めた静かな眼差し',
  sc275: 'カフェの木棚前でそっと掬う微光',
  sc277: '楽屋鏡前の紫刺繍レースと黒ストッキング',
  sc279: '木床の上でそっと唇に当てた静かな合図',
  sc282: '黒レースが滑り落ちた後の暖かな蝋燭の静寂',
  sc284: '赤いソファのそばで緩めたサスペンダースカート',
  sc285: '物置棚の間から見上げるメイドスカートの裾',
  sc286: '豪雨の玄関、濡れ透けた黒レースシャツ',
  sc307: '黄昏の三幕：放課後から月夜まで',
  sc308: 'サノバウィッチ 劇場版ポスター',
  sc309: '喫茶ステラ 雨夜のチョークボード看板',
  sc310: 'エージェント三幕：潜入・暗号・撤収',
  sc311: '秋冬ファッション特刊 ダブルヒロイン表紙',
  sc312: '暗室機密ファイル：二人の情報対峙',
  sc313: 'スプラッシュ彩色・緋桜着物コンセプトポスター',
  sc314: 'パステル筆致・掌の星芒 絵本ポスター',
  sc315: '墨彩ネオン・溶羽着物コンセプトポスター',
  sc316: '濃淡水彩・琥珀微光 絵本ポスター',
}

function titleCaseId(id: string): string {
  return id
    .split('_')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T
}

function readSource<T>(name: string): T {
  return readJson<T>(path.join(SOURCES_DIR, name))
}

function buildJisX0208Set(): Set<string> {
  const dec = new TextDecoder('shift_jis')
  const jis = new Set<string>(['瑝', '魈'])
  for (let b1 = 0x81; b1 <= 0xef; b1++) {
    if (b1 > 0x9f && b1 < 0xe0) continue
    for (let b2 = 0x40; b2 <= 0xfc; b2++) {
      if (b2 === 0x7f) continue
      const ch = dec.decode(new Uint8Array([b1, b2]))
      if (ch.length === 1) jis.add(ch)
    }
  }
  return jis
}

function walkStrings(obj: unknown, prefix: string, cb: (keyPath: string, value: string) => void): void {
  if (typeof obj === 'string') {
    cb(prefix, obj)
  } else if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) walkStrings(obj[i], `${prefix}[${i}]`, cb)
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) walkStrings(v, prefix ? `${prefix}.${k}` : k, cb)
  }
}

function buildAllPacks() {
  const chars = readJson<RawCharacter[]>(path.join(DATA_DIR, 'characters.json'))
  const pop = readJson<{ characters: RawPopularCharacter[] }>(path.join(DATA_DIR, 'popular-characters.json')).characters
  const scenes = readJson<RawScene[]>(path.join(DATA_DIR, 'scenes.json'))
  const blueprintsRaw = readJson<{ blueprints: RawBlueprint[] }>(path.join(DATA_DIR, 'scene-blueprints.json')).blueprints
  const tagsDict = readJson<{ meanings?: Record<string, string> }>(path.join(DATA_DIR, 'tags-dictionary.json'))
  const tagsList = readJson<Array<{ tag?: string; key?: string }>>(path.join(DATA_DIR, 'tags.json'))
  const curation = readJson<{ personaCoreReasons?: Record<string, string>; recommendationReasons?: Record<string, string> }>(path.join(DATA_DIR, 'curation.json'))
  const lorasRaw = readJson<Array<{ id: string }>>(path.join(DATA_DIR, 'loras.json'))

  const categoriesSrc = readSource<{ en: { sceneCategories: Record<string, string>; outfitCategories: Record<string, string> }; ja: { sceneCategories: Record<string, string>; outfitCategories: Record<string, string> } }>('categories.json')
  const tagsEnSrc = readSource<Record<string, string>>('tags-en.json')
  const tagsJaSrc = readSource<Record<string, string>>('tags-ja.json')
  const outfitsEnSrc = readSource<Record<string, string>>('outfits-en.json')
  const outfitsJaSrc = readSource<Record<string, string>>('outfits-ja.json')
  const charStoriesEn = readSource<Record<string, { voice?: string; bg_story?: string }>>('char-stories-en.json')
  const charStoriesJa = readSource<Record<string, { voice?: string; bg_story?: string }>>('char-stories-ja.json')
  const charTermsEn = readSource<Record<string, string>>('char-terms-en.json')
  const charTermsJa = readSource<Record<string, string>>('char-terms-ja.json')
  const coreScenesEn = readSource<{ coreScenes: Record<string, Record<string, string>>; personaCoreReasons: Record<string, string>; recommendationReasons: Record<string, string> }>('core-scenes-en.json')
  const coreScenesJa = readSource<{ coreScenes: Record<string, Record<string, string>>; personaCoreReasons: Record<string, string>; recommendationReasons: Record<string, string> }>('core-scenes-ja.json')
  const blueprintsEnSrc = readSource<Record<string, { t: string; d: string; l?: string }>>('blueprints-en.json')
  const blueprintsJaSrc = readSource<Record<string, { t: string; d: string; l?: string }>>('blueprints-ja.json')
  const artistsEn = readSource<StudioCatalogL10nPack['artistStyles']>('artists-en.json')
  const artistsJa = readSource<StudioCatalogL10nPack['artistStyles']>('artists-ja.json')
  const videoModelsEn = readSource<{ videoPrompts: StudioCatalogL10nPack['videoPrompts']; setupModels: StudioCatalogL10nPack['setupModels']; loras: StudioCatalogL10nPack['loras'] }>('video-models-en.json')
  const videoModelsJa = readSource<{ videoPrompts: StudioCatalogL10nPack['videoPrompts']; setupModels: StudioCatalogL10nPack['setupModels']; loras: StudioCatalogL10nPack['loras'] }>('video-models-ja.json')

  const popById = new Map<string, RawPopularCharacter>()
  for (const c of pop) popById.set(c.id, c)

  const charEn: Record<string, string> = {}
  const charJa: Record<string, string> = {}

  const JA_CHAR_OVERRIDES: Record<string, string> = {
    sylphiette: 'シルフィエット',
    yuigahama_yui: '由比ヶ浜結衣',
    jeanne_alter: 'ジャンヌ・ダルク〔オルタ〕',
    matou_sakura: '間桐桜',
    yor_forger: 'ヨル・フォージャー',
    reze_chainsaw: 'レゼ',
    fern_frieren: 'フェルン',
    saint_cecilia: 'セシリア',
    chen_qianyu: 'チェン・チェンユー',
    firefly_hsr: 'ホタル',
  }
  const EN_CHAR_OVERRIDES: Record<string, string> = {
    sparkle_hsr: 'Sparkle',
    firefly_hsr: 'Firefly',
    reze_chainsaw: 'Reze',
    fern_frieren: 'Fern',
    saint_cecilia: 'Saint Cecilia',
  }

  const extractLatinName = (raw?: string): string | undefined => {
    if (!raw) return undefined
    const paren = raw.match(/\(([A-Za-z0-9 .,'/\-\[\]]+)\)\s*$/)
    if (paren && paren[1]) return paren[1].trim()
    if (!HAS_HAN.test(raw) && !HAS_KANA.test(raw)) return raw.trim()
    return undefined
  }

  const jisSet = buildJisX0208Set()
  const isAllJis = (s: string): boolean => {
    const ms = s.match(/[\u4e00-\u9fff]/g)
    return !ms || ms.every(ch => jisSet.has(ch))
  }

  for (const c of chars) {
    const p = popById.get(c.id)
    const aliases = Array.isArray(c.alias) ? c.alias : []
    const latinAlias = aliases.find(a => a && !HAS_HAN.test(a) && !HAS_KANA.test(a))
    const enName = EN_CHAR_OVERRIDES[c.id] || extractLatinName(p?.originalName) || latinAlias || titleCaseId(c.id)
    charEn[c.id] = enName

    const kanaAlias = aliases.find(a => a && HAS_KANA.test(a) && isAllJis(a))
    const origStripped = p?.originalName ? p.originalName.replace(/\s*\([A-Za-z0-9 .,'/\-\[\]]+\)\s*$/, '').trim() : undefined
    const origJa = origStripped && (HAS_KANA.test(origStripped) || HAS_HAN.test(origStripped)) && isAllJis(origStripped) ? origStripped : undefined
    const distinctHanAlias = aliases.find(a => a && HAS_HAN.test(a) && a !== c.name && isAllJis(a))
    charJa[c.id] = JA_CHAR_OVERRIDES[c.id] || kanaAlias || origJa || distinctHanAlias || enName
  }

  for (const p of pop) {
    if (!charEn[p.id]) charEn[p.id] = EN_CHAR_OVERRIDES[p.id] || extractLatinName(p.originalName) || titleCaseId(p.id)
    if (!charJa[p.id]) charJa[p.id] = JA_CHAR_OVERRIDES[p.id] || (p.originalName && isAllJis(p.originalName) ? p.originalName : charEn[p.id])
  }

  const scenesEn: Record<string, string> = {}
  const scenesJa: Record<string, string> = {}
  for (const s of scenes) {
    scenesEn[s.id] = CORE_SCENES_EN[s.id] || s.title || s.id
    scenesJa[s.id] = CORE_SCENES_JA[s.id] || s.title || s.id
  }

  const unwrap = (mod: unknown): Record<string, string> => {
    if (mod && typeof mod === 'object' && 'default' in mod) {
      const inner = (mod as { default?: unknown }).default
      if (inner && typeof inner === 'object') return inner as Record<string, string>
    }
    return mod as Record<string, string>
  }

  // 1. display-{en,ja}.json
  const displayEn: DisplayPack = {
    version: 1,
    locale: 'en',
    franchises: { ...unwrap(franchiseEn) },
    characters: charEn,
    scenes: scenesEn,
    sceneCategories: { ...categoriesSrc.en.sceneCategories, ...SCENE_CATEGORIES_EN },
    tagCategories: TAG_CATEGORIES_EN,
  }
  const displayJa: DisplayPack = {
    version: 1,
    locale: 'ja',
    franchises: { ...unwrap(franchiseJa) },
    characters: charJa,
    scenes: scenesJa,
    sceneCategories: { ...categoriesSrc.ja.sceneCategories, ...SCENE_CATEGORIES_JA },
    tagCategories: TAG_CATEGORIES_JA,
  }

  // 2. tags-{en,ja}.json
  const tagsEn: TagL10nPack = { version: 1, locale: 'en', tags: tagsEnSrc }
  const tagsJa: TagL10nPack = { version: 1, locale: 'ja', tags: tagsJaSrc }

  // 3. outfits-{en,ja}.json
  const buildOutfitPack = (locale: 'en' | 'ja', nameMap: Record<string, string>, catMap: Record<string, string>): OutfitL10nPack => {
    const outfits: Record<string, string> = {}
    const byOutfitId: Record<string, string> = {}
    for (const c of pop) {
      for (const o of c.outfits || []) {
        const localized = nameMap[o.name]
        if (!localized) {
          throw new Error(`[data-l10n] Missing ${locale} outfit translation for ${c.id}:${o.id} (${o.name})`)
        }
        outfits[`${c.id}:${o.id}`] = localized
        if (!byOutfitId[o.id]) byOutfitId[o.id] = localized
      }
    }
    return { version: 1, locale, outfits, byOutfitId, categories: catMap }
  }
  const outfitsEn = buildOutfitPack('en', outfitsEnSrc, categoriesSrc.en.outfitCategories)
  const outfitsJa = buildOutfitPack('ja', outfitsJaSrc, categoriesSrc.ja.outfitCategories)

  // 4. profiles-{en,ja}.json
  const IDENTITY_FIELDS = ['role', 'age', 'occupation', 'faction', 'school', 'region', 'race'] as const
  const ARRAY_FIELDS = ['tags', 'personality', 'likes', 'traits', 'palette', 'weather'] as const
  const buildProfilePack = (
    locale: 'en' | 'ja',
    stories: Record<string, { voice?: string; bg_story?: string }>,
    terms: Record<string, string>,
    core: { coreScenes: Record<string, Record<string, string>>; personaCoreReasons: Record<string, string>; recommendationReasons: Record<string, string> },
  ): ProfileL10nPack => {
    const characters: Record<string, CharacterProfileL10n> = {}
    for (const c of chars) {
      const entry: CharacterProfileL10n = {}
      const st = stories[c.id]
      if (st?.voice) entry.voice = st.voice
      if (st?.bg_story) entry.bg_story = st.bg_story
      if (c.identity && typeof c.identity === 'object') {
        const idOut: Record<string, string> = {}
        for (const f of IDENTITY_FIELDS) {
          const raw = c.identity[f]
          if (raw && typeof raw === 'string' && raw.trim()) {
            const text = raw.trim()
            const tr = terms[text]
            if (tr) {
              idOut[f] = tr
            } else if (!HAS_HAN.test(text)) {
              idOut[f] = text
            } else {
              throw new Error(`[data-l10n] Missing ${locale} char term for ${c.id}.identity.${f}: ${raw}`)
            }
          }
        }
        if (Object.keys(idOut).length > 0) entry.identity = idOut
      }
      for (const f of ARRAY_FIELDS) {
        const arr = c[f] as Array<string | { label?: string }> | undefined
        if (Array.isArray(arr) && arr.length > 0) {
          let hasTranslated = false
          const mapped = arr.map((raw) => {
            const text = typeof raw === 'string' ? raw.trim() : (raw?.label || '').trim()
            if (!text) return ''
            const tr = terms[text]
            if (tr) {
              hasTranslated = true
              return tr
            }
            if (!HAS_HAN.test(text)) return text
            throw new Error(`[data-l10n] Missing ${locale} char term for ${c.id}.${f}: ${text}`)
          })
          if (hasTranslated) entry[f] = mapped
        }
      }
      characters[c.id] = entry
    }
    return {
      version: 1,
      locale,
      characters,
      coreScenes: core.coreScenes,
      curation: {
        personaCoreReasons: core.personaCoreReasons,
        recommendationReasons: core.recommendationReasons,
      },
    }
  }
  const profilesEn = buildProfilePack('en', charStoriesEn, charTermsEn, coreScenesEn)
  const profilesJa = buildProfilePack('ja', charStoriesJa, charTermsJa, coreScenesJa)

  // 5. blueprints-{en,ja}.json
  const blueprintsEn: BlueprintL10nPack = { version: 1, locale: 'en', blueprints: blueprintsEnSrc }
  const blueprintsJa: BlueprintL10nPack = { version: 1, locale: 'ja', blueprints: blueprintsJaSrc }

  // 6. studio-{en,ja}.json
  const studioEn: StudioCatalogL10nPack = {
    version: 1,
    locale: 'en',
    artistStyles: artistsEn,
    videoPrompts: videoModelsEn.videoPrompts,
    setupModels: videoModelsEn.setupModels,
    loras: videoModelsEn.loras,
  }
  const studioJa: StudioCatalogL10nPack = {
    version: 1,
    locale: 'ja',
    artistStyles: artistsJa,
    videoPrompts: videoModelsJa.videoPrompts,
    setupModels: videoModelsJa.setupModels,
    loras: videoModelsJa.loras,
  }

  return {
    canonical: { chars, pop, scenes, blueprintsRaw, tagsDict, tagsList, curation, lorasRaw },
    packs: {
      display: { en: displayEn, ja: displayJa },
      tags: { en: tagsEn, ja: tagsJa },
      outfits: { en: outfitsEn, ja: outfitsJa },
      profiles: { en: profilesEn, ja: profilesJa },
      blueprints: { en: blueprintsEn, ja: blueprintsJa },
      studio: { en: studioEn, ja: studioJa },
    },
  }
}

function validateAllPacks(result: ReturnType<typeof buildAllPacks>): string[] {
  const errors: string[] = []
  const { canonical, packs } = result
  const jis = buildJisX0208Set()
  const hanGlobal = /[\u4e00-\u9fff]/g

  // 1. Canonical coverage checks
  const allSceneCats = new Set<string>()
  for (const s of canonical.scenes) if (s.category) allSceneCats.add(s.category)
  for (const bp of canonical.blueprintsRaw) if (bp.category) allSceneCats.add(bp.category)
  for (const cat of allSceneCats) {
    if (!packs.display.en.sceneCategories[cat]) errors.push(`display-en missing sceneCategory: ${cat}`)
    if (!packs.display.ja.sceneCategories[cat]) errors.push(`display-ja missing sceneCategory: ${cat}`)
  }

  const allTags = new Set<string>(Object.keys(canonical.tagsDict.meanings || {}))
  for (const t of canonical.tagsList) {
    const key = t.tag || t.key
    if (key) allTags.add(key)
  }
  for (const tag of allTags) {
    if (!packs.tags.en.tags[tag]) errors.push(`tags-en missing tag: ${tag}`)
    if (!packs.tags.ja.tags[tag]) errors.push(`tags-ja missing tag: ${tag}`)
  }

  for (const c of canonical.pop) {
    for (const o of c.outfits || []) {
      const k = `${c.id}:${o.id}`
      if (!packs.outfits.en.outfits[k]) errors.push(`outfits-en missing outfit: ${k}`)
      if (!packs.outfits.ja.outfits[k]) errors.push(`outfits-ja missing outfit: ${k}`)
      if (o.category && !packs.outfits.en.categories[o.category]) errors.push(`outfits-en missing category: ${o.category}`)
      if (o.category && !packs.outfits.ja.categories[o.category]) errors.push(`outfits-ja missing category: ${o.category}`)
    }
  }

  for (const c of canonical.chars) {
    if (!packs.profiles.en.characters[c.id]) errors.push(`profiles-en missing character: ${c.id}`)
    if (!packs.profiles.ja.characters[c.id]) errors.push(`profiles-ja missing character: ${c.id}`)
  }
  for (const s of canonical.scenes) {
    if (!packs.profiles.en.coreScenes[s.id]) errors.push(`profiles-en missing coreScene: ${s.id}`)
    if (!packs.profiles.ja.coreScenes[s.id]) errors.push(`profiles-ja missing coreScene: ${s.id}`)
  }
  for (const id of Object.keys(canonical.curation.personaCoreReasons || {})) {
    if (!packs.profiles.en.curation.personaCoreReasons[id]) errors.push(`profiles-en missing personaCoreReason: ${id}`)
    if (!packs.profiles.ja.curation.personaCoreReasons[id]) errors.push(`profiles-ja missing personaCoreReason: ${id}`)
  }
  for (const id of Object.keys(canonical.curation.recommendationReasons || {})) {
    if (!packs.profiles.en.curation.recommendationReasons[id]) errors.push(`profiles-en missing recommendationReason: ${id}`)
    if (!packs.profiles.ja.curation.recommendationReasons[id]) errors.push(`profiles-ja missing recommendationReason: ${id}`)
  }

  for (const bp of canonical.blueprintsRaw) {
    if (!packs.blueprints.en.blueprints[bp.id]?.t) errors.push(`blueprints-en missing title: ${bp.id}`)
    if (!packs.blueprints.ja.blueprints[bp.id]?.t) errors.push(`blueprints-ja missing title: ${bp.id}`)
    if (!packs.blueprints.en.blueprints[bp.id]?.d) errors.push(`blueprints-en missing desc: ${bp.id}`)
    if (!packs.blueprints.ja.blueprints[bp.id]?.d) errors.push(`blueprints-ja missing desc: ${bp.id}`)
  }

  for (const lora of canonical.lorasRaw) {
    if (!packs.studio.en.loras[lora.id]) errors.push(`studio-en missing lora: ${lora.id}`)
    if (!packs.studio.ja.loras[lora.id]) errors.push(`studio-ja missing lora: ${lora.id}`)
  }

  // 2. EN/JA key parity + zero Han in EN + zero non-JIS-X-0208 simplified-Chinese leaks in JA
  const domainNames = Object.keys(packs) as Array<keyof typeof packs>
  for (const domain of domainNames) {
    const enObj = packs[domain].en
    const jaObj = packs[domain].ja
    walkStrings(enObj, `${domain}-en`, (kp, val) => {
      if (HAS_HAN.test(val)) errors.push(`Han char in EN ${kp}: ${val.slice(0, 60)}`)
    })
    walkStrings(jaObj, `${domain}-ja`, (kp, val) => {
      const ms = val.match(hanGlobal)
      if (!ms) return
      const bad = [...new Set(ms.filter(ch => !jis.has(ch)))]
      if (bad.length > 0) errors.push(`Non-JIS kanji [${bad.join('')}] in JA ${kp}: ${val.slice(0, 60)}`)
    })
  }

  return errors
}

const result = buildAllPacks()
const { packs } = result
const targets: Array<{ file: string; content: string }> = [
  { file: path.join(OUT_DIR, 'display-en.json'), content: JSON.stringify(packs.display.en, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'display-ja.json'), content: JSON.stringify(packs.display.ja, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'tags-en.json'), content: JSON.stringify(packs.tags.en, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'tags-ja.json'), content: JSON.stringify(packs.tags.ja, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'outfits-en.json'), content: JSON.stringify(packs.outfits.en, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'outfits-ja.json'), content: JSON.stringify(packs.outfits.ja, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'profiles-en.json'), content: JSON.stringify(packs.profiles.en, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'profiles-ja.json'), content: JSON.stringify(packs.profiles.ja, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'blueprints-en.json'), content: JSON.stringify(packs.blueprints.en) + '\n' },
  { file: path.join(OUT_DIR, 'blueprints-ja.json'), content: JSON.stringify(packs.blueprints.ja) + '\n' },
  { file: path.join(OUT_DIR, 'studio-en.json'), content: JSON.stringify(packs.studio.en, null, 2) + '\n' },
  { file: path.join(OUT_DIR, 'studio-ja.json'), content: JSON.stringify(packs.studio.ja, null, 2) + '\n' },
]

const validationErrors = validateAllPacks(result)
if (validationErrors.length > 0) {
  console.error(`[data-l10n] Validation failed with ${validationErrors.length} error(s):`)
  for (const err of validationErrors.slice(0, 30)) console.error(`  - ${err}`)
  process.exit(1)
}

if (CHECK_ONLY) {
  let stale = false
  for (const { file, content } of targets) {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) {
      console.error(`[data-l10n] Out of date: ${path.relative(ROOT, file)}`)
      stale = true
    }
  }
  if (stale) {
    console.error('Run `npm run data-l10n:build` to regenerate data/l10n packs.')
    process.exit(1)
  }
  console.log(
    `[data-l10n] Verified all 12 packs: ${Object.keys(packs.display.en.franchises).length} franchises, ` +
    `${Object.keys(packs.display.en.characters).length} characters, ` +
    `${Object.keys(packs.display.en.scenes).length} scenes, ` +
    `${Object.keys(packs.display.en.sceneCategories).length} scene categories, ` +
    `${Object.keys(packs.tags.en.tags).length} tags, ` +
    `${Object.keys(packs.outfits.en.outfits).length} outfits (${Object.keys(packs.outfits.en.categories).length} cats), ` +
    `${Object.keys(packs.blueprints.en.blueprints).length} blueprints.`,
  )
} else {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  for (const { file, content } of targets) {
    fs.writeFileSync(file, content, 'utf8')
  }
  console.log(
    `[data-l10n] Generated all 12 packs in data/l10n/: ${Object.keys(packs.display.en.franchises).length} franchises, ` +
    `${Object.keys(packs.display.en.characters).length} characters, ` +
    `${Object.keys(packs.display.en.scenes).length} scenes, ` +
    `${Object.keys(packs.display.en.sceneCategories).length} scene categories, ` +
    `${Object.keys(packs.tags.en.tags).length} tags, ` +
    `${Object.keys(packs.outfits.en.outfits).length} outfits (${Object.keys(packs.outfits.en.categories).length} cats), ` +
    `${Object.keys(packs.blueprints.en.blueprints).length} blueprints.`,
  )
}
