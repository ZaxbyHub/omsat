"""Behavioral coverage for the worker's INFERENCE_BACKEND capture (issue #39,
F-086; PR-review PRR-006 — the mixed-case reporting pipeline had zero
behavioral coverage).

Spawns the real worker module in a subprocess for each env input and asserts
the canonical DISPATCH name the worker exports (the same value its ready
event reports and every `== "sherpa"` dispatch compares). Run via pytest from
radiology-electron/; no model or third-party package imports are needed (the
worker module imports cleanly with numpy/scipy present).
"""

import os
import subprocess
import sys
from pathlib import Path

import pytest

WORKER_DIR = Path(__file__).resolve().parent

CASES = [
    # (env value, expected canonical dispatch name)
    ("SHERPA", "sherpa"),  # the F-086 repro shape: main spawned "SHERPA"
    ("Sherpa", "sherpa"),
    ("sherpa", "sherpa"),
    ("openvino", "openvino"),
    ("OpenVINO", "openvino"),
    ("OPENVINO", "openvino"),
    ("", "sherpa"),  # set-but-empty: pre-fix silently chose OpenVINO
    ("  ", "sherpa"),
    ("gpu", "openvino"),  # garbage dispatches openvino under a canonical NAME
]


def _capture(env_value):
    env = os.environ.copy()
    env.setdefault(
        "ELECTRON_USER_DATA_PATH",
        os.path.join(WORKER_DIR, ".pytest-tmp", "backend-capture"),
    )
    if env_value is None:
        env.pop("INFERENCE_BACKEND", None)
    else:
        env["INFERENCE_BACKEND"] = env_value
    probe = (
        "import inference_worker as iw; "
        "print(iw.INFERENCE_BACKEND)"
    )
    out = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(WORKER_DIR),
        timeout=120,
        check=True,
    )
    return out.stdout.strip().splitlines()[-1]


@pytest.mark.parametrize("env_value,expected", CASES, ids=[c[0] or "empty" for c in CASES])
def test_worker_canonicalizes_backend_to_dispatch_name(env_value, expected):
    assert _capture(env_value) == expected


def test_worker_capture_is_import_time_only():
    """The capture happens once at import (documented contract); a later env
    change must NOT retarget the module global (retargeting is the tests'
    own explicit seam)."""
    env = os.environ.copy()
    env["INFERENCE_BACKEND"] = "SHERPA"
    probe = (
        "import os, inference_worker as iw; "
        "first = iw.INFERENCE_BACKEND; "
        "os.environ['INFERENCE_BACKEND'] = 'openvino'; "
        "print(first, iw.INFERENCE_BACKEND)"
    )
    out = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(WORKER_DIR),
        timeout=120,
        check=True,
    )
    first, after = out.stdout.strip().splitlines()[-1].split()
    assert first == "sherpa"
    assert after == "sherpa"  # import-time capture is authoritative
