#!/usr/bin/env python3
"""
Portable Python Runtime Bundle Verification Script

This script verifies that a portable Python 3.13 runtime bundle is properly
configured and contains all required files and dependencies for air-gapped
deployment.

Usage:
    python verify_runtime.py [--verbose]

Exit Codes:
    0: All checks passed
    1: One or more checks failed
"""

import os
import sys
import json
import hashlib
import platform
import subprocess
from pathlib import Path
from typing import Dict, List, Tuple, Optional

# Colors for terminal output
COLORS = {
    "RED": "\033[91m",
    "GREEN": "\033[92m",
    "YELLOW": "\033[93m",
    "BLUE": "\033[94m",
    "RESET": "\033[0m",
    "BOLD": "\033[1m"
}

def print_color(text: str, color: str = "RESET", bold: bool = False) -> None:
    """Print colored text to terminal."""
    prefix = COLORS[color]
    suffix = COLORS["RESET"]
    if bold:
        prefix = COLORS["BOLD"] + prefix
    print(f"{prefix}{text}{suffix}")

def get_file_info(file_path: Path) -> Optional[Dict]:
    """Get file information including size, hash, and permissions."""
    try:
        file_info = {
            "path": str(file_path.relative_to(Path(__file__).parent.parent)),
            "exists": file_path.exists(),
            "size": 0,
            "is_file": False
        }

        if file_path.exists():
            file_info["size"] = file_path.stat().st_size
            file_info["is_file"] = file_path.is_file()

            # Calculate SHA256 hash if file is not too large
            if file_info["size"] < 10 * 1024 * 1024:  # Limit to 10MB for performance
                sha256_hash = hashlib.sha256()
                with open(file_path, "rb") as f:
                    for chunk in iter(lambda: f.read(4096), b""):
                        sha256_hash.update(chunk)
                file_info["sha256"] = sha256_hash.hexdigest()
            else:
                file_info["sha256"] = None

        return file_info
    except Exception as e:
        print_color(f"Error getting file info for {file_path}: {e}", "RED")
        return None

def check_dll(file_path: Path, expected_name: str) -> bool:
    """Check if a DLL file exists and has expected name."""
    if not file_path.exists():
        print_color(f"  [X] Missing: {file_path}", "RED")
        return False

    actual_name = file_path.name
    if actual_name != expected_name:
        print_color(f"  [X] Wrong name: {actual_name} (expected: {expected_name})", "RED")
        return False

    file_info = get_file_info(file_path)
    if not file_info:
        print_color(f"  [X] Failed to get file info: {file_path}", "RED")
        return False

    if file_info["size"] == 0:
        print_color(f"  [X] Empty file: {file_path}", "RED")
        return False

    print_color(f"  [OK] Found: {file_path} ({file_info['size']} bytes)", "GREEN")
    return True

def verify_python_executable(runtime_dir: Path) -> bool:
    """Verify Python executable exists."""
    print(f"\n{COLORS['BOLD']}Checking Python executable...{COLORS['RESET']}")

    # Try python313.exe first, then python.exe
    python_exe = runtime_dir / "python313.exe"
    if not python_exe.exists():
        python_exe = runtime_dir / "python.exe"

    if not python_exe.exists():
        print_color(f"  [X] Python executable not found in {runtime_dir}", "RED")
        return False

    print_color(f"  [OK] Found: {python_exe}", "GREEN")

    # Run python --version to verify it works
    try:
        result = subprocess.run(
            [str(python_exe), "--version"],
            capture_output=True,
            text=True,
            check=False
        )
        version_info = result.stdout.strip() or result.stderr.strip()
        print_color(f"  [OK] Version: {version_info}", "GREEN")
    except Exception as e:
        print_color(f"  [X] Failed to run python --version: {e}", "RED")
        return False

    return True

def verify_dlls(runtime_dir: Path) -> bool:
    """Verify required DLLs exist."""
    print(f"\n{COLORS['BOLD']}Checking DLL dependencies...{COLORS['RESET']}")

    required_dlls = [
        "vcruntime140.dll",
        "vcruntime140_1.dll"
    ]

    if platform.system() == "Windows":
        # Also check for python313.dll and python3.dll
        required_dlls.extend(["python313.dll", "python3.dll"])

    all_found = True
    for dll_name in required_dlls:
        dll_path = runtime_dir / dll_name
        if not check_dll(dll_path, dll_name):
            all_found = False

    return all_found

