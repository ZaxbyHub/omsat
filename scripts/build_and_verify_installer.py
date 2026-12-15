#!/usr/bin/env python3
"""
Build and Verify Installer for OMSAT-C Phase 6.4

This script:
1. Runs npm run build:installer to create the NSIS installer
2. Verifies the installer was created successfully
3. Computes SHA256 checksum
4. Generates INSTALLER_MANIFEST.md and dist/installer_manifest.json

Usage:
    python scripts/build_and_verify_installer.py

Exit codes:
    0: Build and verification successful
    1: Build failed
    2: Installer not found, verification failed, or manifest save failed
"""

import os
import sys
import json
import re
import hashlib
import shutil
import subprocess
import argparse
from pathlib import Path
from datetime import datetime


# Configuration
PROJECT_ROOT = Path(__file__).parent.parent
ELECTRON_DIR = PROJECT_ROOT / "radiology-electron"


def read_version() -> str:
    """Read the app version from package.json, failing explicitly."""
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
SIGNATURE_RECEIPT_PREFIX = "OMSAT_SIGNATURE_RECEIPT "


def resolve_npm() -> str:
    """Resolve the npm launcher to an executable path.

    On Windows, CreateProcess (subprocess without a shell) cannot run the
    bare ``npm`` token because npm is a ``.cmd`` shim; ``shutil.which``
    resolves the shim's full path so the spawn works on every platform.
    """
    return shutil.which("npm") or shutil.which("npm.cmd") or "npm.cmd"


def run_command(cmd: list, cwd: Path = None) -> tuple:
    """Run a shell command and return (success, stdout, stderr)."""
    if cmd and Path(cmd[0]).name in ("npm", "npm.cmd"):
        cmd = [resolve_npm()] + list(cmd[1:])
    print(f"Running: {' '.join(cmd)}")
    if cwd is None:
        cwd = PROJECT_ROOT

    try:
        result = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    except OSError as e:
        print(f"ERROR: failed to launch {cmd[0]}: {e!r}", file=sys.stderr)
        return False, "", repr(e)

    if result.returncode != 0:
        print(
            f"ERROR: Command failed with exit code {result.returncode}", file=sys.stderr
        )
        print(f"stdout: {result.stdout}", file=sys.stderr)
        print(f"stderr: {result.stderr}", file=sys.stderr)
        return False, result.stdout, result.stderr

    return True, result.stdout, result.stderr


def build_installer() -> bool:
    """Build the installer using npm run build:installer."""
    print("=" * 70)
    print("Building OMSAT-C Installer")
    print("=" * 70)
    print()

    # A stale manifest from a previous build must never survive next to a
    # new exe it no longer describes: drop it before building and rewrite it
    # only after the fresh artifact verifies.
    if OUTPUT_MANIFEST.exists():
        OUTPUT_MANIFEST.unlink()
        print(f"Removed stale manifest: {OUTPUT_MANIFEST}")

    # Run the build command in the electron directory
    success, stdout, _ = run_command(
        ["npm", "run", "build:installer"], cwd=ELECTRON_DIR
    )

    if not success:
        print("ERROR: Build failed", file=sys.stderr)
        return False

    for line in stdout.splitlines():
        if not line.startswith(SIGNATURE_RECEIPT_PREFIX) or len(line) > 512:
            continue
        try:
            receipt = json.loads(line[len(SIGNATURE_RECEIPT_PREFIX):])
        except ValueError:
            continue
        if (
            isinstance(receipt, dict)
            and receipt.keys() == {"file", "sha256", "tool", "reason"}
            and isinstance(receipt["file"], str)
            and re.fullmatch(r"msvcp140(?:_[a-z0-9_]+)?\.dll", receipt["file"], re.IGNORECASE | re.ASCII)
            and isinstance(receipt["sha256"], str)
            and re.fullmatch(r"[0-9a-f]{64}", receipt["sha256"])
            and receipt["tool"] == "Get-AuthenticodeSignature"
            and receipt["reason"] == "verified"
        ):
            print(line)

    print("Build completed successfully")
    return True


def calculate_sha256(file_path: Path) -> str:
    """Calculate SHA256 checksum of a file."""
    sha256_hash = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            sha256_hash.update(chunk)
    return sha256_hash.hexdigest()


def get_file_size(file_path: Path) -> int:
    """Get file size in bytes."""
    return file_path.stat().st_size


