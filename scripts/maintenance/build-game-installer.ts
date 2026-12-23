import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Pinned Tauri payload/data removal, with product UI, owned shortcuts and stop guards.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
const ROOT = path.resolve(import.meta.dirname, '../..');
const INSTALLER = path.join(ROOT, 'desktop-tauri/src-tauri/installer');
const TEMPLATE_HASH = 'd00089d3b1a2c4a30d7b6e098079100cb8f25e980f84d4515aca4597b95e967d';

function replaceOnce(source: any, from: any, to: any) {
  if (source.split(from).length !== 2) throw new Error(`Installer template anchor drift: ${from.slice(0, 65)}`);
  return source.replace(from, to);
}

function customizeTemplate(source: any, background: any, uiFile: any) {
  const escapePath = (value: any) => value.replace(/\$/g, '$$$$');
  let output = replaceOnce(source, '; Installer pages, must be ordered as they appear',
    `!define GAME_BACKGROUND "${escapePath(background)}"\n!define GAME_ASSET_DIR "${escapePath(path.dirname(background))}"\n!include "${escapePath(uiFile)}"\n\n; Installer pages, must be ordered as they appear`);
  output = replaceOnce(output, 'Section WebView2', `!include "${escapePath(path.join(path.dirname(uiFile), 'game-install-policy.nsh'))}"\n\nFunction GameReconcileResources
  nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\\System\\Installer\\ResourceCleanup.exe" "$INSTDIR"'
  Pop $0
  Pop $1
  DetailPrint "$1"
  \${If} $0 != 0
    \${IfNot} \${Silent}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(GameErrResourceCleanup)"
    \${EndIf}
    SetErrorLevel 1604
    Quit
  \${EndIf}
FunctionEnd
\nSection EarlyChecks\n  Call GameCheckStopped\nSectionEnd\n\nSection WebView2`);
  // A full package must repair a missing WebView2 on updates as well as fresh installs.
  // Upgrade-only packages set the mode to skip and verify their existing runtime separately.
  output = replaceOnce(output, '    ; Skip if updating\n    ${If} $UpdateMode <> 1\n', '');
  output = replaceOnce(output, '      webview2_done:\n    ${EndIf}\n  ${Else}', '      webview2_done:\n  ${Else}');
  const webviewAbort = '          Abort "$(webview2AbortError)"';
  if (output.split(webviewAbort).length !== 3) throw new Error('Installer WebView2 error anchors drifted');
  // 17001 is consumed by the modern wrapper; keep the native status page for direct runs.
  output = output.replaceAll(webviewAbort, '          ${If} ${Silent}\n            SetErrorLevel 17001\n            Quit\n          ${Else}\n            Abort "$(webview2AbortError)"\n          ${EndIf}');
  const runningCheck = '!insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"';
  if (output.split(runningCheck).length !== 3) throw new Error('Installer running-check anchor drift');
  output = output.replace(runningCheck, 'Call GameCheckStopped').replace(runningCheck, 'Call un.GameCheckStopped');
  output = replaceOnce(output, '  reinst_uninstall:\n    HideWindow', '  reinst_uninstall:\n    Call GameCheckPreviousStopped\n    HideWindow');
  output = replaceOnce(output, '  !ifmacrodef NSIS_HOOK_POSTINSTALL', '  Call GameReconcileResources\n  Call GameCreateResourceShortcut\n\n  !ifmacrodef NSIS_HOOK_POSTINSTALL');
  output = replaceOnce(output, '  ; Remove shortcuts if not updating\n  ${If} $UpdateMode <> 1', '  ; Remove shortcuts if not updating\n  ${If} $UpdateMode <> 1\n    Call un.GameRemoveResourceShortcut');
  output = replaceOnce(output, '  ; Delete uninstaller\n  Delete "$INSTDIR\\uninstall.exe"', '  ; Delete uninstaller and the installer-owned resource ledger\n  Delete "$INSTDIR\\uninstall.exe"\n  Delete "$INSTDIR\\System\\Manifests\\installed-resources.json"\n  RMDir "$INSTDIR\\System\\Manifests"\n  RMDir "$INSTDIR\\System"');
  output = replaceOnce(output, 'Name "${PRODUCTNAME}"', 'Name "${PRODUCTNAME}"\nCaption "$(GameBrandTitle) · $(GameModeInstall)"');
  output = replaceOnce(output, '!insertmacro MUI_RESERVEFILE_LANGDLL', `!insertmacro MUI_RESERVEFILE_LANGDLL\n!include "${escapePath(path.join(path.dirname(uiFile), 'game-i18n.nsh'))}"`);
  output = replaceOnce(output, 'Function un.onInit', `!include "${escapePath(path.join(path.dirname(uiFile), 'game-modern-uninstall.nsh'))}"\n\nFunction un.onInit`);
  output = replaceOnce(output, 'FunctionEnd\n\nSection Uninstall', '  Call un.GameModernUninstall\nFunctionEnd\n\nSection Uninstall');
  // Keep PRODUCTNAME as the legacy registry key. RestorePreviousInstallLocation
  // still wins over the new default folder when updating an existing install.
  output = replaceOnce(output, '!define MAINBINARYNAME "{{main_binary_name}}"', '!define MAINBINARYNAME "Huiyu"');
  output = replaceOnce(output, '  File "${MAINBINARYSRCPATH}"', '  File "/oname=${MAINBINARYNAME}.exe" "${MAINBINARYSRCPATH}"');
  for (const base of ['$PROGRAMFILES64', '$PROGRAMFILES', '$LOCALAPPDATA']) {
    output = output.replaceAll('StrCpy $INSTDIR "' + base + '\\${PRODUCTNAME}"', 'StrCpy $INSTDIR "' + base + '\\HUIYU"');
  }
  output = replaceOnce(output, 'WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"', 'WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "绘遇 · HUIYU"');
  output = replaceOnce(output, 'VIAddVersionKey "ProductName" "${PRODUCTNAME}"', 'VIAddVersionKey "ProductName" "绘遇 · HUIYU"');
  output = replaceOnce(output, 'VIAddVersionKey "FileDescription" "${PRODUCTNAME}"', 'VIAddVersionKey "FileDescription" "绘遇安装器"');
  output = output.replaceAll('${PRODUCTNAME}.lnk', '绘遇 HUIYU.lnk');
  output = output.replace(/(CreateShortcut "[^"\n]+" "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe")/g, '$1 "" "$INSTDIR\\System\\Icons\\Huiyu.ico" 0');
  output = replaceOnce(output, 'Function .onInstSuccess', 'Function .onInstSuccess\n  System::Call \'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)\'');
  // Rename only an existing shortcut targeting this installation. Preserve the
  // user's no-shortcut choice and never overwrite an unrelated named shortcut.
  // Older links used a separate root icon. Refresh only our own legacy links.
  output = output.replace(/^( +)!insertmacro SetShortcutTarget ("[^"\n]+") ("[^"\n]+")$/gm,
    '$1${If} $OldMainBinaryName == "ai-cg-studio-desktop.exe"\n$1  CreateShortcut $2 $3 "" "$INSTDIR\\System\\Icons\\Huiyu.ico" 0\n$1  !insertmacro SetLnkAppUserModelId $2\n$1${Else}\n$1  !insertmacro SetShortcutTarget $2 $3\n$1${EndIf}');
  const migrateShortcut = (location: any) => `
  !insertmacro IsShortcutTarget "${location}\\\${PRODUCTNAME}.lnk" "$INSTDIR\\\${MAINBINARYNAME}.exe"
  Pop $0
  \${If} $0 != 1
    !insertmacro IsShortcutTarget "${location}\\\${PRODUCTNAME}.lnk" "$INSTDIR\\ai-cg-studio-desktop.exe"
    Pop $0
  \${EndIf}
  \${If} $0 = 1
    \${IfNot} \${FileExists} "${location}\\绘遇 HUIYU.lnk"
      Rename "${location}\\\${PRODUCTNAME}.lnk" "${location}\\绘遇 HUIYU.lnk"
    \${EndIf}
  \${EndIf}
`;
  output = replaceOnce(output, 'Function CreateOrUpdateDesktopShortcut', 'Function CreateOrUpdateDesktopShortcut' + migrateShortcut('$DESKTOP'));
  output = replaceOnce(output, 'Function CreateOrUpdateStartMenuShortcut', 'Function CreateOrUpdateStartMenuShortcut' + migrateShortcut('$SMPROGRAMS') + migrateShortcut('$SMPROGRAMS\\$AppStartMenuFolder'));
  output = replaceOnce(output, '!define INSTALLERICON "{{installer_icon}}"', `!define INSTALLERICON "${escapePath(path.resolve(path.dirname(uiFile), '../icons/icon.ico'))}"`);
  output = replaceOnce(output, '!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n!insertmacro MUI_PAGE_WELCOME', 'Page custom GameWelcome');
  output = replaceOnce(output, '!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n!insertmacro MUI_PAGE_DIRECTORY', 'Page custom GameDirectory GameDirectoryLeave');
  output = replaceOnce(output, '!insertmacro MUI_PAGE_INSTFILES', '!define MUI_PAGE_CUSTOMFUNCTION_SHOW GameInstallShow\n!insertmacro MUI_PAGE_INSTFILES');
  const finishStart = output.indexOf('; 8. Finish page');
  const finishEnd = output.indexOf('Function RunMainBinary', finishStart);
  if (finishStart < 0 || finishEnd < 0) throw new Error('Installer finish-page anchor drift');
  output = output.slice(0, finishStart) + '; 8. Game-style finish page\nPage custom GameFinish GameFinishLeave\n\n' + output.slice(finishEnd);
  output = replaceOnce(output, '    nsDialogs::Create 1018\n    Pop $R4',
    '    Call GameCreatePage\n    StrCpy $R4 $GamePage\n    !insertmacro GameLabel 56% 22% 40% 13% "继续你的旅程" $GameTitleFont "F6F0FA"');
  output = replaceOnce(output, '${NSD_CreateLabel} 0 0 100% 24u $R1\n    Pop $R1',
    '${NSD_CreateLabel} 56% 40% 38% 18% $R1\n    Pop $R1\n    SetCtlColors $R1 "CED0DF" "14192D"\n    SendMessage $R1 ${WM_SETFONT} $GameFont 1');
  output = replaceOnce(output, '${NSD_CreateRadioButton} 30u 50u -30u 8u $R2\n    Pop $R2',
    '${NSD_CreateRadioButton} 56% 62% 38% 8% $R2\n    Pop $R2\n    System::Call \'uxtheme::SetWindowTheme(p $R2,w "",w "")\'\n    SendMessage $R2 ${WM_SETFONT} $GameSmallFont 1\n    SetCtlColors $R2 "F6F0FA" "14192D"');
  output = replaceOnce(output, '${NSD_CreateRadioButton} 30u 70u -30u 8u $R3\n    Pop $R3',
    '${NSD_CreateRadioButton} 56% 73% 38% 8% $R3\n    Pop $R3\n    System::Call \'uxtheme::SetWindowTheme(p $R3,w "",w "")\'\n    SendMessage $R3 ${WM_SETFONT} $GameSmallFont 1\n    SetCtlColors $R3 "F6F0FA" "14192D"');
  output = replaceOnce(output, '    nsDialogs::Show', '    Call GameShowPage');
  // Replace presentation callbacks; payload/data deletion remains upstream-owned.
  const uninstallStart = output.indexOf('; Uninstaller Pages');
  const uninstallEnd = output.indexOf(';Languages', uninstallStart);
  if (uninstallStart < 0 || uninstallEnd < 0) throw new Error('Uninstaller page anchor drift');
  output = output.slice(0, uninstallStart) + `; Uninstaller Pages
UninstPage custom un.GameUninstallConfirm un.GameUninstallConfirmLeave
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.GameInstallShow
!insertmacro MUI_UNPAGE_INSTFILES
UninstPage custom un.GameUninstallFinish

` + output.slice(uninstallEnd);
  // Use the shared surface palette for the existing maintenance choices.
  output = output.replaceAll('56%', '49%').replaceAll('38%', '46%').replaceAll('40%', '46%')
    .replaceAll('SetCtlColors $R2 "F6F0FA" "14192D"', '!insertmacro GameColors $R2 Ink Surface')
    .replaceAll('SetCtlColors $R3 "F6F0FA" "14192D"', '!insertmacro GameColors $R3 Ink Surface')
    .replaceAll('SetCtlColors $R1 "CED0DF" "14192D"', '!insertmacro GameColors $R1 Muted Surface')
    .replace('"继续你的旅程" $GameTitleFont "F6F0FA"', '"$(GameMaintHeadline)" $GameTitleFont Ink');
  return output;
}

async function bitmap(source: any, destination: any, width: any = 1920, height: any = 1200) {
  const { data } = await sharp(source).resize(width, height).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const stride = Math.ceil(width * 3 / 4) * 4;
  const bmp = Buffer.alloc(54 + stride * height);
  bmp.write('BM'); bmp.writeUInt32LE(bmp.length, 2); bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(width, 18); bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28); bmp.writeUInt32LE(stride * height, 34);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const input = (y * width + x) * 3; const target = 54 + (height - y - 1) * stride + x * 3;
    bmp[target] = data[input + 2]; bmp[target + 1] = data[input + 1]; bmp[target + 2] = data[input];
  }
  fs.writeFileSync(destination, bmp);
}

