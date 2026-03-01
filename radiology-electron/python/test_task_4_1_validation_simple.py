import unittest
from pathlib import Path
import tempfile
import os
import sys

# Add the project path to sys.path
sys.path.insert(0, str(Path(__file__).parent))

# Import the module we're testing
from inference_worker import load_model, MODEL_DIR

class TestModelValidation(unittest.TestCase):
    
    def setUp(self):
        """Set up test fixtures before each test method."""
        self.temp_dir = tempfile.mkdtemp()
        self.temp_model_dir = Path(self.temp_dir) / "models" / "medasr-openvino"
        self.temp_model_dir.mkdir(parents=True, exist_ok=True)
        
    def tearDown(self):
        """Clean up after each test method."""
        import shutil
        shutil.rmtree(self.temp_dir, ignore_errors=True)
    
    def test_model_xml_missing(self):
        """load_model() raises RuntimeError with clear message when openvino_model.xml doesn't exist"""
        # Temporarily change MODEL_DIR to our test directory
        original_model_dir = MODEL_DIR
        try:
            # Override MODEL_DIR for this test
            import inference_worker
            inference_worker.MODEL_DIR = self.temp_model_dir
            
            # This should raise RuntimeError
            with self.assertRaises(RuntimeError) as context:
                load_model()
            
            error_message = str(context.exception)
            self.assertIn("OpenVINO model XML file not found", error_message)
            self.assertIn(str(self.temp_model_dir / "openvino_model.xml"), error_message)
        finally:
            # Restore original MODEL_DIR
            inference_worker.MODEL_DIR = original_model_dir
    
    def test_model_xml_zero_byte(self):
        """load_model() raises RuntimeError when openvino_model.xml is zero bytes"""
        # Temporarily change MODEL_DIR to our test directory
        original_model_dir = MODEL_DIR
        try:
            # Override MODEL_DIR for this test
            import inference_worker
            inference_worker.MODEL_DIR = self.temp_model_dir
            
            # Create a zero-byte XML file
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.touch()
            xml_path.write_text("")  # Ensure it's zero bytes
            
            # This should raise RuntimeError
            with self.assertRaises(RuntimeError) as context:
                load_model()
            
            error_message = str(context.exception)
            self.assertIn("OpenVINO model XML file is empty", error_message)
            self.assertIn(str(xml_path), error_message)
        finally:
            # Restore original MODEL_DIR
            inference_worker.MODEL_DIR = original_model_dir

if __name__ == '__main__':
    unittest.main()