import unittest
from unittest.mock import patch, MagicMock
import numpy as np
import os
import sys

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import transcribe, ctc_greedy_decode

class TestTranscribeFunction(unittest.TestCase):
    
    def setUp(self):
        # Mock the external dependencies
        self.mock_model = MagicMock()
        self.mock_tokenizer = MagicMock()
        
        # Mock global variables for each test
        with patch('inference_worker._tokenizer', self.mock_tokenizer):
            with patch('inference_worker._model', self.mock_model):
                # Reset global variables for each test
                from inference_worker import _last_transcript, _last_audio_tail
                _last_transcript = ""
                _last_audio_tail = None
                
    def tearDown(self):
        pass  # Don't need to stop all patches since we're not using patch.start()
    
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
        
    def test_extract_mel_features_output_shape(self):
        """Test that extract_mel_features returns expected shape (1, T, 128)"""
        # Create test audio: 1 second of 16kHz mono audio (16000 samples)
        audio = np.zeros(16000, dtype=np.float32)
        
        # Mock the mel filter bank to avoid complex initialization
        with patch('inference_worker._mel_filter_bank', np.ones((128, 257))):
            result = extract_mel_features(audio)
            
        # Check shape - should be (1, T, 128) where T is number of frames
        self.assertEqual(result.shape[0], 1)  # Batch dimension
        self.assertEqual(result.shape[2], 128)  # Mel bins dimension
        # T dimension should be > 0 for a 1-second audio
        self.assertGreater(result.shape[1], 0)
        
    def test_guard_logic(self):
        """Test guard logic for _tokenizer and _model"""
        # Test when _tokenizer is None - make sure we don't trigger audio loading
        with patch('inference_worker._tokenizer', None):
            with patch('inference_worker._model', self.mock_model):
                # Mock model loading to prevent audio loading
                with patch('inference_worker.load_model') as mock_load_model:
                    mock_load_model.return_value = None
                    # This should fail with MODEL_LOAD_FAILED because _tokenizer is None
                    result = transcribe("", decoding_config=None)
                    self.assertIn("error", result)
                    # We expect MODEL_LOAD_FAILED because _tokenizer is None
                    self.assertEqual(result["code"], "MODEL_LOAD_FAILED")
                
        # Test when _model is None - make sure we don't trigger audio loading
        with patch('inference_worker._tokenizer', self.mock_tokenizer):
            with patch('inference_worker._model', None):
                # Mock model loading to prevent audio loading
                with patch('inference_worker.load_model') as mock_load_model:
                    mock_load_model.return_value = None
                    # This should fail with MODEL_LOAD_FAILED because _model is None
                    result = transcribe("", decoding_config=None)
                    self.assertIn("error", result)
                    # We expect MODEL_LOAD_FAILED because _model is None
                    self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

if __name__ == '__main__':
    unittest.main()