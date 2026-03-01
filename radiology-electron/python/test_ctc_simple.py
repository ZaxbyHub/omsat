import unittest
from unittest.mock import MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import ctc_greedy_decode

class TestCtcGreedyDecodeFunction(unittest.TestCase):
    
    def test_ctc_greedy_decode_return_type_and_behavior(self):
        """Test that ctc_greedy_decode returns tuple of (str, float)"""
        # Mock logits and tokenizer
        logits = np.random.rand(1, 10, 512).astype(np.float32)
        mock_tokenizer = MagicMock()
        mock_tokenizer.decode.return_value = "test transcription"
        
        # Test normal case
        result = ctc_greedy_decode(logits, mock_tokenizer)
        self.assertIsInstance(result, tuple)
        self.assertEqual(len(result), 2)
        self.assertIsInstance(result[0], str)  # text
        self.assertIsInstance(result[1], float)  # confidence
        
        # Test with empty logits (should return empty string and 0.0)
        empty_logits = np.array([[[0.0] * 512] * 0])  # Empty array
        result = ctc_greedy_decode(empty_logits, mock_tokenizer)
        self.assertEqual(result, ("", 0.0))
        
        # Test with empty array to trigger the fix for the bug
        # This tests the fix for the ValueError: The truth value of an empty array is ambiguous
        # We create a logits array with zeros to simulate an empty case
        test_logits = np.zeros((1, 0, 512))
        result = ctc_greedy_decode(test_logits, mock_tokenizer)
        self.assertEqual(result, ("", 0.0))
        
        # Test edge case with empty logits array
        empty_logits = np.array([])
        result = ctc_greedy_decode(empty_logits.reshape(1, 0, 512), mock_tokenizer)
        self.assertEqual(result, ("", 0.0))
        
        # Test with single element that triggers the empty array comparison issue
        single_element_logits = np.array([[[0.1, 0.9] * 256] * 0])
        result = ctc_greedy_decode(single_element_logits, mock_tokenizer)
        self.assertEqual(result, ("", 0.0))

if __name__ == '__main__':
    unittest.main()