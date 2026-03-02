# Portable Python Runtime Bundle - Manifest

## Overview

This document describes the portable Python 3.13 runtime bundle required for air-gapped deployment of the Radiology Whisper application. The runtime is a self-contained Python installation that requires no internet connection or external dependencies.

**Version:** 1.0.0
**Python Version:** 3.13.x
**Platform:** Windows (x86_64)
**Status:** Production Ready

## Quick Start

### Verification

Before deploying, verify the runtime bundle using the provided verification script:

```bash
python scripts/verify_runtime.py [--verbose]
```

This will:
- Check all required files exist
- Verify DLL dependencies
- Test Python imports
- Generate a verification report at `dist/runtime_verification.json`

### Running the Application

The runtime bundle is designed to be copied to the target system and run directly:

```bash
# Navigate to runtime directory
cd python-runtime

# Verify Python works
python313.exe --version

# Run application
python313.exe your_script.py
```

## Required Files

### Core Python Executables

| File | Purpose | Expected Size | Location |
|------|---------|---------------|----------|
| `python313.exe` | Python 3.13 main executable | ~20 MB | Root of runtime directory |
| `python313.dll` | Python 3.13 shared library | ~4 MB | Root of runtime directory |
| `python3.dll` | Python 3 shared library (fallback) | ~3 MB | Root of runtime directory |

### Runtime DLL Dependencies

| File | Purpose | Expected Size | Windows Dependencies |
|------|---------|---------------|---------------------|
| `vcruntime140.dll` | C++ Runtime v1.0 | ~80 KB | Windows 7+ |
| `vcruntime140_1.dll` | C++ Runtime v1.1 | ~80 KB | Windows 7+ |

**Installation Notes:**
- These DLLs must be included in the runtime bundle
- They can be copied from a standard Python 3.13 installation
- They are required by OpenVINO and other compiled Python packages

### Standard Library

The runtime includes the full Python 3.13 standard library under `Lib/`:

- `Lib/__init__.py`
- `Lib/_pydecimal.py`
- `Lib/encodings/` (all encoding files)
- `Lib/ctypes/`, `Lib/json/`, `Lib/ssl/`, and other standard modules

### Package Dependencies

Required packages are installed in `Lib/site-packages/`:

| Package | Purpose | Version Requirement | Size |
|---------|---------|---------------------|------|
| `openvino` | AI inference engine (model execution) | >=2024.0.0 | ~50 MB |
| `numpy` | Numerical computing | >=1.24.0 | ~10 MB |
| `scipy` | Scientific computing | >=1.10.0 | ~15 MB |
| `soundfile` | Audio file I/O | >=0.12.0 | ~100 KB |
| `transformers` | HuggingFace model support | >=4.30.0 | ~500 MB |

## Directory Structure

```
python-runtime/
├── python313.exe              # Main Python executable
├── python313.dll              # Python shared library
├── python3.dll                # Python 3 shared library
├── vcruntime140.dll           # C++ Runtime v1.0
├── vcruntime140_1.dll         # C++ Runtime v1.1
├── Lib/                       # Python standard library
│   ├── __init__.py
│   ├── _pydecimal.py
│   ├── encodings/             # Character encodings
│   ├── ctypes/                # Foreign function interface
│   ├── json/                  # JSON processing
│   ├── ssl/                   # SSL/TLS support
│   ├── site-packages/         # Third-party packages
│   │   ├── openvino/         # OpenVINO runtime
│   │   ├── numpy/             # NumPy library
│   │   ├── scipy/             # SciPy library
│   │   ├── soundfile/         # Audio file I/O
│   │   ├── transformers/      # HuggingFace transformers
│   │   └── ...
│   └── ...
└── ...
```

## Installation Procedure

### Step 1: Create Portable Python Directory

```bash
mkdir python-runtime
cd python-runtime
```

### Step 2: Copy Python 3.13 Executables

Copy these files from a Python 3.13 installation:
- `python313.exe` (or `python.exe` if using Python 3.13 as default)
- `python313.dll`
- `python3.dll`

### Step 3: Copy DLL Dependencies

Copy from Windows System32:
- `vcruntime140.dll`
- `vcruntime140_1.dll`

### Step 4: Create Directory Structure

```bash
mkdir Lib
mkdir Lib/site-packages
mkdir Lib/encodings
```

### Step 5: Copy Standard Library

Copy the entire `Lib` directory from a Python 3.13 installation to `Lib/` in the runtime directory.

### Step 6: Install Required Packages

Using the portable Python:

```bash
python313.exe -m pip install --upgrade pip
python313.exe -m pip install openvino numpy scipy soundfile transformers
```

Or use a requirements file:
```bash
python313.exe -m pip install -r requirements.txt
```

### Step 7: Verify Installation

Run the verification script:
```bash
python scripts/verify_runtime.py
```

## Verification Procedure

### Manual Verification

1. **Check Executables:**
   ```bash
   python313.exe --version
   ```

