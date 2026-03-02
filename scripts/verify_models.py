#!/usr/bin/env python3
"""
Model Verification Script for RadiologyApp
Verifies model files exist, compute SHA256 checksums, validate JSON structure
"""

import os
import sys
import json
import hashlib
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
    }
}

# Expected vocabulary files
EXPECTED_VOCABULARY = [
    "abbreviations.json",
    "radlex-core.json"
]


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


def verify_model_file_exists(model_dir: Path, expected_file: str) -> bool:
    """Verify a specific model file exists."""
    file_path = model_dir / expected_file
    return file_path.exists()


def verify_all_model_files() -> Tuple[Dict, Dict]:
    """Verify all expected model files exist and are valid."""
    results = {}
    manifest = {
        "models": {},
        "vocabulary": {},
        "verification_timestamp": None
    }

    # Verify model directories
    all_models_valid = True
    for model_name, files in EXPECTED_MODELS.items():
        model_path = MODELS_DIR / model_name
        model_files = {}
        all_files_exist = True

        if not model_path.exists():
            results[model_name] = {
                "status": "error",
                "message": f"Model directory not found: {model_path}",
                "files": {}
            }
            all_models_valid = False
            continue

        for ext, filename in files.items():
            if not verify_model_file_exists(model_path, filename):
                all_files_exist = False
                all_models_valid = False
                model_files[filename] = {
                    "status": "missing",
                    "message": "File not found"
                }
            else:
                file_path = model_path / filename
                file_size = get_file_size(file_path)
                sha256 = calculate_sha256(file_path)
                valid, msg = validate_json_file(file_path) if filename.endswith(".json") else (True, "Valid binary file")

                if not valid:
                    all_files_exist = False
                    all_models_valid = False

                model_files[filename] = {
                    "status": "valid" if valid else "corrupted",
                    "size_bytes": file_size,
                    "size_human": f"{file_size / (1024 * 1024):.2f} MB",
                    "sha256": sha256,
                    "json_validation": msg
                }

                # Store in manifest
                if filename not in manifest["models"]:
                    manifest["models"][filename] = {}
                manifest["models"][filename][model_name] = {
                    "size_bytes": file_size,
                    "sha256": sha256
                }

        results[model_name] = {
            "status": "valid" if all_files_exist else "error",
            "message": "All files present and valid" if all_files_exist else "Missing or corrupted files",
            "files": model_files
        }

    # Build simplified manifest structure for markdown generation
    manifest["models"] = {
        "status": "valid" if all_models_valid else "error",
        "message": "All files present and valid" if all_models_valid else "Missing or corrupted files",
        "files": {}
    }
    # Copy file info from results to manifest
    for model_name, model_data in results.items():
        if "files" in model_data:
            for filename, file_info in model_data["files"].items():
                if isinstance(file_info, dict) and "sha256" in file_info:
                    manifest["models"]["files"][filename] = file_info

    manifest["verification_timestamp"] = {
        "iso": None,  # Will be filled
        "unix": None  # Will be filled
    }

    return results, manifest


def verify_vocabulary_files() -> Tuple[Dict, Dict]:
    """Verify all expected vocabulary files exist and are valid."""
    results = {}
    manifest = {
        "vocabulary": {}
    }

    if not VOCAB_DIR.exists():
        results["vocabulary"] = {
            "status": "error",
            "message": f"Vocabulary directory not found: {VOCAB_DIR}"
        }
        return results, manifest

    all_valid = True
    for vocab_file in EXPECTED_VOCABULARY:
        vocab_path = VOCAB_DIR / vocab_file

        if not vocab_path.exists():
            results[vocab_file] = {
                "status": "missing",
                "message": "File not found"
            }
            all_valid = False
        else:
            file_size = get_file_size(vocab_path)
            sha256 = calculate_sha256(vocab_path)
            valid, msg = validate_json_file(vocab_path)

            if not valid:
                all_valid = False

            results[vocab_file] = {
                "status": "valid" if valid else "corrupted",
                "size_bytes": file_size,
                "size_human": f"{file_size / 1024:.2f} KB",
                "sha256": sha256,
                "json_validation": msg
            }

            manifest["vocabulary"][vocab_file] = {
                "size_bytes": file_size,
                "sha256": sha256
            }

    # Build vocabulary results with proper structure
    vocabulary_results = {
        "status": "valid" if all_valid else "error",
        "message": "All vocabulary files present and valid" if all_valid else "Missing or corrupted files",
        "files": {}
    }

    # Add each file's validation results
    for vocab_file in EXPECTED_VOCABULARY:
        if vocab_file in results:
            vocabulary_results["files"][vocab_file] = results[vocab_file]

    # Return the vocabulary results dict (not wrapped in "vocabulary" key)
    return vocabulary_results, manifest