async function buildGameInstaller({ preview = false, capture = false, page = 'welcome', theme = 'system', resourcesOnly = false }: any = {}) {
  const vendor = resourcesOnly ? undefined : fs.readFileSync(path.join(INSTALLER, 'vendor/tauri-2.12.5.nsi'));
  if (vendor && crypto.createHash('sha256').update(vendor).digest('hex') !== TEMPLATE_HASH) throw new Error('Pinned Tauri installer template hash mismatch');
  const generated = path.join(INSTALLER, 'generated');
  fs.mkdirSync(generated, { recursive: true });
  const modernDir = path.join(generated, 'modern');
  if (vendor) {
    fs.mkdirSync(modernDir, { recursive: true });
    // Compact visual assets for AyakiInstaller.exe & HuiyuUninstaller.exe so the
    // 550 KiB full keyart and 124 KiB icon are not duplicated verbatim 3 times.
    await sharp(path.join(ROOT, 'assets/characters/nene-home-cg.jpg'))
      .resize({ width: 960, withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toFile(path.join(modernDir, 'Keyart.jpg'));
    await sharp(path.join(INSTALLER, '../icons/icon-256.png'))
      .resize(128, 128)
      .png({ compressionLevel: 9, palette: true })
      .toFile(path.join(modernDir, 'RailIcon.png'));
    // Embedded in the uninstaller itself, not in the directory it will delete.
    (require('./build-modern-installer.ts') as typeof import('./build-modern-installer.ts')).buildModernInstaller({ uninstall: true });
  }
  const framework = path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319');
  const cleanupExe = path.join(generated, 'HuiyuResourceCleanup.exe');
  const cleanupReceipt = path.join(generated, 'resource-cleanup-build.json');
  const legacyResources = path.join(INSTALLER, 'legacy-resources.gz');
  const inputs = [legacyResources, path.join(INSTALLER, 'ResourceInventory.cs'), path.join(INSTALLER, 'modern/app.manifest'),
    path.join(framework, 'csc.exe'), path.join(framework, 'System.Runtime.Serialization.dll'), path.join(framework, 'mscorlib.dll')];
  const flags = ['/nologo', '/utf8output', '/codepage:65001', '/target:exe', '/platform:x64', '/optimize+'];
  const hashFile = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const inputHash = crypto.createHash('sha256').update(JSON.stringify({ files: inputs.map(hashFile), flags })).digest('hex');
  let cached = false;
  try {
    const receipt = JSON.parse(fs.readFileSync(cleanupReceipt, 'utf8'));
    cached = receipt.inputHash === inputHash && !fs.lstatSync(cleanupExe).isSymbolicLink() && receipt.outputHash === hashFile(cleanupExe);
  } catch { /* Missing or invalid generated output requires compilation. */ }
  if (!cached) {
    const compiler = spawnSync(path.join(framework, 'csc.exe'), [...flags,
      `/out:${cleanupExe}`, `/reference:${path.join(framework, 'System.Runtime.Serialization.dll')}`,
      `/resource:${legacyResources},LegacyResources.gz`,
      `/win32manifest:${path.join(INSTALLER, 'modern/app.manifest')}`, path.join(INSTALLER, 'ResourceInventory.cs')], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
    if (compiler.error || compiler.status !== 0) throw new Error(`Resource cleanup compiler failed: ${compiler.error?.message || compiler.status}`);
    fs.writeFileSync(cleanupReceipt, JSON.stringify({ inputHash, outputHash: hashFile(cleanupExe) }));
  }
  if (!vendor) {
    console.log('[installer] resource cleanup tool ready');
    return;
  }
  // Match the 96 DPI NSIS left-panel art dimensions (422x596 in game-frame.nsh);
  // LoadImageW scales smoothly on higher DPI without shipping a 3.4 MiB 998x1200 BMP.
  const leftFile = path.join(generated, 'atelier-left.bmp');
  const leftArt = await sharp(path.join(INSTALLER, 'atelier-keyart.png')).resize(1920, 1200).extract({ left: 0, top: 0, width: 998, height: 1200 }).png().toBuffer();
  await bitmap(leftArt, leftFile, 422, 596);
  const background = leftFile;
  const uiFile = path.join(INSTALLER, 'game-ui.nsh');
  fs.writeFileSync(path.join(generated, 'installer.nsi'), customizeTemplate(vendor.toString('utf8'), background, uiFile));
  if (preview) {
    if (!['welcome', 'directory', 'finish', 'install', 'maintenance', 'uninstall', 'uninstall-progress', 'uninstall-finish'].includes(page)) throw new Error('Unknown preview page');
    if (!['system', 'dark', 'light'].includes(theme)) throw new Error('Unknown preview theme');
    const compiler = path.join(process.env.LOCALAPPDATA || '', 'tauri/NSIS/makensis.exe');
    const themeArgs = theme === 'system' ? [] : [`/DGAME_PREVIEW_${theme.toUpperCase()}`];
    const result = spawnSync(compiler, ['/INPUTCHARSET', 'UTF8', '/V2', ...themeArgs, `/DGAME_BACKGROUND=${background}`, `/DGAME_ASSET_DIR=${generated}`, `/DGAME_UI=${uiFile}`, `/DGAME_PREVIEW_PAGE=${page}`, path.join(INSTALLER, 'preview.nsi')], {
      cwd: generated, stdio: 'inherit', windowsHide: true,
    });
    if (result.error || result.status !== 0) throw new Error(`NSIS preview compile failed: ${result.error?.message || result.status}`);
    console.log(`Preview: ${path.join(generated, `atelier-preview-${page}.exe`)}`);
    if (capture) {
      const windows: typeof import('../lib/installer-window-capture.ts') = require('../lib/installer-window-capture.ts');
      const exe = path.join(generated, `atelier-preview-${page}.exe`).replace(/'/g, "''");
      const pid = Number(windows.powershell(`(Start-Process -FilePath '${exe}' -WindowStyle Hidden -PassThru).Id`));
      try {
        let window;
        for (let attempt = 0; attempt < 10 && !window; attempt++) {
          window = windows.windowsForProcess(pid).find((item: any) => item.ClassName === '#32770');
          if (!window) await new Promise<any>((resolve: any) => setTimeout(resolve, 100));
        }
        if (!window) throw new Error('Installer preview window did not appear');
        windows.captureWindow(window.Hwnd, path.join(ROOT, 'runtime', `installer-${page}-preview.png`));
      } finally { windows.terminateOwnedPids([pid]); }
    }
  }
  console.log('[installer] game pages and bitmap ready (Tauri 2.12.5 pinned)');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) console.log('Build native installer UI. Options: --resources-only | --preview [--capture] [--theme=system|dark|light] [--page=welcome|directory|install|finish|maintenance|uninstall|uninstall-progress|uninstall-finish]');
  else buildGameInstaller({ resourcesOnly: args.includes('--resources-only'), preview: args.includes('--preview'), capture: args.includes('--capture'), page: args.find((arg: any) => arg.startsWith('--page='))?.slice(7) || 'welcome', theme: args.find((arg: any) => arg.startsWith('--theme='))?.slice(8) || 'system' }).catch((error: any) => { console.error(error.message); process.exitCode = 1; });
}
export { buildGameInstaller };
