# RadiologyApp Model Manifest

This document describes the model files included in RadiologyApp and provides verification information for air-gapped deployment scenarios.

## Model Information

### MedASR-CTC Model (medasr-openvino)

**Purpose**: Medical ASR model optimized for OpenVINO runtime

**Files Required**:
- `openvino_model.xml` - OpenVINO IR model definition
- `openvino_model.bin` - OpenVINO binary model weights
- `tokenizer.json` - Vocabulary tokenizer configuration

## Vocabulary Files

**Purpose**: Medical terminology normalization

**Files Required**:
- `abbreviations.json` - Medical abbreviation mapping
- `radlex-core.json` - RADLEX medical terminology database

## File Verification

### SHA256 Checksums

| File | Size | SHA256 Hash |
|------|------|-------------|
| `openvino_model.xml` | 1.69 MB | 21099268c5e70e0128fe92346812aebc89bbdb0371bbf952eb43dc25d7961aab |
| `openvino_model.bin` | 100.99 MB | 86048b272b07a2580b172af2e5c4c47d7a70ebb08f4e98379f5d543c31651e1e |
| `tokenizer.json` | 0.05 MB | 5ef9a7c9e005e94d1178d81e3b1d5e6e15bcaa7c59a8007e34944fde9422b697 |
| `abbreviations.json` | 0.94 KB | 0edb22abeea1f254a34802e3da0ed98215db7e9a7a5e870cf868a3a2f91817da |
| `radlex-core.json` | 1.13 KB | abcc105c0e7995b9e4ba792488b0895198fb9e54faa05e2c787490633a7c9825 |

## Installation/Verification Procedure

### Prerequisites

1. **File Structure**: Ensure the following directory structure exists:
   ```
   radiology-electron/
   ├── data/
   │   ├── models/
   │   │   └── medasr-openvino/
   │   │       ├── openvino_model.xml
   │   │       ├── openvino_model.bin
   │   │       └── tokenizer.json
   │   └── vocabulary/
   │       ├── abbreviations.json
   │       └── radlex-core.json
   ```

2. **Permissions**: Ensure all files are readable by the application

### Verification Steps

1. **Run Verification Script**:
   ```bash
   python scripts/verify_models.py
   ```

2. **Expected Output**:
   - Exit code 0 if all files are valid
   - Exit code 1 if any files are missing or corrupted
   - Verification report saved to `dist/models_manifest.json`

3. **Manual Verification**:
   - Check file sizes match expected values
   - Verify SHA256 checksums match documented values
   - Ensure JSON files are parseable (`python -m json.tool <file>`)

### File Integrity Check

To verify file integrity after transfer in air-gapped environment:

1. Calculate SHA256 hash of each file:
   ```bash
   sha256sum <file>
   ```

2. Compare against values in this manifest

3. If hash matches, file is intact

## Troubleshooting

### Missing Files

If any files are missing:
- Re-download from official sources
- Verify network connection if files were downloaded
- Check file permissions

### Corrupted Files

If any files are corrupted:
- Re-download the affected file
- Verify file size matches expected value
- Check SHA256 hash

### JSON Validation Errors

If JSON files fail validation:
- Re-download the affected file
- Ensure file was not truncated during transfer
- Verify file encoding is UTF-8
