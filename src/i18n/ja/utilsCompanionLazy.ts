import type { UtilsCompanionLazyMessageKey } from '../utilsCompanionLazy.ts'

export default {
  screenNotCapturedRetry: "画面をキャプチャできませんでした。再試行してください。",
  screenImageInvalidRetry: "有効な画面画像を受け取れませんでした。再試行してください。",
  screenImageUnreadableRetry: "スクリーンショットを読み込めませんでした。撮影し直してください。",
  browserNoScreenShare: "このブラウザーは画面共有に非対応です。デスクトップアプリまたは対応ブラウザーをご利用ください。",
  noScreenFrameAcquired: "画面を取得できませんでした。",
  screenUnavailableRestore: "画面が利用できません。共有ウィンドウを復元して再試行してください。",
  screenReadFailedRetry: "画面を読み取れませんでした。再試行してください。",
  sendFrameConfirmTitle: "このフレームを送信しますか？",
  sendFrameConfirmMessage: "共有を停止しました。撮影したこの1フレームのみを {origin} に送信して認識します。個人情報が含まれる場合があります。",
  sendFrameConfirmBtn: "このフレームを送信",
  sendFrameCancelBtn: "送信しない",
  clipboardImageReadFailed: "画像を読み込めませんでした。コピーし直して再試行してください。",
  localCompanionsHttpError: "ローカルキャラクター一覧 HTTP {status}",
  localCompanionsInvalidFormat: "ローカルキャラクター一覧の形式が無効です",
  museConnTailscale: "HUIYU の Tailscale アドレスとポートを使用",
  museConnRemoteToken: "HUIYU のリモート描画アドレスと X-Token を使用",
  museInstHeader: "{connection}し、独立した HUIYU デスクトップ受信ループを構築します。",
  museInstStep1: "1. GET {inbox}?wait=25（HTTP タイムアウト 40秒以上）を継続し、空の受信箱は即座に再接続（inboxWaitSeconds がない場合は2秒待機）、失敗時は Retry-After に従って待機します。",
  museInstStep2: "2. conversationId・キャラクター設定・messages に基づいて返信を作成し、expiresAt までに POST {reply} へ {\"requestKey\":\"受信番号\",\"text\":\"キャラクター返信\"} を送信します。",
  museInstStep3: "3. ユーザーが描画を求め drawingAllowed が true の場合は、返信に drawing（リモートバッチの ids または items を指定、requestKey は省略）を添付します。テキストが先に表示され、HUIYU がバッチ描画を実行します。各 requestKey への返信は1回限りとし、再試行時は同じ番号と本文を再利用してください。",
} as const satisfies Readonly<Record<UtilsCompanionLazyMessageKey, string>>
