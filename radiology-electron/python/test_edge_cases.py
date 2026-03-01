import unittest
from unittest.mock import MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import ctc_greedy_decode

class TestCtcGreedyDecodeEdgeCases(unittest.TestCase):
    
    def test_edge_cases_that_cause_original_error(self):
        """Test specific edge cases that would cause the original 'truth value of empty array is ambiguous' error"""
        
        # Test 1: This is the most critical test - empty array that triggers the bug
        print("Testing empty array case...")
        mock_tokenizer = MagicMock()
        mock_tokenizer.decode.return_value = "test"
        
        # This should not raise "The truth value of an empty array is ambiguous"
        # Create an array that would trigger the bug condition
        test_logits = np.zeros((1, 0, 512))  # Empty sequence
        result = ctc_greedy_decode(test_logits, mock_tokenizer)
        print(f"Empty array result: {result}")
        self.assertEqual(result, ("", 0.0))
        
        # Test 2: Array with empty frames but has structure
        print("Testing array with empty frames...")
        test_logits = np.array([[[0.0] * 512] * 0])  # Empty but structured
        result = ctc_greedy_decode(test_logits, mock_tokenizer)
        print(f"Structured empty result: {result}")
        self.assertEqual(result, ("", 0.0))
        
        # Test 3: Array with one frame that has problematic values
        print("Testing problematic values...")
        # This would be where we have an empty array that gets compared in the loop
        # The fix should prevent any comparisons that would trigger the error
        test_logits = np.array([[[0.0] * 512] * 1])  # Single frame
        result = ctc_greedy_decode(test_logits, mock_tokenizer)
        print(f"Single frame result: {result}")
        
        print("All edge case tests passed!")

if __name__ == '__main__':
    unittest.main()