# RadiologyApp Model Manifest

This document describes the model files included in RadiologyApp and provides verification information for air-gapped deployment scenarios.

## Model Information

**Release builds run on the sherpa-onnx engine** (`medasr-onnx`, below).
The OpenVINO weights (`openvino_model.bin`) have no public non-gated source,
so they are optional and are not shipped (the OpenVINO `.xml`, configs and the
`openvino` Python package still ship): without the weights the OpenVINO
backend cannot load, and the worker reports a clear error if sherpa-onnx
cannot load or if `INFERENCE_BACKEND=openvino` is requested. The asset gate
(`npm run verify-assets`) and `python scripts/verify_models.py` skip the file
when it is absent and still verify its SHA-256 when it is present.

### MedASR-CTC Model (medasr-openvino) - weights optional and not shipped (the `.xml` ships)

**Purpose**: Medical ASR model optimized for OpenVINO runtime (secondary backend; its weights are not shipped in release builds)

**Files Required**:
- `openvino_model.xml` - OpenVINO IR model definition
- `openvino_model.bin` - OpenVINO binary model weights (OPTIONAL: not shipped in release builds)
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
- `clinical_lexicon.txt` - Generated list of correctly spelled clinical words
  that Stage 3 spell correction never changes (inputs: `radlex-core.json`,
  `hotwords.txt` and the census terms in the generator; regenerate with
  `node scripts/generate-clinical-lexicon.js`, do not hand-edit)

## File Verification

### SHA256 Checksums

| File | Size | SHA256 Hash |
|------|------|-------------|
| `openvino_model.xml` | 1.63 MB | 230da6fcd7221c97cdcd22d6e55099c81c1c9fa366f82c852a557f7c8beb3a20 |
| `openvino_model.bin` | fetched at build | 86048b272b07a2580b172af2e5c4c47d7a70ebb08f4e98379f5d543c31651e1e |
| `tokenizer.json` | 0.05 MB | 5ef9a7c9e005e94d1178d81e3b1d5e6e15bcaa7c59a8007e34944fde9422b697 |
| `model.int8.onnx` | fetched at build | 2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a |
| `tokens.txt` | 0.00 MB | b43987c0f8f660068a166d155f02b1e439d1f03dda36d50759b4e282e98814f2 |
| `abbreviations.json` | 0.01 MB | 6c111d914a530858ac446fd98c5f700bde17379b2ec67390cefb70a22c85edea |
| `radlex-core.json` | 0.00 MB | abcc105c0e7995b9e4ba792488b0895198fb9e54faa05e2c787490633a7c9825 |
| `hotwords.txt` | 0.81 KB | 23828792ae791b5e98efb793ba560ffc44bc411eb1cfebebc9af0329fc61dae8 |
| `clinical_lexicon.txt` | 1.68 KB | f493dc756e6738a2e00839f1788412d0d0e6d4eec12714be3d64f03832721a59 |

Text-asset golden rows are the sha256 of each file's canonical LF bytes —
exactly what git stores (the committed blobs are LF-native) and what
`.gitattributes` pins with `text eol=lf` for every golden-hashed text asset,
so every platform verifies the same bytes. The attribute applies when git
writes a file: a working copy checked out as CRLF before it existed keeps
CRLF bytes and fails these rows until the six files are checked out again
(delete them, then `git checkout -- <paths>`).

## Provisioning Sources (build-time only)

Both fetched-at-build binaries are installable from `radiology-electron/` by
`npm run fetch-assets -- --from <provisioned-dir>` (air-gapped) after
SHA256 verification against the rows above:

- `data/models/medasr-onnx/model.int8.onnx` — the sherpa-onnx maintainer's
  int8 export of the MedASR CTC model:
  `https://huggingface.co/csukuangfj/sherpa-onnx-medasr-ctc-en-int8-2025-12-25`
  (the file is served at that repository's root —
  `<url>/resolve/main/model.int8.onnx`; the package's `tokens.txt` is
  byte-equivalent to the tracked token table modulo line endings, and the
  artifact loads through the worker's `OfflineRecognizer.from_medasr_ctc`
  constructor). Obtain the file from that source into a provisioned
  directory and install air-gapped with
  `npm run fetch-assets -- --only model.int8.onnx --from <dir>` — plain
  `--from`/`--url` verify and install EVERY fetchable asset, which requires
  the openvino_model.bin source too. `fetch-assets --url <base>` expects a
  mirror that serves every fetchable asset at its repo-relative path
  (`<base>/data/models/...`); the recorded Hugging Face repository does not
  have that layout, so `--url` does not apply to it. CI's `real-model` job
  downloads this file and the package's `test_wavs/0.wav` from that
  repository at revision `780221e413159bd82fcbd728632213cdf1b2bc81` and
  installs the model this way (see `radiology-electron/RELIABILITY.md`,
  "What CI Checks With the Real Engine").
- `data/models/medasr-openvino/openvino_model.bin` — optional and not
  bundled in release builds: no public non-gated source exists (the MedASR
  upstream on Hugging Face is access-gated and ships no OpenVINO artifacts),
  so the release ships the sherpa-onnx engine only. The golden hash pins a
  maintainer-side optimum export; a build machine that has the file in a
  provisioned directory may install it (`--only openvino_model.bin`) and
  `npm run verify-assets` then enforces that hash, but releases do not
  depend on it.

The installed application is offline by construction and provisions nothing:
these sources are for build machines only.

## Installation/Verification Procedure

### Prerequisites

1. **File Structure**: Ensure the following directory structure exists:
   ```
   radiology-electron/
   ├── data/
   │   ├── models/
   │   │   ├── medasr-openvino/
   │   │   │   ├── openvino_model.xml
   │   │   │   ├── openvino_model.bin      (optional; absent in release builds)
   │   │   │   └── tokenizer.json
   │   │   └── medasr-onnx/
   │   │       ├── model.int8.onnx
   │   │       └── tokens.txt
   │   └── vocabulary/
   │       ├── abbreviations.json
   │       ├── radlex-core.json
   │       ├── hotwords.txt
   │       └── clinical_lexicon.txt
   ```

2. **Permissions**: Ensure all files are readable by the application

### Verification Steps

1. **Run Verification Script** (check mode - the default):
   ```bash
   python scripts/verify_models.py
   ```

2. **Expected Output**:
   - Exit code 0 if every expected file matches its golden hash
   - Exit code 1 if any required file is missing, tampered, or has no golden row
   - `openvino_model.bin` is optional: when it is absent (a sherpa-only tree,
     as in release builds) it is reported as skipped and does not fail the
     check; when it is present its hash is still verified
   - On a clean checkout the fetched-at-build `model.int8.onnx` is absent and
     check mode exits 1 listing it; that red is the fail-closed contract, not
     a script fault. Provision it per "Provisioning Sources" above to turn
     check mode green.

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
