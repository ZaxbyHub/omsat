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

- `Lib/` - the Python standard library of the bundled venv. On Windows the
  library is zipped (`radiology-electron/scripts/runtime_zip_layout.py`): the
  modules live in `Lib/python311-stdlib.zip` as source plus precompiled
  `.pyc`. Loose: `Lib/os.py` (the landmark the interpreter uses to find its
  prefix), `Lib/site.py` (it processes the `.pth` files, so it must be
  importable before any of them runs), `Lib/encodings/` (needed before
  `site` runs), `Lib/lib2to3/` (loads its grammar files by path), and the
  source of every frozen module (`abc`, `codecs`, `io`, `os`, `stat`,
  `ntpath`, `runpy`, `zipimport`, `importlib/`, ...: the interpreter runs
  their built-in copy but sets `__file__` to `Lib/<name>.py`, which must
  exist for tracebacks and `inspect`) together with any other module a plain
  interpreter start loads.
  `Lib/site-packages/00-omsat-stdlib.pth` puts the archive on `sys.path`
  directly after `Lib/`, so the runtime needs `site` (do not start it with
  `-S`).
- `Lib/site-packages/` - installed dependencies (stripped of caches, tests,
  and dist-info leftovers by bundle-python to reduce size). The pure-Python
  packages that never read files next to their own source (10 packages, e.g.
  `requests`, `idna`, `packaging`, `mpmath`) are zipped into
  `Lib/site-packages/omsat-pure-packages.zip`, added by
  `omsat-pure-packages.pth`.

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
├── omsat-runtime-packed.json  <- installer builds only: the runtime ships packed
├── omsat-runtime-files.txt    <- installer builds only: what a failed install removes
├── omsat-payload-manifest.json <- written by the installer once it is unpacked
├── Scripts/
│   ├── python.exe             <- bundled interpreter
│   ├── python311.dll          <- core interpreter DLL (hash-verified)
│   ├── python3.dll            <- stable ABI shim (hash-verified)
│   ├── vcruntime140.dll       <- MSVC runtime (hash-verified)
│   ├── vcruntime140_1.dll     <- MSVC runtime (hash-verified)
│   └── ...                    <- venv launcher scripts
└── Lib/
    ├── os.py                  <- prefix landmark (loose)
    ├── site.py                <- processes the .pth files (loose)
    ├── abc.py, codecs.py, ... <- sources of the frozen modules (loose)
    ├── importlib/             <- holds frozen modules too (loose)
    ├── encodings/             <- codecs needed before site runs (loose)
    ├── lib2to3/               <- reads its grammar by path (loose)
    ├── python311-stdlib.zip   <- rest of the standard library (Windows)
    └── site-packages/         <- dependencies from requirements.txt
        ├── 00-omsat-stdlib.pth
        ├── omsat-pure-packages.pth
        └── omsat-pure-packages.zip
```

In the Windows installer, everything under `Lib/site-packages/` except
those three files travels as one deflate archive (zlib level 6),
`python-runtime/omsat-runtime-payload.zip`, packed by
`radiology-electron/build/afterPack.js` and carrying a manifest of every
file's size and SHA-256 and of every empty directory; electron-builder
embeds it as-is, without re-compressing it. The installer unpacks it with
the bundled interpreter and up to four worker processes
(`radiology-electron/scripts/runtime_payload.py`): each worker checks every
file it writes against the manifest, then the unpacker re-checks the whole
tree (every file present with its size, every empty directory recreated)
and writes `python-runtime/omsat-payload-manifest.json`. It then deletes
the archive, best effort: if security software keeps the archive locked
for more than a few seconds, the install still succeeds and the archive
(about 270 MB, never read again) stays in `python-runtime/` until
OMSAT-C is uninstalled. If the unpack fails, the install is rolled back
(the files it copied, and the shortcuts, uninstall entry and installer
copy it created, are removed - one that existed before the install is
left as it was;
other files in the install folder are left alone, inside `python-runtime/`
too: nothing is deleted recursively, and the runtime files are removed by
the list `python-runtime/omsat-runtime-files.txt` that the pack step
writes - the files the unpack step creates only when its ownership marker
`omsat-payload-owned.json` holds the token of this installer run) and the
installer exits with code 2. Before it writes anything into the install
folder (and after uninstalling a previous version), the installer checks
that none of the files it writes there exists - every file of the app, the
`.zip` files embedded beside its archive, the uninstaller - and otherwise
exits 2 having written nothing, so the files the rollback removes are always
its own. The unpack step never writes over anything either:
before writing, it checks that none of the paths it would create exists
(a leftover copy of OMSAT-C, for example) and otherwise exits 4 having
written nothing - the installer then says the folder already contains
OMSAT-C runtime files and rolls back the same way, leaving those files
alone. Only after that check does it write the marker (it removes it again
on success). If the installer is stopped before the unpack finishes,
`omsat-runtime-packed.json` without `omsat-payload-manifest.json` tells
the app, which then reports an incomplete installation instead of starting
the engine. The installed tree is the layout above; `--dir` and non-Windows
builds keep the loose runtime.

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
7. On Windows, zips the standard library and the zip-safe pure-Python
   packages (see Standard Library above). An import census taken before and
   after must match (every module that imported before still imports);
   every module whose source went into an archive and that imports must
   load from that archive as a `.pyc` (modules a `.pth` meta-path finder
   serves instead, such as setuptools' `distutils`, are reported, not
   checked), and every frozen module's `__file__` must exist; a bare
   interpreter start must print nothing to stderr; otherwise the build fails.
8. Validates the bundle by importing `sherpa_onnx`, `openvino`, `numpy`,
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
