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


class TestBugFixValidation(unittest.TestCase):

    def test_original_bug_scenario(self):
        """
        Test that reproduces the exact bug scenario:
        "ValueError: The truth value of an empty array is ambiguous"
        when comparing i == blank_id or i == prev in a loop
        """
        tokenizer = _StubTokenizer()

        # Empty frames in a batched (1, 0, V) array — the shape that used to hit
        # the ambiguous truth-value comparison in the decode loop
        test_logits = np.zeros((1, 0, 512), dtype=np.float32)

        try:
            result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
            self.assertEqual(result, ("", 0.0))
        except ValueError as e:
            if "truth value of an empty array is ambiguous" in str(e):
                self.fail(f"Original bug still exists: {e}")
            else:
                raise e

        # The same empty-frames shape via a default-float array
        empty_logits = np.zeros((1, 0, 512))
        try:
            result = ctc_greedy_decode(_OvStyleResult(empty_logits), tokenizer)
            self.assertEqual(result, ("", 0.0))
        except ValueError as e:
            if "truth value of an empty array is ambiguous" in str(e):
                self.fail(f"Original bug still exists: {e}")
            else:
                raise e

    def test_normal_functionality_preserved(self):
        """Ensure normal functionality is preserved"""
        tokenizer = _StubTokenizer()

        # Normal case with valid logits
        logits = np.random.rand(1, 10, 512).astype(np.float32)

        try:
            result = ctc_greedy_decode(_OvStyleResult(logits), tokenizer)
            self.assertIsInstance(result, tuple)
            self.assertEqual(len(result), 2)
            self.assertIsInstance(result[0], str)  # text
            self.assertIsInstance(result[1], float)  # confidence
        except Exception as e:
            self.fail(f"Normal functionality broken: {e}")


if __name__ == '__main__':
    unittest.main()
