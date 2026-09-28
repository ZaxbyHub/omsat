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


class TestCtcGreedyDecodeFunction(unittest.TestCase):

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

        # Test edge case with empty logits array
        empty_logits = np.array([])
        result = ctc_greedy_decode(_OvStyleResult(empty_logits.reshape(0, 512)), tokenizer)
        self.assertEqual(result, ("", 0.0))

        # Test with single element that triggers the empty array comparison issue
        single_element_logits = np.zeros((1, 0, 512))
        result = ctc_greedy_decode(_OvStyleResult(single_element_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))


if __name__ == '__main__':
    unittest.main()
