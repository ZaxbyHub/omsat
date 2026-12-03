import unittest
import sys
import os

# Add the parent directory to the path so we can import inference_worker
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

import numpy as np
from unittest.mock import patch, MagicMock

import inference_worker
from inference_worker import transcribe, extract_mel_features, ctc_greedy_decode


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


def _one_hot_logits(ids, vocab_size=8):
    """Build (1, len(ids), vocab_size) logits whose per-frame argmax is ids."""
    logits = np.full((1, len(ids), vocab_size), 0.0, dtype=np.float32)
    for t, token_id in enumerate(ids):
        logits[0, t, token_id] = 1.0
    return logits


class TestTranscribeFunction(unittest.TestCase):

    def test_ctc_greedy_decode_empty_array(self):
        """ctc_greedy_decode handles empty inputs by returning ("", 0.0)"""
        tokenizer = _StubTokenizer()

        # Empty frames in a batched (1, 0, V) array
        result = ctc_greedy_decode(
            _OvStyleResult(np.zeros((1, 0, 512), dtype=np.float32)), tokenizer
        )
        self.assertEqual(result, ("", 0.0))

        # Empty 2-D (no frames at all)
        result = ctc_greedy_decode(
            _OvStyleResult(np.zeros((0, 512), dtype=np.float32)), tokenizer
        )
        self.assertEqual(result, ("", 0.0))

        # None logits and an empty list are also handled without raising
        self.assertEqual(ctc_greedy_decode(None, tokenizer), ("", 0.0))
        self.assertEqual(ctc_greedy_decode([], tokenizer), ("", 0.0))

    def test_ctc_greedy_decode_normal_case(self):
        """Blank (id 0) frames are dropped and consecutive duplicates collapse"""
        tokenizer = _StubTokenizer()
        # argmax ids: 1, 1, blank, 2, 2, 3 -> tokens [1, 2, 3]
        # (adjacent repeats collapse; blanks are dropped)
        logits = _one_hot_logits([1, 1, 0, 2, 2, 3])

        result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)

        self.assertEqual(result[0], "1 2 3")
        # issue #39 (F-037): every non-blank kept frame's softmax max over
        # vocab 8 with a one-hot logit of 1.0 is e / (7 + e) = 0.27971...
        self.assertAlmostEqual(result[1], 0.2797080874443054)
        self.assertEqual(tokenizer.calls, [([1, 2, 3], True)])

        # A blank between two equal tokens resets the dedup: 2, blank, 2 -> 2 2
        logits = _one_hot_logits([1, 0, 2, 0, 2, 3])
        result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)
        self.assertEqual(result[0], "1 2 2 3")

    def test_ctc_greedy_decode_no_blanks(self):
        """A frame sequence without blanks decodes every distinct token"""
        tokenizer = _StubTokenizer()
        logits = _one_hot_logits([1, 2, 3, 4])

        result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)

        self.assertEqual(result[0], "1 2 3 4")
        # issue #39 (F-037): softmax max over vocab 8, one-hot logit 1.0
        self.assertAlmostEqual(result[1], 0.2797080874443054)
        self.assertEqual(tokenizer.calls, [([1, 2, 3, 4], True)])

    def test_extract_mel_features_simple(self):
        """extract_mel_features returns a (1, T, 128) float32 array"""
        audio = np.zeros(16000, dtype=np.float32)

        with patch('inference_worker._mel_filter_bank', np.ones((128, 257))):
            result = extract_mel_features(audio)

        self.assertIsInstance(result, np.ndarray)
        self.assertEqual(result.ndim, 3)
        self.assertEqual(result.shape[0], 1)
        self.assertEqual(result.shape[2], 128)
        self.assertGreater(result.shape[1], 0)
        self.assertEqual(result.dtype, np.float32)

    def test_guard_logic_model_load_error(self):
        """transcribe reports MODEL_LOAD_FAILED when the model cannot load"""
        self.assertTrue(callable(transcribe))

        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.side_effect = RuntimeError("Model loading failed")
            result = transcribe(pcm_data=b"\x00\x00", keep_range=(0.0, float("inf")))

        self.assertIn("error", result)
        self.assertEqual(result["code"], "MODEL_LOAD_FAILED")


if __name__ == '__main__':
    unittest.main()
