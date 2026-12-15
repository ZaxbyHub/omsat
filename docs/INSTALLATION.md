# Installation Guide

This guide covers installing OMSAT-C for clinical use.

## Quick Start

### For End Users

1. Download `OMSAT-C-1.0.25-setup.exe`
2. Double-click to run
3. Follow installation wizard
4. Wait for completion (usually 1-5 minutes)
5. Launch OMSAT-C from desktop

### For IT Administrators

```powershell
# Silent installation
.\OMSAT-C-1.0.25-setup.exe /S

# Verify installation
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
```

See [Air-Gapped Deployment](AIR_GAPPED_DEPLOYMENT.md) for enterprise deployment.

## System Requirements

### Minimum Requirements

| Component | Specification |
|-----------|---------------|
| Operating System | Windows 10 64-bit (1903+) |
| Processor | Intel/AMD x64, 2+ cores |
| Memory | 4 GB RAM |
| Storage | 2 GB free space |
| Display | 1280x720 resolution |
| Audio | Working microphone |

### Recommended Specifications

| Component | Specification |
|-----------|---------------|
| Operating System | Windows 11 64-bit |
| Processor | Intel 10th-gen i5 or better (4+ cores) |
| Memory | 8 GB RAM |
| Storage | 5 GB free space (SSD preferred) |
| Display | 1920x1080 resolution |
| Audio | Quality external microphone |

### Not Supported

- Windows 7/8/8.1
- 32-bit Windows
- macOS
- Linux (see future roadmap)
- ARM processors (Surface Pro X, etc.)

## Download

### Official Distribution

Obtain the installer from your organization's software repository or authorized distributor.

**File:** `OMSAT-C-1.0.25-setup.exe`\
**Contents:** Bundles the Python 3.11 runtime, the MedASR model assets, and the Electron app — see `RUNTIME_MANIFEST.md` and `models/MODEL_MANIFEST.md`  
**SHA256:** See `radiology-electron/release/INSTALLER_MANIFEST.md`, generated at build time by `scripts/build_and_verify_installer.py` (not committed to the repo; obtain it alongside the installer from the build machine or release package)

### Verify Download

Before installing, verify the file integrity:

**PowerShell:**
```powershell
$expectedHash = "YOUR_SHA256_HASH_HERE"
$actualHash = (Get-FileHash OMSAT-C-1.0.25-setup.exe -Algorithm SHA256).Hash

if ($actualHash -eq $expectedHash) {
    Write-Host "✓ File verified" -ForegroundColor Green
} else {
    Write-Host "✗ Hash mismatch!" -ForegroundColor Red
}
```

**Command Prompt:**
```cmd
certutil -hashfile OMSAT-C-1.0.25-setup.exe SHA256
```

## Installation Methods

### Method 1: Interactive Installation (Recommended for Individuals)

1. **Launch Installer**
   - Double-click `OMSAT-C-1.0.25-setup.exe`
   - If Windows SmartScreen appears, click "More info" → "Run anyway"

2. **License Agreement**
   - Read the license agreement
   - Check "I accept the agreement"
   - Click "Next"

3. **Select Destination**
   - Default: `%LOCALAPPDATA%\Programs\OMSAT-C`
   - Choose different location if needed
   - Click "Next"

4. **Ready to Install**
   - Review the "Ready to Install" page
   - **Note:** Installation usually takes 1-5 minutes
   - Click "Install"

5. **Wait for Installation**
   - Progress bar shows extraction progress
   - Do not close or cancel
   - Large files are being extracted

6. **Completion**
   - Check "Launch OMSAT-C" (optional)
   - Click "Finish"

### Method 2: Silent Installation (Recommended for IT Departments)

**Command:**
```powershell
OMSAT-C-1.0.25-setup.exe /S
```

**Options:**
```powershell
# Silent install with custom directory
OMSAT-C-1.0.25-setup.exe /S /D=C:\Custom\Path

# Silent install and create log
OMSAT-C-1.0.25-setup.exe /S /LOG="C:\install.log"
```

**Verification:**
```powershell
# Check if installed
if (Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe") {
    Write-Host "Installation successful"
}
```

### Method 3: Network Deployment

**Group Policy / SCCM:**

```powershell
# Detection method script (version range comparison: matches 1.0.25 or later)
$installPath = "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
if (Test-Path $installPath) {
    $version = [version](Get-Item $installPath).VersionInfo.FileVersion
    $required = [version]"1.0.25"
    if ($version -ge $required) {
        exit 0  # Installed
    }
}
exit 1  # Not installed
```

**Installation command:**
```
OMSAT-C-1.0.25-setup.exe /S
```

