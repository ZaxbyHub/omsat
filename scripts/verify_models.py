#!/usr/bin/env python3
"""
Model Verification Script for RadiologyApp
Verifies model and vocabulary files against the committed golden manifest
(models/MODEL_MANIFEST.md) by SHA-256 comparison.

Modes:
  python scripts/verify_models.py                 check (DEFAULT): compare every
        expected file against its recorded golden hash; exit 1 on any mismatch,
        missing file, or missing golden row. Never writes.
  python scripts/verify_models.py --write-golden  regenerate the golden manifest
        from on-disk content. The ONLY mode that writes models/MODEL_MANIFEST.md.
        Rows for absent files that already have a recorded hash are preserved
        (fetched-at-build artifacts); absent files with no prior row get no row
        (fabricating a hash would be answer-key forgery).
  python scripts/verify_models.py --self-test     internal probes used by the
        vitest gate (compare semantics incl. zero-byte rejection; default mode
        leaves the tracked manifest byte-identical).

Note: on a clean checkout the fetched-at-build model.int8.onnx is absent, so
check mode legitimately exits 1 listing exactly that absence. That red is the
fail-closed contract (issue #19 / AC8), not a script fault; provision the
binary per the manifest's "Provisioning Sources" section (air-gapped
fetch-assets --only model.int8.onnx --from) to turn it green.
openvino_model.bin is OPTIONAL: release builds do not ship it (no public
source), so its absence is reported as a skip, not a failure. When the file IS
present it is still verified against its golden hash (zero-byte or mismatched
content fails).
"""

import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Tuple

# Configuration
PROJECT_ROOT = Path(__file__).parent.parent
MODELS_DIR = PROJECT_ROOT / "radiology-electron" / "data" / "models"
VOCAB_DIR = PROJECT_ROOT / "radiology-electron" / "data" / "vocabulary"
MANIFEST_DIR = PROJECT_ROOT / "models"
MANIFEST_PATH = MANIFEST_DIR / "MODEL_MANIFEST.md"
OUTPUT_REPORT = PROJECT_ROOT / "dist" / "models_manifest.json"

# Expected model files
EXPECTED_MODELS = {
    "medasr-openvino": {
        "xml": "openvino_model.xml",
        "bin": "openvino_model.bin",
        "tokenizer": "tokenizer.json"
    },
    "medasr-onnx": {
        "model": "model.int8.onnx",
        "tokens": "tokens.txt"
    }
}

# Expected vocabulary files
EXPECTED_VOCABULARY = [
    "abbreviations.json",
    "radlex-core.json",
    "hotwords.txt",
    "clinical_lexicon.txt"
]

# Files a sherpa-only release tree legitimately lacks: absent is a skip, present
# is verified like any other file.
OPTIONAL_FILES = frozenset({"openvino_model.bin"})

# Zero-byte floor: an existing file of 0 bytes is invalid regardless of hash.
MIN_FILE_BYTES = 1


def calculate_sha256(file_path: Path) -> str:
    """Calculate SHA256 checksum of a file."""
    sha256_hash = hashlib.sha256()
    with open(file_path, "rb") as f:
        for byte_block in iter(lambda: f.read(4096), b""):
            sha256_hash.update(byte_block)
    return sha256_hash.hexdigest()


def get_file_size(file_path: Path) -> int:
    """Get file size in bytes."""
    return file_path.stat().st_size


def validate_json_file(file_path: Path) -> Tuple[bool, str]:
    """Validate that a JSON file is well-formed."""
    try:
        with open(file_path, "r", encoding="utf-8") as f:
            json.load(f)
        return True, "Valid"
    except json.JSONDecodeError as e:
        return False, f"Invalid JSON: {e}"
    except Exception as e:
        return False, f"Error: {e}"


def expected_file_paths() -> List[Path]:
    """Canonical ordered list of every file the manifest is expected to cover."""
    paths: List[Path] = []
    for model_name, files in EXPECTED_MODELS.items():
        for filename in files.values():
            paths.append(MODELS_DIR / model_name / filename)
    for vocab_file in EXPECTED_VOCABULARY:
        paths.append(VOCAB_DIR / vocab_file)
    return paths


