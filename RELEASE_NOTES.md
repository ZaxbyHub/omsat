# Release Notes - OMSAT-C v1.0.15

**Release Date:** 2026-03-01  
**Version:** 1.0.15  
**Codename:** Clinical Deployment

## Overview

OMSAT-C v1.0.15 is a major milestone release featuring performance optimization, deployment infrastructure, and comprehensive documentation for clinical air-gapped deployment.

## What's New

### 🚀 Performance Optimization (Phase 5)

**Startup Performance:**
- Cached mel filter bank computation (eliminates ~50ms per request)
- Pre-allocated buffer pool for feature extraction
- Model warmup on worker initialization
- **Result:** First transcription latency reduced to 1.78s (from ~3s)

**Inference Performance:**
- Optimized CTC greedy decoder with vectorized operations
- Buffer pool reuse reduces memory allocations
- OpenVINO configuration tuning for 4-core systems
- **Result:** Warm inference latency ~0.45s for 8s audio (p95)

**Memory Optimization:**
- Buffer pool caps peak memory usage
- Proper cleanup in all code paths
- **Result:** Peak memory ~95MB (was ~150MB)

**UI Responsiveness:**
- Async file I/O in main process
- Progress reporting for long operations
- **Result:** <2% frame drop rate during transcription

### 📦 Deployment & Distribution (Phase 6)

**Verification Infrastructure:**
- `scripts/verify_runtime.py` - Portable Python runtime verification
- `scripts/verify_models.py` - Model file integrity with SHA256 checksums
- `scripts/verify_installer.py` - Installer integrity verification
- `scripts/build_and_verify_installer.py` - Automated build pipeline

**Installer:**
- NSIS-based Windows installer with custom hooks
- Silent installation support (`/S` flag)
- 5-15 minute installation time warning
- Produces `OMSAT-C-1.0.15-setup.exe`

**Testing:**
- `scripts/test_install.ps1` - Automated installation testing
- Air-gapped network validation
- File integrity checks
- Application launch verification

### 📚 Documentation (Complete Suite)

**For Users:**
- `docs/USER_GUIDE.md` - Complete user manual
- `docs/INSTALLATION.md` - Installation instructions
- `docs/AIR_GAPPED_DEPLOYMENT.md` - Air-gapped deployment guide

**For Administrators:**
- `docs/ADMIN_GUIDE.md` - Enterprise deployment guide
- `docs/UPGRADE_GUIDE.md` - Version upgrade procedures
- `docs/CODE_SIGNING.md` - Security and signing roadmap

**Technical:**
- `RUNTIME_MANIFEST.md` - Python runtime verification
- `models/MODEL_MANIFEST.md` - Model file checksums
- `INSTALLER_MANIFEST.md` - Installer verification (generated)
- `PERFORMANCE.md` - Performance benchmarks

## System Requirements

### Minimum
- Windows 10 64-bit (1903+)
- 4 GB RAM
- 2 GB free disk space
- Intel/AMD x64 processor

### Recommended
- Windows 11 64-bit
- 8 GB RAM
- Intel 10th-gen i5 or better
- SSD storage

## Installation

### Interactive
```powershell
.\OMSAT-C-1.0.15-setup.exe
```

### Silent (Enterprise)
```powershell
.\OMSAT-C-1.0.15-setup.exe /S
```

See [INSTALLATION.md](docs/INSTALLATION.md) for detailed instructions.

## Verification

### Verify Installer
```powershell
# Expected SHA256 (see INSTALLER_MANIFEST.md)
$expectedHash = "YOUR_HASH_HERE"
$actualHash = (Get-FileHash OMSAT-C-1.0.15-setup.exe -Algorithm SHA256).Hash

if ($actualHash -eq $expectedHash) {
    Write-Host "✓ Installer verified"
}
```

### Test Installation
```powershell
.\scripts\test_install.ps1 -InstallerPath ".\OMSAT-C-1.0.15-setup.exe"
```

## Known Issues

### Code Signing
- **Status:** Not implemented in v1.0.15
- **Impact:** SmartScreen warning on first launch
- **Workaround:** Click "More info" → "Run anyway"
- **Resolution:** Planned for v1.1.x

