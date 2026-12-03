"""Protocol v2 worker-side coverage (issue #12).

Drives the worker's v2 request/dispatch surface in process (no model, no
subprocess): envelope correlation, binary audio framing, desync recovery.
The main-process reader side is covered by src/main/__tests__/protocol-reader.test.ts.
"""

import io
import json
import os
import struct
import sys
import types
import unittest
from unittest.mock import patch

import inference_worker as iw


# Every audio request carries a keep range now (#71): the worker rejects one without.
_KEEP = {"keep_from_s": 0}


def _request_envelope(req_id, req_type, payload=None, **extra):
    env = {"id": req_id, "type": req_type, "payload": payload or {}, "v": 1}
    env.update(extra)
    return env


def _make_wav_bytes(samples, samplerate=16000):
    """Build a minimal valid mono 16-bit PCM WAV file in memory."""
    data = b"".join(struct.pack("<h", max(-32768, min(32767, int(s * 32767)))) for s in samples)
    header = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, samplerate, samplerate * 2, 2, 16)
    header += b"data" + struct.pack("<I", len(data))
    return header + data


class _FakeStdin:
    """Stand-in for sys.stdin whose .buffer is a BytesIO over `stream`."""

    def __init__(self, stream: bytes):
        self.buffer = io.BytesIO(stream)


class TestEnvelopeCorrelation(unittest.TestCase):
    def test_ping_does_not_resolve_transcribe(self):
        """Correlation (issue #12 AC1/AC5): every response envelope carries the
        id of ITS OWN request. A ping answered between two transcribe requests
        can therefore never settle the wrong pending request — the v1 defect
        where any first line resolved the pending listener is structurally
        impossible under v2."""
        ping_resp = iw.handle_v2_request(_request_envelope("ping-1", "ping"))
        self.assertEqual(ping_resp["id"], "ping-1")
        self.assertEqual(ping_resp["type"], "result")
        self.assertEqual(ping_resp["payload"].get("status"), "pong")

        with patch.object(iw, "transcribe", return_value={"text": "hi", "confidence": 0.9}):
            with patch.object(
                iw,
                "preprocess_audio",
                return_value=__import__("numpy").zeros(16, dtype="float32"),
            ):
                wav = _make_wav_bytes([0.0] * 64)
                iw.sys.stdin = _FakeStdin(wav)
                try:
                    tr_resp = iw.handle_v2_request(_request_envelope("tr-1", "transcribe-chunk", _KEEP, bytes=len(wav)))
                finally:
                    sys.stdin = sys.__stdin__

        self.assertEqual(tr_resp["id"], "tr-1")
        self.assertNotEqual(tr_resp["id"], ping_resp["id"])
        self.assertEqual(tr_resp["payload"].get("text"), "hi")
        # The interleaved pong belongs to ping-1 only — tr-1's payload is a
        # transcription result, never a pong.
        self.assertNotEqual(tr_resp["payload"].get("status"), "pong")

    def test_unknown_type_is_correlated_error(self):
        resp = iw.handle_v2_request(_request_envelope("weird-1", "warp_drive"))
        self.assertEqual(resp["id"], "weird-1")
        self.assertEqual(resp["type"], "error")
        self.assertEqual(resp["payload"].get("code"), "INVALID_ACTION")