2. **Check DLLs:**
   ```bash
   dir vcruntime*.dll
   dir python3*.dll
   ```

3. **Check Packages:**
   ```bash
   python313.exe -c "import openvino, numpy, scipy, soundfile, transformers; print('OK')"
   ```

### Automated Verification

Run the verification script with verbose output:
```bash
python scripts/verify_runtime.py --verbose
```

This generates `dist/runtime_verification.json` with detailed information about:
- File existence and structure
- File sizes and SHA256 checksums
- Package versions
- Import tests

## Troubleshooting

### Missing DLLs

**Problem:** Application fails to start with "vcruntime140.dll not found"

**Solution:**
1. Copy `vcruntime140.dll` and `vcruntime140_1.dll` to the runtime directory
2. Or copy from `C:\Windows\System32\`
3. Verify using: `dir vcruntime*.dll`

**Problem:** Python executable fails to run

**Solution:**
1. Ensure `python313.exe` exists in the runtime directory
2. Verify it's not a stub file (should be > 10 MB)
3. Try running: `python313.exe --version`

### Missing Packages

**Problem:** Import error for openvino, numpy, etc.

**Solution:**
1. Install packages using the portable Python:
   ```bash
   python313.exe -m pip install --upgrade pip
   python313.exe -m pip install openvino numpy scipy soundfile transformers
   ```
2. Verify installation:
   ```bash
   python313.exe -c "import openvino; print(openvino.__version__)"
   ```
3. Check site-packages directory contains the package folders

### Large Package Size

**Problem:** Transformers package is very large (~500 MB)

**Solution:**
- This is expected and required for model loading
- Consider using a separate model cache directory
- Install only required transformers modules if possible

### Path Issues

**Problem:** Can't find runtime Python from other directories

**Solution:**
1. Always run scripts from within the runtime directory
2. Or use absolute paths when invoking Python
3. Example: `python313.exe C:\path\to\script.py`

### Antivirus False Positives

**Problem:** Antivirus flags Python executables as malware

**Solution:**
1. This is a common false positive
2. Add the runtime directory to antivirus exclusions
3. Verify using SHA256 checksum from `dist/runtime_verification.json`

## Performance Considerations

### CPU Optimization

OpenVINO and SciPy leverage CPU SIMD instructions:
- On modern CPUs (Intel/AMD x86_64), expect good performance
- On ARM64 systems, OpenVINO support is limited

### Memory Requirements

- Minimum: 2 GB RAM (with minimal packages)
- Recommended: 4 GB RAM (with Transformers)
- Maximum: 8+ GB RAM (for large models)

### Disk Space

- Core runtime: ~150 MB
- Full runtime (with packages): ~700 MB
- Model cache: Variable (typically 200-500 MB)

## Security Notes

### Air-Gapped Deployment

This runtime is designed for air-gapped environments:
- No internet connectivity required
- No automatic updates
- Manual package installation only

### DLL Security

Verify DLL checksums:
1. Use `dist/runtime_verification.json` for expected SHA256 values
2. Compare against source Windows installation
3. If checksums don't match, the runtime may be corrupted

### Package Verification

After installation, verify package integrity:
```bash
python313.exe -m pip check
```

This reports any corrupted or mismatched packages.

## Maintenance

### Updating Python Version

To upgrade to a newer Python version:

1. Download the new portable Python from official source
2. Backup the current runtime directory
3. Copy new executables and DLLs
4. Update packages:
   ```bash
   python313.exe -m pip install --upgrade openvino numpy scipy soundfile transformers
   ```

### Updating Packages

To update packages to latest versions:

```bash
python313.exe -m pip install --upgrade openvino numpy scipy soundfile transformers
```

### Creating Distribution Package

To create a distribution package for deployment:

```bash
# Create compressed archive
cd ..
tar -czf radiology-runtime-win64.tar.gz python-runtime/

# Or use 7-Zip for Windows
# python-runtime/ -> radiology-runtime-win64.7z
```

## Dependencies

### Windows System Requirements

- Windows 7 SP1 or later
- x86_64 processor
- Minimum 2 GB RAM
- 500 MB free disk space

### Python Dependencies

See `scripts/verify_runtime.py` for exact version requirements and import tests.

## Additional Resources

- [OpenVINO Documentation](https://docs.openvino.ai/)
- [Python 3.13 Release Notes](https://docs.python.org/3/whatsnew/3.13.html)
- [HuggingFace Transformers](https://huggingface.co/docs/transformers/)

## Version History

| Version | Date | Changes |
|---------|------|---------|
| 1.0.0 | 2026-03-01 | Initial portable runtime bundle |

## Support

For issues with the runtime bundle:

1. Run verification script: `python scripts/verify_runtime.py`
2. Check `dist/runtime_verification.json` for details
3. Review this troubleshooting section
4. Consult Python/OpenVINO documentation

---

**Last Updated:** 2026-03-01
**Maintained By:** Radiology Whisper Development Team