def generate_manifest_md(manifest: Dict) -> str:
    """Generate markdown manifest documentation."""
    md_content = """# RadiologyApp Model Manifest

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
"""

    # Add model file checksums
    # Handle actual data structure: {model_name: {status, message, files: {filename: {size_bytes, sha256}}}}
    models_data = manifest.get("models", {})
    if isinstance(models_data, dict):
        for model_name, model_info in models_data.items():
            if isinstance(model_info, dict):
                files = model_info.get("files", {})
                if isinstance(files, dict):
                    for filename, file_info in files.items():
                        if isinstance(file_info, dict):
                            # Get size_human if available, otherwise calculate from size_bytes
                            if 'size_human' in file_info:
                                size_human = file_info['size_human']
                            elif 'size_bytes' in file_info:
                                size_human = f"{file_info['size_bytes'] / (1024 * 1024):.2f} MB"
                            else:
                                size_human = 'N/A'
                            md_content += f"| `{filename}` | {size_human} | {file_info.get('sha256', 'N/A')} |\n"

    # Add vocabulary file checksums
    # Handle actual data structure: {status, message, files: {filename: {size_bytes, sha256}}}
    vocab_data = manifest.get("vocabulary", {})
    if isinstance(vocab_data, dict):
        files = vocab_data.get("files", {})
        if isinstance(files, dict):
            for filename, file_info in files.items():
                if isinstance(file_info, dict):
                    # Calculate size in KB if size_bytes is available
                    size_bytes = file_info.get('size_bytes')
                    if size_bytes is not None:
                        size_human = f"{size_bytes / 1024:.2f} KB"
                    else:
                        size_human = file_info.get('size_human', 'N/A')
                    md_content += f"| `{filename}` | {size_human} | {file_info.get('sha256', 'N/A')} |\n"

    md_content += """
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
"""

    return md_content


def main():
    """Main verification routine."""
    # Set console encoding to UTF-8 for Windows
    if sys is not None and sys.platform == "win32":
        import codecs
        sys.stdout = codecs.getwriter("utf-8")(sys.stdout.buffer, "strict")

    print("=" * 70)
    print("RadiologyApp Model Verification")
    print("=" * 70)
    print()

    # Create models directory if it doesn't exist
    MANIFEST_DIR.mkdir(parents=True, exist_ok=True)

    # Verify model files
    print("Verifying model files...")
    model_results, model_manifest = verify_all_model_files()

    # Verify vocabulary files
    print("Verifying vocabulary files...")
    vocab_results, vocab_manifest = verify_vocabulary_files()

    # Combine results
    # Get model status from model_results (check if any model has status "error")
    model_status = "valid"
    has_errors = False
    for model_name, model_info in model_results.items():
        if isinstance(model_info, dict) and model_info.get("status") == "error":
            model_status = "error"
            has_errors = True
            break

    # Get vocabulary status from vocab_results["status"]
    vocab_status = "valid"
    if isinstance(vocab_results, dict):
        vocab_status = vocab_results.get("status", "valid")
        if vocab_status == "error":
            has_errors = True

    all_results = {
        "models": model_results if isinstance(model_results, dict) else {},
        "vocabulary": vocab_results if isinstance(vocab_results, dict) else {},
        "vocabulary_status": vocab_status,
        "verification_timestamp": {
            "iso": None,  # Will be filled below
            "unix": None  # Will be filled below
        }
    }

    # Set timestamp
    from datetime import datetime
    now = datetime.now()
    all_results["verification_timestamp"]["iso"] = now.isoformat()
    all_results["verification_timestamp"]["unix"] = now.timestamp()

    # Print summary
    print()
    print("=" * 70)
    print("VERIFICATION SUMMARY")
    print("=" * 70)
    print()

    if model_status == "valid":
        print("[OK] Model files: VALID")
        print("  - medasr-openvino: All files present and valid")
    else:
        print("[FAIL] Model files: INVALID")
        if isinstance(model_results, dict) and "medasr-openvino" in model_results:
            print(f"  - Error: {model_results['medasr-openvino'].get('message', 'Unknown error')}")
        has_errors = True

    print()

    if vocab_status == "valid":
        print("[OK] Vocabulary files: VALID")
        print("  - All files present and valid")
    else:
        print("[FAIL] Vocabulary files: INVALID")
        if isinstance(vocab_results, dict):
            print(f"  - Error: {vocab_results.get('message', 'Unknown error')}")
        has_errors = True

    print()
    print("=" * 70)

    # Create output directories if they don't exist
    OUTPUT_REPORT.parent.mkdir(parents=True, exist_ok=True)

    # Save manifest
    manifest_path = OUTPUT_REPORT
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(all_results, f, indent=2, ensure_ascii=False)

    # Generate markdown manifest
    markdown_manifest = generate_manifest_md(all_results)
    with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
        f.write(markdown_manifest)

    print(f"[OK] Manifest saved to: {MANIFEST_PATH}")
    print(f"[OK] Verification report saved to: {manifest_path}")
    print("=" * 70)
    print()

    # Exit with error if validation failed
    if has_errors:
        print("[FAIL] VERIFICATION FAILED - Files are missing or corrupted")
        sys.exit(1)
    else:
        print("[OK] ALL VERIFICATIONS PASSED")
        sys.exit(0)


if __name__ == "__main__":
    main()
