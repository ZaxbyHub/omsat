# Backend Asset Verification

This document describes the backend asset verification system for OMSAT-C packaged releases, as implemented by `scripts/verify-backend-assets.js`.

## Purpose

The verification system ensures that all critical backend assets required for the inference worker are present before packaging the application. This prevents packaging failures where the app is released without required Python scripts, the bundled Python runtime, or model artifacts.

## Gate Set

The script verifies the following asset categories (14 files total). Sizes below are the script's **minimum-size thresholds** (a file smaller than its threshold fails the gate as truncated/empty); the script prints the measured size of each file that passes on the build machine.

### Python Worker (critical)
- `python/inference_worker.py` — main inference worker script (type `python`)
- `python/requirements.txt` — Python dependencies (type `requirements`)

### Bundled Python Runtime (critical)
- `python-runtime/Scripts/python.exe` on Windows, `python-runtime/bin/python3` on macOS/Linux (type `python_exe`) — produced by `scripts/bundle-python.js`; the gate selects the path per platform

### Python Tests (optional)
- `python/test_inference.py` (type `python`)

### sherpa-onnx MedASR Model — primary backend (critical)
- `data/models/medasr-onnx/model.int8.onnx` — INT8 ONNX CTC model (type `model_onnx`)
- `data/models/medasr-onnx/tokens.txt` — sherpa-onnx token table (type `tokens_file`)

### OpenVINO Model Artifacts — fallback backend (`.bin` optional, `.xml` critical)
- `data/models/medasr-openvino/openvino_model.bin` — model weights (type `model_bin`). **Optional: release builds bundle the sherpa-onnx engine only**; these weights have no public non-gated source and are not shipped. Missing is a non-fatal warning (the OpenVINO fallback engine is unavailable); a file that is present must still pass the size floor and its SHA-256 or the gate fails CRITICAL, and a symlink or directory at the path is also CRITICAL.
- `data/models/medasr-openvino/openvino_model.xml` — model structure (type `model_xml`)

### Silero VAD Model (optional)
- `data/models/silero-vad/silero_vad.onnx` (type `model_bin`)

### Vocabulary Files (critical)
- `data/vocabulary/abbreviations.json` — medical abbreviation mappings, loaded directly by the worker (type `json`)
- `data/vocabulary/radlex-core.json` — RadLex terminology (type `json`)
- `data/vocabulary/hotwords.txt` — generated single-word hotword list (type `text`)
- `data/vocabulary/clinical_lexicon.txt` — generated clinical word list Stage 3 never changes (type `text`)

### Optional Vocabulary Files (optional)
- `data/vocabulary/medical_dictionary.txt` (type `text`)

### Generated assets

`data/vocabulary/hotwords.txt` is **generated at build time** by `scripts/generate-hotwords.js`; its only input is `data/vocabulary/radlex-core.json`. Do not hand-edit it, and do not conflate it with `abbreviations.json`, which is a separate asset loaded directly by the worker.

## Minimum-Size Thresholds and Per-Type Validation

| Type | Minimum size | Additional validation |
|------|--------------|----------------------|
| `model_bin` | 100 KB | none (size check is sufficient for binaries) |
| `model_xml` | 1 KB | XML structure: non-empty, known root element (`<net>`, `<model>`, `<root>`, `<opencv_storage>`), balanced tags |
| `model_onnx` | 1 MB | none (INT8 CTC models are far larger than this floor) |
| `json` | 10 bytes | parses as JSON, not whitespace-only |
| `python` | 100 bytes | non-whitespace text |
| `python_exe` | 100 KB | none beyond size |
| `text` | 5 bytes | non-whitespace text |
| `tokens_file` | 100 bytes | non-whitespace text |
| `requirements` | 50 bytes | non-whitespace text |

Every file must additionally be a **regular file**: symlinks and directories are rejected (via `lstat`), as are unreadable files.

## SHA-256 Enforcement

Model/vocabulary assets whose golden SHA-256 is recorded in `models/MODEL_MANIFEST.md` are hash-enforced via the script's `KNOWN_MODEL_HASHES` table: when such a file exists, its content must match the recorded hash or the gate fails. Currently hash-enforced:

- `data/models/medasr-openvino/openvino_model.xml`
- `data/models/medasr-openvino/openvino_model.bin`
- `data/models/medasr-onnx/model.int8.onnx`
- `data/models/medasr-onnx/tokens.txt`
- `data/vocabulary/abbreviations.json`
- `data/vocabulary/radlex-core.json`
- `data/vocabulary/hotwords.txt`
- `data/vocabulary/clinical_lexicon.txt`

