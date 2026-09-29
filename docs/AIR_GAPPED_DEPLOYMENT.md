# Air-Gapped Deployment Guide

This guide covers deploying OMSAT-C in air-gapped (offline) clinical environments where no internet connection is available.

## Overview

OMSAT-C is designed for air-gapped deployment. The installer bundles all required components:
- Python 3.11 runtime
- OpenVINO inference engine
- MedASR medical speech model assets
- Vocabulary files and post-processing data
- Electron application

**Installer contents:** the Python 3.11 runtime, the MedASR model assets, and the Electron app. `RUNTIME_MANIFEST.md` is the authority for the bundled runtime; `models/MODEL_MANIFEST.md` for the model assets; `INSTALLER_MANIFEST.md` for the build and checksums.  
**Installation time:** 5-15 minutes depending on hardware

## Prerequisites

### System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| OS | Windows 10 64-bit | Windows 11 64-bit |
| CPU | Intel/AMD x64 | Intel 10th-gen i5 or better |
| RAM | 4 GB | 8 GB |
| Storage | 2 GB free | 5 GB free |
| Display | 1280x720 | 1920x1080 |

### Pre-Installation Checklist

- [ ] Verify system meets minimum requirements
- [ ] Ensure 2 GB free disk space
- [ ] Obtain the installer file: `OMSAT-C-1.0.23-setup.exe`
- [ ] Verify installer integrity (SHA256 checksum)
- [ ] Ensure user has administrator privileges (for installation)

## Installation

### Step 1: Verify Installer Integrity

Before installing, verify the installer hasn't been corrupted during transfer:

**PowerShell:**
```powershell
Get-FileHash OMSAT-C-1.0.23-setup.exe -Algorithm SHA256
```

**Command Prompt:**
```cmd
certutil -hashfile OMSAT-C-1.0.23-setup.exe SHA256
```

Compare the output with the SHA256 value in `INSTALLER_MANIFEST.md`.

### Step 2: Run Installer

**Interactive Installation (GUI):**
```powershell
.\OMSAT-C-1.0.23-setup.exe
```

**Silent Installation (Command Line):**
```powershell
.\OMSAT-C-1.0.23-setup.exe /S
```

The silent installation:
- Installs to `%LOCALAPPDATA%\Programs\OMSAT-C` (per-user)
- Creates Start Menu and Desktop shortcuts
- Shows no GUI dialogs
- Takes 5-15 minutes depending on hardware

### Step 3: Wait for Installation

**Important:** The installation extracts the bundled AI/ML components (Python runtime, model assets, application files). Do not:
- Close the installer window
- Shut down the computer
- Cancel the installation

The installer will show a "Ready to Install" warning about the installation duration.

### Step 4: Verify Installation

After installation completes:

```powershell
# Check installation directory exists
Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"

# Check key files
Get-ChildItem "$env:LOCALAPPDATA\Programs\OMSAT-C" -Recurse | 
    Where-Object { $_.Name -match "(python|model|OMSAT-C)" } |
    Select-Object FullName, Length
```

## Automated Testing

Use the provided PowerShell test script:

```powershell
# From project root
.\scripts\test_install.ps1 -InstallerPath ".\radiology-electron\release\1.0.23\OMSAT-C-1.0.23-setup.exe"
```

**Test options:**
```powershell
# Skip network block test (if network is available)
.\scripts\test_install.ps1 -InstallerPath "..." -SkipNetworkBlock

# Skip application launch test
.\scripts\test_install.ps1 -InstallerPath "..." -SkipLaunchTest

# Custom timeout (default 300 seconds)
.\scripts\test_install.ps1 -InstallerPath "..." -TimeoutSeconds 600
```

The script performs:
1. Installer file verification
2. Silent installation test
3. File presence validation
4. Air-gapped network check
5. Application launch test

## Post-Installation

### First Launch

The first launch will:
1. Initialize the Python runtime
2. Compile the OpenVINO model (5-10 minutes on first run)
3. Cache the compiled model for future runs

**Subsequent launches:** <60 seconds to READY

