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

!endif ; !ifndef BUILD_UNINSTALLER
