"""Regression tests for the worker exit path (omsat issue #15, audit finding D6).

Historical defect: _cleanup_on_exit assigned the module-global ``_model``
without a ``global`` declaration, so the guard read raised UnboundLocalError
on EVERY exit; the single function-level except swallowed it and the worker
skipped garbage collection, final metrics, and CleanupManager.execute_hooks().
These tests pin the repaired contract: cleanup runs to completion in both
model states, sections are individually guarded, and the shutdown metrics
snapshot is emitted as an event/metrics envelope on stdout.
"""

import io
import json
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).parent))


@pytest.fixture
def iw():
    """Import the worker module with a throwaway app-data directory."""
    import os

    os.environ.setdefault("ELECTRON_USER_DATA_PATH", tempfile.mkdtemp(prefix="omsat-exit-"))
    import inference_worker as worker

    yield worker


def _cleanup(iw, model=None):
    """Run _cleanup_on_exit under quiet patches.

    Returns (stdout_text, logger_mock, execute_hooks_mock).
    """
    stdout = io.StringIO()
    hooks = MagicMock()
    iw._cleanup_completed = False  # isolate the per-process re-entrancy guard
    with patch.object(iw, "logger") as mock_logger, patch.object(
        iw, "_model", model
    ), patch.object(iw.CleanupManager, "execute_hooks", hooks), patch.object(
        iw.MetricsCollector, "get_stats", MagicMock(return_value={"inferences": 1})
    ), patch.object(
        iw.AudioCache, "get_stats", MagicMock(return_value={"items": 0})
    ), patch.object(
        iw.ModelCache, "get_stats", MagicMock(return_value={"items": 0})
    ):
        with redirect_stdout(stdout):
            iw._cleanup_on_exit()
    return stdout.getvalue(), mock_logger, hooks


class TestCleanupRunsToCompletion:
    """AC1 (issue #15): cleanup completes all sections in both model states."""

    def test_cleanup_with_no_model(self, iw):
        stdout, mock_logger, hooks = _cleanup(iw, model=None)
        hooks.assert_called_once()
        self._assert_no_cleanup_error(mock_logger)

    def test_cleanup_with_loaded_model(self, iw):
        stdout, mock_logger, hooks = _cleanup(iw, model=MagicMock())
        hooks.assert_called_once()
        self._assert_no_cleanup_error(mock_logger)

    @staticmethod
    def _assert_no_cleanup_error(mock_logger):
        for method in ("debug", "info", "warning", "error", "critical", "exception"):
            for call in getattr(mock_logger, method).call_args_list:
                first = call.args[0] if call.args else ""
                if isinstance(first, str):
                    assert "Error during cleanup" not in first, (
                        f"cleanup logged its historical failure sentinel via "
                        f"{method}: {first!r}"
                    )

    def test_section_failure_does_not_skip_hooks(self, iw):
        stdout = io.StringIO()
        hooks = MagicMock()
        iw._cleanup_completed = False  # isolate the per-process re-entrancy guard
        with patch.object(iw, "logger"), patch.object(
            iw, "_model", None
        ), patch.object(
            iw.AudioCache, "clear_cache", MagicMock(side_effect=RuntimeError("boom"))
        ), patch.object(
            iw.CleanupManager, "execute_hooks", hooks
        ), patch.object(
            iw.MetricsCollector, "get_stats", MagicMock(return_value={})
        ), patch.object(
            iw.AudioCache, "get_stats", MagicMock(return_value={})
        ), patch.object(
            iw.ModelCache, "get_stats", MagicMock(return_value={})
        ):
            with redirect_stdout(stdout):
                iw._cleanup_on_exit()
        hooks.assert_called_once()

    def test_cache_stats_logs_are_arity_correct(self, iw):
        """The historical logger.info('Audio cache stats:', dict) two-arg calls
        (no format placeholder) are gone; stats render inside f-strings."""
        stdout, mock_logger, hooks = _cleanup(iw)
        source = Path(iw.__file__).read_text(encoding="utf-8")
        assert 'logger.info("Audio cache stats:",' not in source
        assert 'logger.info("Model cache stats:",' not in source


class TestMetricsEmittedOnExit:
    """AC2 (issue #15): shutdown emits an event/metrics envelope on stdout."""

    def test_metrics_emitted_on_exit(self, iw):
        stdout, mock_logger, hooks = _cleanup(iw)
        events = []
        for line in stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                envelope = json.loads(line)
            except json.JSONDecodeError:
                continue
            if envelope.get("type") == "event":
                events.append(envelope)
        metrics_events = [
            e for e in events if e.get("payload", {}).get("kind") == "metrics"
        ]
        assert metrics_events, (
            f"expected an event/metrics envelope on stdout during shutdown; "
            f"stdout was: {stdout!r}"
        )
        payload = metrics_events[-1]["payload"]
        assert payload.get("trigger") == "shutdown"
        assert "metrics" in payload, "metrics snapshot missing from payload"


class TestCleanupWiring:
    """Issue #15 review (PRR-001): the exit path must actually RUN in
    production — explicit post-loop call + atexit registration, and the
    function is idempotent under the double registration."""

    def test_main_registers_cleanup_with_atexit_and_calls_it_after_loop(self, iw):
        lines = Path(iw.__file__).read_text(encoding="utf-8").splitlines()
        main_start = next(
            i for i, ln in enumerate(lines) if ln.startswith("def main(")
        )
        main_end = next(
            i for i in range(main_start + 1, len(lines)) if lines[i].startswith("def ")
        )
        main_body = "\n".join(lines[main_start:main_end])
        assert "atexit.register(_cleanup_on_exit)" in main_body, (
            "main() does not register the cleanup with atexit"
        )
        assert "    _cleanup_on_exit()" in main_body, (
            "main() does not call _cleanup_on_exit after the dispatch loop"
        )

    def test_cleanup_is_idempotent(self, iw):
        stdout = io.StringIO()
        hooks = MagicMock()
        iw._cleanup_completed = False
        with patch.object(iw, "logger"), patch.object(
            iw, "_model", None
        ), patch.object(
            iw.CleanupManager, "execute_hooks", hooks
        ), patch.object(
            iw.MetricsCollector, "get_stats", MagicMock(return_value={})
        ), patch.object(
            iw.AudioCache, "get_stats", MagicMock(return_value={})
        ), patch.object(
            iw.ModelCache, "get_stats", MagicMock(return_value={})
        ):
            with redirect_stdout(stdout):
                iw._cleanup_on_exit()
                iw._cleanup_on_exit()  # double registration must be a no-op
        metrics_envelopes = [
            line
            for line in stdout.getvalue().splitlines()
            if line.strip().startswith("{") and '"kind": "metrics"' in line
        ]
        assert len(metrics_envelopes) == 1, (
            f"expected exactly one shutdown metrics envelope for two cleanup "
            f"calls, got {len(metrics_envelopes)}"
        )


if __name__ == "__main__":
    raise SystemExit("Run with pytest: python -m pytest test_worker_exit.py -q")
