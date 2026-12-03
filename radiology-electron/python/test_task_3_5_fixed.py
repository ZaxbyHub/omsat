import unittest
from unittest.mock import patch, MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import inference_worker
from inference_worker import transcribe, ctc_greedy_decode, extract_mel_features


class _OvStyleResult:
    """Minimal stand-in for the OpenVINO inference result: ctc_greedy_decode
    unwraps a `.data` attribute (inference_worker.py:1668) exactly like this."""

    def __init__(self, arr):
        self.data = arr


class _StubTokenizer:
    """Tokenizer stub matching the production decode call shape
    (tokens + skip_special_tokens, inference_worker.py:1713)."""

    def __init__(self):
        self.calls = []

    def decode(self, tokens, skip_special_tokens=True):
        self.calls.append((list(tokens), skip_special_tokens))
        return " ".join(str(t) for t in tokens)


class TestTranscribeFunction(unittest.TestCase):

    def setUp(self):
        # Mock the external dependencies
        self.mock_model = MagicMock()
        self.mock_tokenizer = MagicMock()

    def tearDown(self):
        pass  # Don't need to stop all patches since we're not using patch.start()

    def test_ctc_greedy_decode_return_type_and_behavior(self):
        """Test that ctc_greedy_decode returns tuple of (str, float)"""
        logits = np.random.rand(1, 10, 512).astype(np.float32)
        tokenizer = _StubTokenizer()

        # Test normal case — wrapped like the OpenVINO result production decodes
        result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)
        self.assertIsInstance(result, tuple)
        self.assertEqual(len(result), 2)
        self.assertIsInstance(result[0], str)  # text
        self.assertIsInstance(result[1], float)  # confidence
        self.assertGreater(len(tokenizer.calls), 0)
        self.assertTrue(tokenizer.calls[0][1])  # skip_special_tokens=True

        # Test with empty logits (should return empty string and 0.0)
        empty_logits = np.zeros((1, 0, 512), dtype=np.float32)
        result = ctc_greedy_decode(_OvStyleResult(empty_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

        # Test with an empty frames dimension to trigger the guard that fixed
        # the historical "truth value of an empty array is ambiguous" bug
        test_logits = np.zeros((1, 0, 512))
        result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

    def test_extract_mel_features_output_shape(self):
        """Test that extract_mel_features returns expected shape (1, T, 128)"""
        # Create test audio: 1 second of 16kHz mono audio (16000 samples)
        audio = np.zeros(16000, dtype=np.float32)

        # Mock the mel filter bank to avoid complex initialization
        with patch('inference_worker._mel_filter_bank', np.ones((128, 257))):
            result = extract_mel_features(audio)

        # Check shape - should be (1, T, 128) where T is number of frames
        self.assertEqual(result.ndim, 3)  # Batch dimension makes it 3-D
        self.assertEqual(result.shape[0], 1)  # Batch dimension
        self.assertEqual(result.shape[2], 128)  # Mel bins dimension
        # T dimension should be > 0 for a 1-second audio
        self.assertGreater(result.shape[1], 0)
        self.assertEqual(result.dtype, np.float32)

    def test_guard_logic(self):
        """Test guard logic for the backend model-readiness globals"""
        # Sherpa backend (pinned by conftest): _recognizer drives readiness.
        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.return_value = None
            # Test when _recognizer is None - fail before any audio loading
            with patch('inference_worker._recognizer', None):
                result = transcribe("", keep_range=(0.0, float("inf")))
                self.assertIn("error", result)
                self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

        # OpenVINO backend: readiness needs both _model and _tokenizer.
        with patch('inference_worker.INFERENCE_BACKEND', 'openvino'):
            with patch('inference_worker.load_model') as mock_load_model:
                mock_load_model.return_value = None
                # Test when _tokenizer is None
                with patch('inference_worker._tokenizer', None):
                    with patch('inference_worker._model', self.mock_model):
                        result = transcribe("", keep_range=(0.0, float("inf")))
                        self.assertIn("error", result)
                        self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

                # Test when _model is None
                with patch('inference_worker._tokenizer', self.mock_tokenizer):
                    with patch('inference_worker._model', None):
                        result = transcribe("", keep_range=(0.0, float("inf")))
                        self.assertIn("error", result)
                        self.assertEqual(result["code"], "MODEL_LOAD_FAILED")


if __name__ == '__main__':
    unittest.main()
