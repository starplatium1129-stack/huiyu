; Trilingual NSIS LangString table for HUIYU installer & uninstaller (zh-CN / en / ja).
; Included by game-ui.nsh after MUI language macros are registered by Tauri.

LangString GameModeInstall ${LANG_SIMPCHINESE} "安装"
LangString GameModeInstall ${LANG_ENGLISH} "Setup"
LangString GameModeInstall ${LANG_JAPANESE} "インストール"

LangString GameModeUninstall ${LANG_SIMPCHINESE} "卸载"
LangString GameModeUninstall ${LANG_ENGLISH} "Uninstall"
LangString GameModeUninstall ${LANG_JAPANESE} "アンインストール"

LangString GameBrandTitle ${LANG_SIMPCHINESE} "绘遇 HUIYU"
LangString GameBrandTitle ${LANG_ENGLISH} "HUIYU Studio"
LangString GameBrandTitle ${LANG_JAPANESE} "HUIYU スタジオ"

LangString GameStepWelcome ${LANG_SIMPCHINESE} "欢迎  /  安装位置  /  安装  /  完成"
LangString GameStepWelcome ${LANG_ENGLISH} "Welcome  /  Location  /  Install  /  Finish"
LangString GameStepWelcome ${LANG_JAPANESE} "ようこそ  /  インストール先  /  インストール  /  完了"

LangString GameWelcomeHeadline ${LANG_SIMPCHINESE} "让故事，在此相遇。"
LangString GameWelcomeHeadline ${LANG_ENGLISH} "Where stories meet."
LangString GameWelcomeHeadline ${LANG_JAPANESE} "物語が、ここで出会う。"

LangString GameWelcomeBody ${LANG_SIMPCHINESE} "为角色、灵感与创作，准备一个专属空间。$\r$\n接下来选择安装位置，即可开始。"
LangString GameWelcomeBody ${LANG_ENGLISH} "A dedicated studio for your characters, ideas, and creations.$\r$\nChoose an installation folder next to get started."
LangString GameWelcomeBody ${LANG_JAPANESE} "キャラクター、ひらめき、創作のための専用空間を用意します。$\r$\n次にインストール先を選んで開始してください。"

LangString GameWelcomeNote ${LANG_SIMPCHINESE} "个人内容会保留；资源助手随程序交付。$\r$\n安装前请保存并从托盘菜单完全退出绘遇。"
LangString GameWelcomeNote ${LANG_ENGLISH} "Your personal data is preserved; Resource Installer is included.$\r$\nPlease save your work and fully quit HUIYU from the system tray first."
LangString GameWelcomeNote ${LANG_JAPANESE} "個人データは保持され、リソースインストーラーも同梱されます。$\r$\n作業を保存し、トレイメニューから HUIYU を完全に終了してから進めてください。"

LangString GameBtnStartSetup ${LANG_SIMPCHINESE} "开始设置(&N)"
LangString GameBtnStartSetup ${LANG_ENGLISH} "Get Started(&N)"
LangString GameBtnStartSetup ${LANG_JAPANESE} "セットアップ開始(&N)"

LangString GameStepDirectory ${LANG_SIMPCHINESE} "01  安装位置  /  02  安装  /  03  完成"
LangString GameStepDirectory ${LANG_ENGLISH} "01  Location  /  02  Install  /  03  Finish"
LangString GameStepDirectory ${LANG_JAPANESE} "01  場所  /  02  インストール  /  03  完了"

LangString GameDirHeadline ${LANG_SIMPCHINESE} "选择安装位置"
LangString GameDirHeadline ${LANG_ENGLISH} "Choose Install Location"
LangString GameDirHeadline ${LANG_JAPANESE} "インストール先を選択"

LangString GameDirBody ${LANG_SIMPCHINESE} "应用程序将安装到以下文件夹。"
LangString GameDirBody ${LANG_ENGLISH} "HUIYU will be installed into the following folder."
LangString GameDirBody ${LANG_JAPANESE} "アプリケーションは次のフォルダにインストールされます。"

LangString GameBtnBrowse ${LANG_SIMPCHINESE} "浏览…"
LangString GameBtnBrowse ${LANG_ENGLISH} "Browse..."
LangString GameBtnBrowse ${LANG_JAPANESE} "参照…"

LangString GameSpacePrefix ${LANG_SIMPCHINESE} "所需空间约 "
LangString GameSpacePrefix ${LANG_ENGLISH} "Required space: approx. "
LangString GameSpacePrefix ${LANG_JAPANESE} "必要容量: 約 "