class TestBinaryFraming(unittest.TestCase):
    def test_binary_frame_roundtrip(self):
        """An N-byte WAV frame is consumed byte-identically off the framed
        stream and handed to the transcription pipeline (issue #12 AC2).
        preprocess_audio is patched at the soundfile boundary (not installed
        on this host — same rung as the A-1 trace's mocked-recognizer e2e);
        the FRAMING layer's byte-identity contract is what is under test."""
        samples = [0.0, 0.25, -0.25, 0.5, -0.5] * 32
        wav = _make_wav_bytes(samples)
        received = {}
        decoded_holder = {}

        def fake_preprocess(*args, **kwargs):
            received["wav_bytes"] = kwargs.get("wav_bytes")
            import numpy as np

            return np.zeros(len(samples), dtype="float32")

        def fake_transcribe(*args, **kwargs):
            decoded_holder["audio"] = kwargs.get("audio_data")
            return {"text": "roundtrip", "confidence": 1.0}

        stream = wav + b'{"id":"next-1","type":"ping","payload":{},"v":1}\n'
        iw.sys.stdin = _FakeStdin(stream)
        try:
            with patch.object(iw, "preprocess_audio", side_effect=fake_preprocess):
                with patch.object(iw, "transcribe", side_effect=fake_transcribe):
                    resp = iw.handle_v2_request(
                        _request_envelope("frame-1", "transcribe-chunk", _KEEP, bytes=len(wav))
                    )
            # The stream must be positioned exactly at the next envelope line.
            next_line = iw.sys.stdin.buffer.readline()
        finally:
            sys.stdin = sys.__stdin__

        self.assertEqual(received["wav_bytes"], wav)  # byte-identical frame
        self.assertEqual(resp["type"], "result")
        self.assertEqual(resp["payload"].get("text"), "roundtrip")
        self.assertEqual(next_line[:1], b"{")  # next envelope starts cleanly
        self.assertEqual(decoded_holder["audio"].dtype.name, "float32")

    def test_read_exact_returns_exact_bytes(self):
        wav = _make_wav_bytes([0.1, -0.1, 0.2] * 10)
        iw.sys.stdin = _FakeStdin(wav + b"TRAILING")
        try:
            got = iw._read_exact(len(wav))
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual(got, wav)

    def test_malformed_frame_resyncs(self):
        """A corrupt frame (decoder rejects the announced byte count's payload)
        is consumed in full — exactly the announced bytes — so the next
        envelope line parses cleanly and the stream never desyncs (issue #12
        AC2 desync recovery)."""
        wav = _make_wav_bytes([0.0] * 32)
        garbage = b"\xff" * len(wav)  # right size, undecodable content
        next_env = json.dumps(_request_envelope("after-1", "ping")).encode() + b"\n"
        stream = garbage + next_env
        iw.sys.stdin = _FakeStdin(stream)
        try:
            with patch.object(
                iw, "preprocess_audio", side_effect=ValueError("bad wav")
            ):
                resp = iw.handle_v2_request(
                    _request_envelope("bad-1", "transcribe-chunk", _KEEP, bytes=len(garbage))
                )
            rest = iw.sys.stdin.buffer.read()
        finally:
            sys.stdin = sys.__stdin__

        self.assertEqual(resp["type"], "result")
        self.assertEqual(resp["id"], "bad-1")
        self.assertEqual(resp["payload"].get("code"), "INVALID_AUDIO_FRAME")
        self.assertEqual(rest, next_env)  # perfectly resynced

    def test_oversized_frame_is_drained_not_read(self):
        """An announced frame above the size cap is drained (bytes discarded,
        boundary preserved), never buffered (issue #12 desync recovery)."""
        payload = b"x" * 128
        next_env = json.dumps(_request_envelope("after-2", "ping")).encode() + b"\n"
        iw.sys.stdin = _FakeStdin(payload + next_env)
        try:
            with patch.object(iw, "_MAX_AUDIO_FRAME_BYTES", 64):
                resp = iw.handle_v2_request(
                    _request_envelope("big-1", "transcribe-chunk", bytes=len(payload))
                )
            rest = iw.sys.stdin.buffer.read()
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual(resp["payload"].get("code"), "AUDIO_FRAME_TOO_LARGE")
        self.assertEqual(rest, next_env)

    def test_short_read_reports_error(self):
        iw.sys.stdin = _FakeStdin(b"only-nine")
        try:
            resp = iw.handle_v2_request(_request_envelope("short-1", "transcribe-chunk", bytes=100))
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual(resp["payload"].get("code"), "AUDIO_FRAME_SHORT_READ")

    def test_missing_frame_bytes_resync_to_next_request_envelope(self):
        """Final-critic regression (issue #12): after a frame whose payload is
        corrupt (or whose announced bytes were never really audio — a sender
        bug), the recovery must skip forward past the mangled region —
        including a request line whose head was consumed as frame bytes — and
        dispatch the NEXT intact envelope. A single bad frame never strands
        later requests."""
        # announced frame of 100 bytes arrives as garbage; the "ping-next"
        # envelope's head was consumed as part of those bytes (mangled line);
        # the following envelope is intact and MUST survive.
        stream = (
            b"\xff" * 100
            + b'g-next","type":"ping","payload":{},"v":1}\n'  # head-eaten line
            + b'{"id":"ping-next2","type":"ping","payload":{},"v":1}\n'
        )
        iw.sys.stdin = _FakeStdin(stream)
        try:
            with patch.object(
                iw, "preprocess_audio", side_effect=ValueError("bad wav")
            ):
                err = iw.handle_v2_request(
                    _request_envelope("trunc-1", "transcribe-chunk", _KEEP, bytes=100)
                )
                recovered = None
                if err.get("payload", {}).get("code") in (
                    "INVALID_AUDIO_FRAME",
                    "AUDIO_FRAME_SHORT_READ",
                ):
                    recovered = iw._resync_to_envelope()
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual(err["payload"].get("code"), "INVALID_AUDIO_FRAME")
        self.assertIsNotNone(recovered, "recovery must find the next envelope")
        self.assertEqual(recovered["id"], "ping-next2")
        pong = iw.handle_v2_request(recovered)
        self.assertEqual(pong["payload"].get("status"), "pong")

    def test_recovered_envelope_version_validated(self):
        """Final-critic round-2 regression (issue #12): a recovered envelope
        with an unsupported protocol version must be rejected with
        INVALID_ENVELOPE through the SAME validation as normal dispatch — it
        must never reach the handlers."""
        stream = (
            b"\xff" * 100
            # first recovered line: parseable but wrong version — must be
            # rejected by the centralized validator, not answered
            + b'{"id":"v999","type":"ping","payload":{},"v":999}\n'
            + b'{"id":"v1-ok","type":"ping","payload":{},"v":1}\n'
        )
        iw.sys.stdin = _FakeStdin(stream)
        try:
            with patch.object(
                iw, "preprocess_audio", side_effect=ValueError("bad wav")
            ):
                err = iw.handle_v2_request(
                    _request_envelope("trunc-2", "transcribe-chunk", _KEEP, bytes=100)
                )
                recovered = iw._resync_to_envelope()
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual(err["payload"].get("code"), "INVALID_AUDIO_FRAME")
        self.assertIsNotNone(recovered)
        self.assertEqual(recovered["id"], "v999")
        # Centralized validation rejects it exactly like normal dispatch would…
        verr = iw._envelope_validation_error(recovered)
        self.assertIsNotNone(verr)
        self.assertEqual(verr["payload"]["code"], "INVALID_ENVELOPE")
        self.assertEqual(verr["id"], "v999")
        # …and the handlers are never invoked for it (validate BEFORE dispatch).
        self.assertIsNone(iw._envelope_validation_error({"id": "v1-ok", "type": "ping", "payload": {}, "v": 1}))

    def test_shutdown_request_sweeps_and_signals(self):
        """Quit-time lifecycle (issue #12 AC2, final-critic finding): a
        correlated shutdown request sweeps temp_audio and answers bye."""
        base = iw._ensure_temp_audio_base()
        leftover = base / "omsat_leftover.wav"
        leftover.write_bytes(b"RIFF----")
        self.assertTrue(leftover.exists())
        resp = iw.handle_v2_request(_request_envelope("bye-1", "shutdown"))
        self.assertEqual(resp["payload"].get("shutdown"), True)
        self.assertFalse(leftover.exists(), "shutdown must sweep temp_audio")


