<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <img src="assets/logo-light.svg" width="196" alt="HUIYU · 绘遇">
  </picture>
</p>

<h1 align="center">好きなキャラクターを、あなたの物語へ描こう。</h1>

<p align="center">
  <strong>HUIYU（绘遇）</strong>は、Windows 向けの Python 不要ネイティブ AI キャラクター制作スタジオです。<br>
  キャラクター資料から一幕を描き起こし、セリフに挿絵を添え、静止画をそのままショート動画へ——すべてローカルで完結します。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-1b1f2a?style=flat-square" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20Rust%20%C2%B7%20Vue%203-262230?style=flat-square" alt="Tauri 2 · Rust · Vue 3">
  <img src="https://img.shields.io/badge/Runtime-Zero--Python%20Native-3a2835?style=flat-square&color=c46d86" alt="Python 不要ネイティブ推論">
  <img src="https://img.shields.io/badge/%E5%AF%BE%E5%BF%9C%E8%A8%80%E8%AA%9E-%E4%B8%AD%E6%96%87%20%C2%B7%20EN%20%C2%B7%20%E6%97%A5%E6%9C%AC%E8%AA%9E-1f2a38?style=flat-square" alt="中国語・英語・日本語の3言語完全対応">
  <img src="https://img.shields.io/badge/License-MIT%20%2F%20AGPL--3.0-1b1f2a?style=flat-square" alt="ライセンス MIT / AGPL-3.0">
</p>

<p align="center">
  <strong><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">Windows 版をダウンロード</a></strong> &nbsp;·&nbsp;
  <a href="#3つのビジュアルテーマをワンクリックで">テーマ</a> &nbsp;·&nbsp;
  <a href="#スタジオツアー">画面プレビュー</a> &nbsp;·&nbsp;
  <a href="#クイックスタート">クイックスタート</a> &nbsp;·&nbsp;
  <a href="#対応モデルとハードウェア">モデルと環境</a> &nbsp;·&nbsp;
  <a href="docs/INDEX.md">ドキュメント</a> &nbsp;·&nbsp;
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <a href="README_zh.md">中文</a>
</p>

<br>

<p align="center">
  <a href="docs/images/software-preview/drawing-studio.jpg">
    <img src="docs/images/software-preview/drawing-studio.jpg" alt="HUIYU イラスト制作スタジオ — キャラクター選択、シーン参照キャンバス、ネイティブ Anima パラメータ" width="100%">
  </a>
</p>

---

## なぜ HUIYU なのか

一般的な画像生成ツールは生のプロンプトやノードグラフから始まり、キャラクターチャットアプリはカードとテキスト会話にとどまります。**HUIYU はその両方をひとつのローカルアトリエに統合**し、UI・オフライン辞書・ネイティブトレイ・インストーラーまで**日本語・英語・中国語の 3 言語に完全対応**。同じお気に入りのキャラクターたちがイラスト、Live2D 会話、絵コンテ動画のあいだを自然に行き来できます。

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>キャラクターから描き始める</strong><br>
      <sub>主役・衣装・シーンカードを選ぶだけで、選択中のイラスト生成エンジン向けにプロンプトを自動コンパイル。ベースモデル、画風、サンプリングも自在に調整できます。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>過去作の構図だけを借りる</strong><br>
      <sub>以前の構図が気に入って、別の主役で描き直したいときは、履歴から<strong>再利用する項目を選ぶ → カメラと構図</strong>を選択。現在のキャラクターやモデルはそのまま保たれます。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>ひとことのセリフに挿絵を添える</strong><br>
      <sub>キャラクタールームの返答からその場のワンシーンをすぐイラスト化。Live2D の佇まい、感情豊かな日本語音声、表情連動ポートレートで物語が動き出します。</sub>
    </td>
  </tr>
</table>

---

## 3つのビジュアルテーマをワンクリックで

