; installer.nsh — Custom NSIS installer hooks for OMSAT-C
; Provides progress feedback during the ~1.5 GB installation and unpacks
; the Python runtime in parallel (customInstall below). Measured on a
; AMD Ryzen 9 5950X desktop (16 cores) with Defender real-time protection
; on: 35-41 s for a silent install (v1.0.23's single-threaded install:
; 232-306 s).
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
!include "FileFunc.nsh"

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
; every file against the archive's manifest, re-checks the whole tree,
; deletes the archive (best effort) and exits 0. On any failure it removes
; what it extracted and exits non-zero (its own deadline: 1800 s). nsExec's
; /TIMEOUT is a limit on silence, not on run time: it restarts at every line
; of output (Contrib/nsExec/nsexec.c, dwLastOutput) and then terminates the
; unpacker process only, not its workers. The unpacker's deadline starts
; right after its first line, and any later line only pushes /TIMEOUT further
; out, so its own deadline always comes first; /TIMEOUT only ends an
; unpacker that hangs, and the result "timeout" then leads to the rollback.
; -I: ignore PYTHON* variables, user site and the script's directory.
;
; Rollback (unpack failed): remove exactly what this install wrote, never
; the install directory as a whole - silent /D= is used verbatim and the
; directory page only appends \OMSAT-C when the name is not already in the
; path, so $INSTDIR can be a folder that holds other files (e.g. /D= pointed
; at Documents). It does not run the just-written uninstaller either: that
; ends in RMDir /r $INSTDIR (electron-builder uninstaller.nsh). Nothing here
; deletes a directory recursively, and nothing deletes a file this install
; did not write - resources\python-runtime included. Ownership is proven
; before anything is written: right after the previous version is
; uninstalled, and before installApplicationFiles writes its first file,
; omsatInstallDirPreflight (customUnInstallCheck below) checks every path
; the installer writes into $INSTDIR before customInstall (generated per
; build by build/afterPack.js) and quits with exit code 2, having written
; nothing, if one exists. A file it then cannot write (NSIS lets a File or
; CopyFiles failure be skipped) is simply absent, so every file at one of
; those paths when the rollback runs is this run's own. The same preflight
; records (omsatRecordOutsidePaths) whether each path outside $INSTDIR that
; the rollback can remove already existed: the shortcuts, the start-menu
; folder, the three registry keys and the installer copy kept for updates
; with its folder. Removed: those of them that did not exist before this
; run (one that did is left, even if this run overwrote it); the files the
; installer itself embedded outside the app archive ("I" lines of the
; build-time list python-runtime\omsat-runtime-files.txt, runtime_payload.py
; ROLLBACK_LIST; afterPack fails the build unless each is a checked path);
; the unpack's files and directories ("F"/"D" lines) ONLY if the unpacker's
; ownership marker holds this run's token ($PLUGINSDIR, passed as
; --owner-token): the unpacker writes it only after checking that none of
; those paths existed (otherwise it exits 4 having written nothing), so then
; every listed file present is its own (omsatRemoveListed); every file the
; app archive placed, listed from electron-builder's extraction folder
; $PLUGINSDIR\7z-out (extractAppPackage.nsh copies it into $INSTDIR;
; omsatRemoveCopied); directories only if that left them empty; the
; uninstaller. $INSTDIR itself is
; removed only if empty. If nsExec's timeout ended the unpacker, its workers
; notice (their stdin pipe from it closes) and exit; the rollback waits a few
; seconds for that.
; Then: error message, exit code 2 (an elevated inner instance's exit
; code reaches the outer one through the UAC plugin: UAC.nsh, UAC_RunElevated
; "$2 ... ExitCode of the elevated fork process (The NSIS errlvl is also
; set)"). On an upgrade the previous version was already uninstalled before
; this point (installSection.nsh), so a failed upgrade leaves no version
; installed.
;----------------------------------------------------------------------
!define OMSAT_RUNTIME_DIR "$INSTDIR\resources\python-runtime"
; Python-side deadline (runtime_payload.py DEFAULT_TIMEOUT_S = 1800 s) plus
; two minutes for its own cleanup, counted from the unpacker's last output.
!define OMSAT_UNPACK_TIMEOUT_MS 1920000
; runtime_payload.py ROLLBACK_LIST (written by pack, shipped in the app archive)
!define OMSAT_ROLLBACK_LIST "omsat-runtime-files.txt"
; runtime_payload.py OWNED_MARKER (written by unpack once its preflight passed)
!define OMSAT_OWNED_MARKER "omsat-payload-owned.json"