LangString GameDirNote ${LANG_SIMPCHINESE} "重新安装会保留个人内容。$\r$\n安装需要 Windows 管理员授权。"
LangString GameDirNote ${LANG_ENGLISH} "Reinstalling preserves your personal content.$\r$\nWindows Administrator privileges are required."
LangString GameDirNote ${LANG_JAPANESE} "再インストールしても個人データは保持されます。$\r$\nインストールには Windows 管理者権限が必要です。"

LangString GameBtnInstall ${LANG_SIMPCHINESE} "安装绘遇(&I)"
LangString GameBtnInstall ${LANG_ENGLISH} "Install HUIYU(&I)"
LangString GameBtnInstall ${LANG_JAPANESE} "インストール(&I)"

LangString GameBrowseTitle ${LANG_SIMPCHINESE} "选择绘遇的安装位置"
LangString GameBrowseTitle ${LANG_ENGLISH} "Choose HUIYU Installation Folder"
LangString GameBrowseTitle ${LANG_JAPANESE} "HUIYU のインストール先フォルダを選択"

LangString GameErrRelativePath ${LANG_SIMPCHINESE} "请输入完整的安装路径，例如 D:\Apps\HUIYU。"
LangString GameErrRelativePath ${LANG_ENGLISH} "Please enter a full installation path, e.g. D:\Apps\HUIYU."
LangString GameErrRelativePath ${LANG_JAPANESE} "完全なインストールパスを入力してください（例: D:\Apps\HUIYU）。"

LangString GameErrDedicatedFolder ${LANG_SIMPCHINESE} "请选择专门的应用文件夹，例如 D:\Apps\HUIYU。"
LangString GameErrDedicatedFolder ${LANG_ENGLISH} "Please choose a dedicated application folder, e.g. D:\Apps\HUIYU."
LangString GameErrDedicatedFolder ${LANG_JAPANESE} "専用のアプリケーションフォルダを選択してください（例: D:\Apps\HUIYU）。"

LangString GameStepFinish ${LANG_SIMPCHINESE} "03  完成  /  已安装绘遇"
LangString GameStepFinish ${LANG_ENGLISH} "03  Finish  /  HUIYU Installed"
LangString GameStepFinish ${LANG_JAPANESE} "03  完了  /  インストール完了"

LangString GameFinishHeadline ${LANG_SIMPCHINESE} "绘遇已就绪"
LangString GameFinishHeadline ${LANG_ENGLISH} "HUIYU Is Ready"
LangString GameFinishHeadline ${LANG_JAPANESE} "HUIYU の準備が整いました"

LangString GameFinishBody ${LANG_SIMPCHINESE} "安装完成，个人内容已保留。$\r$\n资源助手随程序交付：双击安装目录 Tools 中的 Install-OfflineResources.cmd。"
LangString GameFinishBody ${LANG_ENGLISH} "Installation complete; personal content is preserved.$\r$\nResource Installer is included in Tools\Install-OfflineResources.cmd."
LangString GameFinishBody ${LANG_JAPANESE} "インストールが完了しました。個人データは保持されています。$\r$\nリソースインストーラーは Tools\Install-OfflineResources.cmd から起動できます。"

LangString GameChkDesktopShortcut ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString GameChkDesktopShortcut ${LANG_ENGLISH} "Create Desktop Shortcut"
LangString GameChkDesktopShortcut ${LANG_JAPANESE} "デスクトップにショートカットを作成"

LangString GameChkLaunchNow ${LANG_SIMPCHINESE} "完成后打开绘遇"
LangString GameChkLaunchNow ${LANG_ENGLISH} "Launch HUIYU when finished"
LangString GameChkLaunchNow ${LANG_JAPANESE} "完了後に HUIYU を起動"

LangString GameBtnFinish ${LANG_SIMPCHINESE} "完成(&F)"
LangString GameBtnFinish ${LANG_ENGLISH} "Finish(&F)"
LangString GameBtnFinish ${LANG_JAPANESE} "完了(&F)"

LangString GameErrStillRunning ${LANG_SIMPCHINESE} "绘遇或资源任务仍在运行，或无法确认程序已退出。请先保存工作，从托盘菜单完全退出绘遇，断开正在使用的绘遇 MCP，等待命令行和资源任务结束后重试。程序和个人内容尚未替换。"
LangString GameErrStillRunning ${LANG_ENGLISH} "HUIYU or a resource task is still running, or shutdown could not be verified. Save your work, fully quit HUIYU from the system tray, disconnect any active HUIYU MCP session, wait for CLI/resource tasks to finish, and retry. Nothing has been modified."
LangString GameErrStillRunning ${LANG_JAPANESE} "HUIYU またはリソース処理が実行中か、終了を確認できませんでした。作業を保存し、トレイメニューから完全に終了して MCP や CLI 処理の完了を待ってから再試行してください。プログラムと個人データは変更されていません。"

