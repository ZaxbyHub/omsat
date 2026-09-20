"""Pytest-wide environment for worker tests.

inference_worker resolves app_data_dir ONCE at import time from
ELECTRON_USER_DATA_PATH. Setting it here (before any test module imports the
worker) keeps every module in the suite - and any multi-file pytest
invocation - pointed at one throwaway containment base instead of the real
per-user application data directory. setdefault preserves an explicit value
from the caller's environment.
"""

import os
import tempfile

os.environ.setdefault(
    "ELECTRON_USER_DATA_PATH", tempfile.mkdtemp(prefix="omsat_pytest_")
)
