#!/usr/bin/env python3
"""
Test suite for inference_worker.py

This test suite verifies:
- Basic startup and import functionality
- Logging configuration
- User vocabulary path resolution
- Constants and global variables
"""

import unittest
import sys
import os

# Add the python directory to the path so we can import inference_worker
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '.'))

class TestInferenceWorker(unittest.TestCase):
    
    def test_import_worker(self):
        """Test that inference_worker can be imported without errors"""
        try:
            import inference_worker
            self.assertTrue(True)
        except Exception as e:
            self.fail(f"Failed to import inference_worker: {e}")
    
    def test_environment_variables_set(self):
        """Test that offline mode environment variables are set"""
        import inference_worker
        self.assertEqual(os.environ["TRANSFORMERS_OFFLINE"], "1")
        self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
    
    def test_constants_defined(self):
        """Test that required constants are defined"""
        import inference_worker
        self.assertTrue(hasattr(inference_worker, 'MODEL_ID'))
        self.assertTrue(hasattr(inference_worker, 'MODEL_DIR'))
        self.assertTrue(hasattr(inference_worker, 'ABBREV_PATH'))
        
    def test_global_variables_defined(self):
        """Test that global variables are initialized"""
        import inference_worker
        self.assertTrue(hasattr(inference_worker, '_model'))
        self.assertTrue(hasattr(inference_worker, '_recognizer'))
        self.assertTrue(hasattr(inference_worker, '_user_vocab_cache'))
        self.assertTrue(hasattr(inference_worker, '_worker_start_time'))

    def test_inference_backend_is_a_known_backend(self):
        """Test that INFERENCE_BACKEND holds one of the two supported backends
        (the conftest autouse fixture pins it to "sherpa" per test)"""
        import inference_worker
        self.assertIn(inference_worker.INFERENCE_BACKEND, {"sherpa", "openvino"})
        
    def test_user_vocab_path_function_exists(self):
        """Test that get_user_vocab_path function exists"""
        import inference_worker
        self.assertTrue(hasattr(inference_worker, 'get_user_vocab_path'))
    
    def test_logging_setup(self):
        """Test that logging is properly configured"""
        import inference_worker
        self.assertTrue(hasattr(inference_worker, 'logger'))
        self.assertIsNotNone(inference_worker.logger)

if __name__ == '__main__':
    unittest.main()