### User Data Location

User data is stored separately from the application, under `%APPDATA%\OMSAT-C` (the Electron `userData` directory):
- Settings: renderer localStorage (`omsat-c-storage`) in the browser profile — there is no settings file
- User vocabulary: `%APPDATA%\OMSAT-C\user_vocab.json`
- Model/HF cache: `%APPDATA%\OMSAT-C\hf_cache\` (OpenVINO compiled kernels under `hf_cache\ov_cache\`)
- Logs: `%APPDATA%\OMSAT-C\logs\main.log` (main process) and `%APPDATA%\OMSAT-C\worker.log` (worker)

### Verifying Air-Gapped Operation

To confirm the application works without internet:

1. Disconnect network cable / disable Wi-Fi
2. Launch OMSAT-C
3. Wait for "READY" status
4. Test transcription with a short audio file

The application should function normally with no network requests.

## Troubleshooting

### Installation Fails

**Symptom:** Installer exits with error code  
**Solution:**
- Check available disk space (need 2 GB)
- Run installer as Administrator
- Check Windows Event Viewer for details

### Model Compilation Timeout

**Symptom:** First launch hangs or times out  
**Solution:**
- First-run compilation takes 5-10 minutes on 4-core systems
- Wait longer before concluding it's stuck
- Check Task Manager for python.exe CPU usage

### Missing DLL Errors

**Symptom:** "MSVCP140.dll not found" or similar  
**Solution:**
- Install Visual C++ Redistributable 2015-2022
- The installer bundles this, but may need manual install on some systems

### Slow Transcription

**Symptom:** Inference takes >2 seconds for 8s audio  
**Solution:**
- Ensure CPU meets minimum requirements
- Close other CPU-intensive applications
- Check OpenVINO cache is being used (%APPDATA%\OMSAT-C\hf_cache\ov_cache)

### Application Won't Start

**Symptom:** Nothing happens when launching OMSAT-C  
**Solution:**
- Check Event Viewer (Windows Logs → Application)
- Verify the bundled interpreter exists at `resources\app\python-runtime\Scripts\python.exe`
- Check `%APPDATA%\OMSAT-C\logs\main.log` (main process) and `%APPDATA%\OMSAT-C\worker.log` (worker) for error logs

## Uninstallation

### Standard Uninstall

**Via Settings:**
1. Windows Settings → Apps → OMSAT-C → Uninstall

**Via Control Panel:**
1. Control Panel → Programs → Uninstall a Program
2. Select OMSAT-C → Uninstall

### Silent Uninstall

```powershell
# Run uninstaller silently
"$env:LOCALAPPDATA\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S
```

### Preserve User Data

The uninstaller will ask if you want to delete user data. To preserve:
- **Keep data:** Uncheck "Also delete all user data and settings"
- **Delete everything:** Check the box

User data location (if keeping):
- `%APPDATA%\OMSAT-C` - settings profile, user vocabulary (`user_vocab.json`), logs, and model cache (`hf_cache\`)

## Security Considerations

### Code Signing

The current installer (v1.0.23) is **not code-signed**. Windows may show:
- "Windows protected your PC" SmartScreen warning
- "Unknown publisher" warning

**Workaround for deployment:**
1. Click "More info" on SmartScreen dialog
2. Click "Run anyway"

**Future versions** will include code signing to eliminate these warnings.

### Air-Gapped Security

- No network connections required
- No telemetry or analytics
- No automatic updates
- All data stays on the local machine

## Support

For deployment assistance:
1. Check `INSTALLER_MANIFEST.md` for build details
2. Review `RUNTIME_MANIFEST.md` for runtime verification
3. Check `models/MODEL_MANIFEST.md` for model checksums
4. Run verification scripts in `scripts/`

## Version History

| Version | Date | Notes |
|---------|------|-------|
| 1.0.23 | 2026-09-29 | Docs aligned to the real bundle: Python 3.11 runtime, real userData paths, version-range detection |
| 1.0.15 | 2026-03-01 | Air-gapped deployment guide, automated test script |
