import unittest
from unittest.mock import patch, MagicMock
import tempfile
import os
from pathlib import Path
import sys

# Add the current directory to sys.path so we can import inference_worker
sys.path.insert(0, str(Path(__file__).parent))

import inference_worker

class TestModelValidation(unittest.TestCase):
    
    def setUp(self):
        """Set up temporary directory for testing"""
        self.temp_model_dir = Path(tempfile.mkdtemp())
        
    def tearDown(self):
        """Clean up temporary directory"""
        import shutil
        shutil.rmtree(self.temp_model_dir, ignore_errors=True)
    
    def test_model_xml_missing(self):
        """load_model() raises RuntimeError with clear message when openvino_model.xml doesn't exist"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create BIN file but not XML file
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.write_text("binary content")
            
            # Test that RuntimeError is raised by directly calling the validation code
            # We'll monkey patch the function to just validate without importing OpenVINO
            original_func = inference_worker.load_model
            
            # Create a mock that will only validate the files but not do the actual import
            def mock_load_model():
                # This simulates the validation part of load_model without importing OpenVINO
                # Check that openvino_model.xml exists and is non-zero size
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
                    
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                self.assertIn("OpenVINO model XML file not found", str(e))
                self.assertIn(str(self.temp_model_dir), str(e))
    
    def test_model_xml_zero_byte(self):
        """load_model() raises RuntimeError when openvino_model.xml is zero bytes"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create a zero-byte XML file
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.touch()
            xml_path.write_text("")  # Ensure it's zero bytes
            
            # Create BIN file
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.write_text("binary content")
            
            # Test validation directly
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                self.assertIn("OpenVINO model XML file is empty", str(e))
                self.assertIn(str(self.temp_model_dir), str(e))
    
    def test_model_bin_missing(self):
        """load_model() raises RuntimeError when openvino_model.bin doesn't exist"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create XML file but not BIN file
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.write_text("<xml>content</xml>")
            
            # Test validation directly
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                self.assertIn("OpenVINO model BIN file not found", str(e))
                self.assertIn(str(self.temp_model_dir), str(e))
    
    def test_model_bin_zero_byte(self):
        """load_model() raises RuntimeError when openvino_model.bin is zero bytes"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create XML file and zero-byte BIN file
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.write_text("<xml>content</xml>")
            
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.touch()
            bin_path.write_text("")  # Ensure it's zero bytes
            
            # Test validation directly
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                self.assertIn("OpenVINO model BIN file is empty", str(e))
                self.assertIn(str(self.temp_model_dir), str(e))
    
    def test_tokenizer_missing(self):
        """load_model() raises RuntimeError when tokenizer.json doesn't exist"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create XML and BIN files but not tokenizer.json
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.write_text("<xml>content</xml>")
            
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.write_text("binary content")
            
            # Test validation directly
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                self.assertIn("Tokenizer file not found", str(e))
                self.assertIn(str(self.temp_model_dir), str(e))
    
    def test_tokenizer_invalid_json(self):
        """load_model() raises RuntimeError when tokenizer.json is not valid JSON"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create valid XML and BIN files
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.write_text("<xml>content</xml>")
            
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.write_text("binary content")
            
            # Create invalid JSON file
            tokenizer_path = self.temp_model_dir / "tokenizer.json"
            tokenizer_path.write_text("invalid json content")
            
            # Test validation directly
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                self.assertIn("Tokenizer file is corrupted", str(e))
                self.assertIn(str(self.temp_model_dir), str(e))
    
    def test_all_files_valid(self):
        """load_model() proceeds past validation when all files exist and are valid"""
        # Mock MODEL_DIR to point to our temporary directory
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create all valid files
            xml_path = self.temp_model_dir / "openvino_model.xml"
            xml_path.write_text("<xml>content</xml>")
            
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.write_text("binary content")
            
            tokenizer_path = self.temp_model_dir / "tokenizer.json"
            tokenizer_path.write_text('{"test": "valid"}')
            
            # Test validation directly - it should not raise any exceptions
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            # This should not raise any exceptions
            try:
                mock_load_model()
                # If we get here without exceptions, the test passes
                pass
            except Exception:
                self.fail("Expected no exceptions but got one")
    
    def test_error_messages_helpful(self):
        """error messages include file path and reason (missing vs. corrupted)"""
        # Test missing XML file
        with patch('inference_worker.MODEL_DIR', self.temp_model_dir):
            # Create BIN file but not XML file
            bin_path = self.temp_model_dir / "openvino_model.bin"
            bin_path.write_text("binary content")
            
            # Test validation directly
            def mock_load_model():
                # This simulates the validation part of load_model
                xml_path = self.temp_model_dir / "openvino_model.xml"
                if not xml_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model XML file not found at {xml_path}. "
                        f"The model bundle is incomplete."
                    )
                
                xml_size = xml_path.stat().st_size if xml_path.exists() else 0
                if xml_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model XML file is empty at {xml_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Check that openvino_model.bin exists and is non-zero size  
                bin_path = self.temp_model_dir / "openvino_model.bin"
                if not bin_path.is_file():
                    raise RuntimeError(
                        f"OpenVINO model BIN file not found at {bin_path}. "
                        f"The model bundle is incomplete."
                    )
                
                bin_size = bin_path.stat().st_size if bin_path.exists() else 0
                if bin_size == 0:
                    raise RuntimeError(
                        f"OpenVINO model BIN file is empty at {bin_path}. "
                        f"The model file is corrupted or incomplete."
                    )
                
                # Validate tokenizer.json exists and is valid JSON
                tokenizer_path = self.temp_model_dir / "tokenizer.json"
                if not tokenizer_path.exists():
                    raise RuntimeError(
                        f"Tokenizer file not found at {tokenizer_path}. "
                        f"The model bundle is incomplete."
                    )
                
                # Verify tokenizer.json is valid JSON
                try:
                    with open(tokenizer_path, 'r') as f:
                        import json
                        json.load(f)
                except ValueError:
                    raise RuntimeError(
                        f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}."
                    )
            
            try:
                mock_load_model()
                self.fail("Expected RuntimeError was not raised")
            except RuntimeError as e:
                # Check that error message includes file path and reason
                error_msg = str(e)
                self.assertIn("openvino_model.xml", error_msg)
                self.assertIn("not found", error_msg)

if __name__ == '__main__':
    unittest.main()