def check_against_golden(file_path: Path, expected_sha256: str) -> Tuple[bool, str]:
    """Compare one file's content against its recorded golden SHA-256.

    Fail-closed and never raising: a missing file, a zero-byte file (even when
    paired with the correct hash of empty bytes), or a malformed expected value
    is a reported failure, not an exception.
    """
    if not isinstance(expected_sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha256):
        return False, "invalid golden hash record"
    if not file_path.exists():
        return False, "missing file"
    if not file_path.is_file():
        return False, "not a regular file"
    size = file_path.stat().st_size
    if size < MIN_FILE_BYTES:
        return False, f"zero-byte file (size {size}) - content invalid regardless of hash"
    try:
        actual = calculate_sha256(file_path)
    except OSError as e:
        return False, f"unreadable file: {e}"
    if actual != expected_sha256:
        return False, f"sha256 mismatch (golden {expected_sha256[:12]}..., disk {actual[:12]}...)"
    return True, "verified against golden manifest"


def check_expected_file(file_path: Path, expected_sha256: str) -> Tuple[bool, str]:
    """check_against_golden, except that an absent OPTIONAL_FILES entry is a pass."""
    if file_path.name in OPTIONAL_FILES and not file_path.exists():
        return True, "optional file absent (not shipped in release builds) - skipped"
    return check_against_golden(file_path, expected_sha256)


def parse_golden_rows(md_text: str) -> Dict[str, str]:
    """Parse the `| `file` | size | hash |` table from the golden manifest."""
    rows: Dict[str, str] = {}
    for match in re.finditer(r"^\| `([^`]+)` \| [^|]+ \| ([0-9a-f]{64}) \|", md_text, re.M):
        rows[match.group(1)] = match.group(2)
    return rows


def load_golden_rows() -> Dict[str, str]:
    """Read the committed golden manifest's hash rows (empty when absent)."""
    if not MANIFEST_PATH.exists():
        return {}
    return parse_golden_rows(MANIFEST_PATH.read_text(encoding="utf-8"))


def run_check() -> int:
    """Check mode (default): compare every expected file against the golden
    manifest. Returns the number of problems found."""
    golden = load_golden_rows()
    problems: List[str] = []
    verified = 0

    print("Checking files against golden manifest...")
    for path in expected_file_paths():
        expected = golden.get(path.name)
        if expected is None:
            problems.append(f"{path.name}: no golden row in {MANIFEST_PATH.name}")
            print(f"  [FAIL] {path.name}: no golden row recorded")
            continue
        ok, msg = check_expected_file(path, expected)
        if ok:
            verified += 1
            print(f"  [OK] {path.name}: {msg}")
        else:
            problems.append(f"{path.name}: {msg}")
            print(f"  [FAIL] {path.name}: {msg}")

    print()
    print("=" * 70)
    print(f"Verified {verified} / {len(list(expected_file_paths()))} expected files; {len(problems)} problem(s)")
    if problems:
        print("[FAIL] VERIFICATION FAILED - files missing, tampered, or unrecorded")
        for problem in problems:
            print(f"  - {problem}")
    else:
        print("[OK] ALL FILES MATCH GOLDEN MANIFEST")
    return len(problems)


def generate_manifest_md(rows: List[Tuple[str, str, str]]) -> str:
    """Generate markdown manifest documentation from ordered (name, size_human, hash) rows."""
    md_content = """# RadiologyApp Model Manifest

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
"""

    for name, size_human, sha256 in rows:
        md_content += f"| `{name}` | {size_human} | {sha256} |\n"

    md_content += """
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
"""

    return md_content


