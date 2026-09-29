# RadiologyApp Model Manifest

This document describes the model files included in RadiologyApp and provides verification information for air-gapped deployment scenarios.

## Model Information

### MedASR-CTC Model (medasr-openvino)

**Purpose**: Medical ASR model optimized for OpenVINO runtime

**Files Required**:
- `openvino_model.xml` - OpenVINO IR model definition
- `openvino_model.bin` - OpenVINO binary model weights
- `tokenizer.json` - Vocabulary tokenizer configuration

### MedASR-CTC Model (medasr-onnx, sherpa-onnx primary backend)

**Purpose**: INT8 ONNX CTC model for the sherpa-onnx runtime (default backend)

**Files Required**:
- `model.int8.onnx` - INT8 quantized CTC model
- `tokens.txt` - sherpa-onnx token table

## Vocabulary Files

**Purpose**: Medical terminology normalization

**Files Required**:
- `abbreviations.json` - Medical abbreviation mapping
- `radlex-core.json` - RADLEX medical terminology database
- `hotwords.txt` - Generated single-word hotword list (SymSpell biasing; its
  only input is `radlex-core.json` — regenerate with
  `node scripts/generate-hotwords.js`, do not hand-edit)

## File Verification

### SHA256 Checksums

| File | Size | SHA256 Hash |
|------|------|-------------|
| `openvino_model.xml` | 1.69 MB | 21099268c5e70e0128fe92346812aebc89bbdb0371bbf952eb43dc25d7961aab |
| `openvino_model.bin` | fetched at build | 86048b272b07a2580b172af2e5c4c47d7a70ebb08f4e98379f5d543c31651e1e |
| `tokenizer.json` | 0.05 MB | 926d28df21a2bca10cd90d33f7a74c091be9cb23c0d9586dad744001e43cbe16 |
| `tokens.txt` | 0.00 MB | a405ccee5098d89edb040f95ceaf92331b53bf0910e9d2d4dd001affcf0074b9 |
| `abbreviations.json` | 0.01 MB | bc0d81ce55ae5146a41d4649b0ca9c33e173d537720b07925c762c2feff3a52f |
| `radlex-core.json` | 0.00 MB | efbb33837a8dee99ce5172b3b1388a621ed2ae3b1d186e47f4502a3c16b1053d |
| `hotwords.txt` | 0.81 KB | 23828792ae791b5e98efb793ba560ffc44bc411eb1cfebebc9af0329fc61dae8 |

## Installation/Verification Procedure

### Prerequisites

1. **File Structure**: Ensure the following directory structure exists:
   ```
   radiology-electron/
   ├── data/
   │   ├── models/
   │   │   ├── medasr-openvino/
   │   │   │   ├── openvino_model.xml
   │   │   │   ├── openvino_model.bin
   │   │   │   └── tokenizer.json
   │   │   └── medasr-onnx/
   │   │       ├── model.int8.onnx
   │   │       └── tokens.txt
   │   └── vocabulary/
   │       ├── abbreviations.json
   │       └── radlex-core.json
   ```

2. **Permissions**: Ensure all files are readable by the application

### Verification Steps

1. **Run Verification Script** (check mode - the default):
   ```bash
   python scripts/verify_models.py
   ```

2. **Expected Output**:
   - Exit code 0 if every expected file matches its golden hash
   - Exit code 1 if any file is missing, tampered, or has no golden row
   - On a clean checkout the fetched-at-build binaries (openvino_model.bin,
     model.int8.onnx) are absent and check mode exits 1 listing them; that red
     is the fail-closed contract, not a script fault.

3. **Regenerating the golden manifest** (explicit, maintainers only):
   ```bash
   python scripts/verify_models.py --write-golden
   ```
   Rows for absent files that already have a recorded hash are preserved;
   absent files with no prior row get no row (never fabricate a hash).

4. **Manual Verification**:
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

The installed application is offline by construction (`TRANSFORMERS_OFFLINE=1`, `HF_HUB_OFFLINE=1`): it cannot download or restore model files at runtime, and a missing model file raises a RuntimeError in the worker. All restoration below happens on the **build machine**, or by reinstalling the application.

### Missing Files

If any files are missing:
- Restore them at build time on the build machine: `npm run fetch-assets` (SHA256-verified; air-gapped `--from <provisioned-dir>` or dev-time `--url` mode), or copy them from the provisioned asset directory and verify with `python scripts/verify_models.py`
- For an installed application, reinstall the application — the installed app cannot fetch models
- Check file permissions

### Corrupted Files

If any files are corrupted:
- Restore the affected file at build time via `npm run fetch-assets` on the build machine (hash-enforced), or reinstall the application
- Verify file size matches expected value
- Check SHA256 hash against the table above

### JSON Validation Errors

If JSON files fail validation:
- Restore the affected file at build time via `npm run fetch-assets` on the build machine, or reinstall the application
- Ensure file was not truncated during transfer
- Verify file encoding is UTF-8
