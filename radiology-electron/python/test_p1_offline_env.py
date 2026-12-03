"""Issue #73 (AC7): the worker forces its offline variables on.

inference_worker.py used ``os.environ.setdefault`` for TRANSFORMERS_OFFLINE and
HF_HUB_OFFLINE, so a parent environment that set either to "0" won and the
worker could try to reach the network. The worker now assigns both to "1"
unconditionally at import time.

Spawns the real worker module in a subprocess (the variables are applied at
import time, so an in-process import cannot be re-driven), following
test_backend_env_capture.py.
"""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

WORKER_DIR = Path(__file__).resolve().parent

PROBE = (
    "import os, inference_worker; "
    "print(os.environ['HF_HUB_OFFLINE'], os.environ['TRANSFORMERS_OFFLINE'])"
)


def _offline_values(overrides, drop=()):
    # A private user-data dir per probe (not pytest's tmp_path: the shared
    # Windows pytest-current teardown can fail on a locked handle, which
    # would fail the command after the assertions passed).
    with tempfile.TemporaryDirectory(prefix="omsat_p1_offline_") as user_data:
        env = os.environ.copy()
        env["ELECTRON_USER_DATA_PATH"] = user_data
        for name in drop:
            env.pop(name, None)
        env.update(overrides)
        out = subprocess.run(
            [sys.executable, "-c", PROBE],
            capture_output=True,
            text=True,
            env=env,
            cwd=str(WORKER_DIR),
            timeout=120,
            check=True,
        )
    return out.stdout.strip().splitlines()[-1].split()


def test_parent_zero_is_overridden_to_one():
    values = _offline_values({"HF_HUB_OFFLINE": "0", "TRANSFORMERS_OFFLINE": "0"})
    assert values == ["1", "1"]


def test_unset_parent_values_become_one():
    values = _offline_values({}, drop=("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"))
    assert values == ["1", "1"]
