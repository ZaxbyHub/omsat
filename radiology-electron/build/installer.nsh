; installer.nsh — Custom NSIS installer hooks for OMSAT-C
; Provides progress feedback during the 1.5 GB installation
; which can take 5-15 minutes depending on hardware.
;
; IMPORTANT: This file is included via computeCommonInstallerScriptHeader()
; which runs BEFORE common.nsh, MUI2.nsh, LogicLib.nsh, and nsDialogs.nsh.
; We must include any needed headers ourselves and avoid macros that
; would conflict with later includes.

!ifndef BUILD_UNINSTALLER

; Include nsDialogs for the custom page (safe to include early)
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"

;----------------------------------------------------------------------
; customHeader — inserted at top of installer.nsi, before .onInit
; Define MUI text for the instfiles page completion header.
;----------------------------------------------------------------------
!macro customHeader
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Installation Complete"
  !define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "OMSAT-C has been successfully installed on your computer."
!macroend

;----------------------------------------------------------------------
; customPageAfterChangeDir — inserted in assistedInstaller.nsh,
; after directory selection but BEFORE MUI_PAGE_INSTFILES.
; Adds a "Ready to Install" page warning about installation duration.
;----------------------------------------------------------------------
!macro customPageAfterChangeDir
  Page custom readyToInstallCreate readyToInstallLeave
!macroend

; Page creation callback — builds the "Ready to Install" info page
Function readyToInstallCreate
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ; Title
  ${NSD_CreateLabel} 0 0 100% 24u "Ready to Install"
  Pop $1
  CreateFont $2 "Segoe UI" 14 700
  SendMessage $1 ${WM_SETFONT} $2 0

  ; Horizontal separator
  ${NSD_CreateHLine} 0 30u 100% 1u
  Pop $1

  ; Warning about installation time
  ${NSD_CreateLabel} 0 40u 100% 60u "This installation includes AI and machine learning components$\r$\n(approximately 1.5 GB). Depending on your system, the installation$\r$\nmay take 5 to 15 minutes.$\r$\n$\r$\nPlease do not close or cancel the installer during this process."
  Pop $1
  CreateFont $2 "Segoe UI" 10 400
  SendMessage $1 ${WM_SETFONT} $2 0

  ; Separator
  ${NSD_CreateHLine} 0 106u 100% 1u
  Pop $1

  ; Installation directory label
  ${NSD_CreateLabel} 0 114u 100% 12u "Installation directory:"
  Pop $1
  CreateFont $2 "Segoe UI" 9 700
  SendMessage $1 ${WM_SETFONT} $2 0

  ; Show selected install directory
  ${NSD_CreateLabel} 12u 128u 100% 12u "$INSTDIR"
  Pop $1
  CreateFont $2 "Segoe UI" 9 400
  SendMessage $1 ${WM_SETFONT} $2 0

  ; Final prompt
  ${NSD_CreateLabel} 0 148u 100% 12u "Click Install to begin the installation."
  Pop $1
  CreateFont $2 "Segoe UI" 10 400
  SendMessage $1 ${WM_SETFONT} $2 0

  nsDialogs::Show
FunctionEnd

; Page leave callback — nothing to validate
Function readyToInstallLeave
FunctionEnd

;----------------------------------------------------------------------
; customInstall — inserted in installSection.nsh, AFTER files
; are extracted by installApplicationFiles.
;----------------------------------------------------------------------
!macro customInstall
  SetDetailsPrint both
  DetailPrint ""
  DetailPrint "Installation complete!"
  DetailPrint "OMSAT-C is ready to use."
!macroend

!else ; BUILD_UNINSTALLER is defined

; Include nsDialogs for the custom page (needed for uninstaller too)
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "FileFunc.nsh"

; Opt-in data-wipe state. unDeleteUserData is captured by the page-leave
; callback while the dialog is alive - NSD_GetState cannot be used in the
; uninstall section, where the page's controls no longer exist.
Var /GLOBAL unUserDataCheckbox
Var /GLOBAL unDeleteUserData
Var /GLOBAL unDeleteAppDataFlag