気分に合わせて画面の雰囲気をいつでも切り替えられます。WebGL2 屈折と 120Hz スプリングモーションを備えた洗練の **Liquid Glass**、大胆な網点とコマ割りの **Indie Manga**、そして内蔵 GPU でも滑らかに 60 FPS で動くゼロブラー手描き **Terraria ピクセル冒険** を収録しています。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/home.jpg">
        <picture>
          <source media="(prefers-color-scheme: light)" srcset="docs/images/software-preview/theme-atelier-light.jpg">
          <img src="docs/images/software-preview/home.jpg" alt="Atelier リキッドグラス テーマのホーム画面" width="100%">
        </picture>
      </a>
      <br><strong>Atelier · リキッドグラス</strong> &nbsp;<sub>柔らかな環境光と半透明ガラス</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-manga-dark.jpg">
        <picture>
          <source media="(prefers-color-scheme: light)" srcset="docs/images/software-preview/theme-manga-light.jpg">
          <img src="docs/images/software-preview/theme-manga-dark.jpg" alt="インディーコミック テーマのホーム画面" width="100%">
        </picture>
      </a>
      <br><strong>Manga · インディーコミック</strong> &nbsp;<sub>エッジの効いたコマ割りと網点表現</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-pixel-day.jpg">
        <img src="docs/images/software-preview/theme-pixel-day.jpg" alt="ピクセル冒険 昼間の羊皮紙モード" width="100%">
      </a>
      <br><strong>ピクセル冒険 · 昼間の羊皮紙</strong> &nbsp;<sub>ゼロブラー手描きピクセルキャンプ（ライト）</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-pixel-night.jpg">
        <img src="docs/images/software-preview/theme-pixel-night.jpg" alt="ピクセル冒険 焚き火の夜モード" width="100%">
      </a>
      <br><strong>ピクセル冒険 · 焚き火の夜</strong> &nbsp;<sub>ゼロブラー手描きピクセルキャンプ（ダーク）</sub>
    </td>
  </tr>
</table>

---

## スタジオツアー

> 雨の夜の再会を思い浮かべてみてください：**「終電が走り去った。ホームの端で、誰かが傘を差して待っていた。」**  
> 一枚の挿絵から始めても、キャラクターの次のひとことから始めても構いません。各プレビューはクリックで原寸表示できます。

### <img src="docs/images/icons/character.svg" width="20" alt=""> &nbsp;01 · 配役とシーン選び

作品の本棚から **319 人以上のキャラクター**を眺め、キャラクター資料で立ち絵や背景設定を確認しながら、**横構図・縦構図バランス設計＆MOSS 空間アンカー対応の 3,880 件のシーン設計図**から心惹かれる構図を選べます。シーンモードはバランスの良い画角とパラメータを自動提案し、エキスパートモードでは画風、カスタム Anima モデル／LoRA 管理（アーキテクチャ自動判定）、プロンプト編集、マスクによる部分的な衣装チェンジまで解放されます。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-profile.jpg"><img src="docs/images/software-preview/character-profile.jpg" alt="キャラクター資料：立ち絵、設定、ワンクリック制作入口" width="100%"></a>
      <br><strong>キャラクター資料</strong> &nbsp;<sub>立ち絵・プロフィール・ワンクリック配役</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-inspiration.jpg"><img src="docs/images/software-preview/character-inspiration.jpg" alt="シーンのアイデア：キャラクターとテーマで絞り込めるシーンカード" width="100%"></a>
      <br><strong>シーンのアイデア</strong> &nbsp;<sub>厳選された構図と雰囲気カード</sub>
    </td>
  </tr>
</table>

その他の画面：[作品本棚](docs/images/software-preview/character-library.jpg) · [参考画集](docs/images/software-preview/reference-album.jpg)

### <img src="docs/images/icons/chat.svg" width="20" alt=""> &nbsp;02 · ひとことのセリフからショート動画へ

**「この電車に乗るって、わかってたよ。」** Live2D キャラクタールームでその返答に挿絵をつけ、保存したフレームをそのまま絵コンテ作業台へ送れます。アスペクト比を揃え、前のカットの終了フレームを次のカットへつないで、ローカルで MP4 として書き出せます。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-room.jpg"><img src="docs/images/software-preview/character-room.jpg" alt="キャラクタールーム：Live2D 立ち絵と会話画面" width="100%"></a>
      <br><strong>キャラクタールーム</strong> &nbsp;<sub>Live2D・感情音声・シーン挿絵</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/video-studio.jpg"><img src="docs/images/software-preview/video-studio.jpg" alt="ショート動画スタジオ：絵コンテ操作とモニター" width="100%"></a>
      <br><strong>ショート動画</strong> &nbsp;<sub>ネイティブ MiniMax H3 / Wan 絵コンテ制作</sub>
    </td>
  </tr>
</table>

長編のインタラクティブ小説には[酒場ワークベンチ（Tavern Workbench）](docs/guides/tavern-workbench.md)を用意しており、Tavern V2 カード（JSON / PNG）、ワールド設定書、ペルソナ切替、ローリング要約に対応します。さらにデスクトップコンパニオンでは、枠なし Live2D ペットとステルス回避対応の Rust ネイティブ画面認識も利用できます。

