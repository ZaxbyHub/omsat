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

;======================================================================
; UNINSTALLER SECTIONS
; These run when building the uninstaller executable
;======================================================================

;----------------------------------------------------------------------
; customUninstallHeader — inserted at top of uninstaller.nsi
; Define text for custom page
;----------------------------------------------------------------------
!macro customUninstallHeader
  ; Define text for our custom uninstall page
  !define MUI_UNTEXT_CONFIRM_TITLE "Uninstall OMSAT-C"
  !define MUI_UNTEXT_CONFIRM_SUBTEXT "Are you sure you want to remove OMSAT-C from your computer?"
!macroend

;----------------------------------------------------------------------
; customUninstallPage — inserted before unconfirm page
; Shows checkbox to preserve user data
;----------------------------------------------------------------------
!macro customUninstallPage
  Page custom unUserDataPageCreate unUserDataPageLeave
!macroend

; Custom page for user data option
Function unUserDataPageCreate
  ; Define a persistent variable for the checkbox handle
  Var /global unUserDataCheckbox

  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 error 0 +2
    Abort

  ; Title
  ${NSD_CreateLabel} 0 0 100% 24u "Uninstall Options"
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

  ; Note: DO NOT check the box by default (leave unchecked for safety)
  ; The checkbox starts unchecked

  nsDialogs::Show
FunctionEnd

Function unUserDataPageLeave
  ; No validation needed, just capture the checkbox state
  ; The state is stored in $uninstallUserData
FunctionEnd

;----------------------------------------------------------------------
; customUninstall — inserted in uninstaller.nsh AFTER files extracted
  ; But BEFORE actual deletion, runs in uninstall section
;----------------------------------------------------------------------
!macro customUninstall
  ; Check if user wants to delete data
  ${NSD_GetState} $unUserDataCheckbox $0
  
  ; If checked ($0 == 1), delete data
  StrCmp $0 1 0 +6
    ; Delete user data directory
    SetDetailsPrint both
    DetailPrint "Deleting user data..."
    
    ; Remove user data directory recursively (radiology-electron)
    RMDir /r "$APPDATA\radiology-electron"
    
    DetailPrint "User data deleted."
    Goto endUserDataCheck
    
  ; Else: keep data
  SetDetailsPrint both
  DetailPrint "Preserving user data..."
  DetailPrint "User data kept at $APPDATA\radiology-electron"
  
  endUserDataCheck:
!macroend

!endif ; !ifndef BUILD_UNINSTALLER
