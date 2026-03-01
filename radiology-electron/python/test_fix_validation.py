import unittest
from unittest.mock import patch, MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import ctc_greedy_decode

class TestCtcGreedyDecode(unittest.TestCase):
    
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
        
    def test_ctc_greedy_decode_empty_array_handling(self):
        """Test the fix for empty array comparison issue"""
        # Create an empty array that would cause the "ambiguous truth value" error
        # This should not raise ValueError anymore with the fix
        mock_tokenizer = MagicMock()
        mock_tokenizer.decode.return_value = "test"
        
        # Test with various empty array configurations that would previously fail
        empty_arrays = [
            np.array([]).reshape(0, 512),  # 1D empty array
            np.zeros((0, 512)),  # 2D empty array
            np.zeros((1, 0, 512)),  # 3D empty array
        ]
        
        for empty_array in empty_arrays:
            with self.subTest(array_shape=empty_array.shape):
                result = ctc_greedy_decode(empty_array, mock_tokenizer)
                self.assertEqual(result, ("", 0.0))
                
    def test_ctc_greedy_decode_normal_case(self):
        """Test normal operation with typical logits"""
        # Create a small logits array with some values
        logits = np.array([[[0.1, 0.8, 0.1]]])  # 1x1x3 logits
        mock_tokenizer = MagicMock()
        mock_tokenizer.decode.return_value = "hello"
        
        result = ctc_greedy_decode(logits, mock_tokenizer)
        self.assertIsInstance(result, tuple)
        self.assertEqual(len(result), 2)

if __name__ == '__main__':
    unittest.main()