# Upgrade Guide

This guide covers upgrading OMSAT-C from previous versions while preserving user data.

## Supported Upgrade Paths

| From Version | To Version | Method | Notes |
|--------------|------------|--------|-------|
| 1.0.23 | 1.0.24 | Direct install | Windows installer bundles sherpa-onnx MedASR. OpenVINO requires separately provisioned weights. |
| 1.0.22 | 1.0.23 | Direct install | Default backend changed (OpenVINO LASR-CTC → sherpa-onnx MedASR); model binaries are re-provisioned at build time, not downloaded |
| 1.0.14 | 1.0.23 | Direct install | Full compatibility |
| 1.0.13 | 1.0.23 | Direct install | Full compatibility |
| 1.0.12 | 1.0.23 | Direct install | Model format changed (Whisper → LASR-CTC, historical) |
| ≤1.0.11 | 1.0.23 | Clean install recommended | Major architecture changes |

## Standard Upgrade Process

### Before Upgrading

1. **Back up your custom vocabulary:**
   ```powershell
   $source = "$env:APPDATA\OMSAT-C\user_vocab.json"
   $dest = "$env:USERPROFILE\Desktop\omsat-vocab-backup"
   New-Item -ItemType Directory -Path $dest -Force | Out-Null
   Copy-Item -Path $source -Destination $dest -Force
   ```

2. **Note your settings:** the app persists only your selected audio device, always-on-top preference, and high-pass filter cutoff (renderer profile store); vocabulary corrections live in user_vocab.json and survive upgrades.

3. **Close the application:**
   - Exit OMSAT-C completely
   - Check Task Manager for running processes
   - Kill any lingering `python.exe` processes

### Upgrade Steps

**Method 1: Interactive Upgrade (Recommended)**

1. Download `OMSAT-C-1.0.25-setup.exe`
2. Run the installer
3. The installer will detect the existing installation
4. Choose "Yes" to upgrade
5. Wait for installation to complete (usually 1-5 minutes)
6. Launch OMSAT-C to verify

**Method 2: Silent Upgrade**

```powershell
# Run silent upgrade
.\OMSAT-C-1.0.25-setup.exe /S

# Wait for completion (check Task Manager)
# Then verify
Get-Process OMSAT-C -ErrorAction SilentlyContinue
```

### After Upgrading

1. **Verify your data:** check that your vocabulary corrections (user_vocab.json in the OMSAT-C data folder) are present and your audio device/high-pass settings reopened as expected:
   - Check your vocabulary corrections are still available
   - Verify audio device selection
   - Confirm the always-on-top and high-pass filter settings

2. **Test transcription:**
   - Record a short test clip
   - Verify transcription quality

3. **Monitor first launch:**
   - First launch after upgrade may recompile the model (5-10 min)
   - Subsequent launches will be faster

## Version-Specific Notes

### Upgrading from 1.0.14

- **Changes:** Performance optimization (buffer pool, caching)
- **User impact:** Settings preserved, improved responsiveness
- **Action:** Direct upgrade supported

### Upgrading from 1.0.13

- **Changes:** Robust error handling, file safety improvements
- **User impact:** Better error messages, safer temp file handling
- **Action:** Direct upgrade supported

### Upgrading from 1.0.12

- **Changes:** Model upgrade (Whisper seq2seq → LASR-CTC)
- **User impact:** Faster inference, lower memory usage
- **Action:** Direct upgrade supported; the model binaries ship with the build, so nothing is downloaded — if the model assets are missing after an upgrade, the app reports a startup error and the build machine must re-provision them (see the asset-verification section)

### Upgrading from ≤1.0.11

- **Changes:** Major architecture changes
- **User impact:** Significant improvements in all areas
- **Action:** Clean install recommended (see below)

## Clean Install (When Recommended)

A clean install is recommended when:
- Upgrading from versions ≤1.0.11
- Experiencing persistent issues after upgrade
- Wanting to reset all settings to defaults

### Clean Install Steps

1. **Backup user data:**
   ```powershell
   # Backup the real user-data files (userData = %APPDATA%\OMSAT-C)
   $backupDir = "$env:USERPROFILE\Desktop\omsat-backup-$(Get-Date -Format 'yyyyMMdd')"
   New-Item -ItemType Directory -Path $backupDir -Force

   Copy-Item "$env:APPDATA\OMSAT-C\user_vocab.json" "$backupDir\" -ErrorAction SilentlyContinue
   # Optional: warmup flag and logs
   Copy-Item "$env:APPDATA\OMSAT-C\warmup-complete" "$backupDir\" -ErrorAction SilentlyContinue
   Copy-Item "$env:APPDATA\OMSAT-C\logs" "$backupDir\logs" -Recurse -ErrorAction SilentlyContinue
   Copy-Item "$env:APPDATA\OMSAT-C\worker.log" "$backupDir\" -ErrorAction SilentlyContinue
   ```
   In-session settings (audio device, always-on-top, high-pass cutoff) live in the renderer profile store and are not file-provisioned.

2. **Uninstall old version:**
   ```powershell
   # Silent uninstall
   "$env:LOCALAPPDATA\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S
   ```

3. **Wait for uninstall to complete**

4. **Remove remaining data (optional):**
   ```powershell
   # Only if you want to completely reset
   Remove-Item "$env:APPDATA\OMSAT-C" -Recurse -Force
   Remove-Item "$env:LOCALAPPDATA\OMSAT-C" -Recurse -Force
   ```

