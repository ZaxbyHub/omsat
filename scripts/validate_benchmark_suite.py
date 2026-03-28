#!/usr/bin/env python3
"""
Validate Phase 5 Benchmark Suite
Checks that all required dependencies and files are present before running benchmarks.

Usage:
    python scripts/validate_benchmark_suite.py
"""

import sys
import os
from pathlib import Path

# Get the project root directory (parent of scripts/)
PROJECT_ROOT = Path(__file__).parent.parent
PYTHON_DIR = PROJECT_ROOT / "radiology-electron" / "python"
sys.path.insert(0, str(PYTHON_DIR))


def check_python_version():
    """Check Python version (requires 3.8+)."""
    print("Checking Python version...", end=" ")
    version = sys.version_info
    if version.major >= 3 and version.minor >= 8:
        print(f"[PASS] {version.major}.{version.minor}.{version.micro}")
        return True
    else:
        print(f"[FAIL] {version.major}.{version.minor}.{version.micro} (requires 3.8+)")
        return False


def check_numpy():
    """Check numpy is installed."""
    print("Checking NumPy...", end=" ")
    try:
        import numpy as np

        print(f"[PASS] {np.__version__}")
        return True
    except ImportError:
        print("[FAIL] Not installed")
        return False


def check_psutil():
    """Check psutil is installed."""
    print("Checking psutil...", end=" ")
    try:
        import psutil

        print(f"[PASS] {psutil.__version__}")
        return True
    except ImportError:
        print("[FAIL] Not installed")
        return False


def check_openvino():
    """Check OpenVINO is installed."""
    print("Checking OpenVINO...", end=" ")
    try:
        import openvino

        print(f"[PASS] {openvino.__version__}")
        return True
    except ImportError:
        print("[FAIL] Not installed")
        return False


def check_model_files():
    """Check if model files exist."""
    print("Checking model files...", end=" ")
    model_dir = (
        PROJECT_ROOT / "radiology-electron" / "data" / "models" / "medasr-openvino"
    )

    if not model_dir.exists():
        print(f"[FAIL] Model directory not found: {model_dir}")
        return False

    xml_path = model_dir / "openvino_model.xml"
    bin_path = model_dir / "openvino_model.bin"

    if not xml_path.exists():
        print(f"[FAIL] Model XML file not found: {xml_path}")
        return False

    if not bin_path.exists():
        print(f"[FAIL] Model BIN file not found: {bin_path}")
        return False

    print(f"[PASS] Found")
    print(f"  XML: {xml_path.name} ({xml_path.stat().st_size} bytes)")
    print(f"  BIN: {bin_path.name} ({bin_path.stat().st_size} bytes)")

    return True


def check_script_files():
    """Check if benchmark script exists."""
    print("\nChecking benchmark script...", end=" ")

    script_path = Path(__file__).parent / "profile_inference.py"
    python_path = PYTHON_DIR / "profile_inference.py"

    if script_path.exists():
        print(f"[PASS] Found (scripts/)")
        print(f"  Size: {script_path.stat().st_size} bytes")
    elif python_path.exists():
        print(f"[PASS] Found (python/)")
        print(f"  Size: {python_path.stat().st_size} bytes")
    else:
        print("[FAIL] Not found")
        return False

    return True


def check_documentation():
    """Check if PERFORMANCE.md exists."""
    print("\nChecking documentation...", end=" ")

    perf_md = PROJECT_ROOT / "PERFORMANCE.md"

    if perf_md.exists():
        print(f"[PASS] Found")
        print(f"  Size: {perf_md.stat().st_size} bytes")
        print(f"  Last modified: {perf_md.stat().st_mtime}")
        return True
    else:
        print("[FAIL] Not found")
        return False


def check_inference_worker_import():
    """Test if inference_worker can be imported."""
    print("\nTesting inference_worker import...", end=" ")
    try:
        import inference_worker

        print("[PASS] Success")
        print(f"  Model ID: {inference_worker.MODEL_ID}")
        print(f"  Model Dir: {inference_worker.MODEL_DIR}")
        print(f"  OV Config: {os.getenv('OV_CONFIG_MODE', 'tuned')}")
        return True
    except Exception as e:
        print(f"[FAIL] Failed: {e}")
        return False


def main():
    print("=" * 60)
    print("Phase 5 Benchmark Suite Validation")
    print("=" * 60)

    checks = {
        "Python Version": check_python_version(),
        "NumPy": check_numpy(),
        "psutil": check_psutil(),
        "OpenVINO": check_openvino(),
        "Model Files": check_model_files(),
        "Script Files": check_script_files(),
        "Documentation": check_documentation(),
        "Inference Worker Import": check_inference_worker_import(),
    }

    print("\n" + "=" * 60)
    print("Summary")
    print("=" * 60)

    passed = sum(checks.values())
    total = len(checks)

    for check_name, result in checks.items():
        status = "[PASS]" if result else "[FAIL]"
        print(f"  {status} {check_name}")

    print(f"\nTotal: {passed}/{total} checks passed")

    if passed == total:
        print("\n[PASS] All checks passed! Benchmark suite is ready to run.")
        print("\nRun benchmarks with:")
        print("  python scripts/profile_inference.py")
        print("  or")
        print("  python radiology-electron/python/profile_inference.py")
        return 0
    else:
        print("\n[FAIL] Some checks failed. Please install missing dependencies.")
        print("\nInstall requirements:")
        print("  pip install numpy psutil openvino")
        return 1


if __name__ == "__main__":
    sys.exit(main())