Declared artifacts without a recorded hash (`data/models/silero-vad/silero_vad.onnx`, `data/vocabulary/medical_dictionary.txt`) keep presence + size checks only; they are provisioned manually until their hashes are recorded in the golden manifest (`npm run fetch-assets` refuses unrecorded assets). Text-asset golden values are the sha256 of each file's canonical LF bytes; `.gitattributes` pins every golden-hashed text asset to `text eol=lf` so the rows verify on every platform. The recorded provisioning source of `model.int8.onnx` (and the no-known-public-mirror status of `openvino_model.bin`) is documented in the `models/MODEL_MANIFEST.md` "Provisioning Sources" section.

## Running Verification

### Standalone Verification
```bash
cd radiology-electron
node scripts/verify-backend-assets.js
```

### Via NPM Scripts
```bash
# Verify only (standalone)
npm run verify-assets

# Build for Windows — the supported platform (includes automatic verification)
npm run build:win
npm run build:installer
```

## Exit Codes

- **0** - All critical assets verified successfully. Optional-asset failures are non-fatal warnings: the script still exits 0 so `&&` build chains continue.
- **1** - Critical assets missing or invalid (build aborted).

(There is no separate "optional missing" exit code; optional failures are reported as warnings with exit 0.)

## Integration with Build Process

The verification script is integrated into the packaging pipeline:

1. **Platform-specific builds**: Each packaging script (`build:win`, `build:installer`, `build:mac`, `build:linux`) chains `inject-worker-hash` (and `bundle-python` for the Windows/installer targets) and `verify-assets` explicitly before `electron-builder`.

The bare `build` script is a pure compile smoke (`electron-vite build`) with no pre-build hook (issue #22): it must succeed on a fresh clone, where the large model binaries and the Python runtime are intentionally absent until provisioned. Verification still gates every packaging step, failing fast if critical assets are missing.

## Packaging Configuration

The `electron-builder.yml` configuration explicitly includes:

- **Python files**: All files from `python/` directory (excluding `__pycache__`, test files, and logs)
- **Data files**: All model and vocabulary files from `data/` directory

Filters are applied to exclude unnecessary files:
- Python: `__pycache__`, `.pyc`, `.pyo`, `.pyd`, test files, logs
- Data: `.DS_Store`, `Thumbs.db`

## Troubleshooting

### Verification Fails with "Critical files missing"

1. Ensure you're running verification from the `radiology-electron` directory
2. Provision the missing assets on the **build machine** with `npm run fetch-assets` (SHA256-verified; air-gapped `--from <provisioned-dir>` mode or dev-time `--url` mode), or copy them from the provisioned asset directory
3. Check that the Python worker script exists in `python/` and the bundled Python runtime exists under `python-runtime/`
4. For an **installed** application, a missing model is a repair/reinstall situation — the installed app is offline by construction and never downloads models

### Verification Succeeds but Build Fails

This indicates an issue unrelated to asset verification. Check:
- Node.js and npm versions
- Electron and electron-builder versions
- System permissions for writing to output directories

## Adding New Critical Assets

To add new critical assets to the verification:

1. Edit `scripts/verify-backend-assets.js`
2. Add files or patterns to the appropriate category in `ASSET_CATEGORIES`
3. Set `critical: true` for required assets, `critical: false` for optional ones
4. If the asset has a golden SHA-256 row in `models/MODEL_MANIFEST.md`, add it to `KNOWN_MODEL_HASHES`

## Verification Output Example

```
Backend Asset Verification
==========================
Checking all required backend assets for packaged release...

Verifying: Python Worker
✓ python/inference_worker.py (<measured size>)
✓ python/requirements.txt (<measured size>)

Verifying: Bundled Python Runtime
✓ python-runtime/Scripts/python.exe (<measured size>)

...

Verifying: sherpa-onnx MedASR Model (primary backend)
✓ data/models/medasr-onnx/model.int8.onnx (<measured size>)
✓ data/models/medasr-onnx/tokens.txt (<measured size>)

Verification Summary
Total files checked: 14
✓ Files verified: 14

VERIFICATION SUCCESSFUL
=======================
✓ All required backend assets are present. Ready to build.
```

(The script prints each present file's measured size; the placeholders above avoid implying bundled byte sizes that depend on the build machine.)