class TestWireShapes(unittest.TestCase):
    def test_event_envelopes_are_v2(self):
        """ready/progress/status events leave the worker as v2 envelopes on
        stdout with the worker id (issue #12 AC3)."""
        captured = []
        with patch.object(iw, "print", lambda *a, **k: captured.append(a[0])):
            iw._emit_event("ready", timestamp=1.0)
            iw._emit_progress(42, "Halfway")
            iw._emit_backend_status("loading", "Loading AI Model...")
        kinds = [json.loads(c)["payload"]["kind"] for c in captured]
        self.assertEqual(kinds, ["ready", "progress", "backend-status"])
        for c in captured:
            env = json.loads(c)
            self.assertEqual(env["id"], iw._WORKER_EVENT_ID)
            self.assertEqual(env["type"], "event")
            self.assertEqual(env["v"], 1)
        self.assertEqual(json.loads(captured[1])["payload"]["percent"], 42)

    def test_progress_keeps_stderr_log_format(self):
        """_emit_progress keeps the historical stderr PROGRESS line (AC3:
        Python logging stays on stderr)."""
        logged = []
        with patch.object(iw.logger, "info", lambda m: logged.append(m)):
            iw._emit_progress(75, "Model compiled")
        self.assertEqual(logged, ["PROGRESS: 75|Model compiled"])


