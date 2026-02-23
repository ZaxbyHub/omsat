# Backend Asset Verification

This document describes the backend asset verification system for OMSAT-C packaged releases.

## Purpose

The verification system ensures that all critical backend assets required for the inference worker are present before building the application. This prevents packaging failures where the app is shipped without required Python scripts or model artifacts.

## Critical Assets

### Python Worker Files
- `python/inference_worker.py` - Main inference worker script (34.14 KB)
- `python/requirements.txt` - Python dependencies (137 B)

### OpenVINO Model Artifacts
- `data/models/medasr-openvino/openvino_model.bin` - MedASR model weights (100.99 MB)
- `data/models/medasr-openvino/openvino_model.xml` - MedASR model structure (1.69 MB)
- `data/models/whisper-small-medical3-ov/openvino_decoder_model.bin` - Whisper decoder (585.86 MB)
- `data/models/whisper-small-medical3-ov/openvino_decoder_model.xml` - Whisper decoder structure (696.61 KB)
- `data/models/whisper-small-medical3-ov/openvino_encoder_model.bin` - Whisper encoder (336.28 MB)
- `data/models/whisper-small-medical3-ov/openvino_encoder_model.xml` - Whisper encoder structure (333.36 KB)

### Vocabulary Files
- `data/vocabulary/abbreviations.json` - Medical abbreviation mappings (960 B)
- `data/vocabulary/radlex-core.json` - RadLex terminology (1.13 KB)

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

# Build for Windows (includes automatic verification)
npm run build:win

# Build for macOS (includes automatic verification)
npm run build:mac

# Build for Linux (includes automatic verification)
npm run build:linux
```

## Exit Codes

- **0** - All assets verified successfully
- **1** - Critical assets missing (build aborted)
- **2** - Optional assets missing (warning only, build can proceed)

## Integration with Build Process

The verification script is integrated into the build pipeline:

1. **Pre-build hook**: The `prebuild` npm script runs `verify-assets` before `electron-vite build`
2. **Platform-specific builds**: Each platform build script (`build:win`, `build:mac`, `build:linux`) includes verification before packaging

This ensures that verification occurs before any packaging step, failing fast if critical assets are missing.

## Packaging Configuration

The `electron-builder.yml` configuration explicitly includes:

- **Python files**: All files from `python/` directory (excluding __pycache__, test files, and logs)
- **Data files**: All model and vocabulary files from `data/` directory

Filters are applied to exclude unnecessary files:
- Python: `__pycache__`, `.pyc`, `.pyo`, `.pyd`, test files, logs
- Data: `.DS_Store`, `Thumbs.db`

## Troubleshooting

### Verification Fails with "Critical files missing"

1. Ensure you're running verification from the `radiology-electron` directory
2. Check that model files exist in `data/models/` subdirectories
3. Verify that the Python worker script exists in `python/` directory
4. Model files should be downloaded from their respective sources before building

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

Example:
```javascript
models_critical: {
  name: 'OpenVINO Model Artifacts',
  patterns: [
    // ... existing patterns ...
    'data/models/new-model/openvino_model.bin',  // Add new model file
    'data/models/new-model/openvino_model.xml'
  ],
  critical: true
}
```

## Verification Output Example

```
Backend Asset Verification
==========================
Checking all required backend assets for packaged release...

Verifying: Python Worker
✓ python/inference_worker.py (34.14 KB)
✓ python/requirements.txt (137 B)

Verifying: OpenVINO Model Artifacts
✓ data/models/medasr-openvino/openvino_model.bin (100.99 MB)
...

Verification Summary
Total files checked: 11
✓ Files verified: 11

VERIFICATION SUCCESSFUL
=======================
✓ All required backend assets are present. Ready to build.
```