;----------------------------------------------------------------------
; Install-folder preflight. electron-builder's install section uninstalls
; the previous version (uninstallOldVersion; its uninstaller ends in
; RMDir /r of that install folder), calls handleUninstallResult, and only
; then writes into $INSTDIR (installApplicationFiles: the app archive via
; $PLUGINSDIR\7z-out and CopyFiles, then each pre-compressed file with
; File, then the uninstaller). handleUninstallResult inserts
; customUnInstallCheck (and, for an all-users install, which then also
; uninstalls a per-user copy, customUnInstallCheckCurrentUser) in place of
; its default checks, so both macros repeat those checks
; (omsatUninstallResult) and the last one to run checks the folder.
; build/afterPack.js writes this include for every NSIS build: macro
; omsatInstallPathChecks, one omsatCheckInstallPath line per file the app
; archive or a pre-compressed file puts into $INSTDIR.
!include "${PROJECT_DIR}\build\omsat-install-paths.generated.nsh"

!macro omsatCheckInstallPath REL
  ${If} ${FileExists} "$INSTDIR\${REL}"
    StrCpy $R9 "${REL}"
  ${EndIf}
!macroend

; Paths outside $INSTDIR that the rollback (customInstall) can remove or
; change. The preflight records, before electron-builder writes any of
; them, whether each one already existed: "0" = Windows reported it absent,
; so whatever is there when the rollback runs was put there by this run;
; "1" = it existed, or its state could not be read. The rollback removes a
; path only when its variable is "0", so an empty variable (no preflight
; ran) also leaves it. On an upgrade the previous version's uninstaller has
; already run by then (uninstallOldVersion comes first) and removed its
; shortcuts and registry keys, so those count as absent and a failed
; upgrade still removes the ones this run wrote.
Var /GLOBAL omsatHadDesktopLink
Var /GLOBAL omsatHadStartMenuLink
!ifdef MENU_FILENAME
  Var /GLOBAL omsatHadMenuDir
!endif
Var /GLOBAL omsatHadUninstallKey
!ifdef UNINSTALL_REGISTRY_KEY_2
  Var /GLOBAL omsatHadUninstallKey2
!endif
Var /GLOBAL omsatHadInstallKey
!ifdef APP_INSTALLER_STORE_FILE
  Var /GLOBAL omsatHadStoreFile
  Var /GLOBAL omsatHadStoreDir
!endif

; VAR = "0" only if GetFileAttributesW fails with ERROR_FILE_NOT_FOUND (2)
; or ERROR_PATH_NOT_FOUND (3); any other result (including access denied)
; means "1". Works for files and directories alike. Uses $R8 and $R9.
!macro omsatRecordPath VAR PATH
  StrCpy $R9 "${PATH}"
  System::Call 'kernel32::GetFileAttributesW(w R9) i .R9 ?e'
  Pop $R8
  StrCpy ${VAR} "1"
  ${If} $R9 = -1
    ${If} $R8 = 2
    ${OrIf} $R8 = 3
      StrCpy ${VAR} "0"
    ${EndIf}
  ${EndIf}
!macroend

; VAR = "0" only if the key cannot be opened (EnumRegKey sets the error
; flag). DeleteRegKey opens a key the same way before deleting it, so a key
; that exists but cannot be opened would not be deleted either. Uses $R9.
!macro omsatRecordRegKey VAR KEY
  StrCpy ${VAR} "1"
  ClearErrors
  EnumRegKey $R9 SHELL_CONTEXT "${KEY}" 0
  ${If} ${Errors}
    StrCpy ${VAR} "0"
  ${EndIf}
  ClearErrors
!macroend

!macro omsatRecordOutsidePaths
  !insertmacro omsatRecordPath $omsatHadDesktopLink "$newDesktopLink"
  !insertmacro omsatRecordPath $omsatHadStartMenuLink "$newStartMenuLink"
  !ifdef MENU_FILENAME
    !insertmacro omsatRecordPath $omsatHadMenuDir "$SMPROGRAMS\${MENU_FILENAME}"
  !endif
  !insertmacro omsatRecordRegKey $omsatHadUninstallKey "${UNINSTALL_REGISTRY_KEY}"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    !insertmacro omsatRecordRegKey $omsatHadUninstallKey2 "${UNINSTALL_REGISTRY_KEY_2}"
  !endif
  !insertmacro omsatRecordRegKey $omsatHadInstallKey "${INSTALL_REGISTRY_KEY}"
  !ifdef APP_INSTALLER_STORE_FILE
    ; installApplicationFiles copies the installer there in the per-user
    ; context (installSection.nsh / installUtil.nsh copyFile).
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    !insertmacro omsatRecordPath $omsatHadStoreFile "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    !insertmacro omsatRecordPath $omsatHadStoreDir "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}\.."
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  !endif
!macroend