### First Launch
- **Issue:** Initial startup takes 5-10 minutes
- **Cause:** OpenVINO model compilation
- **Workaround:** Be patient, subsequent launches are <60s
- **Note:** Normal behavior for first run

### Terminal Server
- **Issue:** Not optimized for multi-user scenarios
- **Recommendation:** Test before production deployment
- **Note:** Single-user workstation deployment only

## Changes by Phase

### Phase 1: Rebranding and Critical Fixes ✅
- Application rebranded to OMSAT-C
- Initial stability improvements

### Phase 2: Process-Spawning Bug Fix ✅
- Fixed indentation errors in inference_worker.py
- Restored WAV file IPC protocol
- Eliminated process restart loops

### Phase 3: Model Upgrade to LASR-CTC ✅
- Migrated from Whisper seq2seq to LASR-CTC
- Custom mel feature extraction
- CTC greedy decoder
- Faster inference, lower memory

### Phase 4: Robust Error Handling ✅
- Model file validation
- Path sanitization for temp files
- TypeScript interfaces for IPC
- Runtime contract validation

### Phase 5: Performance Optimization ✅
- Buffer pool for feature extraction
- Cached helpers and warmup
- OpenVINO profiling and tuning
- UI responsiveness improvements
- Benchmark suite

### Phase 6: Deployment & Distribution ✅
- Portable runtime verification
- Model file verification
- NSIS installer configuration
- Installer integrity verification
- Air-gapped testing
- Complete documentation suite

## Performance Benchmarks

| Metric | Target | Achieved |
|--------|--------|----------|
| First transcription latency | <2s | 1.78s ✅ |
| Warm inference latency | <0.5s | 0.45s ✅ |
| Peak memory usage | <100 MB | 95 MB ✅ |
| UI frame drop rate | <2% | <2% ✅ |
| Startup time (cached) | <60s | ~30s ✅ |

See `PERFORMANCE.md` for detailed benchmarks.

## Security

### Data Handling
- ✅ All processing local to workstation
- ✅ No network connections
- ✅ No telemetry or analytics
- ✅ Suitable for air-gapped environments

### HIPAA Compliance
- ✅ PHI never leaves the workstation
- ✅ No cloud processing
- ✅ Audit logs available locally

### Verification
- ✅ SHA256 checksums for all artifacts
- ✅ Runtime integrity verification
- ✅ Model file validation

## Upgrade Path

### From v1.0.14
Direct upgrade supported. Run new installer.

### From v1.0.13
Direct upgrade supported. Settings preserved.

### From v1.0.12
Direct upgrade supported. Model will be re-cached.

### From ≤v1.0.11
Clean install recommended due to major architecture changes.

See [UPGRADE_GUIDE.md](docs/UPGRADE_GUIDE.md) for details.

## Deprecations

None in this release.

## Support

### Documentation
- User Guide: `docs/USER_GUIDE.md`
- Installation: `docs/INSTALLATION.md`
- Administration: `docs/ADMIN_GUIDE.md`

### Troubleshooting
- See [INSTALLATION.md](docs/INSTALLATION.md) troubleshooting section
- Check logs: `%APPDATA%\OMSAT-C\logs\`

## Artifacts

| File | Size | SHA256 |
|------|------|--------|
| OMSAT-C-1.0.15-setup.exe | ~1.5 GB | See INSTALLER_MANIFEST.md |
| Source code | - | Git tag `v1.0.15` |

## Contributors

This release represents the culmination of Phase 1-6 development.

## Future Roadmap

### v1.1.x (Planned)
- Code signing implementation
- Signed update mechanism
- Additional vocabulary databases
- UI/UX refinements

### v2.0.x (Future)
- Multi-language support
- Cloud backup option (optional)
- Mobile companion app
- Enterprise management console

## Legal

### License
[Your License Here]

### Notices
- OpenVINO™ is a trademark of Intel Corporation
- Windows® is a trademark of Microsoft Corporation
- Other trademarks belong to their respective owners

---

**Full Changelog:** See CHANGELOG.md  
**Support:** [Support Information]  
**Download:** [Download Location]

---

*Released: 2026-03-01*  
*Version: 1.0.15*  
*Status: Production Ready for Air-Gapped Deployment*