## Post-Installation

### First Launch

1. **Initial Startup** (5-10 minutes on first run)
   - Application initializes Python runtime
   - The sherpa-onnx MedASR backend loads. Release builds bundle the sherpa-onnx engine only: the OpenVINO fallback weights are optional and not shipped (no public source), so `INFERENCE_BACKEND=openvino` reports an error instead of loading a model
   - Progress shown in status bar
   - Wait for the status bar to show Ready

2. **Audio Setup**
   - Open Settings (gear button in the header, or `Ctrl + ,`)
   - Settings → Audio Device
   - Pick your microphone from the dropdown, or leave Default Device
   - Record a short test; if the result is poor, adjust the high-pass filter in Settings → Audio Input Processing

3. **Vocabulary Setup** (Optional)
   - Settings → Training & Vocabulary
   - Turn on Training Mode (or press `F2`) and correct words in the transcript; the corrections are saved for next time

### Verifying Installation

**Check all components:**

```powershell
# Check executable
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"

# Check Python runtime
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\python-runtime\Scripts\python.exe"

# Check AI model (both files are required)
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\data\models\medasr-onnx\model.int8.onnx"
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\data\models\medasr-onnx\tokens.txt"

# Check vocabulary
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\data\vocabulary\radlex-core.json"
```

**Run automated test:**
```powershell
# From project root (for IT validation)
.\scripts\test_install.ps1 -InstallerPath ".\radiology-electron\release\1.0.25\OMSAT-C-1.0.25-setup.exe" -SkipLaunchTest
```

## Uninstallation

### Standard Uninstall

**Via Settings:**
1. Windows Settings → Apps → Installed apps
2. Find "OMSAT-C"
3. Click "..." → Uninstall
4. Follow prompts

**Via Control Panel:**
1. Control Panel → Programs → Programs and Features
2. Select "OMSAT-C"
3. Click "Uninstall"
4. Follow prompts

### Silent Uninstall

```powershell
# Silent uninstall
"$env:LOCALAPPDATA\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S
```

### Complete Removal (Including User Data)

```powershell
# Run uninstaller
"$env:LOCALAPPDATA\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S

# Wait for completion
Start-Sleep -Seconds 10

# Remove remaining user data (optional)
Remove-Item "$env:APPDATA\OMSAT-C" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\OMSAT-C" -Recurse -Force -ErrorAction SilentlyContinue
```

### Preserve User Data

User data is stored separately and optionally preserved:

