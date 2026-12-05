# Administrator Guide

This guide is for IT administrators deploying OMSAT-C in clinical environments.

## Overview

OMSAT-C is a medical speech-to-text application designed for air-gapped deployment. It bundles all dependencies including:
- Portable Python 3.11 runtime
- sherpa-onnx inference engine (OpenVINO weights are not shipped in release builds)
- MedASR-CTC medical speech model
- Electron application framework

**Deployment Model:** Per-user installation (no admin rights required for standard install)

## Deployment Scenarios

### Scenario 1: Individual Clinical Workstations

**Best for:** Small practices, individual providers  
**Method:** Manual installation by end users  
**Effort:** Minimal IT involvement

**Process:**
1. Distribute installer via secure file share
2. Users install with default settings
3. IT provides support documentation

### Scenario 2: Mass Deployment (SCCM/Intune)

**Best for:** Hospitals, health systems  
**Method:** Automated silent deployment  
**Effort:** One-time configuration

**Process:**
1. Package application for deployment tool
2. Configure detection method
3. Deploy to target collection
4. Monitor installation status

### Scenario 3: Air-Gapped Networks

**Best for:** Secure facilities, classified environments  
**Method:** Physical media or sneaker net  
**Effort:** Manual transfer and verification

**Process:**
1. Download on internet-connected system
2. Verify checksums
3. Transfer via approved media
4. Install on target systems
5. Verify installation integrity

## System Requirements

### Hardware

| Environment | Minimum | Recommended |
|-------------|---------|-------------|
| Standard | 4 GB RAM, 2 cores | 8 GB RAM, 4 cores |
| High Volume | 8 GB RAM, 4 cores | 16 GB RAM, 6+ cores |
| Terminal Server | 16 GB RAM, 8 cores | 32 GB RAM, 16 cores |

**Note:** Terminal server/RDS deployment requires additional licensing considerations.

### Software

| Component | Requirement |
|-----------|-------------|
| Operating System | Windows 10/11 64-bit (1903+) |
| .NET Framework | 4.7.2+ (usually pre-installed) |
| Visual C++ Redist | 2015-2022 (bundled with installer) |
| Antivirus | Compatible with standard AV |

### Network

**Standard Deployment:**
- No network connectivity required
- Optional: Internal network for file shares

**If Internet Available:**
- No external connections initiated
- Fully functional offline

## Mass Deployment Configuration

### Microsoft Endpoint Configuration Manager (SCCM)

#### Application Package

**General:**
- Name: `OMSAT-C`
- Publisher: `Your Organization`
- Software version: `1.0.23`

**Application Catalog:**
- Icon: Use `OMSAT-C.exe` icon resource
- Description: "Medical speech-to-text for clinical documentation"

#### Deployment Type

**General:**
- Name: `OMSAT-C 1.0.23 Windows Installer`
- Technology: `Script Installer`

**Content:**
- Content location: `\\server\share\OMSAT-C\1.0.23\`
- Installation program: `OMSAT-C-1.0.23-setup.exe /S`
- Uninstall program: `"%LOCALAPPDATA%\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S`

**Detection Method:**
```powershell
# Detection script (version range comparison: matches 1.0.23 or later)
$installPath = "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
if (Test-Path $installPath) {
    $version = [version](Get-Item $installPath).VersionInfo.FileVersion
    $required = [version]"1.0.23"
    if ($version -ge $required) {
        Write-Host "Installed"
        exit 0
    }
}
exit 1
```

**User Experience:**
- Installation behavior: `Install for user`
- Logon requirement: `Whether or not a user is logged on`
- Installation program visibility: `Hidden`
- Maximum allowed run time: `30 minutes`
- Estimated installation time: `15 minutes`

**Requirements:**
- Operating system: `Windows 10/11 All Versions`
- Free disk space: `2048 MB`
- Physical memory: `4096 MB`

#### Deployment

**Target Collection:**
- Clinical Workstations
- Provider Laptops
- Dictation Stations

**Deployment Settings:**
- Action: `Install`
- Purpose: `Available` (user can install) or `Required` (forced)
- Schedule: As appropriate
- User notifications: `Hide in Software Center and all notifications`

### Microsoft Intune

#### Win32 App Deployment

**App Information:**
- Name: `OMSAT-C`
- Description: `Medical speech-to-text application`
- Publisher: `Your Organization`
- App Version: `1.0.23`

**Program:**
- Install command: `OMSAT-C-1.0.23-setup.exe /S`
- Uninstall command: `"%LOCALAPPDATA%\Programs\OMSAT-C\Uninstall OMSAT-C.exe" /S`
- Install behavior: `User`
- Device restart behavior: `No specific action`

**Requirements:**
- Operating system architecture: `x64`
- Minimum operating system: `Windows 10 1903`
- Disk space required: `2048 MB`
- Physical memory required: `4096 MB`

**Detection Rules:**
- Rule type: `Script`
- Script language: `PowerShell`
- Script:
```powershell
$path = "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
if (Test-Path $path) {
    $v = [version][System.Diagnostics.FileVersionInfo]::GetVersionInfo($path).FileVersion
    $required = [version]"1.0.23"
    if ($v -ge $required) { Write-Host "Installed"; exit 0 }
}
exit 1
```