LangString GameErrLegacyLocation ${LANG_SIMPCHINESE} "无法确认旧版安装位置。请先保存工作并完全退出绘遇，再从 Windows 设置中卸载旧版；默认保留应用数据，然后重新安装。"
LangString GameErrLegacyLocation ${LANG_ENGLISH} "Unable to determine the previous installation folder. Save your work, fully quit HUIYU, uninstall the previous version from Windows Settings (app data is kept by default), then reinstall."
LangString GameErrLegacyLocation ${LANG_JAPANESE} "旧バージョンのインストール先を確認できませんでした。作業を保存して HUIYU を完全に終了し、Windows の設定から旧バージョンをアンインストール（データは既定で保持）してから再インストールしてください。"

LangString GameStepUninstConfirm ${LANG_SIMPCHINESE} "01  确认卸载  /  02  卸载  /  03  完成"
LangString GameStepUninstConfirm ${LANG_ENGLISH} "01  Confirm  /  02  Uninstall  /  03  Finish"
LangString GameStepUninstConfirm ${LANG_JAPANESE} "01  確認  /  02  削除  /  03  完了"

LangString GameUninstHeadline ${LANG_SIMPCHINESE} "卸载绘遇"
LangString GameUninstHeadline ${LANG_ENGLISH} "Uninstall HUIYU"
LangString GameUninstHeadline ${LANG_JAPANESE} "HUIYU をアンインストール"

LangString GameUninstBody ${LANG_SIMPCHINESE} "将移除应用程序与快捷方式。$\r$\n默认保留作品、个人设置与已导入资源。"
LangString GameUninstBody ${LANG_ENGLISH} "Removes the application and shortcuts.$\r$\nYour artworks, personal settings, and imported resources are kept by default."
LangString GameUninstBody ${LANG_JAPANESE} "アプリケーションとショートカットを削除します。$\r$\n作品、設定、インポート済みリソースは既定で保持されます。"

LangString GameUninstLocationLabel ${LANG_SIMPCHINESE} "应用位置"
LangString GameUninstLocationLabel ${LANG_ENGLISH} "Installation Folder"
LangString GameUninstLocationLabel ${LANG_JAPANESE} "インストール先"

LangString GameUninstChkData ${LANG_SIMPCHINESE} "清理运行卸载器的账户数据（可选）"
LangString GameUninstChkData ${LANG_ENGLISH} "Remove app data for the current Windows account (optional)"
LangString GameUninstChkData ${LANG_JAPANESE} "実行中アカウントのアプリデータも削除する（任意）"

LangString GameUninstDataHint ${LANG_SIMPCHINESE} "包括应用数据目录内的作品、设置和资源。$\r$\n勾选后需要再次确认；保留数据请勿勾选。"
LangString GameUninstDataHint ${LANG_ENGLISH} "Includes artworks, settings, and resources inside the app data folder.$\r$\nRequires a second confirmation; leave unchecked to keep your data."
LangString GameUninstDataHint ${LANG_JAPANESE} "アプリデータ内の作品・設定・リソースが含まれます。$\r$\nチェック時は再確認が必要です。データを残す場合は未選択のままにしてください。"

LangString GameBtnUninstall ${LANG_SIMPCHINESE} "卸载绘遇(&U)"
LangString GameBtnUninstall ${LANG_ENGLISH} "Uninstall HUIYU(&U)"
LangString GameBtnUninstall ${LANG_JAPANESE} "アンインストール(&U)"

LangString GameUninstConfirmMsg1 ${LANG_SIMPCHINESE} "确定清理运行卸载器的 Windows 账户数据吗？使用其他管理员账户授权时，以下路径属于该管理员。$\r$\n$\r$\n将清理以下目录及其中的作品、设置和资源："
LangString GameUninstConfirmMsg1 ${LANG_ENGLISH} "Delete app data for the Windows account running this uninstaller? If elevated with another admin account, these paths belong to that account.$\r$\n$\r$\nThe following folders and their artworks, settings, and resources will be removed:"
LangString GameUninstConfirmMsg1 ${LANG_JAPANESE} "このアンインストーラーを実行している Windows アカウントのアプリデータを削除しますか？別の管理者アカウントで昇格した場合、以下のパスはその管理者のものです。$\r$\n$\r$\n次のフォルダと中の作品・設定・リソースが削除されます："

LangString GameUninstConfirmMsg2 ${LANG_SIMPCHINESE} "此操作无法通过绘遇撤销，请先备份。选择“否”将返回卸载选项。"
LangString GameUninstConfirmMsg2 ${LANG_ENGLISH} "This cannot be undone by HUIYU. Back up first. Choose No to return to uninstall options."
LangString GameUninstConfirmMsg2 ${LANG_JAPANESE} "この操作は HUIYU から元に戻せません。事前にバックアップしてください。「いいえ」で前の画面に戻ります。"