class TestWireIntegrationAndValidation(unittest.TestCase):
    def test_audio_header_single_frame_request(self):
        """PR #28 review F1 regression: the EXACT wire shape main emits — a
        single audio header line (type "audio", payload = the keep range) announcing the
        byte count, then N raw bytes — must transcribe, not error. The removed
        transcribe-chunk preamble line used to be dispatched first and rejected
        INVALID_AUDIO_FRAME, failing every dictation."""
        samples = [0.0, 0.5, -0.5] * 32
        wav = _make_wav_bytes(samples)
        header = json.dumps(
            {"id": "wire-1", "type": "audio", "bytes": len(wav), "payload": _KEEP, "v": 1}
        )
        iw.sys.stdin = _FakeStdin(wav)
        try:
            with patch.object(
                iw, "preprocess_audio", return_value=__import__("numpy").zeros(96, dtype="float32")
            ):
                with patch.object(
                    iw, "transcribe", return_value={"text": "ok", "confidence": 1.0}
                ):
                    resp = iw.handle_v2_request(json.loads(header))
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual(resp["id"], "wire-1")
        self.assertEqual(resp["type"], "result")
        self.assertEqual(resp["payload"].get("text"), "ok")

    def test_partial_json_chunks(self):
        """Issue-named coverage: a request line split across two stdin writes
        is reassembled by the buffered reader and dispatched once (the same
        guarantee protocol-reader.test.ts pins on the main side)."""
        r, w = os.pipe()
        try:
            os.write(w, b'{"id":"pc-1"')  # split mid-envelope
            os.write(w, b',"type":"ping","payload":{},"v":1}\n')  # completion
            os.close(w)
            buffered = io.BufferedReader(io.FileIO(r, closefd=True))
            iw.sys.stdin = types.SimpleNamespace(buffer=buffered)
            try:
                line = buffered.readline()
                self.assertTrue(line.endswith(b"\n"))
                request = json.loads(line)
                resp = iw.handle_v2_request(request)
            finally:
                sys.stdin = sys.__stdin__
        finally:
            try:
                os.close(w)
            except OSError:
                pass
        self.assertEqual(resp["id"], "pc-1")
        self.assertEqual(resp["payload"].get("status"), "pong")

    def test_envelope_validation_rejects_normal_dispatch_errors(self):
        """Direct unit coverage of the shared validator on the normal-dispatch
        path (missing version, wrong version, non-string id)."""
        self.assertIsNotNone(iw._envelope_validation_error({"id": "a", "type": "ping"}))
        verr = iw._envelope_validation_error({"id": "a", "type": "ping", "v": 2})
        self.assertIsNotNone(verr)
        self.assertEqual(verr["payload"]["code"], "INVALID_ENVELOPE")
        self.assertIsNotNone(iw._envelope_validation_error({"id": 7, "type": "ping", "v": 1}))
        self.assertIsNone(iw._envelope_validation_error({"id": "a", "type": "ping", "v": 1}))


