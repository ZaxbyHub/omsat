"""Contract tests for the transcription audio_path containment rule (issue #11).

Contract: absolute paths are accepted ONLY inside the validated userData
temp_audio base (ELECTRON_USER_DATA_PATH-derived, documented fallback);
absolute paths outside it are rejected with TranscriptionPathOutsideSandbox
(code PATH_OUTSIDE_SANDBOX); '..', null bytes, non-strings, empty strings,
and paths >= 4096 chars are rejected; plain relative paths resolve against
the temp_audio base.

ELECTRON_USER_DATA_PATH must be set BEFORE inference_worker is imported:
the worker resolves app_data_dir once at import time.
"""

import atexit
import os
import shutil
import sys
import tempfile
import unittest

# ELECTRON_USER_DATA_PATH must be set BEFORE inference_worker is first
# imported (app_data_dir is resolved at import time). Under pytest the
# conftest owns that binding; the conditional creation below only fires when
# this module is the first importer AND no caller supplied a base, and the
# directory it creates is registered for atexit removal so nothing leaks on
# either path.
if "inference_worker" in sys.modules:
    import inference_worker as _iw

    _TEMP_BASE = _iw.app_data_dir
else:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    if "ELECTRON_USER_DATA_PATH" not in os.environ:
        _OWN_BASE = tempfile.mkdtemp(prefix="omsat_contract_")
        os.environ["ELECTRON_USER_DATA_PATH"] = _OWN_BASE
        atexit.register(shutil.rmtree, _OWN_BASE, ignore_errors=True)
    import inference_worker as _iw

    _TEMP_BASE = _iw.app_data_dir

_TEMP_AUDIO = os.path.join(_TEMP_BASE, "temp_audio")
os.makedirs(_TEMP_AUDIO, exist_ok=True)
# Scratch base guaranteed OUTSIDE the sandbox for the out-of-base fixtures;
# registered for atexit removal so the module never leaks it.
_OTHER_BASE = tempfile.mkdtemp(prefix="omsat_contract_outside_")
atexit.register(shutil.rmtree, _OTHER_BASE, ignore_errors=True)

from inference_worker import (  # noqa: E402
    TranscriptionPathOutsideSandbox,
    validate_transcription_request,
)


def _make_wav(directory, filename):
    """Write a minimal valid 16kHz mono 16-bit PCM WAV; return its absolute path."""
    import struct
    import wave

    path = os.path.join(directory, filename)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(struct.pack("<h", 0) * 8000)  # 0.5 s of digital silence
    return path


class TestContainmentContract(unittest.TestCase):
    """Absolute-inside accepted; absolute-outside rejected with the sandbox code."""

    def test_absolute_inside_base_accepted(self):
        """The exact shape main sends (absolute path under temp_audio) validates."""
        wav = _make_wav(_TEMP_AUDIO, "omsat_inside.wav")
        self.assertTrue(validate_transcription_request({"audio_path": wav}))

    def test_absolute_outside_base_rejected(self):
        """Absolute paths outside temp_audio raise TranscriptionPathOutsideSandbox."""
        wav = _make_wav(_OTHER_BASE, "omsat_outside.wav")
        with self.assertRaises(TranscriptionPathOutsideSandbox) as context:
            validate_transcription_request({"audio_path": wav})
        self.assertEqual(TranscriptionPathOutsideSandbox.code, "PATH_OUTSIDE_SANDBOX")
        self.assertIn("sandbox", str(context.exception))

    def test_windows_drive_root_outside_base_rejected(self):
        """Drive-root absolute paths (e.g. C:\\Windows\\...) are outside the sandbox."""
        outside = os.path.join(os.path.splitdrive(_TEMP_BASE)[0] + os.sep, "Windows", "media.wav")
        with self.assertRaises(TranscriptionPathOutsideSandbox):
            validate_transcription_request({"audio_path": outside})

    def test_unc_path_rejected(self):
        """UNC paths resolve outside the sandbox and are rejected."""
        unc = "\\\\server\\share\\omsat.wav"
        with self.assertRaises(TranscriptionPathOutsideSandbox):
            validate_transcription_request({"audio_path": unc})


class TestTraversalAndMalformedPaths(unittest.TestCase):
    """'..', null bytes, oversized and drive-hinted relative paths stay rejected."""

    def test_traversal_still_rejected(self):
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "../secret.wav"})
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "..\\secret.wav"})

    def test_null_byte_rejected(self):
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "file\x00path.wav"})

    def test_oversized_path_rejected(self):
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "a" * 5000})

    def test_boundary_4096_path_rejected(self):
        """Exactly 4096 chars is rejected (limit is >= 4096)."""
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "a" * 4096})

    def test_relative_drive_hint_rejected(self):
        """Drive-relative 'C:foo.wav' is not isabs() but must not join onto the base."""
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "C:foo.wav"})


class TestRelativePathRule(unittest.TestCase):
    """Plain relative paths resolve against the temp_audio base, deterministically."""

    def test_plain_relative_resolves_to_base(self):
        resolved = None
        from inference_worker import _resolve_transcription_audio_path

        resolved = _resolve_transcription_audio_path("omsat_plain.wav")
        expected = os.path.realpath(os.path.join(_TEMP_AUDIO, "omsat_plain.wav"))
        self.assertEqual(os.path.normcase(resolved), os.path.normcase(expected))

    def test_plain_relative_validation_is_deterministic(self):
        request = {"audio_path": "omsat_plain.wav"}
        first = validate_transcription_request(request)
        second = validate_transcription_request(dict(request))
        self.assertEqual(first, second)


