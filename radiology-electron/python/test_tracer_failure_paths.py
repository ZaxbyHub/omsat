"""Tracer failure-path closure tests (issue #41, F-028).

Real-import style (K-3 precedent): the production ``transcribe`` is driven
with its collaborators monkeypatched, a controllable monotonic clock, and a
reset ``RequestTracer``, pinning that every failure shape -- error-dict
return, raised exception, and a FATAL escape from outside the inner arms --
closes the request with ``success=False`` and measured latency > 0.

Run: python -m pytest python/test_tracer_failure_paths.py -q
"""

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import numpy as np  # noqa: E402

import inference_worker as iw  # noqa: E402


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
    """Model-ready, VAD pass-through: only run_inference/vad_filter vary."""
    iw.load_model = lambda: None
    iw.INFERENCE_BACKEND = "sherpa"
    iw._recognizer = object()
    iw._tokenizer = None
    iw._model = None
    iw.vad_filter = lambda audio: audio
    # New-session boundary state must not carry between tests.
    iw._last_transcription_activity = None
    iw._last_transcription_activity_mono = None
    iw._last_audio_tail = None
    iw._last_transcript = ""


class TracerFailurePathTests(unittest.TestCase):
    def setUp(self):
        _reset_tracer()
        _seed_transcribe_env()
        self._clock = _FakeMonotonic()
        self._patcher = mock.patch.object(iw.time, "monotonic", self._clock.monotonic)
        self._patcher.start()
        self.addCleanup(self._patcher.stop)
        self.audio = np.zeros(1600, dtype=np.float32)

    def _record(self):
        self.assertEqual(len(iw.RequestTracer._last_requests), 1)
        return iw.RequestTracer._last_requests[0]

    def test_failed_inference_error_dict_records_success_false_and_latency(self):
        iw.run_inference = lambda audio: {
            "error": "decoder exploded",
            "code": "UNIT_FAILED",
        }
        result = iw.transcribe(audio_data=self.audio)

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
        def _boom(audio):
            raise RuntimeError("session died")

        iw.run_inference = _boom
        result = iw.transcribe(audio_data=self.audio)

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

        iw.vad_filter = _vad_boom
        with self.assertRaises(RuntimeError):
            iw.transcribe(audio_data=self.audio)

        # The wrap closes the tracer BEFORE the exception escapes.
        record = self._record()
        self.assertFalse(record["success"])
        self.assertIn("vad crashed", record["error"] or "")
        self.assertGreater(record["latency_ms"], 0)
        self.assertEqual(sum(iw.RequestTracer._latency_distribution.values()), 1)

    def test_success_path_still_closes_exactly_once(self):
        iw.run_inference = lambda audio: {"text": "hello", "confidence": 0.9}
        result = iw.transcribe(audio_data=self.audio)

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