def run_write_golden() -> int:
    """Regenerate the golden manifest. The only mode that writes
    models/MODEL_MANIFEST.md. Preserves recorded rows for absent files."""
    prior_rows = load_golden_rows()
    rows: List[Tuple[str, str, str]] = []
    missing: List[str] = []

    for path in expected_file_paths():
        if path.exists():
            size = get_file_size(path)
            if size < 1024:
                size_human = f"{size / 1024:.2f} KB"
            else:
                size_human = f"{size / (1024 * 1024):.2f} MB"
            rows.append((path.name, size_human, calculate_sha256(path)))
        elif path.name in prior_rows:
            # Preserve the recorded hash of a fetched-at-build artifact.
            rows.append((path.name, "fetched at build", prior_rows[path.name]))
        else:
            # No row and no file: no fabricated rows. --check reports it.
            missing.append(path.name)

    seen = set()
    ordered_rows: List[Tuple[str, str, str]] = []
    for row in rows:
        if row[0] not in seen:
            seen.add(row[0])
            ordered_rows.append(row)

    MANIFEST_DIR.mkdir(parents=True, exist_ok=True)
    MANIFEST_PATH.write_text(generate_manifest_md(ordered_rows), encoding="utf-8")
    print(f"[OK] Manifest written to: {MANIFEST_PATH} ({len(ordered_rows)} rows)")

    OUTPUT_REPORT.parent.mkdir(parents=True, exist_ok=True)
    report = {
        "mode": "write-golden",
        "rows": [{"file": name, "size_human": size_human, "sha256": sha} for name, size_human, sha in ordered_rows],
        "missing_without_record": missing,
        "verification_timestamp": {"iso": datetime.now().isoformat()},
    }
    OUTPUT_REPORT.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Verification report saved to: {OUTPUT_REPORT}")

    if missing:
        print("[FAIL] Files absent with no recorded hash (no rows written): " + ", ".join(missing))
        return 1
    return 0


def run_self_test() -> int:
    """Internal probes for the vitest gate: compare semantics (match, mismatch,
    missing, zero-byte-with-correct-hash) and default-mode write-freedom."""
    failures = []
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        payload = b"verify-models self-test fixture"
        good = tmp / "good.bin"
        good.write_bytes(payload)
        good_hash = calculate_sha256(good)

        ok, _ = check_against_golden(good, good_hash)
        if not ok:
            failures.append("matching hash rejected")
        ok, _ = check_against_golden(good, "0" * 64)
        if ok:
            failures.append("mismatched hash accepted")
        ok, _ = check_against_golden(tmp / "absent.bin", good_hash)
        if ok:
            failures.append("missing file accepted")
        empty = tmp / "empty.bin"
        empty.write_bytes(b"")
        ok, _ = check_against_golden(empty, calculate_sha256(empty))
        if ok:
            failures.append("zero-byte file accepted despite correct hash")

        # openvino_model.bin is optional: absent passes, present is still verified.
        opt = tmp / "openvino_model.bin"
        ok, _ = check_expected_file(opt, good_hash)
        if not ok:
            failures.append("absent optional file rejected")
        opt.write_bytes(b"")
        ok, _ = check_expected_file(opt, calculate_sha256(opt))
        if ok:
            failures.append("zero-byte optional file accepted")
        opt.write_bytes(payload)
        ok, _ = check_expected_file(opt, "0" * 64)
        if ok:
            failures.append("mismatched optional file accepted")
        ok, _ = check_expected_file(opt, good_hash)
        if not ok:
            failures.append("matching optional file rejected")
        ok, _ = check_expected_file(tmp / "model.int8.onnx", good_hash)
        if ok:
            failures.append("absent required file accepted")

        for model in ("medasr-onnx", "medasr-openvino"):
            if model not in EXPECTED_MODELS:
                failures.append(f"EXPECTED_MODELS does not cover {model}")

    # Default (check) mode must not write: snapshot, run, compare, restore.
    snapshot = MANIFEST_PATH.read_bytes() if MANIFEST_PATH.exists() else None
    run_check()
    current = MANIFEST_PATH.read_bytes() if MANIFEST_PATH.exists() else None
    if current != snapshot:
        if snapshot is not None:
            MANIFEST_PATH.write_bytes(snapshot)
        failures.append("check mode wrote to the tracked golden manifest")

    if failures:
        print("[FAIL] verify_models self-test: " + "; ".join(failures))
        return 1
    print("[OK] verify_models self-test passed (compare semantics + write-free default)")
    return 0


def main() -> None:
    # Set console encoding to UTF-8 for Windows
    if sys is not None and sys.platform == "win32":
        import codecs
        sys.stdout = codecs.getwriter("utf-8")(sys.stdout.buffer, "strict")

    args = sys.argv[1:]
    if "--help" in args or "-h" in args:
        print(__doc__)
        sys.exit(0)

    if "--self-test" in args:
        sys.exit(run_self_test())

    if "--write-golden" in args:
        print("=" * 70)
        print("RadiologyApp Model Verification (write-golden mode)")
        print("=" * 70)
        print()
        sys.exit(run_write_golden())

    # Default: check mode (never writes).
    print("=" * 70)
    print("RadiologyApp Model Verification (check mode)")
    print("=" * 70)
    print()
    problems = run_check()
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
