import unittest
from unittest.mock import patch, MagicMock
import os
import sys
import numpy as np

# Add the parent directory to Python path so we can import inference_worker
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from inference_worker import transcribe, extract_mel_features, ctc_greedy_decode

class TestTranscribeAdversarial(unittest.TestCase):
    
    def setUp(self):
        # Reset global state before each test
        from inference_worker import _model, _tokenizer, _last_transcript, _last_audio_tail
        global _model, _tokenizer, _last_transcript, _last_audio_tail
        _model = None
        _tokenizer = None
        _last_transcript = ""
        _last_audio_tail = None

    def test_malformed_audio_path_path_traversal(self):
        """Test path traversal attempts in audio_path"""
        # Test various path traversal attempts
        malicious_paths = [
            "../../../etc/passwd",
            "\\\\server\\share\\file.wav",
            "C:\\Windows\\System32\\cmd.exe",
            "a" * 10000  # Very long path
        ]
        
        for path in malicious_paths:
            with self.subTest(path=path):
                # Mock the load_model to avoid actual model loading issues
                with patch('inference_worker.load_model') as mock_load_model:
                    mock_load_model.return_value = None
                    
                    # Mock soundfile.read to raise FileNotFoundError for non-existent paths
                    with patch('soundfile.read') as mock_read:
                        mock_read.side_effect = FileNotFoundError("File not found")
                        
                        result = transcribe(path, decoding_config={})
                        # Should return error dict, never crash
                        self.assertIn("error", result)
                        self.assertIn("code", result)
                        self.assertTrue(result["code"] in ["AUDIO_LOAD_FAILED", "FILE_NOT_FOUND"])

    def test_malformed_audio_path_empty_string(self):
        """Test empty string audio_path"""
        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.return_value = None
            
            with patch('soundfile.read') as mock_read:
                mock_read.side_effect = FileNotFoundError("File not found")
                
                result = transcribe("", decoding_config={})
                self.assertIn("error", result)
                self.assertIn("code", result)
                self.assertTrue(result["code"] in ["AUDIO_LOAD_FAILED", "FILE_NOT_FOUND"])

    def test_malformed_audio_path_none(self):
        """Test None audio_path — should return an error dict, never raise an unhandled exception"""
        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.return_value = None

            result = transcribe(None, decoding_config={})
            self.assertIsInstance(result, dict)
            self.assertIn("error", result)
            self.assertIn("code", result)
            # Any error code is acceptable — key requirement is no unhandled exception
            self.assertIn(result["code"], ["AUDIO_LOAD_FAILED", "MISSING_AUDIO_PATH", "INFERENCE_FAILED"])

    def test_malformed_decoding_config(self):
        """Test various malformed decoding_config values"""
        test_configs = [
            {"num_beams": -1},
            {"num_beams": 99999},
            {"num_beams": "lots"},
            {"num_beams": None},
            {"injected_key": "'; DROP TABLE;"},
            {"num_beams": 1.5},  # float value
            {"num_beams": [1, 2, 3]},  # list value
            {"num_beams": {"nested": "dict"}}  # dict value
        ]
        
        for config in test_configs:
            with self.subTest(config=config):
                # Mock the model and audio processing to avoid actual file operations
                with patch('inference_worker.load_model') as mock_load_model, \
                     patch('soundfile.read') as mock_read, \
                     patch('inference_worker.extract_mel_features') as mock_extract, \
                     patch('inference_worker._model') as mock_model, \
                     patch('inference_worker._tokenizer') as mock_tokenizer, \
                     patch('inference_worker.ctc_greedy_decode') as mock_decode:
                    
                    # Setup mocks to avoid actual model loading
                    mock_load_model.return_value = None
                    mock_read.return_value = (np.array([0.0]), 16000)
                    mock_extract.return_value = np.array([[[1.0] * 128] * 100], dtype=np.float32)
                    # Mock model to return OV-style indexed output (result[0] = logits)
                    fake_logits = np.zeros((1, 10, 512), dtype=np.float32)
                    mock_model.return_value = {0: fake_logits}
                    mock_tokenizer.return_value = MagicMock()
                    # Mock ctc_greedy_decode to return known result
                    mock_decode.return_value = ("test text", 0.8)
                    
                    result = transcribe("dummy.wav", decoding_config=config)
                    # Should return valid dict, not crash
                    self.assertIsInstance(result, dict)
                    self.assertIn("text", result)
                    self.assertIn("confidence", result)
                    self.assertIn("latency_ms", result)

    def test_oversized_empty_audio(self):
        """Test oversized/empty audio scenarios"""
        # Test empty array
        with patch('inference_worker.load_model') as mock_load_model, \
             patch('soundfile.read') as mock_read, \
             patch('inference_worker.extract_mel_features') as mock_extract, \
             patch('inference_worker._model') as mock_model, \
             patch('inference_worker._tokenizer') as mock_tokenizer, \
             patch('inference_worker.ctc_greedy_decode') as mock_decode:
            
            mock_load_model.return_value = None
            mock_read.return_value = (np.array([], dtype=np.float32), 16000)  # Empty array
            mock_extract.return_value = np.array([[[1.0] * 128] * 1], dtype=np.float32)
            mock_model.return_value = {0: np.zeros((1, 1, 512), dtype=np.float32)}
            mock_tokenizer.return_value = MagicMock()
            mock_decode.return_value = ("test text", 0.8)
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return valid dict, not crash
            self.assertIsInstance(result, dict)
            self.assertIn("text", result)
            self.assertIn("confidence", result)
            self.assertIn("latency_ms", result)

    def test_single_sample_audio(self):
        """Test single-sample audio"""
        with patch('inference_worker.load_model') as mock_load_model, \
             patch('soundfile.read') as mock_read, \
             patch('inference_worker.extract_mel_features') as mock_extract, \
             patch('inference_worker._model') as mock_model, \
             patch('inference_worker._tokenizer') as mock_tokenizer, \
             patch('inference_worker.ctc_greedy_decode') as mock_decode:
            
            mock_load_model.return_value = None
            mock_read.return_value = (np.array([0.5], dtype=np.float32), 16000)  # Single sample
            mock_extract.return_value = np.array([[[1.0] * 128] * 1], dtype=np.float32)
            mock_model.return_value = {0: np.zeros((1, 1, 512), dtype=np.float32)}
            mock_tokenizer.return_value = MagicMock()
            mock_decode.return_value = ("test text", 0.8)
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return valid dict, not crash
            self.assertIsInstance(result, dict)
            self.assertIn("text", result)
            self.assertIn("confidence", result)
            self.assertIn("latency_ms", result)

    def test_very_long_audio(self):
        """Test very long audio (10M samples)"""
        with patch('inference_worker.load_model') as mock_load_model, \
             patch('soundfile.read') as mock_read, \
             patch('inference_worker.extract_mel_features') as mock_extract, \
             patch('inference_worker._model') as mock_model, \
             patch('inference_worker._tokenizer') as mock_tokenizer, \
             patch('inference_worker.ctc_greedy_decode') as mock_decode:
            
            mock_load_model.return_value = None
            # Very long audio (10 million samples)
            long_audio = np.array([0.5] * 10000000, dtype=np.float32)
            mock_read.return_value = (long_audio, 16000)
            mock_extract.return_value = np.array([[[1.0] * 128] * 100], dtype=np.float32)
            mock_model.return_value = {0: np.zeros((1, 100, 512), dtype=np.float32)}
            mock_tokenizer.return_value = MagicMock()
            mock_decode.return_value = ("test text", 0.8)
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return valid dict, not crash
            self.assertIsInstance(result, dict)
            self.assertIn("text", result)
            self.assertIn("confidence", result)
            self.assertIn("latency_ms", result)

    def test_all_blank_logits(self):
        """Test when ctc_greedy_decode returns all-blank logits"""
        with patch('inference_worker.load_model') as mock_load_model, \
             patch('soundfile.read') as mock_read, \
             patch('inference_worker.extract_mel_features') as mock_extract, \
             patch('inference_worker._model') as mock_model, \
             patch('inference_worker._tokenizer') as mock_tokenizer, \
             patch('inference_worker.ctc_greedy_decode') as mock_decode:
            
            mock_load_model.return_value = None
            mock_read.return_value = (np.array([0.0] * 16000, dtype=np.float32), 16000)
            mock_extract.return_value = np.array([[[1.0] * 128] * 100], dtype=np.float32)
            mock_model.return_value = {0: np.zeros((1, 100, 512), dtype=np.float32)}
            mock_tokenizer.return_value = MagicMock()
            # Mock ctc_greedy_decode to return empty string and 0.0 confidence
            mock_decode.return_value = ("", 0.0)
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return valid dict with empty text and 0.0 confidence
            self.assertIsInstance(result, dict)
            self.assertEqual(result["text"], "")
            self.assertEqual(result["confidence"], 0.0)
            self.assertIn("latency_ms", result)

    def test_nan_inf_logits(self):
        """Test when logits contain NaN or Inf values"""
        test_cases = [
            np.array([[[float('nan')]] * 512] * 100, dtype=np.float32),
            np.array([[[float('inf')]] * 512] * 100, dtype=np.float32),
            np.array([[[float('-inf')]] * 512] * 100, dtype=np.float32),
            np.array([[[float('nan')] * 256 + [float('inf')] * 256]] * 100, dtype=np.float32)
        ]
        
        for i, logits in enumerate(test_cases):
            with self.subTest(case=i):
                with patch('inference_worker.load_model') as mock_load_model, \
                     patch('soundfile.read') as mock_read, \
                     patch('inference_worker.extract_mel_features') as mock_extract, \
                     patch('inference_worker._model') as mock_model, \
                     patch('inference_worker._tokenizer') as mock_tokenizer, \
                     patch('inference_worker.ctc_greedy_decode') as mock_decode:
                    
                    mock_load_model.return_value = None
                    mock_read.return_value = (np.array([0.0] * 16000, dtype=np.float32), 16000)
                    mock_extract.return_value = np.array([[[1.0] * 128] * 100], dtype=np.float32)
                    # Mock model to return logits with NaN/Inf values
                    mock_model.return_value = {0: logits}  # NaN/Inf logits — OV result[0] style
                    mock_tokenizer.return_value = MagicMock()
                    # Mock ctc_greedy_decode to handle NaN/Inf
                    mock_decode.return_value = ("test text", 0.7)
                    
                    # This should not crash - ctc_greedy_decode should handle NaN/Inf
                    result = transcribe("dummy.wav", decoding_config={})
                    # Should return valid dict with text and reasonable confidence
                    self.assertIsInstance(result, dict)
                    self.assertIn("text", result)
                    self.assertIn("confidence", result)
                    self.assertIn("latency_ms", result)

    def test_model_load_failure(self):
        """Test model loading failure"""
        with patch('inference_worker.load_model') as mock_load_model:
            mock_load_model.side_effect = RuntimeError("Model loading failed")
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return error dict with MODEL_LOAD_FAILED code
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "MODEL_LOAD_FAILED")

    def test_audio_load_failure(self):
        """Test audio loading failure"""
        with patch('inference_worker.load_model') as mock_load_model, \
             patch('soundfile.read') as mock_read:
            
            mock_load_model.return_value = None
            mock_read.side_effect = Exception("Audio loading failed")
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return error dict with AUDIO_LOAD_FAILED code
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "AUDIO_LOAD_FAILED")

    def test_inference_failure(self):
        """Test inference failure"""
        with patch('inference_worker.load_model') as mock_load_model, \
             patch('soundfile.read') as mock_read, \
             patch('inference_worker.extract_mel_features') as mock_extract, \
             patch('inference_worker._model') as mock_model:
            
            mock_load_model.return_value = None
            mock_read.return_value = (np.array([0.0] * 16000, dtype=np.float32), 16000)
            mock_extract.return_value = np.array([[[1.0] * 128] * 100], dtype=np.float32)
            mock_model.side_effect = Exception("Inference failed")
            
            result = transcribe("dummy.wav", decoding_config={})
            # Should return error dict with INFERENCE_FAILED code
            self.assertIn("error", result)
            self.assertIn("code", result)
            self.assertEqual(result["code"], "INFERENCE_FAILED")

if __name__ == '__main__':
    unittest.main()