LangString GameStepUninstFinish ${LANG_SIMPCHINESE} "03  完成  /  已卸载绘遇"
LangString GameStepUninstFinish ${LANG_ENGLISH} "03  Finish  /  HUIYU Removed"
LangString GameStepUninstFinish ${LANG_JAPANESE} "03  完了  /  アンインストール完了"

LangString GameUninstDoneHeadline ${LANG_SIMPCHINESE} "绘遇已卸载"
LangString GameUninstDoneHeadline ${LANG_ENGLISH} "HUIYU Uninstalled"
LangString GameUninstDoneHeadline ${LANG_JAPANESE} "HUIYU をアンインストールしました"

LangString GameUninstDoneRemoved ${LANG_SIMPCHINESE} "已按你的选择执行应用数据清理。$\r$\n保存在其他位置的文件不受影响。"
LangString GameUninstDoneRemoved ${LANG_ENGLISH} "Application data cleanup completed as requested.$\r$\nFiles saved in other locations are unaffected."
LangString GameUninstDoneRemoved ${LANG_JAPANESE} "選択に従いアプリデータを削除しました。$\r$\n他の場所に保存されたファイルには影響しません。"

LangString GameUninstDoneKept ${LANG_SIMPCHINESE} "个人作品、设置与已导入资源已保留。$\r$\n以后重新安装绘遇，可继续使用。"
LangString GameUninstDoneKept ${LANG_ENGLISH} "Your artworks, settings, and imported resources have been kept.$\r$\nYou can continue using them if you reinstall HUIYU later."
LangString GameUninstDoneKept ${LANG_JAPANESE} "作品、設定、インポート済みリソースは保持されています。$\r$\n後日 HUIYU を再インストールしても引き続き利用できます。"

LangString GameUninstFarewell ${LANG_SIMPCHINESE} "感谢这段相伴，期待下一次相遇。"
LangString GameUninstFarewell ${LANG_ENGLISH} "Thank you for creating with us. Hope to see you again."
LangString GameUninstFarewell ${LANG_JAPANESE} "ご愛用ありがとうございました。またお会いできる日を楽しみにしています。"

LangString GameProgressTitle ${LANG_SIMPCHINESE} "正在处理绘遇"
LangString GameProgressTitle ${LANG_ENGLISH} "Processing HUIYU"
LangString GameProgressTitle ${LANG_JAPANESE} "HUIYU を処理中"

LangString GameProgressFailed ${LANG_SIMPCHINESE} "操作未完成"
LangString GameProgressFailed ${LANG_ENGLISH} "Operation Did Not Complete"
LangString GameProgressFailed ${LANG_JAPANESE} "処理が完了しませんでした"

LangString GameModernUninstPrepErr ${LANG_SIMPCHINESE} "无法准备卸载界面，请重新打开卸载器。应用与个人数据尚未更改。"
LangString GameModernUninstPrepErr ${LANG_ENGLISH} "Unable to prepare the uninstaller UI. Reopen the uninstaller and try again. The app and your personal data have not been modified."
LangString GameModernUninstPrepErr ${LANG_JAPANESE} "アンインストール画面を準備できませんでした。アンインストーラーを開き直してください。アプリと個人データは変更されていません。"

LangString GameModernUninstOpenErr ${LANG_SIMPCHINESE} "无法打开卸载界面，请检查 Windows .NET Framework 后重试。应用与个人数据尚未更改。"
LangString GameModernUninstOpenErr ${LANG_ENGLISH} "Unable to open the uninstaller UI. Check Windows .NET Framework and try again. The app and your personal data have not been modified."
LangString GameModernUninstOpenErr ${LANG_JAPANESE} "アンインストール画面を開けませんでした。Windows .NET Framework を確認して再試行してください。アプリと個人データは変更されていません。"

LangString GameErrResourceCleanup ${LANG_SIMPCHINESE} "旧资源清理未完成，请检查安装目录后重试。"
LangString GameErrResourceCleanup ${LANG_ENGLISH} "Legacy resource cleanup did not complete. Please check the installation folder and try again."
LangString GameErrResourceCleanup ${LANG_JAPANESE} "旧リソースの整理が完了しませんでした。インストール先フォルダを確認して再試行してください。"

LangString GameMaintHeadline ${LANG_SIMPCHINESE} "管理现有安装"
LangString GameMaintHeadline ${LANG_ENGLISH} "Manage Existing Installation"
LangString GameMaintHeadline ${LANG_JAPANESE} "既存のインストールを管理"