5. **Install new version:**
   ```powershell
   .\OMSAT-C-1.0.25-setup.exe /S
   ```

6. **Restore user data:**
   ```powershell
   # Restore vocabulary corrections
   Copy-Item "$backupDir\user_vocab.json" "$env:APPDATA\OMSAT-C\" -Force
   ```

## Troubleshooting Upgrades

### Issue: Settings not preserved

**Cause:** User data directory changed or was deleted  
**Solution:**
- Check if data exists in old location
- Manually migrate from backup

### Issue: Model recompiling on every launch

**Cause:** Cache invalidation or permission issues  
**Solution:**
```powershell
# Clear the model caches (the app recreates them on next start)
Remove-Item "$env:APPDATA\OMSAT-C\hf_cache" -Recurse -Force
```

### Issue: Custom vocabularies missing

**Cause:** user_vocab.json was not preserved (the OMSAT-C data folder was removed during a clean install)  
**Solution:**
- Restore user_vocab.json from your backup into %APPDATA%\OMSAT-C\
- Or retrain the corrections via Training Mode (F2)

### Issue: Application won't start after upgrade

**Cause:** Conflicting files from old version  
**Solution:**
1. Uninstall completely
2. Delete remaining directories
3. Reinstall fresh

## Downgrading

Downgrading is **not officially supported**. If you must downgrade:

1. Export all user data
2. Uninstall current version
3. Delete all user data directories
4. Install older version
5. Restore user data (may not be fully compatible)

## Enterprise Deployment

For mass deployment in clinical environments:

### SCCM/Intune Deployment

```powershell
# Detection script for SCCM
$installPath = "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
$version = (Get-Item $installPath -ErrorAction SilentlyContinue).VersionInfo.FileVersion

$required = [version]"1.0.25"
if ($version -ge $required) {
    Write-Host "Installed"
    exit 0
} else {
    exit 1
}
```

### Upgrade Script

```powershell
# Deploy-OMSAT.ps1
param(
    [string]$InstallerPath = "\\server\share\OMSAT-C-1.0.25-setup.exe",
    [switch]$Silent
)

# Close running instances
Get-Process OMSAT-C -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process python -ErrorAction SilentlyContinue | 
    Where-Object { $_.Path -like "*OMSAT*" } | 
    Stop-Process -Force

# Backup
$backup = "$env:TEMP\omsat-backup-$(Get-Random)"
Copy-Item "$env:APPDATA\OMSAT-C\user_vocab.json" $backup -ErrorAction SilentlyContinue

# Install
if ($Silent) {
    Start-Process $InstallerPath -ArgumentList "/S" -Wait
} else {
    Start-Process $InstallerPath -Wait
}

# Verify
$installed = Test-Path "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
if ($installed) {
    Write-Host "Upgrade successful"
    exit 0
} else {
    Write-Host "Upgrade failed"
    exit 1
}
```

## Rollback Procedure

If upgrade causes issues:

1. **Immediate rollback:**
   ```powershell
   # Uninstall new version
   "$env:LOCALAPPDATA\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S
   
   # Restore from system backup
   # (Restore points created by installer)
   ```

2. **Contact support** with:
   - Previous version number
   - New version number
   - Error messages
   - Log files from `%APPDATA%\OMSAT-C\logs`

## Version Compatibility Matrix

| Feature | 1.0.12 | 1.0.13 | 1.0.14 | 1.0.15 | 1.0.23 |
|---------|--------|--------|--------|--------|--------|
| OpenVINO MedASR (LASR-CTC) | ❌ | ✅ | ✅ | ✅ | ✅ |
| sherpa-onnx MedASR (default backend) | ❌ | ❌ | ❌ | ❌ | ✅ |
| Vocabulary file (user_vocab.json) | ✅ | ✅ | ✅ | ✅ | ✅ |

Vocabulary corrections in user_vocab.json are shared across these versions. Settings are not migrated by an upgrade: the app persists your selected audio device, always-on-top preference, and high-pass filter cutoff in its renderer profile store, and warmup-flag state is migrated once on first launch of the new worker; no other settings import exists.

## User Data Files (Truth Table)

All user-writable state lives under the app data folder `%APPDATA%\OMSAT-C` (the Electron userData directory):

| File | Written by | Location |
|---|---|---|
| user_vocab.json | Main process (vocabulary corrections) | `%APPDATA%\OMSAT-C\user_vocab.json` |
| worker.pid | Main process (running-worker pid) | `%APPDATA%\OMSAT-C\worker.pid` |
| warmup-complete | Worker (warmup completion flag) | `%APPDATA%\OMSAT-C\warmup-complete` |
| logs\main.log | Main process | `%APPDATA%\OMSAT-C\logs\main.log` |
| worker.log | Worker process | `%APPDATA%\OMSAT-C\worker.log` |
| hf_cache\ | Worker (model download cache root, offline build-time provisioned) | `%APPDATA%\OMSAT-C\hf_cache\` |
| hf_cache\ov_cache\ | Worker (OpenVINO cache) | `%APPDATA%\OMSAT-C\hf_cache\ov_cache\` |
| temp_audio\ | Worker (per-request audio temp) | `%APPDATA%\OMSAT-C\temp_audio\` |

Note (standalone worker runs): with the Electron-provided data path absent, the worker falls back to `%APPDATA%\radiology-electron`, then `%LOCALAPPDATA%\radiology-electron`, then the home directory; the legacy-migration helper checks `%APPDATA%\radiology-electron` and the home config directory only. In normal installs the Electron-provided path is always present.
