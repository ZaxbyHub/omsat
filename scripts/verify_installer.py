#!/usr/bin/env python3
"""Installer verification script for OMSAT-C.

Verifies a built installer and (re)generates the manifest the docs cite.

Exit codes:
    0: verification successful (manifest and JSON written)
    1: unexpected OS error while reading inputs
    2: version could not be read, the installer was not found, or the
       manifest could not be saved
"""

import sys
import json
import hashlib
from pathlib import Path
from datetime import datetime


# Configuration
PROJECT_ROOT = Path(__file__).parent.parent
ELECTRON_DIR = PROJECT_ROOT / "radiology-electron"


def read_version() -> str:
    """Read the app version from package.json, failing explicitly.

    A missing or unreadable manifest is a hard error - guessing a version
    would verify the wrong installer file silently.
    """
    package_json_path = ELECTRON_DIR / "package.json"
    try:
        with open(package_json_path, "r") as f:
            package_data = json.load(f)
        version = package_data["version"]
        if not isinstance(version, str):
            raise ValueError(f"version is {type(version).__name__}, expected str")
        return version
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(
            f"ERROR: cannot determine version from {package_json_path}: {e!r}",
            file=sys.stderr,
        )
        raise SystemExit(2)


VERSION = read_version()

INSTALLER_DIR = ELECTRON_DIR / "release" / VERSION
INSTALLER_NAME = f"OMSAT-C-{VERSION}-setup.exe"
# The manifest is a build-time byproduct emitted into the electron-builder
# release output root (radiology-electron/release/, beside the per-version
# artifact directories it describes); the directory is gitignored. Docs cite
# this exact path and name this script as a generator.
OUTPUT_MANIFEST = ELECTRON_DIR / "release" / "INSTALLER_MANIFEST.md"
OUTPUT_JSON = PROJECT_ROOT / "dist" / "installer_manifest.json"


def calculate_sha256(file_path: Path) -> str:
    """Calculate SHA256 checksum of a file."""
    sha256_hash = hashlib.sha256()
    with open(file_path, "rb") as f:
        # Read in chunks to handle large files efficiently
        for chunk in iter(lambda: f.read(8192), b""):
            sha256_hash.update(chunk)
    return sha256_hash.hexdigest()


def get_file_size(file_path: Path) -> int:
    """Get file size in bytes."""
    return file_path.stat().st_size


def get_file_size_mb(file_path: Path) -> float:
    """Get file size in megabytes."""
    size_bytes = get_file_size(file_path)
    return round(size_bytes / (1024 * 1024), 2)


def generate_manifest_md(
    version: str, filename: str, sha256: str, size_mb: float, timestamp: str
) -> str:
    """Generate the markdown manifest.

    Byte-identical to build_and_verify_installer.py's template: both
    generators write the same path, so a verify run after a build must not
    silently downgrade the artifact.
    """
    return f"""# OMSAT-C Installer Manifest

## Version {version}

| Property | Value |
|----------|-------|
| **Filename** | {filename} |
| **SHA256** | `{sha256}` |
| **Size** | {size_mb} MB |
| **Build Date** | {timestamp} |

## Verification

To verify the installer integrity:

```powershell
# Windows PowerShell
Get-FileHash {filename} -Algorithm SHA256
```

Compare the output with the SHA256 value above.

## Installation

Run the installer:
```powershell
.\\{filename}
```

For silent installation:
```powershell
.\\{filename} /S
```

## Air-Gapped Deployment

This installer is designed for air-gapped clinical environments:
- No internet connection required during installation
- All AI/ML components bundled (Python runtime, OpenVINO, models)
- Self-contained deployment (~1.5 GB)

## System Requirements

- Windows 10/11 64-bit
- 4 GB RAM minimum (8 GB recommended)
- 2 GB free disk space
- Intel/AMD x64 processor (Intel 10th-gen i5 or equivalent recommended)
"""


def main() -> int:
    """Main verification routine."""
    # Check if installer directory exists
    if not INSTALLER_DIR.exists():
        print(f"ERROR: Installer directory not found: {INSTALLER_DIR}", file=sys.stderr)
        return 2

    # Check if installer file exists
    installer_path = INSTALLER_DIR / INSTALLER_NAME
    if not installer_path.exists():
        print(f"ERROR: Installer file not found: {installer_path}", file=sys.stderr)
        return 2

    print(f"Installer found: {installer_path}")

    # Calculate SHA256
    print("Computing SHA256 checksum...")
    sha256_hash = calculate_sha256(installer_path)
    print(f"SHA256: {sha256_hash}")

    # Get file size
    size_bytes = get_file_size(installer_path)
    size_mb = get_file_size_mb(installer_path)
    print(f"File size: {size_mb} MB ({size_bytes} bytes)")

    # Build timestamp (use modification time for build timestamp)
    build_timestamp = datetime.fromtimestamp(installer_path.stat().st_mtime).isoformat()
    print(f"Build timestamp: {build_timestamp}")

    # Generate INSTALLER_MANIFEST.md
    manifest_content = generate_manifest_md(
        version=VERSION,
        filename=INSTALLER_NAME,
        sha256=sha256_hash,
        size_mb=size_mb,
        timestamp=build_timestamp,
    )

    try:
        # Create output directories if they don't exist
        OUTPUT_MANIFEST.parent.mkdir(parents=True, exist_ok=True)
        OUTPUT_JSON.parent.mkdir(parents=True, exist_ok=True)

        # Write INSTALLER_MANIFEST.md
        OUTPUT_MANIFEST.write_text(manifest_content)
        print(f"Manifest written to: {OUTPUT_MANIFEST}")

        # Generate installer_manifest.json
        manifest_json = {
            "version": VERSION,
            "filename": INSTALLER_NAME,
            "sha256": sha256_hash,
            "size_bytes": size_bytes,
            "size_mb": size_mb,
            "build_timestamp": build_timestamp,
            "install_path": str(installer_path),
        }

        OUTPUT_JSON.write_text(json.dumps(manifest_json, indent=2))
        print(f"JSON manifest written to: {OUTPUT_JSON}")
    except OSError as e:
        print(f"ERROR: Failed to save manifests: {e}", file=sys.stderr)
        return 2

    print("\nInstaller verification successful!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
