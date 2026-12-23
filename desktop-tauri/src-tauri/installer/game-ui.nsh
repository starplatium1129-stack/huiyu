; Presentation only: Tauri owns installation, upgrade and file removal.
; Note: game-i18n.nsh is included after MUI_LANGUAGE registration in installer.nsi / preview.nsi.
!include "${__FILEDIR__}\game-frame.nsh"
!define MUI_CUSTOMFUNCTION_GUIINIT GameGuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.GameGuiInit
UninstallCaption "$(GameBrandTitle) · $(GameModeUninstall)"
!insertmacro GameFrame "" "$(GameModeInstall)"
!insertmacro GameFrame "un." "$(GameModeUninstall)"
Var GamePath
Var GameRun
Var GameShortcut
Var GameRequiredSize

Function .onGUIEnd
  Call GameCleanup
FunctionEnd
Function un.onGUIEnd
  Call un.GameCleanup
FunctionEnd
Function .onInstFailed
  Call GameFailed
FunctionEnd
Function un.onUninstFailed
  Call un.GameFailed
FunctionEnd

Function GameWelcome
  Call SkipIfPassive
  StrCpy $GameStep "$(GameStepWelcome)"
  Call GameCreatePage
  !insertmacro GameLabel 49% 29% 46% 10% "$(GameWelcomeHeadline)" $GameTitleFont Ink
  !insertmacro GameLabel 49% 46% 46% 16% "$(GameWelcomeBody)" $GameFont Muted
  !insertmacro GameLabel 49% 72% 46% 13% "$(GameWelcomeNote)" $GameSmallFont Muted
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(GameBtnStartSetup)"
  Call GameShowPage
FunctionEnd

Function GameDirectory
  Call SkipIfPassive
  StrCpy $GameStep "$(GameStepDirectory)"
  Call GameCreatePage
  !insertmacro GameLabel 49% 28% 46% 10% "$(GameDirHeadline)" $GameTitleFont Ink
  !insertmacro GameLabel 49% 43% 46% 10% "$(GameDirBody)" $GameFont Muted
  ${NSD_CreateDirRequest} 49% 56% 35% 7% "$INSTDIR"
  Pop $GamePath
  SendMessage $GamePath ${WM_SETFONT} $GameSmallFont 1
  !insertmacro GameColors $GamePath Ink Card
  ${NSD_CreateBrowseButton} 85% 56% 10% 7% "$(GameBtnBrowse)"
  Pop $GameControl
  SendMessage $GameControl ${WM_SETFONT} $GameSmallFont 1
  ${NSD_OnClick} $GameControl GameBrowse
  IntOp $GameRequiredSize ${ESTIMATEDSIZE} / 1024
  IntOp $GameRequiredSize $GameRequiredSize + 1
  !insertmacro GameLabel 49% 68% 46% 6% "$(GameSpacePrefix)$GameRequiredSize MB" $GameSmallFont Accent
  !insertmacro GameLabel 49% 78% 46% 11% "$(GameDirNote)" $GameSmallFont Muted
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(GameBtnInstall)"
  Call GameShowPage
FunctionEnd

Function GameBrowse
  nsDialogs::SelectFolderDialog "$(GameBrowseTitle)" "$INSTDIR"
  Pop $0
  ${If} $0 != error
    ${GetFileName} "$0" $1
    ${If} $1 == "${PRODUCTNAME}"
      ${NSD_SetText} $GamePath "$0"
    ${Else}
      ${NSD_SetText} $GamePath "$0\${PRODUCTNAME}"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function GameDirectoryLeave
  ${NSD_GetText} $GamePath $INSTDIR
  System::Call 'shlwapi::PathIsRelativeW(w "$INSTDIR") i.r2'
  ${If} $2 != 0
    MessageBox MB_ICONEXCLAMATION "$(GameErrRelativePath)"
    Abort
  ${EndIf}
  GetFullPathName $INSTDIR "$INSTDIR"
  trim_path:
    StrCpy $1 $INSTDIR 1 -1
    ${If} $1 == "\"
      StrCpy $INSTDIR $INSTDIR -1
      Goto trim_path
    ${EndIf}
  ${GetRoot} "$INSTDIR" $0
  ${GetParent} "$INSTDIR" $1
  ${If} $INSTDIR == ""
  ${OrIf} $0 == ""
  ${OrIf} $1 == ""
  ${OrIf} $INSTDIR == $0
  ${OrIf} $INSTDIR == "$0\"
  ${OrIf} $INSTDIR == $WINDIR
  ${OrIf} $INSTDIR == $SYSDIR
  ${OrIf} $INSTDIR == $PROGRAMFILES
  ${OrIf} $INSTDIR == $PROGRAMFILES64
  ${OrIf} $INSTDIR == $PROFILE
    MessageBox MB_ICONEXCLAMATION "$(GameErrDedicatedFolder)"
    Abort
  ${EndIf}
FunctionEnd

Function GameFinish
  Call SkipIfPassive
  StrCpy $GameStep "$(GameStepFinish)"
  Call GameCreatePage
  !insertmacro GameLabel 49% 28% 46% 10% "$(GameFinishHeadline)" $GameTitleFont Ink
  !insertmacro GameLabel 49% 43% 46% 12% "$(GameFinishBody)" $GameFont Muted
  ${NSD_CreateCheckbox} 49% 65% 46% 7% "$(GameChkDesktopShortcut)"
  Pop $GameShortcut
  System::Call 'uxtheme::SetWindowTheme(p $GameShortcut,w "",w "")'
  SendMessage $GameShortcut ${WM_SETFONT} $GameSmallFont 1
  !insertmacro GameColors $GameShortcut Ink Surface
  ${NSD_Check} $GameShortcut
  ${NSD_CreateCheckbox} 49% 76% 46% 7% "$(GameChkLaunchNow)"
  Pop $GameRun
  System::Call 'uxtheme::SetWindowTheme(p $GameRun,w "",w "")'
  SendMessage $GameRun ${WM_SETFONT} $GameSmallFont 1
  !insertmacro GameColors $GameRun Ink Surface
  ${NSD_Check} $GameRun
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(GameBtnFinish)"
  Call GameShowPage
FunctionEnd

Function GameFinishLeave
  ${NSD_GetState} $GameShortcut $0
  ${If} $0 = ${BST_CHECKED}
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}
  ${NSD_GetState} $GameRun $0
  ${If} $0 = ${BST_CHECKED}
    Call RunMainBinary
  ${EndIf}
FunctionEnd

!include "${__FILEDIR__}\game-uninstall.nsh"
