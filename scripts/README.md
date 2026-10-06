# Runtime Verification Scripts

## verify_runtime.py

Portable Python runtime bundle verification script.

### Purpose

Verifies that a portable Python 3.11 runtime bundle is properly configured and contains all required files and dependencies for air-gapped deployment.

### Usage

```bash
# Basic verification
python scripts/verify_runtime.py

# Verbose output with detailed information
python scripts/verify_runtime.py --verbose
```

### What It Checks

1. **Directory Structure**
   - Python executables exist (versioned `python3xx.exe` names or `python.exe` in the runtime directory; the produced bundle's interpreter entry point is `Scripts\python.exe` — see [RUNTIME_MANIFEST.md](../RUNTIME_MANIFEST.md))
   - DLL dependencies exist (vcruntime140.dll, vcruntime140_1.dll)
   - Standard library directories exist (Lib/, Lib/site-packages/)

2. **Python Executable**
   - Checks for a Python executable (versioned `python3xx.exe` names, then the generic `python.exe`)
   - Runs the found interpreter with `--version` to verify it works

3. **DLL Dependencies**
   - Verifies vcruntime140.dll exists
   - Verifies vcruntime140_1.dll exists
   - For Windows: verifies the detected python3xx.dll (python311.dll for the bundled 3.11 runtime) and python3.dll

4. **Python Packages**
   - Checks for required packages in Lib/site-packages/:
     - openvino
     - numpy
     - scipy
     - soundfile
     - transformers

5. **Import Tests**
   - Tests importing each required package
   - Verifies they load correctly

### Output

- **Console Output**: Color-coded verification results
- **JSON Report**: `dist/runtime_verification.json` with:
  - File list with sizes and SHA256 checksums
  - Directory structure
  - Package versions
  - Verification summary

### Exit Codes

- `0`: All checks passed
- `1`: One or more checks failed

### Example Output

```
Portable Python Runtime Verification
Runtime directory: C:\opencode\RadiologyApp\python-runtime
Platform: Windows AMD64
Python: 3.11.x
============================================================

Checking directory structure...
  ✓ python.exe
  ✓ Lib/
  ✓ Lib/site-packages/
  ✓ Lib/encodings/
  ✓ Lib/site-packages/openvino
  ✓ Lib/site-packages/numpy
  ✓ Lib/site-packages/scipy
  ✓ Lib/site-packages/soundfile
  ✓ Lib/site-packages/transformers
  ✓ Lib/_pydecimal.py
  ✓ Lib/__init__.py

Checking Python executable...
  ✓ Found: python.exe
  ✓ Version: Python 3.11.x

Checking DLL dependencies...
  ✓ Found: vcruntime140.dll
  ✓ Found: vcruntime140_1.dll
  ✓ Found: python311.dll
  ✓ Found: python3.dll

Checking Python packages...
  ✓ Found package: openvino
    ✓ Has __init__.py
    ✓ Version: 2024.0.0
  ✓ Found package: numpy
    ✓ Has __init__.py
    ✓ Version: 1.26.0
  ...

Testing package imports...
  Testing OpenVINO... OK
  Testing NumPy... OK
  Testing SciPy... OK
  Testing SoundFile... OK
  Testing Transformers... OK

============================================================
Verification Results
============================================================
✓ PASS: Directory Exists
✓ PASS: Executable OK
✓ PASS: DLLs OK
✓ PASS: Site Packages OK
✓ PASS: Imports OK

Manifest saved to: C:\opencode\RadiologyApp\dist\runtime_verification.json
Total files: 1500
Total size: 150,000,000 bytes

✓ ALL CHECKS PASSED
```

### Requirements

- Python 3.11 (for running the verification script itself)
- Windows 7 SP1 or later
- Access to `python-runtime/` directory

### Troubleshooting

See [RUNTIME_MANIFEST.md](../RUNTIME_MANIFEST.md) for detailed troubleshooting guide.

### Related Documentation

- [RUNTIME_MANIFEST.md](../RUNTIME_MANIFEST.md) - Complete runtime bundle documentation

## bench_gate.py

Benchmark gate (issue #25). Modes: `--selftest` (deterministic, writes nothing), `--run [--markdown] [--output FILE]` (measure what this host supports; unmeasurable stages are disclosed, never fabricated), `--gate [--rebaseline]` (compare against `bench-baseline.json` at +/-10%; exits 2 on host-fingerprint mismatch). `--rebaseline` refuses to write when any stage errored.
