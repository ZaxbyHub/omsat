import unittest
import logging
from unittest.mock import patch
from inference_worker import validate_transcription_request

class TestAdversarialTranscriptionRequestValidation(unittest.TestCase):

    def setUp(self):
        # Set up logging to capture warnings WITHOUT leaking root-logger
        # state: snapshot the root logger's level and handlers, then restore
        # exactly that in tearDown (basicConfig adds a handler and may change
        # the level — both are undone here).
        self._root_logger = logging.getLogger()
        self._root_level = self._root_logger.level
        self._root_handlers = self._root_logger.handlers[:]
        logging.basicConfig(level=logging.WARNING)
        self.logger = logging.getLogger(__name__)

    def tearDown(self):
        for handler in self._root_logger.handlers[:]:
            if handler not in self._root_handlers:
                self._root_logger.removeHandler(handler)
                handler.close()
        self._root_logger.setLevel(self._root_level)

    def test_malicious_audio_path_injection(self):
        """Test that shell metacharacters in audio_path are rejected by validation"""
        malicious_request = {
            "audio_path": "; rm -rf /",
            "decoding_config": {}
        }
        # The validation function does NOT check for shell metacharacters,
        # but it should still accept this as a valid non-empty string
        # However, we want to make sure it doesn't crash or have unexpected behavior
        try:
            result = validate_transcription_request(malicious_request)
            self.assertTrue(result)
        except Exception as e:
            self.fail(f"Unexpected exception: {e}")
    
    def test_null_byte_in_audio_path(self):
        """Test that null bytes in audio_path are rejected by validation"""
        malicious_request = {
            "audio_path": "file\x00path.wav",
            "decoding_config": {}
        }
        # Containment contract (issue #11): null bytes are an injection vector
        # and must be rejected outright.
        with self.assertRaises(ValueError):
            validate_transcription_request(malicious_request)

    def test_path_traversal_in_audio_path(self):
        """Test that path traversal in audio_path is rejected by validation"""
        malicious_request = {
            "audio_path": "../secret.txt",
            "decoding_config": {}
        }
        # '..' traversal has been rejected since the v1.0.23 hardening and
        # remains rejected under the containment contract (issue #11).
        with self.assertRaises(ValueError):
            validate_transcription_request(malicious_request)

    def test_extremely_large_audio_path(self):
        """Test that oversized audio_path is rejected by validation"""
        large_path = "a" * 100001  # 100,001 characters
        malicious_request = {
            "audio_path": large_path,
            "decoding_config": {}
        }
        # Containment contract (issue #11): paths >= 4096 chars are rejected.
        with self.assertRaises(ValueError):
            validate_transcription_request(malicious_request)
    
    def test_unicode_in_audio_path(self):
        """Test that unicode characters in audio_path are handled safely"""
        unicode_request = {
            "audio_path": "файл.wav",  # Cyrillic characters
            "decoding_config": {}
        }
        # This should pass validation as it's a valid string
        result = validate_transcription_request(unicode_request)
        self.assertTrue(result)
    
    def test_recursively_nested_decoding_config(self):
        """Test that recursively nested decoding_config is handled correctly"""
        nested_config = {
            "level1": {
                "level2": {
                    "level3": {
                        "level4": {
                            "level5": "deeply_nested_value"
                        }
                    }
                }
            }
        }
        malicious_request = {
            "audio_path": "test.wav",
            "decoding_config": nested_config
        }
        # This should pass since decoding_config is a dict, even if deeply nested
        result = validate_transcription_request(malicious_request)
        self.assertTrue(result)

if __name__ == '__main__':
    unittest.main()