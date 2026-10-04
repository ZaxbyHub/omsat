"""Pytest-wide environment for the worker test suite (issue #21).

Contract
--------
ALL suite execution goes through pytest. Direct ``python test_*.py`` runs are
not a supported interface: inference_worker resolves app_data_dir ONCE at
import time and performs one-time setup (hf_cache directory, worker.log file
handler, legacy-flag migration). This conftest points that import-time state
at a throwaway, session-scoped base directory so the operator's real
application data directory is never touched by a test run.

- The session base is created here ONLY when the caller did not supply
  ELECTRON_USER_DATA_PATH. A caller-supplied directory is used as-is and is
  NEVER deleted by the session-finish cleanup.
- INFERENCE_BACKEND is captured by inference_worker at import time
  (inference_worker.py:43), so environment variables cannot retarget it
  per-test. The autouse fixture below pins the module global to the default
  backend ("sherpa"); a test that exercises the other backend's surface
  overrides with its own monkeypatch.setattr(inference_worker,
  "INFERENCE_BACKEND", "openvino").
- An autouse fixture restores the worker's module-level cache globals to
  their production-initial sentinels before every test, so cache state can
  not leak between test modules.
- When the caller supplies --basetemp, the session-finish hook empties that
  directory's contents (keeping the directory itself) so a run leaves
  nothing new behind.
"""

import os
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pytest  # noqa: E402

_SESSION_BASE = None
_BASE_CREATED_BY_CONFTEST = False


def _claim_session_base() -> str:
    """Bind ELECTRON_USER_DATA_PATH once, before any test module imports."""
    global _SESSION_BASE, _BASE_CREATED_BY_CONFTEST
    if _SESSION_BASE is None:
        caller = os.environ.get("ELECTRON_USER_DATA_PATH")
        if caller:
            _SESSION_BASE = caller
        else:
            _SESSION_BASE = tempfile.mkdtemp(prefix="omsat_pytest_")
            os.environ["ELECTRON_USER_DATA_PATH"] = _SESSION_BASE
            _BASE_CREATED_BY_CONFTEST = True
    return _SESSION_BASE


_claim_session_base()

_INIT_CACHE_STATE = {
    "_user_vocab_cache": None,
    "_user_vocab_mtime": 0,
    "_user_vocab_path": None,
    "_vocab_regex_cache": {},
    "_abbreviations_cache": None,
    "_abbreviations_mtime": 0.0,
    "_abbreviations_size": -1,
    "_symspell": None,
    "_vad": None,
    "_recognizer": None,
    "_last_transcript": "",
    "_last_audio_tail": None,
    "_last_transcription_activity": None,
    "_last_transcription_activity_mono": None,
    "_user_vocab_size": -1,
}


@pytest.fixture(autouse=True)
def _pin_default_backend_and_caches(monkeypatch):
    """Pin the backend module global (env cannot retarget it post-import)."""
    import inference_worker as _iw

    monkeypatch.setattr(_iw, "INFERENCE_BACKEND", "sherpa", raising=False)
    for name, value in _INIT_CACHE_STATE.items():
        setattr(_iw, name, value)
    yield


def pytest_unconfigure(config):
    """Remove the temp state this session is responsible for (issue #21).

    Runs after every plugin's sessionfinish. inference_worker attaches its
    worker.log FileHandler via logging.basicConfig (root logger); pytest's
    logging plugin detaches and stashes root handlers during capture, so
    instead of walking loggers we close every LIVE handler in logging's own
    handler registry whose file lives inside the conftest-created base. On
    Windows an open handle defeats rmtree, so this close must happen before
    the deletion; pytest's own handlers (stderr streams, the NUL capture
    sink) point outside the base and are left alone.
    """
    import logging

    for weak_ref in list(getattr(logging, "_handlerList", [])):
        handler = weak_ref()
        if handler is None:
            continue
        base_filename = getattr(handler, "baseFilename", "")
        if (
            _BASE_CREATED_BY_CONFTEST
            and _SESSION_BASE
            and base_filename
            and os.path.normcase(base_filename).startswith(
                os.path.normcase(_SESSION_BASE)
            )
        ):
            try:
                handler.close()
            except OSError:
                pass
    try:
        basetemp = config.getoption("basetemp", None)
    except (ValueError, KeyError):
        basetemp = None
    if basetemp:
        basetemp_path = Path(basetemp)
        if basetemp_path.is_dir():
            for child in basetemp_path.iterdir():
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    try:
                        child.unlink()
                    except OSError:
                        pass
    if _BASE_CREATED_BY_CONFTEST and _SESSION_BASE:
        shutil.rmtree(_SESSION_BASE, ignore_errors=True)
