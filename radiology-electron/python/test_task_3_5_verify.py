import inspect
import unittest
from unittest.mock import patch, MagicMock
import sys
import os
import numpy as np

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

# Import the transcribe function directly
import inference_worker
from inference_worker import transcribe, ctc_greedy_decode


# Every transcription is a window now: a keep range is required.
_KEEP = (0.0, float("inf"))


class TestTranscribeFunction(unittest.TestCase):

    def _make_recognizer(self, transcript="test text"):
        """Sherpa-ready recognizer stub: production reads stream.result.text
        after decode_streams (inference_worker.py:2752-2755)."""
        recognizer = MagicMock()
        recognizer.create_stream.return_value.result.text = transcript
        recognizer.create_stream.return_value.result.tokens = [
            " " + word for word in transcript.split()
        ]
        recognizer.create_stream.return_value.result.timestamps = [
            0.1 * (i + 1) for i in range(len(transcript.split()))
        ]
        return recognizer

    def test_model_load_failure(self):
        """Test that transcribe returns MODEL_LOAD_FAILED when model loading fails"""
        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.side_effect = Exception("Model loading failed")

            result = transcribe("test.wav", keep_range=_KEEP)

            # Check that we get the expected error structure
            self.assertIn("error", result)
            self.assertEqual(result["code"], "MODEL_LOAD_FAILED")
            self.assertEqual(result["error_type"], "MODEL_LOAD")

    def test_transcribe_signature_is_greedy_only(self):
        """The greedy decode path owns transcription: the signature carries only
        the three audio inputs plus the optional overlapping-window keep range,
        and no beam/decoding parameters exist anywhere."""
        params = list(inspect.signature(transcribe).parameters)
        self.assertEqual(params, ["audio_path", "pcm_data", "audio_data", "keep_range", "prev_tail"])

        decode_params = list(inspect.signature(ctc_greedy_decode).parameters)
        self.assertEqual(decode_params, ["logits", "tokenizer"])
        for name in params + decode_params:
            self.assertNotIn("beam", name.lower())
            self.assertNotIn("decoding", name.lower())

    def test_audio_load_failure(self):
        """Test that transcribe returns AUDIO_LOAD_FAILED when audio loading fails"""
        with patch('inference_worker.load_model', return_value=None), \
             patch('inference_worker._recognizer', self._make_recognizer()), \
             patch('inference_worker.preprocess_audio',
                   side_effect=Exception("Audio loading failed")):
            result = transcribe("test.wav", keep_range=_KEEP)

            # Check that we get the expected error structure
            self.assertIn("error", result)
            self.assertEqual(result["code"], "AUDIO_LOAD_FAILED")

    def test_successful_transcription_simple(self):
        """Test successful transcription on the sherpa pipeline with stubbed seams"""
        with patch.multiple(
            inference_worker,
            load_model=MagicMock(return_value=None),
            _recognizer=self._make_recognizer("test text"),
            _vad=False,
            _symspell=False,
        ):
            # audio_data is the preprocessed-frame path (issue #12): it skips
            # preprocess_audio entirely, so no soundfile dependency is involved
            result = transcribe(audio_data=np.zeros(16000, dtype=np.float32), keep_range=_KEEP)
            # Should have text, confidence, and latency (sherpa returns None
            # confidence; post-processing capitalizes the stub transcript)
            self.assertIn("text", result)
            self.assertIn("confidence", result)
            self.assertIn("latency_ms", result)
            self.assertEqual(result["text"], "Test text")
            self.assertIsNone(result["confidence"])
            self.assertEqual(result["backend"], "sherpa")
            # Should not have error field
            self.assertNotIn("error", result)

    def test_model_and_tokenizer_check(self):
        """Test the model-readiness guard for each backend's real globals"""
        # Sherpa backend (pinned by conftest): _recognizer drives readiness
        with patch('inference_worker.load_model', return_value=None), \
             patch('inference_worker._recognizer', None):
            result = transcribe("test.wav", keep_range=_KEEP)
            self.assertIn("error", result)
            self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

        # OpenVINO backend: readiness requires both _model and _tokenizer
        with patch('inference_worker.INFERENCE_BACKEND', 'openvino'), \
             patch('inference_worker.load_model', return_value=None):
            # tokenizer missing
            with patch('inference_worker._tokenizer', None), \
                 patch('inference_worker._model', MagicMock()):
                result = transcribe("test.wav", keep_range=_KEEP)
                self.assertIn("error", result)
                self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

            # model missing
            with patch('inference_worker._tokenizer', MagicMock()), \
                 patch('inference_worker._model', None):
                result = transcribe("test.wav", keep_range=_KEEP)
                self.assertIn("error", result)
                self.assertEqual(result["code"], "MODEL_LOAD_FAILED")


if __name__ == '__main__':
    unittest.main()