!macro omsatInstallDirPreflight
  Push $R9
  Push $R8
  StrCpy $R9 ""
  !insertmacro omsatInstallPathChecks
  ${If} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    StrCpy $R9 "${UNINSTALL_FILENAME}"
  ${EndIf}
  !ifdef UNINSTALLER_ICON
    ${If} ${FileExists} "$INSTDIR\uninstallerIcon.ico"
      StrCpy $R9 "uninstallerIcon.ico"
    ${EndIf}
  !endif
  ${If} $R9 != ""
    MessageBox MB_OK|MB_ICONSTOP "OMSAT-C could not be installed: the installation folder already contains OMSAT-C files ($INSTDIR\$R9).$\r$\nChoose an empty folder, or uninstall OMSAT-C first, then run the installer again. Nothing in that folder was changed." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro omsatRecordOutsidePaths
  Pop $R8
  Pop $R9
!macroend

; electron-builder's own handleUninstallResult checks (installUtil.nsh),
; which a customUnInstallCheck macro replaces: an uninstaller that could not
; be started is only reported; one that failed stops the install.
!macro omsatUninstallResult
  ${If} ${Errors}
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
  ${ElseIf} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro customUnInstallCheck
  !insertmacro omsatUninstallResult
  ${If} $installMode != "all"
    !insertmacro omsatInstallDirPreflight
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro omsatUninstallResult
  !insertmacro omsatInstallDirPreflight
!macroend

; omsatRemoveListed: remove what ROLLBACK_LIST names, paths relative to the
; runtime root: "I <path>" (written by the installer itself): Delete, always;
; "F <path>": Delete and "D <path>": non-recursive RMDir, deepest first, only
; when OMSAT_OWNED_MARKER is a file holding exactly this run's token. A
; missing list removes nothing.
Function omsatRemoveListed
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  StrCpy $R4 "0"
  ClearErrors
  FileOpen $R0 "${OMSAT_RUNTIME_DIR}\${OMSAT_OWNED_MARKER}" r
  ${IfNot} ${Errors}
    FileReadUTF16LE $R0 $R1
    FileClose $R0
    ${If} $R1 S== $PLUGINSDIR
      StrCpy $R4 "1"
    ${EndIf}
  ${EndIf}
  ClearErrors
  FileOpen $R0 "${OMSAT_RUNTIME_DIR}\${OMSAT_ROLLBACK_LIST}" r
  ${IfNot} ${Errors}
    ${Do}
      ClearErrors
      FileReadUTF16LE $R0 $R1
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      ${Do}
        StrCpy $R3 $R1 1 -1
        ${If} $R3 == "$\r"
        ${OrIf} $R3 == "$\n"
          StrCpy $R1 $R1 -1
        ${Else}
          ${ExitDo}
        ${EndIf}
      ${Loop}
      StrCpy $R2 $R1 2
      StrCpy $R1 $R1 "" 2
      ${If} $R1 != ""
        ${If} $R2 == "I "
          Delete "${OMSAT_RUNTIME_DIR}\$R1"
        ${ElseIf} $R4 == "1"
          ${If} $R2 == "F "
            Delete "${OMSAT_RUNTIME_DIR}\$R1"
          ${ElseIf} $R2 == "D "
            RMDir "${OMSAT_RUNTIME_DIR}\$R1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${Loop}
    FileClose $R0
  ${EndIf}
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; omsatRemoveCopied: Push "" (the root) or "\sub\dir", then Call. For each
; entry under "$PLUGINSDIR\7z-out<rel>": a file -> Delete "$INSTDIR<rel>\name";
; a directory -> recurse, then a NON-recursive RMDir (removed only if what
; this install put there was all it held).
Function omsatRemoveCopied
  Exch $R0
  Push $R1
  Push $R2
  ClearErrors
  FindFirst $R1 $R2 "$PLUGINSDIR\7z-out$R0\*.*"
  ${DoUntil} ${Errors}
    ${If} $R2 != "."
    ${AndIf} $R2 != ".."
      ${If} ${FileExists} "$PLUGINSDIR\7z-out$R0\$R2\*.*"
        Push "$R0\$R2"
        Call omsatRemoveCopied
        RMDir "$INSTDIR$R0\$R2"
      ${Else}
        Delete "$INSTDIR$R0\$R2"
      ${EndIf}
    ${EndIf}
    ClearErrors
    FindNext $R1 $R2
  ${Loop}
  FindClose $R1
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

