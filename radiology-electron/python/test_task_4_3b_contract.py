import unittest
from unittest.mock import patch, MagicMock
import sys
import os
import json

# Add the python directory to path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from inference_worker import validate_transcription_request

class TestValidTranscriptionRequest(unittest.TestCase):
    
    def test_valid_transcription_request(self):
        """Test that valid request with audio_path passes validation"""
        request = {
            "audio_path": "test.wav",
            "decoding_config": {
                "num_beams": 1
            }
        }
        result = validate_transcription_request(request)
        self.assertTrue(result)
    
    def test_missing_audio_path(self):
        """Test that request without audio_path is rejected with INVALID_REQUEST_FORMAT"""
        request = {
            "decoding_config": {
                "num_beams": 1
            }
        }
        with self.assertRaises(ValueError) as context:
            validate_transcription_request(request)
        self.assertIn("Missing required field: audio_path", str(context.exception))
    
    def test_empty_audio_path(self):
        """Test that request with empty audio_path string is rejected"""
        request = {
            "audio_path": "",
            "decoding_config": {
                "num_beams": 1
            }
        }
        with self.assertRaises(ValueError) as context:
            validate_transcription_request(request)
        self.assertIn("audio_path must be a non-empty string", str(context.exception))
    
    def test_non_string_audio_path(self):
        """Test that request with audio_path as number/list is rejected with INVALID_AUDIO_PATH"""
        # Test with number
        request = {
            "audio_path": 123,
            "decoding_config": {
                "num_beams": 1
            }
        }
        with self.assertRaises(ValueError) as context:
            validate_transcription_request(request)
        self.assertIn("audio_path must be a non-empty string", str(context.exception))
        
        # Test with list
        request = {
            "audio_path": ["test.wav"],
            "decoding_config": {
                "num_beams": 1
            }
        }
        with self.assertRaises(ValueError) as context:
            validate_transcription_request(request)
        self.assertIn("audio_path must be a non-empty string", str(context.exception))
    
    def test_invalid_decoding_config(self):
        """Test that request with decoding_config as string (not dict) is rejected"""
        request = {
            "audio_path": "test.wav",
            "decoding_config": "invalid"
        }
        with self.assertRaises(ValueError) as context:
            validate_transcription_request(request)
        self.assertIn("decoding_config must be a dict", str(context.exception))

if __name__ == '__main__':
    unittest.main()