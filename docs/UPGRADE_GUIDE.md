# Upgrade Guide

This guide covers upgrading OMSAT-C from previous versions while preserving user data.

## Supported Upgrade Paths

| From Version | To Version | Method | Notes |
|--------------|------------|--------|-------|
| 1.0.14 | 1.0.15 | Direct install | Full compatibility |
| 1.0.13 | 1.0.15 | Direct install | Full compatibility |
| 1.0.12 | 1.0.15 | Direct install | Model format changed (Whisper → LASR-CTC) |
| ≤1.0.11 | 1.0.15 | Clean install recommended | Major architecture changes |

## Standard Upgrade Process

### Before Upgrading

1. **Export your custom vocabularies:**
   ```powershell
   $source = "$env:APPDATA\OMSAT-C\vocabularies"
   $dest = "$env:USERPROFILE\Desktop\omsat-vocab-backup"
   Copy-Item -Path $source -Destination $dest -Recurse -Force
   ```

2. **Note your settings:**
   - Custom vocabulary paths
   - Audio device preferences
   - Display settings

3. **Close the application:**
   - Exit OMSAT-C completely
   - Check Task Manager for running processes
   - Kill any lingering `python.exe` processes

### Upgrade Steps

**Method 1: Interactive Upgrade (Recommended)**

1. Download `OMSAT-C-1.0.15-setup.exe`
2. Run the installer
3. The installer will detect the existing installation
4. Choose "Yes" to upgrade
5. Wait for installation to complete (5-15 minutes)
6. Launch OMSAT-C to verify

**Method 2: Silent Upgrade**

```powershell
# Run silent upgrade
.\OMSAT-C-1.0.15-setup.exe /S

# Wait for completion (check Task Manager)
# Then verify
Get-Process OMSAT-C -ErrorAction SilentlyContinue
```

### After Upgrading

1. **Verify settings preserved:**
   - Check custom vocabularies are still available
   - Verify audio device selection
   - Confirm display preferences

2. **Test transcription:**
   - Record a short test clip
   - Verify transcription quality
   - Check confidence scores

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
- **Action:** Direct upgrade supported, but model will be re-downloaded/re-cached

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
   # Backup vocabularies
   $backupDir = "$env:USERPROFILE\Desktop\omsat-backup-$(Get-Date -Format 'yyyyMMdd')"
   New-Item -ItemType Directory -Path $backupDir -Force
   
   Copy-Item "$env:APPDATA\OMSAT-C\vocabularies" "$backupDir\vocabularies" -Recurse -ErrorAction SilentlyContinue
   Copy-Item "$env:APPDATA\OMSAT-C\config.json" "$backupDir\" -ErrorAction SilentlyContinue
   ```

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
   .\OMSAT-C-1.0.15-setup.exe /S
   ```

6. **Restore user data:**
   ```powershell
   # Restore vocabularies
   Copy-Item "$backupDir\vocabularies" "$env:APPDATA\OMSAT-C\" -Recurse -Force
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
# Clear and recreate cache
Remove-Item "$env:APPDATA\OMSAT-C\cache" -Recurse -Force
New-Item -ItemType Directory -Path "$env:APPDATA\OMSAT-C\cache" -Force
```

### Issue: Custom vocabularies missing

**Cause:** Vocabulary directory not preserved  
**Solution:**
- Restore from backup
- Or re-import vocabulary files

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

if ($version -eq "1.0.15") {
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
    [string]$InstallerPath = "\\server\share\OMSAT-C-1.0.15-setup.exe",
    [switch]$Silent
)

# Close running instances
Get-Process OMSAT-C -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process python -ErrorAction SilentlyContinue | 
    Where-Object { $_.Path -like "*OMSAT*" } | 
    Stop-Process -Force

# Backup
$backup = "$env:TEMP\omsat-backup-$(Get-Random)"
Copy-Item "$env:APPDATA\OMSAT-C\vocabularies" $backup -Recurse -ErrorAction SilentlyContinue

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

| Feature | 1.0.12 | 1.0.13 | 1.0.14 | 1.0.15 |
|---------|--------|--------|--------|--------|
| Whisper Model | ✅ | ✅ | ✅ | ❌ |
| LASR-CTC Model | ❌ | ❌ | ❌ | ✅ |
| Vocabulary Format | v1 | v1 | v1 | v1 |
| Settings Format | v1 | v1 | v2 | v2 |
| Cache Format | v1 | v1 | v1 | v2 |

All versions can share vocabularies. Settings are automatically migrated when possible.