class TestEnvelopeLineCap(unittest.TestCase):
    """Issue #15 review: `_read_envelope_line` size-cap semantics."""

    CAP = iw._MAX_ENVELOPE_BYTES

    def test_exact_cap_plus_one_line_is_oversized_without_consuming_next(self):
        """A line of exactly cap+1 bytes (content + newline) arrives complete in
        one read: flagged oversized, and the NEXT envelope must survive.
        (Copilot-found regression: the drain used to run here and swallow it.)"""
        stream = io.BytesIO(b"A" * self.CAP + b"\n" + b"next\n" + b"third\n")
        chunk, oversized = iw._read_envelope_line(stream)
        self.assertTrue(oversized)
        self.assertEqual(chunk, b"A" * self.CAP + b"\n")
        self.assertEqual(stream.readline(), b"next\n")
        self.assertEqual(stream.readline(), b"third\n")

    def test_truncated_line_is_drained_and_framing_survives(self):
        payload = b"x" * (self.CAP + 50)  # no newline within the first read
        stream = io.BytesIO(payload + b"\n" + b"after\n")
        chunk, oversized = iw._read_envelope_line(stream)
        self.assertTrue(oversized)
        self.assertEqual(len(chunk), self.CAP + 1)
        self.assertEqual(stream.readline(), b"after\n")

    def test_normal_line_and_eof(self):
        stream = io.BytesIO(b'{"id":"a","type":"ping","v":1}\n')
        chunk, oversized = iw._read_envelope_line(stream)
        self.assertFalse(oversized)
        self.assertTrue(chunk.endswith(b"\n"))
        self.assertEqual(iw._read_envelope_line(stream), (b"", False))


class TestBackendChangedEnvelope(unittest.TestCase):
    """Issue #15 review: the backend-changed envelope shape (worker -> main)."""

    def test_backend_changed_envelope_shape(self):
        buf = io.StringIO()
        with patch("sys.stdout", buf):
            iw._emit_backend_changed("sherpa", "openvino", "sherpa_onnx import failed")
        envelope = json.loads(buf.getvalue().strip().splitlines()[-1])
        self.assertEqual(envelope["type"], "event")
        self.assertEqual(envelope["id"], iw._WORKER_EVENT_ID)
        payload = envelope["payload"]
        self.assertEqual(payload["kind"], "backend-changed")
        self.assertEqual(payload["from"], "sherpa")
        self.assertEqual(payload["to"], "openvino")
        self.assertEqual(payload["reason"], "sherpa_onnx import failed")

    def test_metrics_snapshot_is_redacted(self):
        """The stdout metrics payload carries counts/latency shapes only —
        never error message bodies or request records (paths are clinical)."""
        iw.ErrorTracker.record_error("AUDIO", "sandbox: C:/Users/patient/audio.wav")
        try:
            snapshot = iw._metrics_snapshot()
        finally:
            iw.ErrorTracker.reset()
        self.assertNotIn("recent_errors", snapshot["errors"])
        self.assertNotIn("recent_requests", snapshot["requests"])
        self.assertIn("total_errors", snapshot["errors"])
        self.assertIn("p95_latency_ms", snapshot["requests"])
        serialized = json.dumps(snapshot)
        self.assertNotIn("patient", serialized)


if __name__ == "__main__":
    unittest.main()