### Group Policy

#### Software Installation (GPO)

**Limitations:** GPO software installation requires MSI format. OMSAT-C uses NSIS installer.

**Workaround:** Use startup script:

```powershell
# startup.ps1
$installer = "\\domain\share\OMSAT-C\OMSAT-C-1.0.23-setup.exe"
$testPath = "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"

if (-not (Test-Path $testPath)) {
    Start-Process $installer -ArgumentList "/S" -Wait
}
```

## Pre-Deployment Checklist

### Technical Preparation

- [ ] Verify system requirements across target machines
- [ ] Test installer on representative hardware
- [ ] Verify antivirus compatibility
- [ ] Configure deployment tool (SCCM/Intune/GPO)
- [ ] Prepare detection methods
- [ ] Test silent installation
- [ ] Document custom settings (if any)

### Clinical Preparation

- [ ] Identify pilot users
- [ ] Schedule training sessions
- [ ] Prepare user documentation
- [ ] Establish support process
- [ ] Plan go-live date

### Security Review

- [ ] Verify air-gapped deployment capability
- [ ] Review data handling procedures
- [ ] Confirm HIPAA compliance posture
- [ ] Document exception for unsigned installer (if applicable)
- [ ] Verify checksum verification process

## Post-Deployment Verification

### Automated Verification

```powershell
# Verify installation on target machine
$tests = @{
    "Executable" = "$env:LOCALAPPDATA\Programs\OMSAT-C\OMSAT-C.exe"
    "Python Runtime" = "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\python-runtime\Scripts\python.exe"
    "AI Model" = "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\data\models\medasr-onnx\model.int8.onnx"
    "AI Model Tokens" = "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\data\models\medasr-onnx\tokens.txt"
    "Vocabulary" = "$env:LOCALAPPDATA\Programs\OMSAT-C\resources\data\vocabulary\radlex-core.json"
}

$allPassed = $true
foreach ($test in $tests.GetEnumerator()) {
    if (Test-Path $test.Value) {
        Write-Host "✓ $($test.Key)" -ForegroundColor Green
    } else {
        Write-Host "✗ $($test.Key)" -ForegroundColor Red
        $allPassed = $false
    }
}

if ($allPassed) {
    Write-Host "`nAll components verified successfully" -ForegroundColor Green
} else {
    Write-Host "`nSome components missing" -ForegroundColor Red
}
```

### User Acceptance Testing

**Pilot Users Should Test:**
1. Launch application
2. Wait for the status bar to show Ready
3. Record 30-second test audio
4. Verify transcription quality
5. Check that the transcript matches what was dictated
6. Export/save transcript
7. Close application

## Configuration Management

### User Data Files

OMSAT-C stores per-user data under `%APPDATA%\OMSAT-C` (the Electron
`userData` directory). There is no settings file: application settings
persist in the renderer's localStorage (`omsat-c-storage`) inside the
browser profile — only the selected audio device (`selectedDevice`),
the always-on-top window preference (`alwaysOnTop`), and the high-pass
filter frequency (`highpassHz`) are persisted. The files the
application actually writes under `%APPDATA%\OMSAT-C` are:

| File | Written by | Location |
|------|------------|----------|
| `user_vocab.json` | Main process | `%APPDATA%\OMSAT-C\user_vocab.json` |
| `worker.pid` | Main process | `%APPDATA%\OMSAT-C\worker.pid` |
| `warmup-complete` | Worker | `%APPDATA%\OMSAT-C\warmup-complete` |
| `main.log` | Main process | `%APPDATA%\OMSAT-C\logs\main.log` |
| `worker.log` | Worker | `%APPDATA%\OMSAT-C\worker.log` |
| `hf_cache\` | Worker | `%APPDATA%\OMSAT-C\hf_cache\` |
| `hf_cache\ov_cache\` | Worker | `%APPDATA%\OMSAT-C\hf_cache\ov_cache\` |
| `temp_audio\` | Worker | `%APPDATA%\OMSAT-C\temp_audio\` |

`hf_cache\` holds the Hugging Face cache the worker directs at
`%APPDATA%\OMSAT-C\hf_cache` (`hf_cache\ov_cache\` holds OpenVINO compiled
kernels and is unused in release builds, which run on sherpa-onnx);
`temp_audio\` holds transcription audio during
processing and is swept by the worker (PHI hygiene).

### Pre-configured Deployment

Pre-provisioning application settings by dropping a file next to the
installer is **not supported**: preferences live in the renderer's
localStorage (`omsat-c-storage`) and are chosen in the app on first
launch (audio device, always-on-top, high-pass filter). What can be
pre-provisioned is the user vocabulary: the main process reads
`%APPDATA%\OMSAT-C\user_vocab.json` from the user's profile — see
Centralized Vocabulary Distribution below.

### Centralized Vocabulary Distribution

The user vocabulary is a single JSON file containing a `version` string
and a `corrections` map from spoken term to replacement, for example:

```json
{
    "version": "1.0",
    "corrections": {
        "kadence": "cadence"
    }
}
```

The main process reads this file from the user's profile and the worker
applies its corrections during transcription. A missing or corrupt file
falls back to an empty correction set, and edits made in the app
(Training Mode, enabled in Settings → Training & Vocabulary) are written atomically to the same file. To
pre-provision a standard vocabulary for all users, deploy a prepared
`user_vocab.json` before first launch:

```powershell
# vocab-deploy.ps1
$source = "\\server\share\OMSAT-C\user_vocab.json"
$dest = "$env:APPDATA\OMSAT-C\user_vocab.json"