!macro customInstall
  SetDetailsPrint both
  DetailPrint "Unpacking the Python runtime (parallel)..."
  File "/oname=$PLUGINSDIR\omsat_runtime_payload.py" "${PROJECT_DIR}\scripts\runtime_payload.py"
  nsExec::ExecToLog /TIMEOUT=${OMSAT_UNPACK_TIMEOUT_MS} '"${OMSAT_RUNTIME_DIR}\Scripts\python.exe" -I -B "$PLUGINSDIR\omsat_runtime_payload.py" unpack "${OMSAT_RUNTIME_DIR}" --owner-token "$PLUGINSDIR"'
  Pop $0
  ${If} $0 != "0"
    DetailPrint "The Python runtime could not be unpacked (unpacker result: $0). Rolling back."
    ; Leave the install directory first: it is the current directory, which
    ; would keep RMDir from removing it.
    SetOutPath "$TEMP"
    ; Registry entries and shortcuts: the same keys and links the
    ; uninstall section deletes, but only those the preflight found absent
    ; (omsatRecordOutsidePaths); one that existed before this run is left.
    ; Unlike the uninstall section, no WinShell::UninstAppUserModelId: the
    ; app ID's Jump List history may come from an earlier installation, and
    ; nothing here proves this run created it. Leaving it is harmless.
    ${If} $omsatHadStartMenuLink == "0"
      WinShell::UninstShortcut "$newStartMenuLink"
      Delete "$newStartMenuLink"
    ${EndIf}
    ${If} $omsatHadDesktopLink == "0"
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
    ${EndIf}
    !ifdef MENU_FILENAME
      ${If} $omsatHadMenuDir == "0"
        RMDir "$SMPROGRAMS\${MENU_FILENAME}"
      ${EndIf}
    !endif
    ${If} $omsatHadUninstallKey == "0"
      DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"
    ${EndIf}
    !ifdef UNINSTALL_REGISTRY_KEY_2
      ${If} $omsatHadUninstallKey2 == "0"
        DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"
      ${EndIf}
    !endif
    ${If} $omsatHadInstallKey == "0"
      DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"
    ${EndIf}
    System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
    ${If} $0 == "timeout"
      ; nsExec ended the unpacker only; give its workers time to see their
      ; stdin pipe close and exit before their files are removed.
      Sleep 5000
    ${EndIf}
    ; Files: exactly what the unpack step could write (the build-time list,
    ; itself shipped in the app archive, so it goes before the archive's
    ; files), then exactly what the app archive placed.
    SetDetailsPrint none
    Call omsatRemoveListed
    ${If} ${FileExists} "$PLUGINSDIR\7z-out\*.*"
      Push ""
      Call omsatRemoveCopied
    ${Else}
      SetDetailsPrint both
      DetailPrint "The list of extracted application files is not available; they were left in $INSTDIR."
      SetDetailsPrint none
    ${EndIf}
    Delete "$INSTDIR\${UNINSTALL_FILENAME}"
    !ifdef UNINSTALLER_ICON
      Delete "$INSTDIR\uninstallerIcon.ico"
    !endif
    !ifdef APP_INSTALLER_STORE_FILE
      ${If} $installMode == "all"
        SetShellVarContext current
      ${EndIf}
      ${If} $omsatHadStoreFile == "0"
        Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
      ${EndIf}
      ${If} $omsatHadStoreDir == "0"
        ${GetParent} "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $1
        RMDir "$1"
      ${EndIf}
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    !endif
    RMDir "$INSTDIR"
    SetDetailsPrint both
    ${If} ${FileExists} "$INSTDIR\*.*"
      DetailPrint "$INSTDIR was kept: it holds files this installer did not put there."
    ${EndIf}
    ${If} $0 == "4"
      MessageBox MB_OK|MB_ICONSTOP "OMSAT-C could not be installed: the installation folder already contains OMSAT-C runtime files ($INSTDIR\resources\python-runtime).$\r$\nChoose an empty folder, or uninstall OMSAT-C first, then run the installer again. The files, shortcuts and uninstall entry this installer created were removed; anything that was there before it ran was left in place." /SD IDOK
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP "OMSAT-C could not be installed: the Python runtime failed to unpack (result $0).$\r$\nThe files, shortcuts and uninstall entry this installer created were removed; anything that was there before it ran was left in place. Check free disk space and that no security software blocked the installer, then run it again." /SD IDOK
    ${EndIf}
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