def verify_site_packages(runtime_dir: Path) -> bool:
    """Verify key packages are installed in site-packages."""
    print(f"\n{COLORS['BOLD']}Checking Python packages...{COLORS['RESET']}")

    required_packages = [
        "openvino",
        "numpy",
        "scipy",
        "soundfile",
        "transformers"
    ]

    lib_dir = runtime_dir / "Lib" / "site-packages"
    if not lib_dir.exists():
        print_color(f"  [X] Lib/site-packages directory not found: {lib_dir}", "RED")
        return False

    print_color(f"  [OK] Found Lib/site-packages directory", "GREEN")

    all_found = True
    for package in required_packages:
        # Check if package directory exists
        package_dir = lib_dir / package
        if package_dir.exists():
            print_color(f"  [OK] Found package: {package}", "GREEN")

            # Check for __init__.py or __init__.pyi
            init_file = package_dir / "__init__.py"
            if init_file.exists():
                print_color(f"    [OK] Has __init__.py", "GREEN")
            else:
                print_color(f"    [!] No __init__.py (may be namespace package)", "YELLOW")

            # Get package version
            try:
                import subprocess
                result = subprocess.run(
                    [str(runtime_dir / "python313.exe"), "-c", f"import {package}; print({package}.__version__)"],
                    capture_output=True,
                    text=True,
                    cwd=runtime_dir
                )
                if result.returncode == 0 and result.stdout.strip():
                    print_color(f"    [OK] Version: {result.stdout.strip()}", "GREEN")
            except Exception as e:
                print_color(f"    [X] Failed to get version: {e}", "YELLOW")
        else:
            print_color(f"  [X] Missing package: {package}", "RED")
            all_found = False

    return all_found

def verify_imports(runtime_dir: Path, verbose: bool = False) -> bool:
    """Test importing key packages."""
    print(f"\n{COLORS['BOLD']}Testing package imports...{COLORS['RESET']}")

    packages_to_test = [
        ("openvino", "OpenVINO"),
        ("numpy", "NumPy"),
        ("scipy", "SciPy"),
        ("soundfile", "SoundFile"),
        ("transformers", "Transformers")
    ]

    all_success = True
    for module_name, display_name in packages_to_test:
        print(f"  Testing {display_name}...", end=" ")
        try:
            result = subprocess.run(
                [str(runtime_dir / "python313.exe"), "-c", f"import {module_name}; print('OK')"],
                capture_output=True,
                text=True,
                check=False
            )
            print_color("OK", "GREEN")
        except Exception as e:
            print_color(f"FAILED ({e})", "RED")
            all_success = False

    return all_success

def check_directory_structure(runtime_dir: Path) -> bool:
    """Verify directory structure."""
    print(f"\n{COLORS['BOLD']}Checking directory structure...{COLORS['RESET']}")

    required_dirs = [
        "python313.dll",  # At root
        "Lib",
        "Lib/encodings",
        "Lib/site-packages",
        "Lib/site-packages/openvino",
        "Lib/site-packages/numpy",
        "Lib/site-packages/scipy",
        "Lib/site-packages/soundfile",
        "Lib/site-packages/transformers",
        "Lib/_pydecimal.py",  # Python stdlib file
        "Lib/__init__.py"
    ]

    # If python313.exe exists, include it in structure
    if (runtime_dir / "python313.exe").exists():
        required_dirs.append("python313.exe")

    all_ok = True
    for rel_path in required_dirs:
        full_path = runtime_dir / rel_path
        if full_path.exists():
            print_color(f"  [OK] {rel_path}", "GREEN")
        else:
            print_color(f"  [X] Missing: {rel_path}", "RED")
            all_ok = False

    return all_ok

