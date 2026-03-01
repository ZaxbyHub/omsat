import unittest
from unittest.mock import MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import ctc_greedy_decode

class TestBugFixValidation(unittest.TestCase):
    
    def test_original_bug_scenario(self):
        """
        Test that reproduces the exact bug scenario:
        "ValueError: The truth value of an empty array is ambiguous" 
        when comparing i == blank_id or i == prev in a loop
        """
        print("Testing the exact bug scenario that was fixed...")
        
        mock_tokenizer = MagicMock()
        mock_tokenizer.decode.return_value = "test"
        
        # This is a case that would trigger the original bug:
        # When we have empty logits and the loop tries to compare values
        # The fix checks for scalar values before doing the comparison
        
        # Create a case that would trigger the ambiguous truth value error
        # by having empty data in the way that triggers the comparison
        test_logits = np.array([[[0.0] * 512] * 0])  # Empty frames
        
        try:
            result = ctc_greedy_decode(test_logits, mock_tokenizer)
            print(f"Result for empty frames: {result}")
            self.assertEqual(result, ("", 0.0))
            print("SUCCESS: No ValueError raised for empty frames!")
        except ValueError as e:
            if "truth value of an empty array is ambiguous" in str(e):
                self.fail(f"Original bug still exists: {e}")
            else:
                raise e
                
        # Test another case
        empty_logits = np.zeros((1, 0, 512))
        try:
            result = ctc_greedy_decode(empty_logits, mock_tokenizer)
            print(f"Result for zero-shaped array: {result}")
            self.assertEqual(result, ("", 0.0))
            print("SUCCESS: No ValueError raised for zero-shaped array!")
        except ValueError as e:
            if "truth value of an empty array is ambiguous" in str(e):
                self.fail(f"Original bug still exists: {e}")
            else:
                raise e
                
        print("All bug fix validation tests passed!")
        
    def test_normal_functionality_preserved(self):
        """Ensure normal functionality is preserved"""
        print("Testing that normal functionality is preserved...")
        
        mock_tokenizer = MagicMock()
        mock_tokenizer.decode.return_value = "test transcription"
        
        # Normal case with valid logits
        logits = np.random.rand(1, 10, 512).astype(np.float32)
        
        try:
            result = ctc_greedy_decode(logits, mock_tokenizer)
            self.assertIsInstance(result, tuple)
            self.assertEqual(len(result), 2)
            self.assertIsInstance(result[0], str)  # text
            self.assertIsInstance(result[1], float)  # confidence
            print(f"Normal functionality test passed: {result}")
        except Exception as e:
            self.fail(f"Normal functionality broken: {e}")
            
        print("Normal functionality test passed!")

if __name__ == '__main__':
    unittest.main()