| Data Type | Location | Preserved by Default |
|-----------|----------|---------------------|
| Settings | Renderer localStorage (`omsat-c-storage`) in the profile under `%APPDATA%\OMSAT-C` | ✅ Yes |
| User Vocabulary | `%APPDATA%\OMSAT-C\user_vocab.json` | ✅ Yes |
| Logs | `%APPDATA%\OMSAT-C\logs\main.log` and `%APPDATA%\OMSAT-C\worker.log` | ✅ Yes |
| Model Cache | `%APPDATA%\OMSAT-C\hf_cache\` | ✅ Yes |
| Transcripts | User-defined location | ✅ Yes |

To preserve during uninstall: **Uncheck** "Also delete all user data and settings"

## Troubleshooting Installation

### "Windows protected your PC" (SmartScreen)

**Cause:** Installer is not code-signed  
**Solution:**
1. Click "More info"
2. Click "Run anyway"
3. Verify SHA256 hash matches expected value

### Installation Takes Too Long

**Expected:** usually 1-5 minutes (about 40 seconds on a 16-core desktop PC
with Microsoft Defender on). The last step unpacks the Python runtime with up to
four processes in parallel; the details pane shows `Unpacking the Python
runtime (parallel)...` while it runs.  
**If stuck >15 minutes:**
1. Check disk space (need 2 GB)
2. Check Task Manager for activity
3. Cancel and retry
4. Restart computer and retry

### "Installation Failed" Error

If the Python runtime cannot be unpacked (for example the disk is full or
security software blocks a file), the installer removes what it installed -
the files it copied, and the shortcuts, uninstall entry and installer copy
it created (a shortcut, registry entry or installer copy that existed
before the install is left as it was) - shows an error,
and a silent install (`/S`) exits with code 2, so a partly unpacked runtime
is never left in place. Only those files are removed: if the installation
folder already held other files (for example `/D=` pointed at an existing
folder), they are left as they were, and the folder itself is removed only
if it ends up empty. The unpack step gives up after 30 minutes (the
installer stops a hung unpack step after 32 minutes without output), which
also ends in this rollback. When
upgrading, the previous version has already been removed at that point, so
OMSAT-C stays uninstalled until the installer succeeds; fix the cause and
run the installer again.

**"The installation folder already contains OMSAT-C files."** Before it
writes anything into the installation folder (and after it has removed a
previously installed version), the installer checks that none of the files
it would put there - the application's files, the runtime archives, the
uninstaller - already exists, for example because a copy of OMSAT-C was
copied there or left behind without being uninstalled. If one does, it shows
this message and stops with exit code 2 without changing anything in that
folder. Choose an empty folder, or uninstall OMSAT-C first, then run the
installer again.

**"The installation folder already contains OMSAT-C runtime files."** The
unpack step never writes over an existing file either. Before writing anything it
checks that none of the files and folders it would create under
`resources\python-runtime` already exists - for example a copy of OMSAT-C
that was copied there, or left behind without being uninstalled. If one
does, it stops without writing anything, the installer rolls back as
described above (those existing files are left as they were), shows this
message, and a silent install exits with code 2. Choose an empty folder, or
uninstall OMSAT-C first, then run the installer again. Upgrading an
installed version is not affected: the installer removes the previous
version before this step.

**Exit code when the installer elevates.** For a per-user installation (the
default, and what `/S` does unless `/allusers` is given or an all-users
installation already exists) the installer runs as one process and its exit
code is the result above. If a user without administrator rights chooses
"Anyone who uses this computer", or runs `/S` with `/allusers` or over an
existing all-users installation, the installer starts an elevated copy of itself (UAC
prompt) and the first process waits for it. The first process's exit code
then comes from electron-builder's UAC plugin, which documents that it sets
the waiting process's exit code to the elevated copy's (`UAC.nsh`,
`UAC_RunElevated`); this path has not been tested here, because it needs a
UAC prompt. For scripted all-users deployments, start the installer from an
already elevated prompt: there is then no second process and the exit code
is the installer's own.

**"Installation incomplete" when starting OMSAT-C.** If the installer was
stopped (closed from Task Manager, power loss) after registering the app
but before it finished unpacking the Python runtime, OMSAT-C reports
`Initialization failed: INSTALLATION_INCOMPLETE` and asks you to run the
installer again. Do so: it replaces the incomplete installation.

**Check:**
1. Sufficient disk space
2. Administrator privileges
3. Antivirus not blocking installer
4. No conflicting installations

**Logs:**

`scripts/test_install.ps1` (the installer smoke-test script) writes:
```
%TEMP%\omsat-install-log.txt
%TEMP%\omsat-install-error.txt
```

The installed application itself logs to `%APPDATA%\OMSAT-C\logs\main.log`
(main process) and `%APPDATA%\OMSAT-C\worker.log` (Python inference worker).

### Post-Install: Application Won't Start

**Checks:**
```powershell
# Check if files exist
Get-ChildItem "$env:LOCALAPPDATA\Programs\OMSAT-C" -Recurse | 
    Select-Object Name, Length | 
    Format-Table -AutoSize

# Check Event Viewer
Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddMinutes(-10)} |
    Where-Object { $_.Message -like "*OMSAT*" -or $_.Message -like "*omsat*" }
```

## Advanced Topics

### Custom Installation Directory

**Interactive:** Select custom path during installation  
**Silent:** Use `/D` parameter (must be last parameter)

```powershell
OMSAT-C-1.0.25-setup.exe /S /D=C:\OMSAT
```

### Registry Entries

Installation creates registry entries at:
```
HKEY_CURRENT_USER\Software\OMSAT-C
HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\OMSAT-C
```

### Firewall Rules

OMSAT-C does not require network access. No firewall rules needed.

### Antivirus Exclusions

If antivirus interferes:
- Exclude: `%LOCALAPPDATA%\Programs\OMSAT-C\`
- Exclude: `%APPDATA%\OMSAT-C\`

## Getting Help

### Documentation

- Installation: This document
- User Guide: `docs/USER_GUIDE.md`
- Air-Gapped Deployment: `docs/AIR_GAPPED_DEPLOYMENT.md`
- Upgrade Guide: `docs/UPGRADE_GUIDE.md`

### Support Resources

1. Check documentation
2. Review troubleshooting section
3. Check logs: `%APPDATA%\OMSAT-C\logs\main.log` (main process) and `%APPDATA%\OMSAT-C\worker.log` (inference worker)
4. Contact IT support with logs

## Version History

See `CHANGELOG.md` for detailed version history.

---

**Version:** 1.0.25\
**Last Updated:** 2026-12-13\
**Document:** docs/INSTALLATION.md
