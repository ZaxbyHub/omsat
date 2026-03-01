import unittest
from unittest.mock import patch, MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import transcribe, ctc_greedy_decode

class TestTranscribeFunction(unittest.TestCase):
    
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
        
    def test_guard_logic(self):
        """Test guard logic for _tokenizer and _model"""
        # Mock the load_model function to prevent actual audio loading
        with patch('inference_worker.load_model') as mock_load_model:
            # Test when _tokenizer is None - make sure we don't trigger audio loading
            with patch('inference_worker._tokenizer', None):
                with patch('inference_worker._model', MagicMock()):
                    mock_load_model.return_value = None
                    # This should fail with MODEL_LOAD_FAILED because _tokenizer is None
                    result = transcribe("", decoding_config=None)
                    self.assertIn("error", result)
                    # We expect MODEL_LOAD_FAILED because _tokenizer is None
                    self.assertEqual(result["code"], "MODEL_LOAD_FAILED")
                
            # Test when _model is None - make sure we don't trigger audio loading
            with patch('inference_worker._tokenizer', MagicMock()):
                with patch('inference_worker._model', None):
                    mock_load_model.return_value = None
                    # This should fail with MODEL_LOAD_FAILED because _model is None
                    result = transcribe("", decoding_config=None)
                    self.assertIn("error", result)
                    # We expect MODEL_LOAD_FAILED because _model is None
                    self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

if __name__ == '__main__':
    unittest.main()