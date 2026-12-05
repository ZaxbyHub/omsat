; installer.nsh — Custom NSIS installer hooks for OMSAT-C
; Provides progress feedback during the ~1.5 GB installation and unpacks
; the Python runtime in parallel (customInstall below). Measured on a
; Core Ultra 7 258V laptop with Defender real-time protection on: about
; 41 s for a silent install (v1.0.23's single-threaded install: ~306 s).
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
  ${NSD_CreateLabel} 0 40u 100% 60u "This installation includes AI and machine learning components$\r$\n(approximately 1.5 GB). Installation usually takes 1 to 5 minutes,$\r$\ndepending on your disk, processor and security software.$\r$\n$\r$\nPlease do not close or cancel the installer during this process."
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
; are extracted by installApplicationFiles (and after the uninstaller,
; registry entries and shortcuts are written).
;
; Parallel runtime unpack (install-speed design). The build packed the
; Python runtime's site-packages into
; resources\python-runtime\omsat-runtime-payload.zip (build/afterPack.js),
; which electron-builder embedded as-is (nsis.preCompressedFileExtensions).
; scripts/runtime_payload.py, run here by the just-installed interpreter,
; checks the .zip/.pth files embedded outside the archive, extracts it with
; min(4, CPUs) worker processes (at least 1), checks the size and SHA-256 of
; every file against the archive's manifest, deletes the archive and exits 0.
; On any failure it removes what it extracted and exits non-zero; the install
; then rolls back - the just-written uninstaller runs silently in place
; (files, shortcuts, registry; removed here directly if it cannot run), the
; install directory is removed - and aborts (exit code 2), so a partial
; runtime is never shipped. On an upgrade the previous version was already
; uninstalled before this point (installSection.nsh), so a failed upgrade
; leaves no version installed.
; -I: ignore PYTHON* variables, user site and the script's directory.
;----------------------------------------------------------------------
!define OMSAT_RUNTIME_DIR "$INSTDIR\resources\python-runtime"

!macro customInstall
  SetDetailsPrint both
  DetailPrint "Unpacking the Python runtime (parallel)..."
  File "/oname=$PLUGINSDIR\omsat_runtime_payload.py" "${PROJECT_DIR}\scripts\runtime_payload.py"
  nsExec::ExecToLog '"${OMSAT_RUNTIME_DIR}\Scripts\python.exe" -I -B "$PLUGINSDIR\omsat_runtime_payload.py" unpack "${OMSAT_RUNTIME_DIR}"'
  Pop $0
  ${If} $0 != "0"
    DetailPrint "The Python runtime could not be unpacked (unpacker result: $0). Rolling back."
    ; Leave the install directory first: it is the current directory, which
    ; would keep RMDir from removing it.
    SetOutPath "$TEMP"
    ${If} $installMode == "all"
      StrCpy $1 "/allusers"
    ${Else}
      StrCpy $1 "/currentuser"
    ${EndIf}
    ClearErrors
    ExecWait '"$INSTDIR\${UNINSTALL_FILENAME}" /S $1 _?=$INSTDIR' $2
    ${If} ${Errors}
    ${OrIf} $2 != "0"
      ; The uninstaller could not run or did not finish: remove what it
      ; would have removed (registry entries, shortcuts) here, the same
      ; keys and links its uninstall section deletes.
      DetailPrint "The uninstaller did not complete (result $2); removing the registry entries and shortcuts directly."
      DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"
      !ifdef UNINSTALL_REGISTRY_KEY_2
        DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"
      !endif
      DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"
      Delete "$newDesktopLink"
      Delete "$newStartMenuLink"
    ${EndIf}
    ; With _?= the uninstaller cannot delete itself; this also removes the
    ; files if it did not run. Like the uninstaller's own RMDir /r, it
    ; removes the whole install directory.
    RMDir /r "$INSTDIR"
    MessageBox MB_OK|MB_ICONSTOP "OMSAT-C could not be installed: the Python runtime failed to unpack (result $0).$\r$\nNothing was left installed. Check free disk space and that no security software blocked the installer, then run it again." /SD IDOK
    SetErrorLevel 2
    Abort "Installation failed: the Python runtime could not be unpacked."
  ${EndIf}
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
