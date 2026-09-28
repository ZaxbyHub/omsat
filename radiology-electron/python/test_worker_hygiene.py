"""Guardrail for omsat issue #16 (worker hygiene): the dead cache classes and
buffer-pool-era stragglers removed by that issue must stay removed.

Defect class (08a recurrence sweep): feature-removal leaves fully-written dead
classes and phantom symbols behind, and the corpses get re-patched by tests.
These pins fail if AudioCache/ModelCache are re-introduced, if the orphaned
``output_buffer`` parameter of extract_mel_features returns, or if a stale
``inference_worker.py.backup`` artifact reappears in the source tree.
"""

import inspect
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))


@pytest.fixture
def iw(tmp_path_factory):
    """Import the worker module.

    Under pytest the conftest binds ELECTRON_USER_DATA_PATH before the first
    import; the guarded tmp_path_factory fallback keeps the fixture
    self-contained without eagerly creating (and leaking) a temp dir on the
    setdefault-hit path.
    """
    if "ELECTRON_USER_DATA_PATH" not in os.environ:
        os.environ["ELECTRON_USER_DATA_PATH"] = str(
            tmp_path_factory.mktemp("omsat-hygiene-")
        )
    import inference_worker as worker

    yield worker


def test_dead_cache_classes_are_gone(iw):
    """AudioCache/ModelCache (never populated, latent dict.move_to_end crash,
    issue #16) must not be re-introduced on the worker module."""
    assert not hasattr(iw, "AudioCache")
    assert not hasattr(iw, "ModelCache")


def test_output_buffer_parameter_is_gone(iw):
    """The buffer-pool-era output_buffer parameter (zero live callers when the
    pool was removed, issue #16) must not return to extract_mel_features."""
    params = inspect.signature(iw.extract_mel_features).parameters
    assert "output_buffer" not in params
    assert list(params) == ["audio"]


def test_no_backup_artifact_next_to_worker(iw):
    """The stale inference_worker.py.backup dev artifact (#10 F-aislop-019,
    issue #16) must not reappear in the python source tree."""
    backup = Path(iw.__file__).with_name("inference_worker.py.backup")
    assert not backup.exists(), f"stale backup artifact reappeared: {backup}"
