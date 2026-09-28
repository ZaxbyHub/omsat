import unittest
from unittest.mock import patch, MagicMock
import os
import sys
import numpy as np

# Add the parent directory to Python path so we can import inference_worker
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import inference_worker
from inference_worker import transcribe, ctc_greedy_decode


class _OvStyleResult:
    """Minimal stand-in for the OpenVINO inference result: ctc_greedy_decode
    unwraps a `.data` attribute (inference_worker.py:1668) exactly like this."""

    def __init__(self, arr):
        self.data = arr


class _StubTokenizer:
    """Tokenizer stub matching the production decode call shape
    (tokens + skip_special_tokens, inference_worker.py:1713)."""

    def decode(self, tokens, skip_special_tokens=True):
        return " ".join(str(t) for t in tokens)


class TestTranscribeAdversarial(unittest.TestCase):

    def _make_recognizer(self, transcript="test text"):
        """Sherpa-ready recognizer stub: production reads stream.result.text
        after decode_streams (inference_worker.py:2752-2755)."""
        recognizer = MagicMock()
        recognizer.create_stream.return_value.result.text = transcript
        return recognizer

    def _sherpa_ready(self, recognizer):
        """Patch bundle for the (conftest-pinned) sherpa backend: model load
        stubbed, recognizer stub installed, VAD/SymSpell on their unavailable
        sentinels (pass-through), and transcript-session globals reset."""
        return patch.multiple(
            inference_worker,
            load_model=MagicMock(return_value=None),
            _recognizer=recognizer,
            _vad=False,
            _symspell=False,
            _last_transcript='',
            _last_audio_tail=None,
            _last_transcription_activity=None,
        )

    def test_malformed_audio_path_path_traversal(self):
        """Test path traversal attempts in audio_path"""
        malicious_paths = [
            "../../../etc/passwd",
            "\\\\server\\share\\file.wav",
            "C:\\Windows\\System32\\cmd.exe",
            "a" * 10000  # Very long path
        ]

        for path in malicious_paths:
            with self.subTest(path=path[:32]):
                with patch('inference_worker.load_model', return_value=None), \
                     patch('inference_worker._recognizer', self._make_recognizer()), \
                     patch('inference_worker.preprocess_audio',
                           side_effect=OSError(f"Failed to read audio file: {path}")):
                    result = transcribe(path)
                    # Should return error dict, never crash
                    self.assertIn("error", result)
                    self.assertIn("code", result)
                    self.assertEqual(result["code"], "AUDIO_LOAD_FAILED")

    def test_malformed_audio_path_empty_string(self):
        """Test empty string audio_path"""
        with patch('inference_worker.load_model', return_value=None), \
             patch('inference_worker._recognizer', self._make_recognizer()), \
             patch('inference_worker.preprocess_audio',
                   side_effect=ValueError("No audio path provided")):
            result = transcribe("")
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "AUDIO_LOAD_FAILED")

    def test_malformed_audio_path_none(self):
        """Test None audio_path — should return an error dict, never raise"""
        with patch('inference_worker.load_model', return_value=None), \
             patch('inference_worker._recognizer', self._make_recognizer()), \
             patch('inference_worker.preprocess_audio',
                   side_effect=ValueError("No audio path provided")):
            result = transcribe(None)
            self.assertIsInstance(result, dict)
            self.assertIn("error", result)
            self.assertIn("code", result)
            # The audio guard fires with the AUDIO_LOAD_FAILED code
            self.assertEqual(result["code"], "AUDIO_LOAD_FAILED")

    def test_malformed_decoding_config(self):
        """The deleted decoding_config parameter must be rejected, not silently
        accepted — each malformed value raises TypeError as an unknown kwarg."""
        test_configs = [
            {"num_beams": -1},
            {"num_beams": 99999},
            {"num_beams": "lots"},
            {"num_beams": None},
            {"injected_key": "'; DROP TABLE;"},
            {"num_beams": 1.5},  # float value
            {"num_beams": [1, 2, 3]},  # list value
            {"num_beams": {"nested": "dict"}}  # dict value
        ]

        for config in test_configs:
            with self.subTest(config=config):
                with self.assertRaises(TypeError):
                    transcribe("dummy.wav", **config)

    def test_oversized_empty_audio(self):
        """Empty (zero-length) audio is rejected by the inference helper"""
        with self._sherpa_ready(self._make_recognizer()):
            # audio_data path skips preprocess_audio entirely (issue #12 frame
            # path) — a zero-length array reaches run_inference, which refuses it
            result = transcribe(audio_data=np.zeros(0, dtype=np.float32))
            self.assertIsInstance(result, dict)
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "INFERENCE_FAILED")

    def test_single_sample_audio(self):
        """Test single-sample audio"""
        with self._sherpa_ready(self._make_recognizer()):
            result = transcribe(audio_data=np.zeros(1, dtype=np.float32))
            # Should return valid dict, not crash
            self.assertIsInstance(result, dict)
            self.assertIn("text", result)
            self.assertIn("confidence", result)
            self.assertIn("latency_ms", result)

    def test_very_long_audio(self):
        """Test very long audio (10M samples)"""
        with self._sherpa_ready(self._make_recognizer()):
            # Very long audio (10 million samples)
            long_audio = np.full(10000000, 0.5, dtype=np.float32)
            result = transcribe(audio_data=long_audio)
            self.assertIsInstance(result, dict)
            self.assertIn("text", result)
            self.assertIn("confidence", result)
            self.assertIn("latency_ms", result)

    def test_all_blank_logits(self):
        """All-blank logits decode to empty text with 0.0 confidence (blank id 0)"""
        mock_model = MagicMock()
        # OV-style indexed output: result[0] is the (T, vocab) logits array
        mock_model.return_value = {0: np.zeros((10, 512), dtype=np.float32)}
        with patch('inference_worker.INFERENCE_BACKEND', 'openvino'), \
             patch('inference_worker.load_model', return_value=None), \
             patch('inference_worker._model', mock_model), \
             patch('inference_worker._tokenizer', _StubTokenizer()), \
             patch('inference_worker._vad', False), \
             patch('inference_worker._symspell', False), \
             patch('inference_worker._last_transcript', ''), \
             patch('inference_worker._last_audio_tail', None), \
             patch('inference_worker._last_transcription_activity', None):
            result = transcribe(audio_data=np.zeros(16000, dtype=np.float32))
            # Should return valid dict with empty text and 0.0 confidence
            self.assertIsInstance(result, dict)
            self.assertEqual(result["text"], "")
            self.assertEqual(result["confidence"], 0.0)
            self.assertIn("latency_ms", result)

    def test_nan_inf_logits(self):
        """Logits containing NaN or Inf values must not crash the pipeline"""
        test_cases = [
            np.full((10, 512), float('nan'), dtype=np.float32),
            np.full((10, 512), float('inf'), dtype=np.float32),
            np.full((10, 512), float('-inf'), dtype=np.float32),
            np.concatenate([
                np.full((5, 256), float('nan'), dtype=np.float32),
                np.full((5, 256), float('inf'), dtype=np.float32),
            ], axis=1),
        ]

        for i, logits in enumerate(test_cases):
            with self.subTest(case=i):
                mock_model = MagicMock()
                mock_model.return_value = {0: logits}
                with patch('inference_worker.INFERENCE_BACKEND', 'openvino'), \
                     patch('inference_worker.load_model', return_value=None), \
                     patch('inference_worker._model', mock_model), \
                     patch('inference_worker._tokenizer', _StubTokenizer()), \
                     patch('inference_worker._vad', False), \
                     patch('inference_worker._symspell', False), \
                     patch('inference_worker._last_transcript', ''), \
                     patch('inference_worker._last_audio_tail', None), \
                     patch('inference_worker._last_transcription_activity', None):
                    # This should not crash - the decoder handles NaN/Inf logits
                    result = transcribe(audio_data=np.zeros(16000, dtype=np.float32))
                    # Should return valid dict with text and reasonable confidence
                    self.assertIsInstance(result, dict)
                    self.assertIn("text", result)
                    self.assertIn("confidence", result)
                    self.assertIn("latency_ms", result)

    def test_model_load_failure(self):
        """Test model loading failure"""
        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.side_effect = RuntimeError("Model loading failed")

            result = transcribe("dummy.wav")
            # Should return error dict with MODEL_LOAD_FAILED code
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

    def test_audio_load_failure(self):
        """Test audio loading failure"""
        with patch('inference_worker.load_model', return_value=None), \
             patch('inference_worker._recognizer', self._make_recognizer()), \
             patch('inference_worker.preprocess_audio',
                   side_effect=Exception("Audio loading failed")):
            result = transcribe("dummy.wav")
            # Should return error dict with AUDIO_LOAD_FAILED code
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "AUDIO_LOAD_FAILED")

    def test_inference_failure(self):
        """Test inference failure"""
        recognizer = self._make_recognizer()
        recognizer.decode_streams.side_effect = Exception("Inference failed")
        with self._sherpa_ready(recognizer):
            result = transcribe(audio_data=np.zeros(16000, dtype=np.float32))
            # Should return error dict with INFERENCE_FAILED code
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "INFERENCE_FAILED")


if __name__ == '__main__':
    unittest.main()