### <img src="docs/images/icons/gallery.svg" width="20" alt=""> &nbsp;03 · 今夜の一枚を、次の幕のレシピに

「作品」でキャラクターやアルバムごとに整理・検索し、選択した作品を**一括 ZIP ダウンロード**でまとめて書き出せます。3D ギャラリービューアで原画とレシピを細部まで確認でき、同じ駅の夜明けを描き直したくなったら保存済みレシピを読み込んでライティングだけを調整し、**レシピ比較**で差分を確認できます——レシピの読み込みだけで誤って生成が走ることはありません。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/my-works.jpg"><img src="docs/images/software-preview/my-works.jpg" alt="作品ギャラリー：検索と絞り込み機能" width="100%"></a>
      <br><strong>作品</strong> &nbsp;<sub>キャラクターやアルバムごとに整理・検索</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/artwork-viewer.jpg"><img src="docs/images/software-preview/artwork-viewer.jpg" alt="3D 作品ビューアと保存済みレシピ詳細" width="100%"></a>
      <br><strong>3D 作品ビューア</strong> &nbsp;<sub>細部確認とレシピの再利用</sub>
    </td>
  </tr>
</table>

---

## クイックスタート

**デスクトップ版の利用に Node.js・Rust・Python は不要です。** 約 **41 MiB** まで軽量化された Windows インストーラーは**日本語・英語・中国語**にそのまま対応し、キャラクターのサムネイルとネイティブ推論エンジンを同梱しています。モデル重みや高解像度素材はコントロールパネルから必要なものだけ取得でき、ローカル作品や取得済みパックは完全オフラインで閲覧可能です。

