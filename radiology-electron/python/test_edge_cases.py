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


def _one_hot_logits(ids, vocab_size=8):
    """Build (1, len(ids), vocab_size) logits whose per-frame argmax is ids."""
    logits = np.full((1, len(ids), vocab_size), 0.0, dtype=np.float32)
    for t, token_id in enumerate(ids):
        logits[0, t, token_id] = 1.0
    return logits


class TestCtcGreedyDecodeEdgeCases(unittest.TestCase):

    def test_edge_cases_that_cause_original_error(self):
        """Test specific edge cases that would cause the original 'truth value
        of empty array is ambiguous' error"""

        tokenizer = _StubTokenizer()

        # Test 1: This is the most critical test - empty array that triggers the bug
        # This should not raise "The truth value of an empty array is ambiguous"
        test_logits = np.zeros((1, 0, 512))  # Empty sequence
        result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

        # Test 2: Array with empty frames but has structure
        test_logits = np.zeros((1, 0, 512), dtype=np.float32)  # Empty but structured
        result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

        # Test 3: Array with one frame that has problematic values — a single
        # all-blank frame decodes to the empty-string early exit
        test_logits = np.zeros((1, 1, 512))  # Single blank frame
        result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
        self.assertEqual(result, ("", 0.0))

        # Test 4: A single NON-blank frame decodes to exactly that token
        # (issue #39 F-037: confidence is the softmax max of a one-hot 1.0
        # over vocab 512, e^1 / (511 + e^1) — a probability, not the raw 1.0)
        test_logits = _one_hot_logits([5], vocab_size=512)
        result = ctc_greedy_decode(_OvStyleResult(test_logits), tokenizer)
        self.assertEqual(result[0], "5")
        self.assertAlmostEqual(result[1], 0.005291386507451534)

        # Test 5: None and empty-list inputs return the empty sentinel
        self.assertEqual(ctc_greedy_decode(None, tokenizer), ("", 0.0))
        self.assertEqual(ctc_greedy_decode([], tokenizer), ("", 0.0))


if __name__ == '__main__':
    unittest.main()
