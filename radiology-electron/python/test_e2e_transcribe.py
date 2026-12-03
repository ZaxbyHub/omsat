"""End-to-end transcription smoke test (issue #11).

Pipes the EXACT request shape the Electron main process sends
(radiology-electron/src/main/index.ts:1613-1618,1697 — an absolute path under
userData/temp_audio) through the worker's real request path:
validate_transcription_request -> handle_transcribe_request -> transcribe,
with the sherpa recognizer mocked and no model files needed.

The WAV fixture is generated programmatically (0.5 s of 16 kHz mono 16-bit
PCM digital silence, stdlib `wave` only) — no binary fixtures in git.

ELECTRON_USER_DATA_PATH must be set BEFORE inference_worker is imported:
the worker resolves app_data_dir once at import time.
"""

import atexit
import importlib.util
import os
import shutil
import sys
import tempfile
import unittest
from types import SimpleNamespace

# ELECTRON_USER_DATA_PATH must be set BEFORE inference_worker is first
# imported (app_data_dir is resolved at import time). Under pytest the
# conftest owns that binding; the conditional creation below only fires when
# this module is the first importer AND no caller supplied a base, and the
# directory it creates is registered for atexit removal so nothing leaks on
# either path. The INFERENCE_BACKEND env var is NOT set here: the worker
# captures it at import time (inference_worker.py:43) and the conftest pins
# the module global per-test instead.
if "inference_worker" in sys.modules:
    import inference_worker as iw

    _TEMP_BASE = iw.app_data_dir
else:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    if "ELECTRON_USER_DATA_PATH" not in os.environ:
        _OWN_BASE = tempfile.mkdtemp(prefix="omsat_e2e_")
        os.environ["ELECTRON_USER_DATA_PATH"] = _OWN_BASE
        atexit.register(shutil.rmtree, _OWN_BASE, ignore_errors=True)
    import inference_worker as iw

    _TEMP_BASE = iw.app_data_dir

_TEMP_AUDIO = os.path.join(_TEMP_BASE, "temp_audio")
os.makedirs(_TEMP_AUDIO, exist_ok=True)


def _write_silence_wav(path, seconds=0.5, rate=16000):
    """Write digital silence as 16-bit mono PCM WAV using only stdlib wave."""
    import wave

    n_frames = int(rate * seconds)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"\x00\x00" * n_frames)


class _StubStream:
    def __init__(self):
        self.result = SimpleNamespace(text="", tokens=[], timestamps=[])

    def accept_waveform(self, sample_rate, audio):
        pass


class _StubRecognizer:
    """Post-VAD sherpa surface: create_stream/accept_waveform/decode_streams."""

    def __init__(self, transcript=""):
        # Production reads stream.result.text right after decode_streams
        # (inference_worker.py:2755), so the stub decodes into this transcript.
        self.transcript = transcript

    def create_stream(self):
        return _StubStream()

    def decode_streams(self, streams):
        for stream in streams:
            stream.result.text = self.transcript
            words = self.transcript.split()
            stream.result.tokens = [" " + word for word in words]
            stream.result.timestamps = [0.1 * (i + 1) for i in range(len(words))]


def _wave_preprocess(audio_path=None, pcm_data=None):
    """stdlib-wave preprocess_audio replacement, used ONLY when the soundfile
    package is unavailable in this environment (the real implementation lazy-
    imports soundfile and would fail for reasons unrelated to the bug under
    test)."""
    import wave

    import numpy as np

    if pcm_data is not None:
        return np.frombuffer(pcm_data, dtype=np.int16).astype(np.float32) / 32768.0
    if not audio_path or (isinstance(audio_path, str) and not audio_path.strip()):
        raise ValueError("No audio path provided")
    with wave.open(str(audio_path), "rb") as w:
        sampwidth = w.getsampwidth()
        channels = w.getnchannels()
        raw = w.readframes(w.getnframes())
    if sampwidth != 2:
        raise OSError("stub preprocess supports 16-bit PCM WAV only")
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    return audio.astype(np.float32)


class TestEndToEndTranscribe(unittest.TestCase):
    def setUp(self):
        wav_path = os.path.join(_TEMP_AUDIO, "omsat_e2e.wav")
        _write_silence_wav(wav_path)
        self.wav_path = wav_path

        self._orig = (
            iw.load_model,
            iw._recognizer,
            iw.preprocess_audio,
            iw._symspell,
            iw._vad,
        )
        # Register the restore BEFORE mutating anything, so a setUp failure
        # mid-way cannot strand mutated globals into the next test.
        self.addCleanup(self._restore)
        iw.load_model = lambda: None
        iw._recognizer = _StubRecognizer()
        # Pin the production "unavailable" sentinels (both False, per
        # inference_worker's lazy-init contract) so post-processing and the
        # VAD gate are deterministic pass-throughs in every environment: no
        # real SymSpell load attempt, no real Silero VAD gating the silence
        # fixture down to "no speech". The transcript path stays real.
        iw._symspell = False
        iw._vad = False
        if importlib.util.find_spec("soundfile") is None:
            iw.preprocess_audio = _wave_preprocess

    def _restore(self):
        (
            iw.load_model,
            iw._recognizer,
            iw.preprocess_audio,
            iw._symspell,
            iw._vad,
        ) = self._orig

    def test_absolute_path_from_main_accepted(self):
        """Main's exact request dict round-trips without INVALID_REQUEST_FORMAT."""
        # Sentence-capitalized so the canned transcript is a fixed point of
        # the REAL post-processing pipeline (cleanup_asr_artifacts capitalizes
        # the first character); every other stage is a no-op on it.
        canned_transcript = "No acute cardiopulmonary abnormality"
        iw._recognizer = _StubRecognizer(transcript=canned_transcript)
        request = {"audio_path": self.wav_path, "keep_from_s": 0}
        self.assertTrue(iw.validate_transcription_request(dict(request)))
        response = iw.handle_transcribe_request(dict(request))
        self.assertIsInstance(response, dict)
        self.assertNotEqual(response.get("code"), "INVALID_REQUEST_FORMAT")
        self.assertNotIn("error", response)
        self.assertIn("text", response)
        # The decoded transcript flows from stream.result.text (read at
        # inference_worker.py:2755) through transcribe() into the response.
        self.assertEqual(response.get("text"), canned_transcript)

    def test_request_without_keep_range_is_rejected(self):
        """A path request with no keep range decodes nothing (one decode path)."""
        response = iw.handle_transcribe_request({"audio_path": self.wav_path})
        self.assertEqual(response.get("code"), "INVALID_REQUEST_FORMAT")
        self.assertNotIn("text", response)

    def test_absolute_outside_base_rejected_with_sandbox_code(self):
        """Out-of-base absolute paths surface the PATH_OUTSIDE_SANDBOX code."""
        outside_wav = os.path.join(_TEMP_BASE, "outside.wav")
        _write_silence_wav(outside_wav)
        response = iw.handle_transcribe_request({"audio_path": outside_wav})
        self.assertEqual(response.get("code"), "PATH_OUTSIDE_SANDBOX")


if __name__ == "__main__":
    unittest.main()
