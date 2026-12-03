"""Tracer failure-path closure tests (issue #41, F-028).

Real-import style (K-3 precedent): the production ``transcribe`` is driven
with its collaborators monkeypatched, a controllable monotonic clock, and a
reset ``RequestTracer``, pinning that the inference failure shapes -- error
dict return, raised exception, and a FATAL escape from outside the inner
arms -- close the request with ``success=False`` and measured latency > 0,
that the exactly-once close guard survives a raising logger, and that the
success path still closes exactly once. (The audio-load and model-load
failure arms are covered by ``test_vocab_path_authority.py`` and the
response-contract suites respectively.)

Run: python -m pytest python/test_tracer_failure_paths.py -q
"""

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import numpy as np  # noqa: E402

import inference_worker as iw  # noqa: E402


# Every transcription is a window now: a keep range is required.
_KEEP = (0.0, float("inf"))


class _FakeMonotonic:
    """Each monotonic() read advances the clock by 50ms (deterministic)."""

    def __init__(self):
        self._now = 1_000_000.0

    def monotonic(self):
        self._now += 0.05
        return self._now


def _reset_tracer():
    iw.RequestTracer._request_count = 0
    iw.RequestTracer._total_latency_ms = 0
    iw.RequestTracer._latency_distribution = {}
    iw.RequestTracer._last_requests = []


def _seed_transcribe_env():
    """Model-ready, VAD pass-through: only _run_window_inference/vad_filter vary.

    Every replaced attribute is registered for restoration by the caller —
    direct module-attribute assignment here previously LEAKED into later
    test files (reviewer finding 1, PR review round 1): a following suite
    that drives the real load_model inherited the no-op lambda and failed
    in canonical collection order.
    """
    _replace(iw, "load_model", lambda: None)
    _replace(iw, "INFERENCE_BACKEND", "sherpa")
    _replace(iw, "_recognizer", object())
    _replace(iw, "_tokenizer", None)
    _replace(iw, "_model", None)
    _replace(iw, "vad_filter", lambda audio: audio)


_REPLACED = []


def _replace(obj, name, value):
    """Replace an attribute and register its original for restoration."""
    _REPLACED.append((obj, name, getattr(obj, name)))
    setattr(obj, name, value)


def _restore_replaced():
    while _REPLACED:
        obj, name, original = _REPLACED.pop()
        setattr(obj, name, original)


class TracerFailurePathTests(unittest.TestCase):
    def setUp(self):
        _reset_tracer()
        _seed_transcribe_env()
        self._clock = _FakeMonotonic()
        self._patcher = mock.patch.object(iw.time, "monotonic", self._clock.monotonic)
        self._patcher.start()
        self.addCleanup(self._patcher.stop)
        self.addCleanup(_restore_replaced)
        self.audio = np.zeros(1600, dtype=np.float32)

    def _record(self):
        self.assertEqual(len(iw.RequestTracer._last_requests), 1)
        return iw.RequestTracer._last_requests[0]

    def test_failed_inference_error_dict_records_success_false_and_latency(self):
        _replace(iw, "_run_window_inference", lambda *a, **k: {
            "error": "decoder exploded",
            "code": "UNIT_FAILED",
        })
        result = iw.transcribe(audio_data=self.audio, keep_range=_KEEP)

        # The response contract is unchanged: the raw error dict surfaces.
        self.assertEqual(result.get("error"), "decoder exploded")
        record = self._record()
        self.assertFalse(record["success"])
        self.assertEqual(record["error"], "decoder exploded")
        self.assertGreater(record["latency_ms"], 0)
        # Stats closed exactly once: one distribution bucket, latency counted.
        self.assertEqual(sum(iw.RequestTracer._latency_distribution.values()), 1)
        self.assertEqual(
            iw.RequestTracer._total_latency_ms, record["latency_ms"]
        )

    def test_failed_inference_exception_records_success_false_and_latency(self):
        def _boom(*a, **k):
            raise RuntimeError("session died")

        _replace(iw, "_run_window_inference", _boom)
        result = iw.transcribe(audio_data=self.audio, keep_range=_KEEP)

        self.assertEqual(result.get("code"), "INFERENCE_FAILED")
        self.assertIn("Inference failed", result.get("error", ""))
        record = self._record()
        self.assertFalse(record["success"])
        self.assertIn("Inference failed", record["error"] or "")
        self.assertGreater(record["latency_ms"], 0)
        self.assertEqual(sum(iw.RequestTracer._latency_distribution.values()), 1)

    def test_fatal_escape_records_success_false_before_propagating(self):
        def _vad_boom(audio):
            raise RuntimeError("vad crashed")

        _replace(iw, "vad_filter", _vad_boom)
        with self.assertRaises(RuntimeError):
            iw.transcribe(audio_data=self.audio, keep_range=_KEEP)

        # The wrap closes the tracer BEFORE the exception escapes.
        record = self._record()
        self.assertFalse(record["success"])
        self.assertIn("vad crashed", record["error"] or "")
        self.assertGreater(record["latency_ms"], 0)
        self.assertEqual(sum(iw.RequestTracer._latency_distribution.values()), 1)

    def test_double_close_guard_survives_a_raising_logger(self):
        """Review PRR-207: a logger raising from the failure arm AFTER the
        close must not double-count stats — the FATAL wrap's close no-ops on
        request_closed. Removing the guard makes this test fail with 2
        distribution buckets for one request."""

        class _RaisingLogger:
            def error(self, *args, **kwargs):
                raise RuntimeError("logger exploded")

            def exception(self, *args, **kwargs):
                raise RuntimeError("logger exploded")

            def warning(self, *args, **kwargs):
                pass

            def info(self, *args, **kwargs):
                pass

            def debug(self, *args, **kwargs):
                pass

        def _boom(*a, **k):
            raise RuntimeError("session died")

        _replace(iw, "_run_window_inference", _boom)
        _replace(iw, "logger", _RaisingLogger())
        # The inner arm closes, then its logger.error raises; the escape is
        # caught by the FATAL wrap whose close must no-op.
        with self.assertRaises(RuntimeError):
            iw.transcribe(audio_data=self.audio, keep_range=_KEEP)

        record = self._record()
        self.assertFalse(record["success"])
        self.assertEqual(sum(iw.RequestTracer._latency_distribution.values()), 1)
        self.assertEqual(iw.RequestTracer._total_latency_ms, record["latency_ms"])

    def test_success_path_still_closes_exactly_once(self):
        _replace(iw, "_run_window_inference", lambda *a, **k: {"text": "hello", "confidence": 0.9})
        result = iw.transcribe(audio_data=self.audio, keep_range=_KEEP)

        # postprocess_results capitalizes the first letter — the transcript
        # contract is unchanged; the pin here is the tracer close.
        self.assertEqual(result["text"], "Hello")
        record = self._record()
        self.assertTrue(record["success"])
        self.assertGreater(record["latency_ms"], 0)
        # Exactly one close: one bucket, one latency contribution.
        self.assertEqual(sum(iw.RequestTracer._latency_distribution.values()), 1)
        self.assertEqual(
            iw.RequestTracer._total_latency_ms, record["latency_ms"]
        )


if __name__ == "__main__":
    unittest.main()
