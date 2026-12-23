Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
Var GameAppDataRoot
Var GameLocalAppDataRoot

; Preview uses these same pages in a no-op executable. Production uses un.*.
!macro GameUninstallPages prefix
Function ${prefix}GameUninstallConfirm
  StrCpy $DeleteAppDataCheckboxState 0
  Call ${prefix}SkipIfPassive
  StrCpy $GameMode "$(GameModeUninstall)"
  StrCpy $GameStep "$(GameStepUninstConfirm)"
  Call ${prefix}GameCreatePage
  !insertmacro GameLabel 49% 26% 46% 10% "$(GameUninstHeadline)" $GameTitleFont Ink
  !insertmacro GameLabel 49% 39% 46% 12% "$(GameUninstBody)" $GameFont Ink
  !insertmacro GameLabel 49% 55% 46% 5% "$(GameUninstLocationLabel)" $GameSmallFont Muted
  ${NSD_CreateText} 49% 61% 46% 7% "$INSTDIR"
  Pop $GameControl
  ${NSD_AddStyle} $GameControl ${ES_READONLY}
  SendMessage $GameControl ${WM_SETFONT} $GameSmallFont 1
  !insertmacro GameColors $GameControl Ink Card
  ${NSD_CreateCheckbox} 49% 74% 46% 6% "$(GameUninstChkData)"
  Pop $DeleteAppDataCheckbox
  System::Call 'uxtheme::SetWindowTheme(p $DeleteAppDataCheckbox,w "",w "")'
  SendMessage $DeleteAppDataCheckbox ${WM_SETFONT} $GameSmallFont 1
  !insertmacro GameColors $DeleteAppDataCheckbox Ink Surface
  ${NSD_Uncheck} $DeleteAppDataCheckbox
  !insertmacro GameLabel 49% 82% 46% 10% "$(GameUninstDataHint)" $GameSmallFont Muted
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(GameBtnUninstall)"
  Call ${prefix}GameShowPage
FunctionEnd

Function ${prefix}GameUninstallConfirmLeave
  StrCpy $DeleteAppDataCheckboxState 0
  ${NSD_GetState} $DeleteAppDataCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    ; Match precisely the existing Tauri cleanup roots; never add a removal path.
    SetShellVarContext current
    StrCpy $GameAppDataRoot "$APPDATA\${BUNDLEID}"
    StrCpy $GameLocalAppDataRoot "$LOCALAPPDATA\${BUNDLEID}"
    !ifmacrodef SetContext
      !insertmacro SetContext
    !endif
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(GameUninstConfirmMsg1)$\r$\n$GameAppDataRoot$\r$\n$GameLocalAppDataRoot$\r$\n$\r$\n$(GameUninstConfirmMsg2)" IDYES confirmed
    ${NSD_Uncheck} $DeleteAppDataCheckbox
    Abort
    confirmed:
      StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

Function ${prefix}GameUninstallFinish
  Call ${prefix}SkipIfPassive
  StrCpy $GameMode "$(GameModeUninstall)"
  StrCpy $GameStep "$(GameStepUninstFinish)"
  Call ${prefix}GameCreatePage
  !insertmacro GameLabel 49% 28% 46% 10% "$(GameUninstDoneHeadline)" $GameTitleFont Ink
  ${If} $DeleteAppDataCheckboxState == 1
    !insertmacro GameLabel 49% 46% 46% 18% "$(GameUninstDoneRemoved)" $GameFont Muted
  ${Else}
    !insertmacro GameLabel 49% 46% 46% 18% "$(GameUninstDoneKept)" $GameFont Muted
  ${EndIf}
  !insertmacro GameLabel 49% 76% 46% 10% "$(GameUninstFarewell)" $GameSmallFont Accent
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(GameBtnFinish)"
  Call ${prefix}GameShowPage
FunctionEnd
!macroend
!insertmacro GameUninstallPages "un."