def verify_installer() -> tuple:
    """
    Verify the installer exists and compute its checksum.
    Returns (success, sha256, size_bytes, size_mb) or (False, None, None, None)
    """
    print()
    print("=" * 70)
    print("Verifying Installer")
    print("=" * 70)
    print()

    # Check if installer directory exists
    if not INSTALLER_DIR.exists():
        print(f"ERROR: Installer directory not found: {INSTALLER_DIR}", file=sys.stderr)
        return False, None, None, None, None

    # Check if installer file exists
    installer_path = INSTALLER_DIR / INSTALLER_NAME
    if not installer_path.exists():
        print(f"ERROR: Installer file not found: {installer_path}", file=sys.stderr)
        return False, None, None, None, None

    print(f"Installer found: {installer_path}")

    # Calculate SHA256
    print("Computing SHA256 checksum...")
    sha256_hash = calculate_sha256(installer_path)
    print(f"SHA256: {sha256_hash}")

    # Get file size
    size_bytes = get_file_size(installer_path)
    size_mb = round(size_bytes / (1024 * 1024), 2)
    print(f"File size: {size_mb} MB ({size_bytes} bytes)")

    # Get build timestamp
    build_timestamp = datetime.fromtimestamp(installer_path.stat().st_mtime).isoformat()
    print(f"Build timestamp: {build_timestamp}")

    return True, sha256_hash, size_bytes, size_mb, build_timestamp


def generate_manifest_md(
    version: str, filename: str, sha256: str, size_mb: float, timestamp: str
) -> str:
    """Generate markdown manifest."""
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
- Standalone Python runtime, sherpa-onnx, and MedASR bundled
- Self-contained deployment (~1.5 GB)

## System Requirements

- Windows 10/11 64-bit
- 4 GB RAM minimum (8 GB recommended)
- 2 GB free disk space
- Intel/AMD x64 processor (Intel 10th-gen i5 or equivalent recommended)
"""


def save_manifests(
    sha256: str, size_bytes: int, size_mb: float, timestamp: str
) -> bool:
    """Save the manifest files."""
    print()
    print("=" * 70)
    print("Saving Manifests")
    print("=" * 70)
    print()

    try:
        # Create output directories if they don't exist
        OUTPUT_MANIFEST.parent.mkdir(parents=True, exist_ok=True)
        OUTPUT_JSON.parent.mkdir(parents=True, exist_ok=True)

        # Generate and save INSTALLER_MANIFEST.md
        manifest_content = generate_manifest_md(
            version=VERSION,
            filename=INSTALLER_NAME,
            sha256=sha256,
            size_mb=size_mb,
            timestamp=timestamp,
        )
        OUTPUT_MANIFEST.write_text(manifest_content)
        print(f"✓ Manifest written to: {OUTPUT_MANIFEST}")

        # Generate and save installer_manifest.json
        manifest_json = {
            "version": VERSION,
            "filename": INSTALLER_NAME,
            "sha256": sha256,
            "size_bytes": size_bytes,
            "size_mb": size_mb,
            "build_timestamp": timestamp,
            "install_path": str(INSTALLER_DIR / INSTALLER_NAME),
        }
        OUTPUT_JSON.write_text(json.dumps(manifest_json, indent=2))
        print(f"✓ JSON manifest written to: {OUTPUT_JSON}")

        return True
    except Exception as e:
        print(f"ERROR: Failed to save manifests: {e}", file=sys.stderr)
        return False


def main() -> int:
    """Main build and verify routine."""
    parser = argparse.ArgumentParser(
        prog="build_and_verify_installer",
        description=(
            "Build the OMSAT-C NSIS installer (npm run build:installer), verify "
            "the artifact, and write INSTALLER_MANIFEST.md plus "
            "dist/installer_manifest.json."
        ),
    )
    parser.parse_args()

    print("OMSAT-C Build and Verify Installer")
    print("Phase 6.4: Installer Integrity Verification")
    print()

    # Step 1: Build the installer
    if not build_installer():
        return 1

    # Step 2: Verify the installer
    success, sha256, size_bytes, size_mb, timestamp = verify_installer()
    if not success:
        return 2

    # Step 3: Save manifests
    if not save_manifests(sha256, size_bytes, size_mb, timestamp):
        return 2

    # Success
    print()
    print("=" * 70)
    print("BUILD AND VERIFICATION SUCCESSFUL")
    print("=" * 70)
    print()
    print(f"Installer: {INSTALLER_DIR / INSTALLER_NAME}")
    print(f"SHA256: {sha256}")
    print(f"Size: {size_mb} MB")
    print()
    print("Manifests generated:")
    print(f"  - {OUTPUT_MANIFEST}")
    print(f"  - {OUTPUT_JSON}")
    print()

    return 0


if __name__ == "__main__":
    sys.exit(main())