;----------------------------------------------------------------------
; customUnWelcomePage - electron-builder inserts this hook before the
; install-mode and instfiles pages (assistedInstaller.nsh), so the options
; page renders BEFORE the uninstall section runs and can gate the deletion.
; It re-inserts the standard welcome page, then adds the options page.
; UninstPage requires un.-prefixed callback functions; installer `Page`
; commands never register in an uninstaller.
;----------------------------------------------------------------------
!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.UserDataPageCreate un.UserDataPageLeave
!macroend

; Uninstall options page. The checkbox starts UNCHECKED: nothing is deleted
; unless the user opts in here or passes --delete-app-data (see below).
Function un.UserDataPageCreate
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ; Title
  ${NSD_CreateLabel} 0 0 100% 24u "Uninstall OMSAT-C"
  Pop $1
  CreateFont $2 "Segoe UI" 14 700
  SendMessage $1 ${WM_SETFONT} $2 0

  ; Separator
  ${NSD_CreateHLine} 0 30u 100% 1u
  Pop $1

  ; Explanation
  ${NSD_CreateLabel} 0 40u 100% 24u "Select what you want to remove:"
  Pop $1
  CreateFont $2 "Segoe UI" 10 400
  SendMessage $1 ${WM_SETFONT} $2 0

  ; Checkbox for user data
  ${NSD_CreateCheckBox} 12u 70u 100% 16u "Also delete all user data and settings"
  Pop $unUserDataCheckbox
  CreateFont $2 "Segoe UI" 10 400
  SendMessage $unUserDataCheckbox ${WM_SETFONT} $2 0

  ; Explanation text
  ${NSD_CreateLabel} 12u 90u 100% 40u "This includes downloaded AI models, custom vocabulary, settings,$\r$\nand any cached data. This action cannot be undone."
  Pop $1
  CreateFont $2 "Segoe UI" 9 400
  SendMessage $1 ${WM_SETFONT} $2 0

  nsDialogs::Show
FunctionEnd

; Page leave callback - the last point the checkbox control is alive.
Function un.UserDataPageLeave
  ${NSD_GetState} $unUserDataCheckbox $unDeleteUserData
FunctionEnd

;----------------------------------------------------------------------
; customUnInstall - runs inside the uninstall section, before file removal.
; Two opt-in inputs: the checkbox captured by un.UserDataPageLeave, or
; electron-builder's silent-uninstall convention --delete-app-data
; (app-builder-lib uninstaller.nsh), which keeps this macro self-contained
; and testable when no page ever ran.
;
; Deletion targets mirror electron-builder's own deleteAppDataOnUninstall
; block: the product-name directory and the package.json-name directory
; Electron actually uses for userData/cache/profile data. The legacy
; pre-rename directory is intentionally NOT touched.
;----------------------------------------------------------------------
!macro customUnInstall
  StrCpy $unDeleteAppDataFlag "0"
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    StrCpy $unDeleteAppDataFlag "1"
  ${EndIf}

  ${If} $unDeleteUserData == "1"
  ${OrIf} $unDeleteAppDataFlag == "1"
    SetDetailsPrint both
    DetailPrint "Deleting user data..."
    ; Same target set - and the same shell-var-context bracket - as
    ; electron-builder's own deleteAppDataOnUninstall block
    ; (uninstaller.nsh): under an all-users uninstall $APPDATA must resolve
    ; to the wiping user's profile, not the machine-wide context.
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    RMDir /r "$APPDATA\${APP_FILENAME}"
    !ifdef APP_PRODUCT_FILENAME
      RMDir /r "$APPDATA\${APP_PRODUCT_FILENAME}"
    !endif
    RMDir /r "$APPDATA\${APP_PACKAGE_NAME}"
    ; RMDir /r continues past locked files - report partial wipes honestly.
    ${If} ${FileExists} "$APPDATA\${APP_PACKAGE_NAME}\*.*"
      DetailPrint "Some user data could not be removed (files may be in use)."
    ${Else}
      DetailPrint "User data deleted."
    ${EndIf}
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${Else}
    SetDetailsPrint both
    ; Same context rule as the wipe branch: name the wiping user's real
    ; profile, whatever install mode the uninstaller runs under.
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    DetailPrint "User data kept at $APPDATA\${APP_PACKAGE_NAME}"
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}
!macroend

!endif ; !ifndef BUILD_UNINSTALLER