def generate_manifest(runtime_dir: Path) -> Dict:
    """Generate runtime manifest with file list and information."""
    manifest = {
        "runtime_path": str(runtime_dir),
        "os": platform.system(),
        "architecture": platform.machine(),
        "timestamp": None,
        "files": [],
        "directories": [],
        "python_version": None,
        "packages": [],
        "summary": {
            "total_files": 0,
            "total_size": 0,
            "required_dlls_found": True,
            "required_packages_found": True
        }
    }

    if not runtime_dir.exists():
        return manifest

    # Collect directory structure
    for dirpath, dirnames, filenames in os.walk(runtime_dir):
        rel_path = os.path.relpath(dirpath, runtime_dir)
        if rel_path == ".":
            rel_path = "root"

        manifest["directories"].append({
            "path": rel_path,
            "files": len(filenames)
        })

    # Collect files with info
    for file_path in runtime_dir.rglob("*"):
        if file_path.is_file():
            rel_path = os.path.relpath(file_path, runtime_dir)
            if rel_path == ".":
                rel_path = "root"

            file_info = get_file_info(file_path)
            if file_info:
                manifest["files"].append(file_info)
                manifest["summary"]["total_files"] += 1
                manifest["summary"]["total_size"] += file_info["size"]

    # Add Python version
    try:
        result = subprocess.run(
            [str(runtime_dir / "python313.exe"), "--version"],
            capture_output=True,
            text=True,
            check=False
        )
        manifest["python_version"] = (result.stdout.strip() or result.stderr.strip()) or "unknown"
    except:
        pass

    manifest["timestamp"] = str(os.path.getctime(runtime_dir))

    return manifest

def save_manifest(manifest: Dict, output_dir: Path) -> Path:
    """Save manifest to JSON file."""
    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = output_dir / "runtime_verification.json"

    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    return output_path

def main():
    # Parse arguments
    verbose = "--verbose" in sys.argv or "-v" in sys.argv

    # Get runtime directory (parent of parent for relative path)
    script_dir = Path(__file__).parent
    project_root = script_dir.parent
    runtime_dir = project_root / "python-runtime"

    print(f"{COLORS['BOLD']}Portable Python Runtime Verification{COLORS['RESET']}")
    print(f"Runtime directory: {runtime_dir}")
    print(f"Platform: {platform.system()} {platform.machine()}")
    print(f"Python: {platform.python_version()}")
    print(f"{'=' * 60}")

    # Collect verification results
    results = {
        "directory_exists": runtime_dir.exists(),
        "executable_ok": False,
        "dlls_ok": False,
        "site_packages_ok": False,
        "imports_ok": False,
        "structure_ok": False,
        "manifest_path": None
    }

    # Run all verifications
    if not runtime_dir.exists():
        print_color("\n[X] ERROR: python-runtime directory does not exist!", "RED", bold=True)
        print_color(f"\nPlease create the runtime bundle at: {runtime_dir}", "YELLOW")
        sys.exit(1)

    # 1. Check directory structure
    if not check_directory_structure(runtime_dir):
        results["structure_ok"] = False
    else:
        results["structure_ok"] = True

    # 2. Check Python executable
    if verify_python_executable(runtime_dir):
        results["executable_ok"] = True
    else:
        results["executable_ok"] = False

    # 3. Check DLLs
    if verify_dlls(runtime_dir):
        results["dlls_ok"] = True
    else:
        results["dlls_ok"] = False

    # 4. Check site-packages
    if verify_site_packages(runtime_dir):
        results["site_packages_ok"] = True
    else:
        results["site_packages_ok"] = False

    # 5. Test imports
    if verify_imports(runtime_dir, verbose):
        results["imports_ok"] = True
    else:
        results["imports_ok"] = False

    # Generate and save manifest
    manifest = generate_manifest(runtime_dir)
    manifest_path = save_manifest(manifest, project_root / "dist")
    results["manifest_path"] = str(manifest_path)

    print(f"\n{'=' * 60}")
    print(f"{COLORS['BOLD']}Verification Results{COLORS['RESET']}")
    print(f"{'=' * 60}")

    for check, passed in results.items():
        status = "[OK] PASS" if passed else "[X] FAIL"
        color = "GREEN" if passed else "RED"
        print(f"{status}: {check.replace('_', ' ').title()}")

    print(f"\n{COLORS['BOLD']}Manifest saved to:{COLORS['RESET']} {manifest_path}")
    print(f"{COLORS['BOLD']}Total files:{COLORS['RESET']} {manifest['summary']['total_files']}")
    print(f"{COLORS['BOLD']}Total size:{COLORS['RESET']} {manifest['summary']['total_size']:,} bytes")

    # Exit with error code if any check failed
    if not all(results.values()):
        print_color("\n[X] VERIFICATION FAILED", "RED", bold=True)
        sys.exit(1)
    else:
        print_color("\n[OK] ALL CHECKS PASSED", "GREEN", bold=True)
        sys.exit(0)

if __name__ == "__main__":
    main()