if (Test-Path $source) {
    New-Item -ItemType Directory -Path "$env:APPDATA\OMSAT-C" -Force
    Copy-Item $source $dest -Force
    Write-Host "User vocabulary deployed"
}
```

## Monitoring and Maintenance

### Health Checks

**Daily:**
- Monitor deployment status in SCCM/Intune
- Check for failed installations

**Weekly:**
- Review support tickets
- Verify no widespread issues

**Monthly:**
- Update deployment package if needed
- Review usage metrics (if available)

### Log Collection

For troubleshooting, collect the application logs from:
```
%APPDATA%\OMSAT-C\logs\main.log      (main process)
%APPDATA%\OMSAT-C\worker.log         (Python inference worker)
```

`%TEMP%\omsat-install-log.txt` and `%TEMP%\omsat-install-error.txt` are
written only by `scripts/test_install.ps1` (the installer smoke-test
script), not by the installed application.

### Updates

See [Upgrade Guide](UPGRADE_GUIDE.md) for version upgrade procedures.

## Security Considerations

### Data Storage

| Data Type | Location | Backup Required |
|-----------|----------|-----------------|
| Application | `%LOCALAPPDATA%\Programs\OMSAT-C` | No (reinstallable) |
| User Settings | `%APPDATA%\OMSAT-C` (renderer localStorage/profile) | Recommended |
| User Vocabulary | `%APPDATA%\OMSAT-C\user_vocab.json` | Recommended |
| Model Cache | `%APPDATA%\OMSAT-C\hf_cache\` | No (rebuilt on first run) |
| Logs | `%APPDATA%\OMSAT-C\logs\` and `%APPDATA%\OMSAT-C\worker.log` | No |
| Transcripts | User-defined | Yes (if saved) |

### Network Security

- No network connections required
- No telemetry or analytics
- No automatic updates
- No proxy auto-detection: the app starts Chromium with `no-proxy-server`, so it never runs WPAD discovery or fetches a PAC script, even when Windows "Automatically detect settings" is on
- Suitable for air-gapped environments
- To enforce this at the OS level, block outbound traffic for both executables; see [Air-Gapped Deployment](AIR_GAPPED_DEPLOYMENT.md#enforcing-no-network-access)

### Code Signing

Current version (1.0.23) is not code-signed. See [Code Signing](CODE_SIGNING.md) for details and future plans.

**Mitigation:**
- Verify SHA256 checksums before deployment
- Use internal software distribution
- Document exception for SmartScreen

## Troubleshooting

### Common Deployment Issues

**Issue:** Installation fails silently  
**Cause:** Insufficient disk space or permissions  
**Solution:** Check prerequisites, ensure user has write access to %LOCALAPPDATA%

**Issue:** Detection method fails  
**Cause:** Version mismatch or incomplete install  
**Solution:** Verify installer completed, check detection script

**Issue:** Slow performance on terminal servers  
**Cause:** Resource contention  
**Solution:** Limit concurrent users, add CPU/memory resources

**Issue:** Antivirus blocking Python  
**Cause:** Heuristic detection  
**Solution:** Add exclusions for OMSAT-C directories

### Support Escalation

1. **Level 1:** Check documentation, verify installation
2. **Level 2:** Review logs, test on clean system
3. **Level 3:** Contact development team with logs

## Appendix: Registry Reference

### Installation Registry

```
HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\OMSAT-C
  DisplayName: OMSAT-C
  DisplayVersion: 1.0.23
  InstallLocation: C:\Users\<user>\AppData\Local\Programs\OMSAT-C
  UninstallString: C:\Users\<user>\AppData\Local\Programs\OMSAT-C\Uninstall OMSAT-C.exe
  Publisher: Your Organization
```

### Application Registry

```
HKEY_CURRENT_USER\Software\OMSAT-C
  (User preferences stored here)
```

## Resources

- **Installation:** [INSTALLATION.md](INSTALLATION.md)
- **User Guide:** [USER_GUIDE.md](USER_GUIDE.md)
- **Air-Gapped Deployment:** [AIR_GAPPED_DEPLOYMENT.md](AIR_GAPPED_DEPLOYMENT.md)
- **Upgrade Guide:** [UPGRADE_GUIDE.md](UPGRADE_GUIDE.md)
- **Code Signing:** [CODE_SIGNING.md](CODE_SIGNING.md)

---

**Version:** 1.0.23  
**Last Updated:** 2026-09-29  
**Document:** docs/ADMIN_GUIDE.md