1. **HUIYU をインストール** — [Windows リリースページ](https://github.com/starplatium1129-stack/huiyu/releases/latest)から `_x64-full-setup.exe` をダウンロードしてインストールします（`0.1.0+` を導入済みの方はアプリ内自動更新または `_x64-upgrade-setup.exe` を利用できます）。
2. **生成環境を準備** — [初回セットアップガイド](docs/guides/minimal-first-run.md)に沿って AI ワークスペースを選び、ネイティブ Anima Base v1.0 パックを準備します。[LAN 内の別 PC の HUIYU](docs/guides/independent-inference.md#在另一台绘遇上使用原生绘图)や既存の ComfyUI サーバーへ接続することもできます。
3. **最初の一枚を描く** — **シーンのアイデア**を開いて好きなカードを選び、**このシーンを描く**をクリックして生成します。完成した画像とレシピは自動で**作品**に保存されます。

<details>
<summary><strong>コントロールパネル · 高解像度立ち絵・音声パック・オフライン導入について</strong></summary>

<br>

最初の Anima 画像生成にキャラクター LoRA は必須ではありません。高解像度立ち絵（`portraits`）、シーン見本（`showcase`）、キャラクター音声パックはいつでも**コントロールパネル → リソースと素材**から追加取得でき、[オフライン ZIP のインポート](docs/guides/offline-resources.md)にも対応しています。コントロールパネルはランタイム検査、チェックサム検証、中断ダウンロードの再開を自動で行います。

[![コントロールパネル：ネイティブランタイム状態と追加モジュール管理](docs/images/software-preview/control-panel.jpg)](docs/images/software-preview/control-panel.jpg)

</details>

<details>
<summary><strong>AI コーディングアシスタントにセットアップを任せる（ネイティブ CLI + MCP）</strong></summary>

<br>

Antigravity、Claude Code、Codex CLI、Cursor などに以下のプロンプトをそのまま貼り付けてください：

> `https://raw.githubusercontent.com/starplatium1129-stack/huiyu/main/AGENT_INSTALL.md` に従って GPU とディスク空き容量を確認し、HUIYU のインストール先と推奨モデルパックを提案してください。インストール前にダウンロード容量を提示して承認を待ち、MCP の設定は別途確認してください。

安全チェックリストと承認ステップの詳細は [AGENT_INSTALL.md](AGENT_INSTALL.md) を参照してください。

</details>

---

## 対応モデルとハードウェア

VRAM が限られたノート PC でも、薄型端末側でキャラクターや構図を組み立て、描画だけを LAN 内の別 PC の HUIYU に任せられます。ローカル推論を始める前に[VRAM・モデルガイド](docs/guides/setup-and-models.md)と[独立推論ガイド](docs/guides/independent-inference.md)もあわせてご覧ください。

| 領域 | 対応エンジン・機能 |
| :--- | :--- |
| **イラスト生成** | **Anima**（Python 不要ネイティブ CUDA、カスタムモデル／LoRA 管理、複数 LoRA ホットスワップ、統合 VRAM 回収）、**Krea 2**、**Qwen-Image 2.1**、**MOSS** |
| **ショート動画・絵コンテ** | **MiniMax H3**（ネイティブ）、**Wan 2.2**（5B / 14B）、**HunyuanVideo 1.5**、**LTX-2.3 / 2.5**、**Kandinsky 6**、**Wan-Animate-2**、**LongCat** |
| **会話・音声合成** | **llama.cpp（GGUF）**、**Ollama**、OpenAI 互換 API · ネイティブ **Irodori-TTS**（Python 不要 Vulkan 加速・感情豊かな日本語音声）、**VoxCPM2**（ネイティブ CUDA）、**GPT-SoVITS** |
| **画像ツール** | ローカル **PixAI** 画像解析タグ抽出、**MangaScreen** 網点・線画抽出、**Remacri** / **UltraSharp** 超解像拡大 |

<details>
<summary><strong>Anima ベースモデル・キャラクター LoRA の詳細</strong></summary>

<br>

- **Anima ベースモデル：** Base 1.0、Aesthetic 1.1、Yume 1.0、MiaoMiao 1.2、MiaoMiao Harem 1.6、2.9B に加え、重みヘッダから互換性を自動判定するカスタム Anima モデル／LoRA 登録に対応。
- **キャラクター LoRA：** 作者学習済みの綾地寧々・四季ナツメ向け Anima v21 LoRA、およびエンドフィールド（Endfield）キャラクターコレクションに対応。
- **旧モデルについて：** SD / WAI での新規生成は終了していますが、過去のタスクや作品は引き続き閲覧できます。

</details>

---

## ソースからのビルド・実行

Windows でソースからビルドするには **Node.js ≥ 22.18**、**npm**、および **Rust MSVC** ツールチェーンが必要です：

```powershell
git clone https://github.com/starplatium1129-stack/huiyu.git
cd huiyu
npm ci
npm run build
npm run start:run
```

開発モードやトラブルシューティングは[起動とトラブルシューティング](STARTUP.md)を参照してください。メンテナンス用ワークフロー一覧は `npm run wf -- --help` で確認できます。

<details>
<summary><strong>リポジトリ構成と CLI / MCP 自動化</strong></summary>

<br>

- `src/` — Vue 3 スタジオ、プロンプトコンパイラ、テーマシステム、プラットフォームアダプター（Web モードは IndexedDB を使用）。
- `desktop-tauri/` — Tauri 2 デスクトップホスト、トレイ常駐、ネイティブ Live2D デスクトップコンパニオン、Windows インストーラー。
- `runtime-rs/` — Rust ゲートウェイ、永続タスクキュー、SQLite カタログ＆ワークスペース、ネイティブ推論・音声オーケストレーション。
- `types/`、`tools/`、`scripts/` — 共有コントラクト、ネイティブ C++/CUDA ランナー、オプション拡張アダプター、ビルド・保守スクリプト。

ランタイムは `content/catalog.sqlite` からキャラクター・衣装・シーン・設計図を読み込み、`data/catalog/` に明示エクスポートしたスナップショットを保存します。  
[Muse とローカルエージェント](docs/guides/remote-and-muse.md)では、依存ゼロのネイティブ CLI・MCP サーバー・QQ / WeChat ブリッジを通じてカタログ検索、イラスト生成、動画レンダリング、音声合成を自動化できます。

</details>

---

## プロジェクトとライセンス

HUIYU は個人制作および友人との共有を目的とした非商用ホビープロジェクトであり、各アニメ・ゲーム作品の権利元とは一切関係ありません。

- HUIYU オリジナルのソースコードは [MIT ライセンス](LICENSE)の下で公開されています。
- Rust ランタイムは [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e) をリンクしているため、結合されたランタイム全体には [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt) が適用されます。再配布時は対応ソースコードの提供および[ライセンス表記](assets/licenses/rustxng-NOTICE.txt)の保持が必要です。
- モデル、キャラクター、Live2D、参照画像などのサードパーティ資産はそれぞれの原ライセンスに従います。

<p align="center">
  <a href="docs/INDEX.md">ドキュメント一覧</a> &nbsp;·&nbsp;
  <a href="docs/releases/v0.2.1.md">v0.2.1 リリースノート</a> &nbsp;·&nbsp;
  <a href="https://github.com/starplatium1129-stack/huiyu/releases">リリース一覧</a> &nbsp;·&nbsp;
  <a href="https://github.com/starplatium1129-stack/huiyu/issues">不具合報告・要望</a>
</p>
