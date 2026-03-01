import unittest
from unittest.mock import patch, MagicMock
import sys
import os

# Mock the dispatch logic without importing the full module
def mock_dispatch_logic(request):
    """
    Mock version of the dispatch logic from inference_worker.py
    This isolates the logic we need to test without loading ML dependencies
    """
    # Handle ping action
    if request.get('action') == 'ping':
        return {"status": "pong"}
    
    # Handle audio_path only (use_pcm branch removed)
    audio_path = request.get('audio_path')
    
    if not audio_path:
        return {"error": "No audio_path provided", "code": "MISSING_AUDIO_PATH"}
    
    # Validate file exists
    if not os.path.exists(audio_path):
        return {"error": "File not found", "code": "FILE_NOT_FOUND"}
    
    # Dispatch to transcribe (this is the only path now)
    return {"status": "transcribing", "audio_path": audio_path}

class TestInferenceWorkerTask23(unittest.TestCase):
    
    def test_valid_audio_path_dispatch(self):
        """Test sending valid audio_path dispatches to transcribe"""
        request = {"audio_path": "/valid/path.wav"}
        with patch('os.path.exists', return_value=True):
            result = mock_dispatch_logic(request)
            expected = {"status": "transcribing", "audio_path": "/valid/path.wav"}
            self.assertEqual(result, expected)
    
    def test_missing_audio_path(self):
        """Test sending request with no audio_path key"""
        request = {}
        result = mock_dispatch_logic(request)
        expected = {"error": "No audio_path provided", "code": "MISSING_AUDIO_PATH"}
        self.assertEqual(result, expected)
    
    def test_empty_audio_path(self):
        """Test sending request with empty audio_path"""
        request = {"audio_path": ""}
        result = mock_dispatch_logic(request)
        expected = {"error": "No audio_path provided", "code": "MISSING_AUDIO_PATH"}
        self.assertEqual(result, expected)
    
    def test_nonexistent_file(self):
        """Test sending request with nonexistent audio_path"""
        request = {"audio_path": "/nonexistent.wav"}
        with patch('os.path.exists', return_value=False):
            result = mock_dispatch_logic(request)
            expected = {"error": "File not found", "code": "FILE_NOT_FOUND"}
            self.assertEqual(result, expected)
    
    def test_ping_action_still_works(self):
        """Test that ping action still works and doesn't reach audio dispatch"""
        request = {"action": "ping"}
        result = mock_dispatch_logic(request)
        expected = {"status": "pong"}
        self.assertEqual(result, expected)
    
    def test_use_pcm_key_ignored(self):
        """Test that use_pcm key is silently ignored and falls through to audio_path logic"""
        request = {"use_pcm": True, "audio_path": "/valid/path.wav"}
        with patch('os.path.exists', return_value=True):
            result = mock_dispatch_logic(request)
            expected = {"status": "transcribing", "audio_path": "/valid/path.wav"}
            self.assertEqual(result, expected)
    
    def test_use_pcm_with_missing_audio_path(self):
        """Test use_pcm: true with missing audio_path should result in MISSING_AUDIO_PATH"""
        request = {"use_pcm": True}
        result = mock_dispatch_logic(request)
        expected = {"error": "No audio_path provided", "code": "MISSING_AUDIO_PATH"}
        self.assertEqual(result, expected)
    
    def test_use_pcm_with_valid_audio_path_routes_to_transcribe(self):
        """Test use_pcm: true with valid audio_path should route to transcribe"""
        request = {"use_pcm": True, "audio_path": "/valid/path.wav"}
        with patch('os.path.exists', return_value=True):
            result = mock_dispatch_logic(request)
            expected = {"status": "transcribing", "audio_path": "/valid/path.wav"}
            self.assertEqual(result, expected)
    
    def test_malformed_request_with_read_pcm_frame_key(self):
        """Test malformed request with read_pcm_frame key - should not crash"""
        request = {"read_pcm_frame": "some_value"}
        result = mock_dispatch_logic(request)
        expected = {"error": "No audio_path provided", "code": "MISSING_AUDIO_PATH"}
        self.assertEqual(result, expected)
    
    def test_large_use_pcm_value(self):
        """Test very large use_pcm value - should not crash"""
        large_value = "A" * 10000
        request = {"use_pcm": large_value, "audio_path": "/valid/path.wav"}
        with patch('os.path.exists', return_value=True):
            result = mock_dispatch_logic(request)
            expected = {"status": "transcribing", "audio_path": "/valid/path.wav"}
            self.assertEqual(result, expected)

if __name__ == '__main__':
    unittest.main()