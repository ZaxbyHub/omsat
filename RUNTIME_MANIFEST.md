# Portable Python Runtime Bundle - Manifest

## Overview

This document describes the portable Python runtime bundle that
`radiology-electron/scripts/bundle-python.js` produces for air-gapped
deployment of OMSAT-C. The runtime is a self-contained Python installation
that requires no internet connection or external dependencies at runtime.

**Version:** 1.0.0
**Python Version:** 3.11.x (bundle-python enforces the supported
system-Python range; the committed `scripts/dll-manifest.json` golden DLL hashes were generated
from CPython 3.11)
**Platform:** Windows (x86_64)
**Produced by:** `npm run bundle-python` (radiology-electron/scripts/bundle-python.js)
**Status:** Production Ready

**Last Updated:** 2026-09-27 (issue #20 refresh - aligned to the actual
bundle: Python 3.11, the requirements.txt package set, bundle-python.js layout)

## Quick Start

### Verification

```bash
# Verify the DLL set against the committed golden manifest
node radiology-electron/scripts/dll-manifest-verify.js radiology-electron/scripts

# Verify the interpreter
./python-runtime/Scripts/python.exe --version   # Python 3.11.x
```

### Running the Application

```powershell
# The application launches the bundled worker automatically.
# Manual smoke test of the bundled runtime:
cd python-runtime
Scripts\python.exe -c "import sherpa_onnx; print('ok')"
```

## Required Files

The bundle is a Python virtual environment created by `bundle-python.js`
from the system Python, made portable by copying the core interpreter files.

### Core Python Executables

- `Scripts/python.exe` - bundled interpreter entry point

### Runtime DLL Dependencies

Copied from the system Python home into `Scripts/` and hash-verified against
`radiology-electron/scripts/dll-manifest.json` (fail-closed verifier:
`dll-manifest-verify.js`; regenerate the manifest with
`generate-dll-manifest.js`):

- `python311.dll` - core interpreter DLL
- `python3.dll` - stable ABI shim
- `vcruntime140.dll` - MSVC runtime
- `vcruntime140_1.dll` - MSVC runtime

### Standard Library

- `Lib/` - the Python standard library of the bundled venv
- `Lib/site-packages/` - installed dependencies (stripped of caches, tests,
  and dist-info leftovers by bundle-python to reduce size)

### Package Dependencies

Installed by bundle-python from `radiology-electron/python/requirements.txt`
(pinned versions live there; this list is the package set):

- `numpy` - numerical computing
- `scipy` - signal resampling
- `soundfile` - audio file I/O
- `torch` - CPU-only build (extra index: download.pytorch.org/whl/cpu)
- `transformers` - tokenizer/model configuration loading
- `optimum` - ONNX/OpenVINO export tooling
- `optimum-intel` - OpenVINO optimization for Transformers
- `openvino` - Intel OpenVINO inference runtime (fallback backend)
- `openvino-tokenizers` - OpenVINO tokenizer runtime
- `sherpa-onnx` - primary inference backend (INT8 MedASR CTC)
- `symspellpy` - clinical spell correction (SymSpell)
- `psutil` - thread-count derivation in the shipped worker (inference_worker.py derive_thread_count) + dev tooling (scripts/bench_gate.py, tools/replay_load.py)

## Directory Structure

```
python-runtime/                <- produced by bundle-python.js
├── Scripts/
│   ├── python.exe             <- bundled interpreter
│   ├── python311.dll          <- core interpreter DLL (hash-verified)
│   ├── python3.dll            <- stable ABI shim (hash-verified)
│   ├── vcruntime140.dll       <- MSVC runtime (hash-verified)
│   ├── vcruntime140_1.dll     <- MSVC runtime (hash-verified)
│   └── ...                    <- venv launcher scripts
└── Lib/
    ├── ...                    <- standard library
    └── site-packages/         <- dependencies from requirements.txt
```

## Installation Procedure

The bundle is built, not hand-assembled. From `radiology-electron/`:

```bash
npm run bundle-python
```

bundle-python.js performs:

1. Pre-flight: validates `scripts/dll-manifest.json` BEFORE removing any
   prior runtime (fail-before-destruction).
2. Removes any existing `python-runtime/` directory.
3. Creates a venv from the detected system Python (supported range enforced).
4. Copies the core interpreter DLLs into `Scripts/`.
5. Installs `python/requirements.txt` into the venv (build-time network use;
   the installed app itself makes no network connections).
6. Strips caches/tests/dist-info from `site-packages`.
7. Validates the bundle by importing `sherpa_onnx`, `openvino`, `numpy`,
   `scipy`, `soundfile`, `torch`, and `transformers` (must print
   `ALL_IMPORTS_OK`).

Model weights are provisioned separately by
`radiology-electron/scripts/fetch-assets.js` (SHA256-verified against
`models/MODEL_MANIFEST.md`; see that manifest).

## Verification Procedure

### Automated Verification

```bash
# DLL set integrity (fail-closed: unknown/missing/placeholder entries abort)
node radiology-electron/scripts/dll-manifest-verify.js radiology-electron/scripts

# Runtime import + version honesty checks
python scripts/verify_runtime.py --runtime-dir radiology-electron/python-runtime

# Model asset integrity (golden manifest)
python scripts/verify_models.py

# Declared asset gate (build chain)
node radiology-electron/scripts/verify-backend-assets.js
```

### Manual Verification

1. `python-runtime/Scripts/python.exe --version` reports 3.11.x
2. The four DLLs above exist in `Scripts/` and their SHA-256 values match
   `radiology-electron/scripts/dll-manifest.json`
3. `python-runtime/Scripts/python.exe -c "import sherpa_onnx, openvino"` exits 0

## Additional Resources

- [OpenVINO Documentation](https://docs.openvino.ai/)
- [HuggingFace Transformers](https://huggingface.co/docs/transformers/)

## Version History

| Version | Date | Changes |
|---------|------|---------|
| 1.0.1 | 2026-09-27 | Aligned to the real bundle: Python 3.11, requirements.txt package set, bundle-python.js procedure (issue #20) |
| 1.0.0 | 2026-03-01 | Initial portable runtime bundle |

## Support

For issues with the runtime bundle:

1. Run verification script: `python scripts/verify_runtime.py`
2. Check `dist/runtime_verification.json` for details
3. Review this troubleshooting section
4. Consult Python/OpenVINO documentation

---

**Last Updated:** 2026-09-27
**Maintained By:** OMSAT-C Development Team