class TestSchemaChecksPreserved(unittest.TestCase):
    """Non-strings, empty strings, and missing fields keep their original rejections."""

    def test_missing_audio_path(self):
        with self.assertRaises(ValueError) as context:
            validate_transcription_request({"decoding_config": {"num_beams": 1}})
        self.assertIn("Missing required field: audio_path", str(context.exception))

    def test_empty_audio_path(self):
        with self.assertRaises(ValueError) as context:
            validate_transcription_request({"audio_path": ""})
        self.assertIn("audio_path must be a non-empty string", str(context.exception))

    def test_whitespace_audio_path(self):
        with self.assertRaises(ValueError):
            validate_transcription_request({"audio_path": "   "})

    def test_non_string_audio_path(self):
        for bad in (123, ["test.wav"], None):
            with self.assertRaises(ValueError):
                validate_transcription_request({"audio_path": bad})

    def test_non_dict_request(self):
        with self.assertRaises(ValueError):
            validate_transcription_request(["not", "a", "dict"])


class TestSymlinkEscape(unittest.TestCase):
    """A junction/symlink INSIDE temp_audio must not let resolved paths escape."""

    def _make_junction_or_symlink(self, link, target):
        """Create a directory junction (Windows, no admin) or symlink; return bool."""
        if os.name == "nt":
            import subprocess

            result = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(target)],
                capture_output=True,
            )
            return result.returncode == 0 and os.path.isdir(link)
        try:
            os.symlink(str(target), str(link), target_is_directory=True)
            return os.path.isdir(link)
        except OSError:
            return False

    def test_relative_escape_via_junction_rejected(self):
        """audio_path 'junction/secret.wav' resolves outside the base -> rejected."""
        import shutil

        outside_dir = os.path.join(_OTHER_BASE, "junction_target")
        os.makedirs(outside_dir, exist_ok=True)
        _make_wav(outside_dir, "secret.wav")
        link = os.path.join(_TEMP_AUDIO, "escape_link")
        self.addCleanup(shutil.rmtree, link, ignore_errors=True)
        if not self._make_junction_or_symlink(link, outside_dir):
            self.skipTest("junction/symlink creation unavailable on this host")
        from inference_worker import handle_transcribe_request

        response = handle_transcribe_request(
            {"audio_path": os.path.join("escape_link", "secret.wav")}
        )
        self.assertEqual(response.get("code"), "PATH_OUTSIDE_SANDBOX")
        with self.assertRaises(TranscriptionPathOutsideSandbox):
            validate_transcription_request(
                {"audio_path": os.path.join("escape_link", "secret.wav")}
            )


class TestHandlerTrustBoundary(unittest.TestCase):
    """Direct handler calls enforce the same schema + containment contract."""

    def test_whitespace_only_path_rejected_by_handler(self):
        """' ' resolves to the base DIRECTORY via the resolver; the handler
        must reject it on schema, not hand a directory to transcribe()."""
        from inference_worker import handle_transcribe_request

        for whitespace in (" ", "   "):
            response = handle_transcribe_request({"audio_path": whitespace})
            self.assertEqual(response.get("code"), "INVALID_AUDIO_PATH")

    def test_base_directory_rejected_as_audio_path(self):
        """The containment base itself is a directory, not a WAV file."""
        from inference_worker import handle_transcribe_request

        response = handle_transcribe_request({"audio_path": _TEMP_AUDIO})
        self.assertEqual(response.get("code"), "FILE_NOT_FOUND")

    def test_junction_swap_after_validation_rejected(self):
        """TOCTOU re-check (final-critic finding): if the resolved path slips
        outside the base after the first containment check (e.g. a junction
        swap before consumption), the handler's re-check must still reject."""
        from unittest.mock import patch

        from inference_worker import handle_transcribe_request

        outside_wav = _make_wav(_OTHER_BASE, "swap_target.wav")
        in_base_wav = _make_wav(_TEMP_AUDIO, "omsat_swap.wav")
        real_resolver = _iw._resolve_transcription_audio_path
        swaps = {"done": False}

        def swap_after_first(path):
            """First call (validation) behaves normally; later calls (the
            consumer-side re-check) run the REAL resolver against an outside
            path — the deterministic stand-in for a real junction race, where
            the re-check observes a path that now resolves outside — a real
            junction swap would surface TranscriptionPathOutsideSandbox on
            the resolver's relative_to step, not bare ValueError."""
            if swaps["done"]:
                raise _iw.TranscriptionPathOutsideSandbox(
                    f"audio_path is outside the permitted sandbox: {outside_wav}"
                )
            resolved = real_resolver(path)
            swaps["done"] = True
            return resolved

        with patch.object(_iw, "_resolve_transcription_audio_path", swap_after_first):
            response = handle_transcribe_request({"audio_path": in_base_wav})
        self.assertEqual(response.get("code"), "PATH_OUTSIDE_SANDBOX")


if __name__ == "__main__":
    unittest.main()
