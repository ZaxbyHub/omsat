import unittest
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import ctc_greedy_decode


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


class TestCtcGreedyDecode(unittest.TestCase):

    def test_ctc_greedy_decode_return_type_and_behavior(self):
        """Test that ctc_greedy_decode returns tuple of (str, float)"""
        logits = np.random.rand(1, 10, 512).astype(np.float32)
        tokenizer = _StubTokenizer()

        # Test normal case - wrapped like the OpenVINO result production decodes
        result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)
        self.assertIsInstance(result, tuple)
        self.assertEqual(len(result), 2)
        self.assertIsInstance(result[0], str)  # text
        self.assertIsInstance(result[1], float)  # confidence

        # Test with empty logits (should return empty string and 0.0)
        empty_logits = np.zeros((1, 0, 512), dtype=np.float32)  # Empty frames
        result = ctc_greedy_decode(_OvStyleResult(empty_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

        # Test with empty array to trigger the fix for the bug
        # This tests the fix for the ValueError: The truth value of an empty array is ambiguous
        test_logits = np.zeros((1, 0, 512))
        result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

    def test_ctc_greedy_decode_empty_array_handling(self):
        """Test the fix for empty array comparison issue"""
        tokenizer = _StubTokenizer()

        # Test with various empty array configurations that would previously fail
        empty_arrays = [
            np.array([]).reshape(0, 512),  # 1D empty array reshaped to no frames
            np.zeros((0, 512)),  # 2D empty array
            np.zeros((1, 0, 512)),  # 3D empty array
        ]

        for empty_array in empty_arrays:
            with self.subTest(array_shape=empty_array.shape):
                result = ctc_greedy_decode(_OvStyleResult(empty_array), tokenizer)
                self.assertEqual(result, ("", 0.0))

    def test_ctc_greedy_decode_normal_case(self):
        """Test normal operation with typical logits"""
        tokenizer = _StubTokenizer()
        # 1x1x3 logits whose single frame argmaxes to token 1 with logit
        # 0.8; issue #39 (F-037): confidence is the softmax max, not the raw
        # logit value.
        logits = np.array([[[0.1, 0.8, 0.1]]], dtype=np.float32)

        result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)
        self.assertIsInstance(result, tuple)
        self.assertEqual(len(result), 2)
        self.assertEqual(result[0], "1")
        self.assertAlmostEqual(result[1], 0.501713216304779)


if __name__ == '__main__':
    unittest.main()
